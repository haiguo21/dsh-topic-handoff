import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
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

export function normalizeCard(raw, fallbackId = undefined) {
  const value = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const now = nowIso()
  const id = cleanCardId(value.id || fallbackId || newId())
  const title = truncate(redactSecrets(value.title ?? ''), 160)
  const aliases = Array.isArray(value.aliases)
    ? [...new Set(value.aliases.map(item => truncate(redactSecrets(item ?? ''), 120)).filter(Boolean))].slice(0, 12)
    : []
  const facts = Array.isArray(value.facts)
    ? [...new Set(value.facts.map(item => truncate(redactSecrets(item ?? ''), 600)).filter(Boolean))].slice(0, 16)
    : []
  const changes = Array.isArray(value.changes)
    ? [...new Set(value.changes.map(item => truncate(redactSecrets(item ?? ''), 600)).filter(Boolean))].slice(0, 8)
    : []
  const details = Array.isArray(value.details)
    ? value.details
      .filter(item => item && typeof item === 'object')
      .map(item => ({
        title: truncate(redactSecrets(item.title ?? ''), 160),
        content: truncate(redactSecrets(item.content ?? ''), 12_000),
      }))
      .filter(item => item.title || item.content)
      .slice(0, 16)
    : []
  const links = Array.isArray(value.links)
    ? value.links
      .filter(item => item && typeof item === 'object')
      .map(item => ({
        topic: truncate(redactSecrets(item.topic ?? ''), 160),
        note: truncate(redactSecrets(item.note ?? ''), 300),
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
  const versions = Array.isArray(value.versions)
    ? value.versions.filter(item => item && typeof item === 'object').slice(-MAX_VERSION_SNAPSHOTS).map(item => redactDeep(item))
    : []
  return {
    id,
    title,
    aliases,
    status: truncate(redactSecrets(value.status ?? ''), 500),
    summary: truncate(redactSecrets(value.summary ?? ''), 1000),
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
    versions,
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

export class HandoffStore {
  constructor({ dir, logger } = {}) {
    this.dir = dir || path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'topic-handoff')
    if (process.env.DSH_TOPIC_HANDOFF_DIR) this.dir = process.env.DSH_TOPIC_HANDOFF_DIR
    this.logger = logger
    this.cardsFile = path.join(this.dir, 'cards.json')
    this.settingsFile = path.join(this.dir, 'settings.json')
    this.turnsFile = path.join(this.dir, 'turns.jsonl')
    this.loadWarning = null
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 })

    const loadedSettings = readJsonFile(this.settingsFile, {})
    this.settings = { ...DEFAULT_SETTINGS, ...(loadedSettings && typeof loadedSettings === 'object' ? loadedSettings : {}) }
    this.settings.apiEndpoint = String(this.settings.apiEndpoint ?? DEFAULT_SETTINGS.apiEndpoint)
    this.settings.apiModel = String(this.settings.apiModel ?? DEFAULT_SETTINGS.apiModel)
    this.settings.apiEnabled = this.settings.apiEnabled !== false
    this.settings.apiKey = String(this.settings.apiKey ?? '')
    this.settings.maxCharsPerMerge = Math.max(2000, Math.min(120_000, Number(this.settings.maxCharsPerMerge) || DEFAULT_SETTINGS.maxCharsPerMerge))
    this.settings.maxTurnsPerMerge = Math.max(1, Math.min(200, Number(this.settings.maxTurnsPerMerge) || DEFAULT_SETTINGS.maxTurnsPerMerge))
    this.settings.autoBackfill = this.settings.autoBackfill !== false

    const loadedCards = readJsonFile(this.cardsFile, undefined)
    let cardsSource = loadedCards
    if (cardsSource === undefined && fs.existsSync(this.cardsFile)) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      const backup = `${this.cardsFile}.corrupt-${stamp}`
      try {
        fs.copyFileSync(this.cardsFile, backup)
        this.loadWarning = `卡片文件损坏，已备份到 ${backup} 并从空库启动。`
      } catch {}
      cardsSource = {}
    }
    const rawCards = cardsSource && typeof cardsSource === 'object' && cardsSource.cards && typeof cardsSource.cards === 'object'
      ? cardsSource.cards
      : {}
    this.cards = {}
    let cardsRedacted = false
    for (const [id, raw] of Object.entries(rawCards)) {
      if (JSON.stringify(redactDeep(raw)) !== JSON.stringify(raw)) cardsRedacted = true
      const card = normalizeCard(raw, id)
      this.cards[card.id] = card
    }
    this.meta = {
      ...DEFAULT_META,
      ...(cardsSource && typeof cardsSource === 'object' && cardsSource.meta && typeof cardsSource.meta === 'object' ? cardsSource.meta : {}),
    }
    this.meta.createdAt = isoFrom(this.meta.createdAt, nowIso())
    if (this.loadWarning) this.meta.loadWarning = this.loadWarning
    if (cardsRedacted) this.saveCards()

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
  }

  normalizeTurn(turn) {
    return normalizeTurn(turn)
  }

  saveSettings() {
    atomicWriteJsonSync(this.settingsFile, this.settings)
  }

  saveCards() {
    atomicWriteJsonSync(this.cardsFile, {
      version: STORE_VERSION,
      cards: this.cards,
      meta: this.meta,
    })
  }

  setSettings(patch) {
    const next = { ...this.settings, ...patch }
    next.apiEndpoint = String(next.apiEndpoint ?? DEFAULT_SETTINGS.apiEndpoint)
    next.apiModel = String(next.apiModel ?? DEFAULT_SETTINGS.apiModel)
    next.apiEnabled = next.apiEnabled !== false
    next.apiKey = String(next.apiKey ?? '')
    next.maxCharsPerMerge = Math.max(2000, Math.min(120_000, Number(next.maxCharsPerMerge) || DEFAULT_SETTINGS.maxCharsPerMerge))
    next.maxTurnsPerMerge = Math.max(1, Math.min(200, Number(next.maxTurnsPerMerge) || DEFAULT_SETTINGS.maxTurnsPerMerge))
    next.autoBackfill = next.autoBackfill !== false
    this.settings = next
    this.saveSettings()
    return this.settings
  }

  getCard(id) {
    return this.cards[id]
  }

  putCard(card) {
    const normalized = normalizeCard(card, card.id)
    this.cards[normalized.id] = normalized
    this.saveCards()
    return normalized
  }

  recordVersion(card) {
    if (!card) return
    const snapshot = cardSnapshot(card)
    card.versions = [...(card.versions ?? []), snapshot].slice(-MAX_VERSION_SNAPSHOTS)
  }

  deleteCard(id) {
    if (!Object.hasOwn(this.cards, id)) return false
    delete this.cards[id]
    this.saveCards()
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
    appendJsonlSync(this.turnsFile, [turn])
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
    if (lines.length > 0) appendJsonlSync(this.turnsFile, lines)
    return added
  }

  /**
   * Import turns extracted from the complete raw session log. On the first
   * deep scan of a session (`replaceExistingBackfill: true`), older
   * surface-only backfill turns are dropped and rebuilt from the complete raw
   * log; live-captured turns are always preserved. On later rescans, turns are
   * deduplicated strictly by turn number (plus content/time for live turns
   * without a numeric turn), so genuinely repeated user messages are kept.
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
      if (this.turnKeys.has(key)) continue
      const candidate = normalizeTurn({ ...rawKeyInput, id: this.nextTurnId, key })
      const turnNumber = Number(candidate.turn)
      if (Number.isFinite(turnNumber) && byTurn.has(turnNumber)) {
        const existingTurn = byTurn.get(turnNumber)
        if (existingTurn.origin === 'live') continue
        const richer = candidate.user.length > String(existingTurn.user ?? '').length
          || candidate.assistant.length > String(existingTurn.assistant ?? '').length
          || (candidate.tools?.length ?? 0) > (existingTurn.tools?.length ?? 0)
        if (!richer) continue
        const index = this.turns.indexOf(existingTurn)
        if (index < 0) continue
        this.turnKeys.delete(existingTurn.key)
        const updated = normalizeTurn({ ...rawKeyInput, id: existingTurn.id, key, origin: 'backfill' })
        this.turns[index] = updated
        this.turnKeys.add(key)
        byTurn.set(turnNumber, updated)
        this.turnsDirty = true
        continue
      }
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
    if (!this.turnsDirty && lines.length > 0) appendJsonlSync(this.turnsFile, lines)
    return added
  }

  hasMatchingLiveArchiveTurn(candidate, liveTurns) {
    const candidateUser = comparableText(candidate.user)
    const candidateTurn = Number(candidate.turn)
    const candidateHasTurn = Number.isFinite(candidateTurn)
    for (const existing of liveTurns) {
      const existingTurn = Number(existing.turn)
      const existingHasTurn = Number.isFinite(existingTurn)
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
   * After importing archived historical turns, cards that were already checked
   * after those turns were written must not treat the old turns as brand-new
   * pending updates. Advance their per-session cursors over turns whose time is
   * not newer than the card's last check. Turns newer than that remain pending
   * so the next lookup refreshes the card with fresh information.
   */
  advanceCardCursorsForArchivedTurns(importedBySession) {
    let changed = false
    for (const card of Object.values(this.cards)) {
      const checkedAt = Date.parse(card.lastCheckedAt || card.updatedAt || card.createdAt || 0)
      if (!Number.isFinite(checkedAt)) continue
      for (const { sessionId, turns } of importedBySession) {
        let maxId = Number(card.cursors?.[sessionId] ?? 0)
        for (const turn of turns) {
          const time = Date.parse(turn.time)
          if (Number.isFinite(time) && time <= checkedAt && turn.id > maxId) maxId = turn.id
        }
        if (maxId > Number(card.cursors?.[sessionId] ?? 0)) {
          if (!card.cursors || typeof card.cursors !== 'object') card.cursors = {}
          card.cursors[sessionId] = maxId
          changed = true
        }
      }
    }
    if (changed) this.saveCards()
    return changed
  }

  /**
   * A live-captured turn may correspond to a turn already imported from a
   * live-session snapshot. Replace the snapshot entry in place (keeping its
   * id/file ordering) with the richer live version instead of duplicating it.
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
        args: truncate(redactSecrets(tool.args ?? ''), 800),
      }
    }).filter(Boolean)
    : []
  return {
    id: Number.isFinite(Number(value.id)) ? Math.max(1, Math.floor(Number(value.id))) : 1,
    key: String(value.key || makeTurnKey(value)),
    sessionId,
    turn: Number.isFinite(Number(value.turn)) ? Math.floor(Number(value.turn)) : undefined,
    time: isoFrom(value.time, nowIso()),
    user: truncate(redactSecrets(value.user ?? ''), 4000),
    assistant: truncate(redactSecrets(value.assistant ?? ''), 8000),
    tools,
    followed: Array.isArray(value.followed) ? [...new Set(value.followed.map(String))].slice(0, 20) : [],
    lookupOnly: value.lookupOnly === true,
    origin: value.origin === 'backfill' ? 'backfill' : 'live',
  }
}

export function makeTurnKey(turn) {
  const turnNumber = Number.isFinite(Number(turn.turn)) ? String(Math.floor(Number(turn.turn))) : ''
  const text = [
    turn.sessionId ?? '',
    turnNumber,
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
