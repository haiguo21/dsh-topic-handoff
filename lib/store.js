import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  asLine,
  atomicWriteFileSync,
  appendJsonlSync,
  atomicWriteJsonSync,
  isoFrom,
  newId,
  nowIso,
  redactDeep,
  redactSecrets,
  readJsonFile,
  safeParseJson,
  sha1,
  truncate,
} from './util.js'

export const STORE_VERSION = 1
export const MAX_VERSION_SNAPSHOTS = 8

export const DEFAULT_SETTINGS = {
  apiEndpoint: 'https://api.deepseek.com/chat/completions',
  apiModel: 'deepseek-chat',
  apiEnabled: true,
  /** Fallback only: Desktop/Web stores the key in the credential service. */
  apiKey: '',
  maxCharsPerMerge: 16_000,
  maxTurnsPerMerge: 30,
  maxStoredTurns: 20_000,
  mergeTimeoutMs: 90_000,
  autoBackfill: true,
}

export const DEFAULT_META = {
  createdAt: null,
  backfillCompletedAt: null,
  backfillVersion: 0,
  backfillScanned: 0,
  backfillSkippedLive: 0,
  backfillBootstrappedLive: 0,
  backfillError: null,
  rawBackfillCompletedAt: null,
  rawBackfillScanned: 0,
  rawBackfillTurns: 0,
  rawBackfillError: null,
  rawBackfilledSessions: {},
  loadWarning: null,
  backfilledSessions: {},
}

function cleanCardId(value) {
  return String(value ?? '').replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 80)
}

function normalizeSettings(loaded) {
  const s = { ...DEFAULT_SETTINGS, ...(loaded && typeof loaded === 'object' ? loaded : {}) }
  s.apiEndpoint = String(s.apiEndpoint ?? DEFAULT_SETTINGS.apiEndpoint)
  s.apiModel = String(s.apiModel ?? DEFAULT_SETTINGS.apiModel)
  s.apiEnabled = s.apiEnabled !== false
  s.apiKey = String(s.apiKey ?? '')
  s.maxCharsPerMerge = Math.max(2000, Math.min(120_000, Number(s.maxCharsPerMerge) || DEFAULT_SETTINGS.maxCharsPerMerge))
  s.maxTurnsPerMerge = Math.max(1, Math.min(200, Number(s.maxTurnsPerMerge) || DEFAULT_SETTINGS.maxTurnsPerMerge))
  s.maxStoredTurns = Math.max(10, Math.min(200_000, Math.floor(Number(s.maxStoredTurns) || DEFAULT_SETTINGS.maxStoredTurns)))
  s.mergeTimeoutMs = Math.max(100, Math.min(600_000, Math.floor(Number(s.mergeTimeoutMs) || DEFAULT_SETTINGS.mergeTimeoutMs)))
  s.autoBackfill = s.autoBackfill !== false
  return s
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    // extremely defensive: busy wait fallback
    const until = Date.now() + ms
    while (Date.now() < until) {}
  }
}

export function normalizeCard(raw, fallbackId = undefined) {
  const value = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const now = nowIso()
  let id = cleanCardId(value.id) || cleanCardId(fallbackId)
  if (!id) id = newId('card')
  const title = asLine(redactSecrets(value.title ?? ''), 160)
  const aliases = Array.isArray(value.aliases)
    ? [...new Set(value.aliases.map(item => asLine(redactSecrets(item ?? ''), 120)).filter(Boolean))].slice(0, 12)
    : []
  const facts = Array.isArray(value.facts)
    ? [...new Set(value.facts.map(item => asLine(redactSecrets(item ?? ''), 600)).filter(Boolean))].slice(0, 16)
    : []
  const changes = Array.isArray(value.changes)
    ? [...new Set(value.changes.map(item => asLine(redactSecrets(item ?? ''), 600)).filter(Boolean))].slice(0, 8)
    : []
  const details = Array.isArray(value.details)
    ? value.details
      .filter(item => item && typeof item === 'object')
      .map(item => ({
        title: asLine(redactSecrets(item.title ?? ''), 160),
        content: truncate(redactSecrets(item.content ?? ''), 12_000),
      }))
      .filter(item => item.title || item.content)
      .slice(0, 16)
    : []
  const links = Array.isArray(value.links)
    ? value.links
      .filter(item => item && typeof item === 'object')
      .map(item => ({
        topic: asLine(redactSecrets(item.topic ?? ''), 160),
        note: asLine(redactSecrets(item.note ?? ''), 300),
      }))
      .filter(item => item.topic)
      .slice(0, 12)
    : []
  const cursors = {}
  if (value.cursors && typeof value.cursors === 'object' && !Array.isArray(value.cursors)) {
    for (const [key, cursor] of Object.entries(value.cursors)) {
      const number = Number(cursor)
      if (Number.isFinite(number) && number >= 0) cursors[key] = Math.floor(number)
    }
  }
  // Time-ordered cursor: { [sessionId]: { time, id } }. The legacy numeric
  // cursor above cannot express "newer by event time but imported later with
  // a larger storage id".
  const timeCursors = {}
  if (value.timeCursors && typeof value.timeCursors === 'object' && !Array.isArray(value.timeCursors)) {
    for (const [key, mark] of Object.entries(value.timeCursors)) {
      if (!mark || typeof mark !== 'object') continue
      const parsed = Date.parse(mark.time)
      if (!Number.isFinite(parsed)) continue
      const markId = Number(mark.id)
      timeCursors[key] = { time: new Date(parsed).toISOString(), id: Number.isFinite(markId) && markId >= 0 ? Math.floor(markId) : 0 }
    }
  }
  const versions = Array.isArray(value.versions)
    ? value.versions.filter(item => item && typeof item === 'object').slice(-MAX_VERSION_SNAPSHOTS).map(item => redactDeep(item))
    : []
  // Cards built from a broad/historical relevance search cover the archive
  // that existed when they were created. Only turns after this baseline may
  // refresh them; older matching turns are not a hidden update backlog.
  const baselineMs = typeof value.historyBaseline === 'string' ? Date.parse(value.historyBaseline) : NaN
  const historyBaseline = Number.isFinite(baselineMs) ? new Date(baselineMs).toISOString() : null
  return {
    id,
    title,
    aliases,
    status: asLine(redactSecrets(value.status ?? ''), 500),
    summary: asLine(redactSecrets(value.summary ?? ''), 1000),
    facts,
    changes,
    details,
    links,
    archived: value.archived === true,
    createdAt: isoFrom(value.createdAt, now),
    updatedAt: isoFrom(value.updatedAt, now),
    lastCheckedAt: isoFrom(value.lastCheckedAt, now),
    revision: Number.isFinite(Number(value.revision)) ? Math.max(1, Math.floor(Number(value.revision))) : 1,
    cursors,
    timeCursors,
    versions,
    ...(historyBaseline ? { historyBaseline } : {}),
  }
}

export function cardSnapshot(card) {
  return {
    revision: card.revision,
    at: card.updatedAt,
    title: card.title,
    aliases: [...(card.aliases ?? [])],
    status: card.status,
    summary: card.summary,
    facts: [...(card.facts ?? [])],
    changes: [...(card.changes ?? [])],
    details: (card.details ?? []).map(item => ({ title: item.title, content: item.content })),
    links: (card.links ?? []).map(item => ({ topic: item.topic, note: item.note })),
    archived: card.archived === true,
  }
}

function looksLikeCard(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
    && ('title' in value || 'facts' in value || 'status' in value || 'id' in value)
}

export class HandoffStore {
  constructor({ dir, logger } = {}) {
    this.dir = dir || path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'topic-handoff')
    if (process.env.DSH_TOPIC_HANDOFF_DIR) this.dir = process.env.DSH_TOPIC_HANDOFF_DIR
    this.logger = logger
    this.cardsFile = path.join(this.dir, 'cards.json')
    this.settingsFile = path.join(this.dir, 'settings.json')
    this.turnsFile = path.join(this.dir, 'turns.jsonl')
    this.lockFile = path.join(this.dir, 'cards.json.lock')
    this.loadWarning = null
    this.fileStamp = ''
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 })

    const loadedSettings = readJsonFile(this.settingsFile, {})
    this.settings = normalizeSettings(loadedSettings)

    const fileExists = fs.existsSync(this.cardsFile)
    const loadedCards = readJsonFile(this.cardsFile, undefined)
    let rawCards = {}
    let metaSource = {}
    let cardsNeedSave = false
    if (loadedCards === undefined) {
      if (fileExists) {
        const backup = this.backupCardsFile('corrupt')
        this.loadWarning = `卡片文件损坏，已备份到 ${backup} 并从空库启动。`
      }
    } else if (Array.isArray(loadedCards)) {
      const backup = this.backupCardsFile('invalid')
      const map = {}
      let count = 0
      loadedCards.forEach((item, index) => {
        if (!looksLikeCard(item)) return
        let key = cleanCardId(item.id)
        if (!key) key = `card-migrated-${index + 1}`
        while (Object.hasOwn(map, key)) key = `${key}-${index + 1}`
        map[key] = item
        count += 1
      })
      rawCards = map
      cardsNeedSave = true
      this.loadWarning = loadedCards.length === 0
        ? `卡片文件是空数组（不是有效的卡片库格式），已备份到 ${backup} 并从空库启动。`
        : `卡片文件是数组格式，已备份到 ${backup} 并迁移其中 ${count} 张卡。`
    } else if (loadedCards && typeof loadedCards === 'object') {
      if (loadedCards.cards && typeof loadedCards.cards === 'object' && !Array.isArray(loadedCards.cards)) {
        rawCards = loadedCards.cards
        metaSource = loadedCards.meta && typeof loadedCards.meta === 'object' && !Array.isArray(loadedCards.meta) ? loadedCards.meta : {}
      } else if (loadedCards.cards === undefined && loadedCards.version === undefined && loadedCards.meta === undefined) {
        const backup = this.backupCardsFile('invalid')
        rawCards = loadedCards
        cardsNeedSave = true
        this.loadWarning = `卡片文件是旧式纯映射格式，已备份到 ${backup} 并按卡片库读取。`
      } else {
        const backup = this.backupCardsFile('invalid')
        cardsNeedSave = true
        this.loadWarning = `卡片文件缺少有效的 cards 字段，已备份到 ${backup} 并从空库启动。`
      }
    } else {
      const backup = this.backupCardsFile('invalid')
      cardsNeedSave = true
      this.loadWarning = `卡片文件格式异常，已备份到 ${backup} 并从空库启动。`
    }

    this.cards = Object.create(null)
    let cardsRedacted = false
    const renamed = []
    for (const [id, raw] of Object.entries(rawCards)) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
      if (JSON.stringify(redactDeep(raw)) !== JSON.stringify(raw)) cardsRedacted = true
      const card = normalizeCard(raw, id)
      let finalId = card.id
      if (Object.hasOwn(this.cards, finalId)) {
        // Two different raw ids sanitized to the same id ("a b" / "a-b"):
        // keep both instead of silently dropping one.
        let n = 2
        while (Object.hasOwn(this.cards, `${card.id}-${n}`)) n += 1
        finalId = `${card.id}-${n}`
        card.id = finalId
        renamed.push(finalId)
      }
      this.cards[finalId] = card
    }
    if (renamed.length > 0 && !this.loadWarning) {
      this.loadWarning = `有 ${renamed.length} 张卡的 id 清洗后冲突，已保留并重命名：${renamed.join(', ')}`
    }
    this.meta = { ...DEFAULT_META, ...metaSource }
    this.meta.createdAt = isoFrom(this.meta.createdAt, nowIso())
    if (this.loadWarning) this.meta.loadWarning = this.loadWarning

    this.turns = []
    this.turnKeys = new Set()
    this.nextTurnId = 1
    this.turnsDirty = false
    let turnsRedacted = false
    if (fs.existsSync(this.turnsFile)) {
      const lines = fs.readFileSync(this.turnsFile, 'utf8').split(/\r?\n/)
      let badLines = 0
      for (const line of lines) {
        if (!line.trim()) continue
        const value = safeParseJson(line, undefined)
        if (!value || typeof value !== 'object' || typeof value.sessionId !== 'string') {
          badLines += 1
          continue
        }
        if (JSON.stringify(redactDeep(value)) !== JSON.stringify(value)) turnsRedacted = true
        const key = String(value.key || makeTurnKey(value))
        if (this.turnKeys.has(key)) continue
        const id = Number.isFinite(Number(value.id)) ? Math.max(1, Math.floor(Number(value.id))) : this.nextTurnId
        const turn = normalizeTurn({ ...value, id, key })
        this.turnKeys.add(key)
        this.turns.push(turn)
        if (turn.id >= this.nextTurnId) this.nextTurnId = turn.id + 1
      }
      if (badLines > 0) {
        this.loadWarning = `turns.jsonl 中有 ${badLines} 行损坏，已忽略。`
        this.meta.loadWarning = this.loadWarning
      }
    }
    this.turns.sort((a, b) => a.id - b.id)
    if (turnsRedacted && this.turns.length > 0) {
      atomicWriteFileSync(this.turnsFile, `${this.turns.map(turn => JSON.stringify(turn)).join('\n')}\n`, 0o600)
    }
    const prunedOnLoad = this.pruneTurns()
    if (prunedOnLoad) {
      atomicWriteFileSync(this.turnsFile, `${this.turns.map(turn => JSON.stringify(turn)).join('\n')}\n`, 0o600)
    }
    const cursorsMigrated = this.migrateLegacyCursors()
    if (cardsNeedSave || cardsRedacted || renamed.length > 0 || cursorsMigrated || prunedOnLoad) {
      try { this.saveCards() } catch (error) { this.logger?.warn?.('[topic-handoff] initial card save failed', error?.message ?? String(error)) }
    }
    this.fileStamp = this.currentCardsStamp()
  }

  backupCardsFile(kind = 'corrupt') {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const backup = `${this.cardsFile}.${kind}-${stamp}`
    try {
      fs.copyFileSync(this.cardsFile, backup)
    } catch {}
    return backup
  }

  normalizeTurn(turn) {
    return normalizeTurn(turn)
  }

  saveSettings() {
    atomicWriteJsonSync(this.settingsFile, this.settings)
  }

  setSettings(patch) {
    this.settings = normalizeSettings({ ...this.settings, ...patch })
    this.saveSettings()
    return this.settings
  }

  currentCardsStamp() {
    try {
      const stat = fs.statSync(this.cardsFile)
      return `${stat.mtimeMs}:${stat.size}`
    } catch {
      return ''
    }
  }

  withCardsLock(fn) {
    const deadline = Date.now() + 3000
    let fd
    for (;;) {
      try {
        fd = fs.openSync(this.lockFile, 'wx')
        try { fs.writeSync(fd, `${process.pid}\n`) } catch {}
        break
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error
        try {
          const stat = fs.statSync(this.lockFile)
          if (Date.now() - stat.mtimeMs > 15_000) {
            try { fs.unlinkSync(this.lockFile) } catch {}
            continue
          }
        } catch {}
        if (Date.now() > deadline) throw new Error('topic-handoff: cards.json 正被另一个实例写入，请稍后重试。')
        sleepSync(12 + Math.floor(Math.random() * 12))
      }
    }
    try {
      return fn()
    } finally {
      try { fs.closeSync(fd) } catch {}
      try { fs.unlinkSync(this.lockFile) } catch {}
    }
  }

  /** Read and normalize the on-disk cards. Throws on unreadable/invalid data. */
  readCardsFromDisk() {
    if (!fs.existsSync(this.cardsFile)) {
      return { cards: Object.create(null), meta: { ...DEFAULT_META }, exists: false }
    }
    const loaded = readJsonFile(this.cardsFile, undefined)
    if (loaded === undefined) throw new Error('cards.json 无法解析，拒绝覆盖（原文件已保留）')
    if (!loaded || typeof loaded !== 'object' || Array.isArray(loaded) || !loaded.cards || typeof loaded.cards !== 'object' || Array.isArray(loaded.cards)) {
      throw new Error('cards.json 格式异常，拒绝覆盖（原文件已保留）')
    }
    const cards = Object.create(null)
    for (const [id, raw] of Object.entries(loaded.cards)) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
      const card = normalizeCard(raw, id)
      let finalId = card.id
      if (Object.hasOwn(cards, finalId)) {
        let n = 2
        while (Object.hasOwn(cards, `${card.id}-${n}`)) n += 1
        finalId = `${card.id}-${n}`
        card.id = finalId
      }
      cards[finalId] = card
    }
    const meta = { ...DEFAULT_META, ...(loaded.meta && typeof loaded.meta === 'object' && !Array.isArray(loaded.meta) ? loaded.meta : {}) }
    return { cards, meta, exists: true }
  }

  /** Like readCardsFromDisk, but backs up a corrupt file and continues empty. */
  readCardsForWrite() {
    try {
      return this.readCardsFromDisk()
    } catch (error) {
      const backup = this.backupCardsFile('corrupt')
      this.loadWarning = `${error?.message ?? String(error)}；已备份到 ${backup} 并按空库处理。`
      this.meta.loadWarning = this.loadWarning
      return { cards: Object.create(null), meta: this.meta, exists: false }
    }
  }

  writeCardsState(cards, meta = this.meta) {
    atomicWriteJsonSync(this.cardsFile, {
      version: STORE_VERSION,
      cards,
      meta,
    })
    this.fileStamp = this.currentCardsStamp()
  }

  /**
   * Reload cards changed by another process (mtime/size changed). Cards from
   * stale in-memory writers can then never overwrite a newer disk state.
   */
  reloadCardsIfChanged() {
    const stamp = this.currentCardsStamp()
    if (!stamp) return false
    if (stamp === this.fileStamp) return false
    try {
      const disk = this.readCardsFromDisk()
      this.cards = disk.cards
      this.meta = { ...DEFAULT_META, ...disk.meta, ...(this.loadWarning ? { loadWarning: this.loadWarning } : {}) }
      this.fileStamp = stamp
      return true
    } catch {
      return false
    }
  }

  saveCards() {
    return this.withCardsLock(() => {
      const disk = this.readCardsForWrite()
      const merged = disk.cards
      for (const [id, card] of Object.entries(this.cards)) {
        const existing = Object.hasOwn(merged, id) ? merged[id] : undefined
        if (!existing || (card.revision ?? 1) >= (existing.revision ?? 1)) merged[id] = card
      }
      this.cards = merged
      const meta = { ...disk.meta, ...this.meta }
      this.meta = meta
      this.writeCardsState(merged, meta)
      return true
    })
  }

  getCard(id) {
    return Object.hasOwn(this.cards, id) ? this.cards[id] : undefined
  }

  putCard(card) {
    const requestedId = cleanCardId(card?.id) || newId('card')
    return this.withCardsLock(() => {
      const disk = this.readCardsForWrite()
      const existing = Object.hasOwn(disk.cards, requestedId) ? disk.cards[requestedId] : undefined
      // Never resurrect an archived card by writing a stale active copy.
      if (existing && existing.archived === true && card?.archived !== true) {
        this.cards = disk.cards
        return existing
      }
      const normalized = normalizeCard({ ...card, id: requestedId }, requestedId)
      disk.cards[normalized.id] = normalized
      this.writeCardsState(disk.cards, { ...disk.meta, ...this.meta })
      this.cards = disk.cards
      return normalized
    })
  }

  /**
   * Compare-and-swap update used by the merge path. Returns { ok, card, reason }.
   * If another instance archived/deleted/updated the card while the API call
   * was in flight, this does NOT write the stale draft.
   */
  commitCard(card, expectedRevision) {
    const id = cleanCardId(card?.id)
    if (!id) return { ok: false, reason: 'invalid', card: undefined }
    return this.withCardsLock(() => {
      const disk = this.readCardsForWrite()
      const existing = Object.hasOwn(disk.cards, id) ? disk.cards[id] : undefined
      this.cards = disk.cards
      if (!existing) return { ok: false, reason: 'deleted', card: undefined }
      if (existing.archived === true && card?.archived !== true) return { ok: false, reason: 'archived', card: existing }
      if (Number(existing.revision ?? 1) !== Number(expectedRevision)) return { ok: false, reason: 'conflict', card: existing }
      const normalized = normalizeCard({ ...card, id }, id)
      disk.cards[id] = normalized
      this.writeCardsState(disk.cards, { ...disk.meta, ...this.meta })
      this.cards = disk.cards
      return { ok: true, card: normalized }
    })
  }

  /**
   * Atomic read-modify-write for archive/edit operations. The updater gets the
   * latest on-disk card; returning null means "no change".
   */
  updateCard(id, updater) {
    return this.withCardsLock(() => {
      const disk = this.readCardsForWrite()
      const existing = Object.hasOwn(disk.cards, id) ? disk.cards[id] : undefined
      this.cards = disk.cards
      if (!existing) return { ok: false, reason: 'deleted', card: undefined }
      const next = updater(existing)
      if (!next) return { ok: false, reason: 'noop', card: existing }
      const normalized = normalizeCard({ ...next, id }, id)
      disk.cards[id] = normalized
      this.writeCardsState(disk.cards, { ...disk.meta, ...this.meta })
      this.cards = disk.cards
      return { ok: true, card: normalized }
    })
  }

  recordVersion(card) {
    if (!card) return
    const snapshot = cardSnapshot(card)
    card.versions = [...(card.versions ?? []), snapshot].slice(-MAX_VERSION_SNAPSHOTS)
  }

  deleteCard(id) {
    return this.withCardsLock(() => {
      const disk = this.readCardsForWrite()
      if (!Object.hasOwn(disk.cards, id)) {
        this.cards = disk.cards
        return false
      }
      delete disk.cards[id]
      this.writeCardsState(disk.cards, { ...disk.meta, ...this.meta })
      this.cards = disk.cards
      return true
    })
  }

  pruneTurns() {
    const max = this.settings.maxStoredTurns
    if (this.turns.length <= max) return false
    const ordered = [...this.turns].sort((a, b) => String(a.time ?? '').localeCompare(String(b.time ?? '')) || a.id - b.id)
    const drop = new Set(ordered.slice(0, this.turns.length - max).map(turn => turn.key))
    this.turns = this.turns.filter(turn => !drop.has(turn.key))
    this.turnKeys = new Set(this.turns.map(turn => turn.key))
    return true
  }

  addTurn(input) {
    const key = String(input.key || makeTurnKey(input))
    if (this.turnKeys.has(key)) return undefined
    const candidate = normalizeTurn({ ...input, id: this.nextTurnId })
    if (candidate.origin !== 'backfill') {
      const replaced = this.replaceBackfillWithLive(candidate, key)
      if (replaced) return replaced
    }
    const id = this.nextTurnId
    this.nextTurnId += 1
    const turn = normalizeTurn({ ...input, id, key })
    this.turnKeys.add(key)
    this.turns.push(turn)
    if (this.pruneTurns()) {
      this.turnsDirty = true
      this.flushTurnsFile()
    } else {
      appendJsonlSync(this.turnsFile, [turn])
    }
    return turn
  }

  addTurns(inputs) {
    const added = []
    const lines = []
    for (const input of inputs) {
      const key = String(input.key || makeTurnKey(input))
      if (this.turnKeys.has(key)) continue
      const candidate = normalizeTurn({ ...input, id: this.nextTurnId, key })
      if (candidate.origin === 'backfill' && this.hasMatchingLiveTurn(candidate)) continue
      const id = this.nextTurnId
      this.nextTurnId += 1
      const turn = normalizeTurn({ ...input, id, key })
      this.turnKeys.add(key)
      this.turns.push(turn)
      added.push(turn)
      lines.push(turn)
    }
    if (this.pruneTurns()) {
      this.turnsDirty = true
      this.flushTurnsFile()
    } else if (lines.length > 0) {
      appendJsonlSync(this.turnsFile, lines)
    }
    return added
  }

  /**
   * Import turns extracted from the complete raw session log. On the first
   * deep scan of a session (`replaceExistingBackfill: true`), older
   * surface-only backfill turns are dropped and rebuilt from the complete raw
   * log; live-captured turns are always preserved. On later rescans, turns are
   * deduplicated strictly by turn number (plus content/time for live turns
   * without a numeric turn), so genuinely repeated user messages are kept.
   * A changed archive turn (equal or shorter corrected text included) replaces
   * the old backfill row in place; only longer-text-wins was wrong.
   */
  syncRawArchive(sessionId, inputs, { replaceExistingBackfill = false } = {}) {
    const added = []
    const lines = []
    if (replaceExistingBackfill) {
      const kept = []
      for (const turn of this.turns) {
        if (turn.sessionId === sessionId && turn.origin === 'backfill') {
          this.turnKeys.delete(turn.key)
          continue
        }
        kept.push(turn)
      }
      if (kept.length !== this.turns.length) {
        this.turns = kept
        this.turnsDirty = true
      }
    }
    const existing = this.turns.filter(turn => turn.sessionId === sessionId)
    const byTurn = new Map()
    const liveTurns = []
    for (const turn of existing) {
      const number = Number(turn.turn)
      if (Number.isFinite(number)) byTurn.set(number, turn)
      if (turn.origin === 'live') liveTurns.push(turn)
    }
    for (const input of inputs) {
      const rawKeyInput = { ...input, sessionId, origin: 'backfill' }
      const key = String(input.key || makeTurnKey(rawKeyInput))
      const turnNumber = Number(rawKeyInput.turn)
      const existingTurn = Number.isFinite(turnNumber) ? byTurn.get(Math.floor(turnNumber)) : undefined
      if (existingTurn) {
        if (existingTurn.origin === 'live') continue
        // Same content/normalized value as the existing row? Then nothing to do.
        if (existingTurn.key === key || this.turnKeys.has(key)) continue
        const index = this.turns.indexOf(existingTurn)
        if (index < 0) continue
        this.turnKeys.delete(existingTurn.key)
        const updated = normalizeTurn({ ...rawKeyInput, id: existingTurn.id, key })
        this.turns[index] = updated
        this.turnKeys.add(key)
        byTurn.set(updated.turn, updated)
        this.turnsDirty = true
        continue
      }
      if (this.turnKeys.has(key)) continue
      const candidate = normalizeTurn({ ...rawKeyInput, id: this.nextTurnId, key })
      if (this.hasMatchingLiveArchiveTurn(candidate, liveTurns)) continue
      const id = this.nextTurnId
      this.nextTurnId += 1
      const turn = normalizeTurn({ ...rawKeyInput, id, key })
      this.turnKeys.add(key)
      this.turns.push(turn)
      added.push(turn)
      if (!this.turnsDirty) lines.push(turn)
      if (Number.isFinite(Number(turn.turn))) byTurn.set(Number(turn.turn), turn)
    }
    if (this.pruneTurns()) this.turnsDirty = true
    if (this.turnsDirty) this.flushTurnsFile()
    else if (lines.length > 0) appendJsonlSync(this.turnsFile, lines)
    return added
  }

  hasMatchingLiveArchiveTurn(candidate, liveTurns) {
    const candidateUser = comparableText(candidate.user)
    const candidateTurn = Number(candidate.turn)
    const candidateHasTurn = Number.isFinite(candidateTurn)
    for (const existing of liveTurns) {
      const existingTurn = Number(existing.turn)
      const existingHasTurn = Number.isFinite(existingTurn)
      // A numbered archive turn and an unnumbered live turn are distinct
      // records; matching them by text+time used to hide real archive imports.
      if (candidateHasTurn && !existingHasTurn) continue
      if (candidateHasTurn && existingHasTurn) {
        if (candidateTurn === existingTurn) return true
        continue
      }
      const existingUser = comparableText(existing.user)
      const userCompatible = existingUser === candidateUser || existingUser === '' || candidateUser === ''
      if (!userCompatible) continue
      if (!assistantCompatible(existing.assistant, candidate.assistant)) continue
      const distance = timeDistanceMs(existing.time, candidate.time)
      if (Number.isFinite(distance) && distance <= MAX_RECONCILE_DISTANCE_MS) return true
    }
    return false
  }

  flushTurnsFile() {
    if (!this.turnsDirty) return false
    atomicWriteFileSync(this.turnsFile, `${this.turns.map(turn => JSON.stringify(turn)).join('\n')}\n`, 0o600)
    this.turnsDirty = false
    return true
  }

  /**
   * After importing archived historical turns, advance the time-based cursor
   * over turns that are not newer than the card's last check. Never advance
   * past a turn that is newer than the card's lastCheckedAt, regardless of
   * storage id order.
   */
  advanceCardCursorsForArchivedTurns(importedBySession) {
    let changed = false
    for (const card of Object.values(this.cards)) {
      const checkedAt = Date.parse(card.lastCheckedAt || card.updatedAt || card.createdAt || 0)
      if (!Number.isFinite(checkedAt)) continue
      if (!card.timeCursors || typeof card.timeCursors !== 'object') card.timeCursors = {}
      for (const { sessionId, turns } of importedBySession) {
        let best = null
        let maxHandledId = 0
        for (const turn of turns) {
          const time = Date.parse(turn.time)
          if (!Number.isFinite(time) || time > checkedAt) continue
          if (turn.id > maxHandledId) maxHandledId = turn.id
          if (!best || time > best.time || (time === best.time && turn.id > best.id)) best = { time, id: turn.id }
        }
        if (!best) continue
        const current = card.timeCursors[sessionId]
        const currentTime = current ? Date.parse(current.time) : NaN
        if (!current || !Number.isFinite(currentTime) || best.time > currentTime || (best.time === currentTime && best.id > Number(current.id ?? 0))) {
          card.timeCursors[sessionId] = { time: new Date(best.time).toISOString(), id: best.id }
          changed = true
        }
        // Legacy numeric cursor kept in sync for rollback to older versions.
        if (maxHandledId > Number(card.cursors?.[sessionId] ?? 0)) {
          if (!card.cursors || typeof card.cursors !== 'object') card.cursors = {}
          card.cursors[sessionId] = maxHandledId
          changed = true
        }
      }
    }
    if (changed) this.saveCards()
    return changed
  }

  /** One-time migration from id-only cursors to (time, id) cursors. */
  migrateLegacyCursors() {
    let changed = false
    for (const card of Object.values(this.cards)) {
      if (!card.cursors || typeof card.cursors !== 'object') continue
      if (!card.timeCursors || typeof card.timeCursors !== 'object') card.timeCursors = {}
      for (const [sessionId, rawCursor] of Object.entries(card.cursors)) {
        if (Object.hasOwn(card.timeCursors, sessionId)) continue
        const cursor = Number(rawCursor)
        if (!Number.isFinite(cursor) || cursor <= 0) continue
        let best = null
        for (const turn of this.turns) {
          if (turn.sessionId !== sessionId || turn.id > cursor) continue
          const time = Date.parse(turn.time)
          if (!Number.isFinite(time)) continue
          if (!best || time > best.time || (time === best.time && turn.id > best.id)) best = { time, id: turn.id }
        }
        if (best) {
          card.timeCursors[sessionId] = { time: new Date(best.time).toISOString(), id: best.id }
          changed = true
        }
      }
    }
    return changed
  }

  /**
   * A live-captured turn may correspond to a turn already imported from a
   * live-session surface snapshot. Replace the snapshot entry in place
   * (keeping its id/file ordering) with the richer live version instead of
   * duplicating it. A numbered archive turn is never replaced by an
   * unnumbered live turn: that pattern is a genuinely new repeated message.
   */
  replaceBackfillWithLive(candidate, key) {
    const match = this.findBackfillMatch(candidate)
    if (!match) return undefined
    this.turnKeys.delete(match.turn.key)
    const merged = normalizeTurn({ ...candidate, id: match.turn.id, key, origin: 'live' })
    this.turns[match.index] = merged
    this.turnKeys.add(key)
    atomicWriteFileSync(this.turnsFile, `${this.turns.map(turn => JSON.stringify(turn)).join('\n')}\n`, 0o600)
    return merged
  }

  findBackfillMatch(candidate) {
    const user = comparableText(candidate.user)
    if (!user) return undefined
    const liveTurn = Number(candidate.turn)
    const liveHasTurn = Number.isFinite(liveTurn)
    const matches = []
    for (let index = 0; index < this.turns.length; index += 1) {
      const turn = this.turns[index]
      if (turn.sessionId !== candidate.sessionId || turn.origin !== 'backfill') continue
      if (comparableText(turn.user) !== user) continue
      const storedTurn = Number(turn.turn)
      const storedHasTurn = Number.isFinite(storedTurn)
      // Deep-archive row has a turn number, live row has none: distinct turns.
      if (storedHasTurn && !liveHasTurn) continue
      if (storedHasTurn && liveHasTurn && storedTurn !== liveTurn) continue
      if (!assistantCompatible(turn.assistant, candidate.assistant)) continue
      const distance = timeDistanceMs(turn.time, candidate.time)
      if (storedHasTurn && liveHasTurn) {
        matches.push({ index, turn, exactTurn: true, distance })
      } else if (Number.isFinite(distance) && distance <= MAX_RECONCILE_DISTANCE_MS) {
        matches.push({ index, turn, exactTurn: false, distance })
      }
    }
    if (matches.length === 0) return undefined
    matches.sort((a, b) => Number(b.exactTurn) - Number(a.exactTurn) || a.distance - b.distance || b.turn.id - a.turn.id)
    return matches[0]
  }

  /** True when a snapshot turn is already represented by a live-captured turn. */
  hasMatchingLiveTurn(snapshot) {
    const user = comparableText(snapshot.user)
    if (!user) return false
    const snapshotTurn = Number(snapshot.turn)
    const snapshotHasTurn = Number.isFinite(snapshotTurn)
    for (const live of this.turns) {
      if (live.sessionId !== snapshot.sessionId || live.origin !== 'live') continue
      if (comparableText(live.user) !== user) continue
      const liveTurn = Number(live.turn)
      const liveHasTurn = Number.isFinite(liveTurn)
      if (snapshotHasTurn && !liveHasTurn) continue
      if (snapshotHasTurn && liveHasTurn && snapshotTurn !== liveTurn) continue
      if (!assistantCompatible(snapshot.assistant, live.assistant)) continue
      if (snapshotHasTurn && liveHasTurn) return true
      const distance = timeDistanceMs(snapshot.time, live.time)
      if (Number.isFinite(distance) && distance <= MAX_RECONCILE_DISTANCE_MS) return true
    }
    return false
  }

  getTurns() {
    return this.turns
  }

  hasLiveTurns(sessionId) {
    return this.turns.some(turn => turn.sessionId === sessionId && turn.origin === 'live')
  }

  markBackfilled(sessionId) {
    if (!this.meta.backfilledSessions || typeof this.meta.backfilledSessions !== 'object') {
      this.meta.backfilledSessions = {}
    }
    this.meta.backfilledSessions[sessionId] = nowIso()
  }

  resetBackfill() {
    this.meta.backfillCompletedAt = null
    this.meta.backfillError = null
    this.meta.backfillScanned = 0
    this.meta.backfillSkippedLive = 0
    this.saveCards()
  }

  setBackfillMeta(patch) {
    this.meta = { ...this.meta, ...patch }
    this.saveCards()
  }
}

export function normalizeTurn(raw) {
  const value = raw && typeof raw === 'object' ? raw : {}
  const sessionId = String(value.sessionId ?? '')
  const tools = Array.isArray(value.tools)
    ? value.tools.slice(0, 30).map(tool => {
      if (typeof tool === 'string') return truncate(redactSecrets(tool), 500)
      if (!tool || typeof tool !== 'object') return ''
      return {
        name: truncate(String(tool.name ?? ''), 80),
        args: truncate(redactSecrets(String(tool.args ?? '').slice(0, 4000)), 800),
      }
    }).filter(Boolean)
    : []
  return {
    id: Number.isFinite(Number(value.id)) ? Math.max(1, Math.floor(Number(value.id))) : 1,
    key: String(value.key || makeTurnKey(value)),
    sessionId,
    turn: Number.isFinite(Number(value.turn)) ? Math.floor(Number(value.turn)) : undefined,
    time: isoFrom(value.time, nowIso()),
    user: truncate(redactSecrets(String(value.user ?? '').slice(0, 8000)), 4000),
    assistant: truncate(redactSecrets(String(value.assistant ?? '').slice(0, 16000)), 8000),
    tools,
    followed: Array.isArray(value.followed) ? [...new Set(value.followed.map(String))].slice(0, 20) : [],
    lookupOnly: value.lookupOnly === true,
    origin: value.origin === 'backfill' ? 'backfill' : 'live',
  }
}

export function makeTurnKey(turn) {
  const turnNumber = Number.isFinite(Number(turn.turn)) ? String(Math.floor(Number(turn.turn))) : ''
  const time = isoFrom(turn.time, '')
  const text = [
    turn.sessionId ?? '',
    turnNumber,
    time,
    turn.user ?? '',
    turn.assistant ?? '',
    ...(Array.isArray(turn.tools) ? turn.tools.map(tool => typeof tool === 'string' ? tool : `${tool?.name ?? ''}:${tool?.args ?? ''}`) : []),
  ].join('\n')
  return sha1(text)
}

const MAX_RECONCILE_DISTANCE_MS = 24 * 60 * 60 * 1000

function comparableText(value) {
  return String(value ?? '').trim()
}

function timeDistanceMs(a, b) {
  const x = Date.parse(a)
  const y = Date.parse(b)
  if (!Number.isFinite(x) || !Number.isFinite(y)) return Infinity
  return Math.abs(x - y)
}

/**
 * Snapshot assistant text may be empty/partial (a turn was still running), or
 * exactly equal to the final live text. Accept those cases, not unrelated text
 * that happens to share the same user message.
 */
function assistantCompatible(snapshot, live) {
  const s = comparableText(snapshot)
  const l = comparableText(live)
  if (s === l || s === '') return true
  if (l.startsWith(s)) return true
  const compactS = s.replace(/\s+/g, ' ')
  const compactL = l.replace(/\s+/g, ' ')
  return compactS === compactL || compactL.startsWith(compactS)
}
