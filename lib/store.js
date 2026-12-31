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
  backfillError: null,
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
