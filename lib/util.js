import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export function nowIso() {
  return new Date().toISOString()
}

export function isoFrom(value, fallback = nowIso()) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value < 1e12 ? value * 1000 : value
    const date = new Date(ms)
    if (!Number.isNaN(date.getTime())) return date.toISOString()
  }
  if (typeof value === 'string') {
    const date = new Date(value)
    if (!Number.isNaN(date.getTime())) return date.toISOString()
  }
  return fallback
}

export function sha1(text) {
  return createHash('sha1').update(String(text)).digest('hex')
}

export function newId(prefix = 'card') {
  return `${prefix}-${randomUUID().slice(0, 12)}`
}

export function truncate(text, max) {
  const value = typeof text === 'string' ? text : text == null ? '' : String(text)
  const limit = Number.isFinite(max) ? Math.max(0, max) : 0
  if (value.length <= limit) return value
  return `${value.slice(0, Math.max(0, limit - 1))}…`
}

export function compactWhitespace(text) {
  return String(text ?? '').replace(/\r\n/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

/**
 * Mask common credential forms before a turn is persisted or sent to a merge
 * API. This is deliberately conservative: it is a safety net, not a promise
 * that arbitrary prose can be classified as secret or non-secret.
 */
const SECRET_NAME_PATTERN = /(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|password|passwd|pwd)/i
const NAME_RUN_CHAR = /[A-Za-z0-9_-]/
const VALUE_STOP_CHAR = /[\s"'`,;]/

/**
 * Linear-time replacement for the old NAME=value regex. That regex had a
 * greedy `[A-Za-z0-9_-]*` prefix followed by keyword alternatives and another
 * greedy run, which backtracked quadratically on long token-like strings
 * (100KB of "tokenToken..." took ~1s, 200KB ~4s). Scanning maximal name runs
 * once keeps the exact same redaction rules in O(n).
 */
function redactNameValueSecrets(text) {
  const n = text.length
  let out = ''
  let i = 0
  while (i < n) {
    const ch = text[i]
    if (!NAME_RUN_CHAR.test(ch)) {
      out += ch
      i += 1
      continue
    }
    let j = i
    while (j < n && NAME_RUN_CHAR.test(text[j])) j += 1
    const name = text.slice(i, j)
    if (SECRET_NAME_PATTERN.test(name)) {
      let k = j
      while (k < n && /\s/.test(text[k])) k += 1
      if (k < n && (text[k] === ':' || text[k] === '=')) {
        let v = k + 1
        while (v < n && /\s/.test(text[v])) v += 1
        const quote = text[v] === '"' || text[v] === "'" ? text[v] : ''
        const valueStart = quote ? v + 1 : v
        let end = valueStart
        while (end < n && !VALUE_STOP_CHAR.test(text[end])) end += 1
        if (end > valueStart) {
          if (quote && text[end] === quote) {
            out += text.slice(i, valueStart) + '[REDACTED]' + quote
            i = end + 1
            continue
          }
          if (!quote) {
            out += text.slice(i, valueStart) + '[REDACTED]'
            i = end
            continue
          }
        }
      }
    }
    out += name
    i = j
  }
  return out
}

export function redactSecrets(value) {
  let text = String(value ?? '')
  if (!text) return text

  text = text.replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/gi, '[REDACTED PRIVATE KEY]')
  text = text.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]')
  text = text.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
  text = text.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/g, '[REDACTED]')
  text = text.replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[REDACTED]')
  text = text.replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED]')
  text = text.replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]')
  text = text.replace(/(https?:\/\/)[^/\s:@]+:[^@\s/]+@/gi, '$1[REDACTED]@')

  // JSON-style sensitive fields.
  text = text.replace(/("(?:apiKey|api_key|accessToken|refreshToken|token|secret|password|passwd)"\s*:\s*")([^"]+)(")/gi, '$1[REDACTED]$3')

  // NAME=value, NAME: value and quoted variants. This covers environment
  // assignments such as OPENAI_API_KEY=... and command arguments.
  text = redactNameValueSecrets(text)

  // Chinese labels need an explicit separator so that "密钥管理" is not
  // mistaken for a credential value.
  text = text.replace(
    /((?:密码|密钥|口令|令牌)\s*(?:[:：=]|是|为)\s*)(["']?)([^\s"'，。；,;]+)\2/g,
    (match, prefix, quote) => `${prefix}${quote}[REDACTED]${quote}`,
  )

  // Common CLI flags.
  text = text.replace(
    /(--(?:token|password|passwd|secret|api-key|apikey|auth-token)\s+)(["']?)([^\s"'`]+)\2/gi,
    (match, prefix, quote) => `${prefix}${quote}[REDACTED]${quote}`,
  )

  // Long uppercase/token-like identifiers containing a credential word and a
  // digit, such as FAKE_TOOL_SECRET_7b4a8e or GITHUB_TOKEN_2026.
  text = text.replace(
    /\b(?=[A-Za-z0-9_]{12,}\b)(?=[A-Za-z0-9_]*\d)[A-Za-z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|APIKEY)[A-Za-z0-9_]*\b/g,
    '[REDACTED]',
  )

  return text
}

export function redactDeep(value) {
  if (typeof value === 'string') return redactSecrets(value)
  if (Array.isArray(value)) return value.map(item => redactDeep(item))
  if (value && typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) out[key] = redactDeep(item)
    return out
  }
  return value
}

export function asString(value, max = 100_000) {
  return truncate(compactWhitespace(value), max)
}

/**
 * Single-line variant for structured card fields (title/status/summary/facts/
 * changes/aliases/link names). Newlines there could otherwise forge an extra
 * "Note:" line in the formatted tool output.
 */
export function asLine(value, max = 100_000) {
  const text = typeof value === 'string' ? value : value == null ? '' : String(value)
  return truncate(text.replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim(), max)
}

export function asStringArray(value, { maxItems = 50, maxLength = 1000 } = {}) {
  if (!Array.isArray(value)) return []
  const items = []
  const seen = new Set()
  for (const raw of value) {
    const item = asLine(redactSecrets(raw), maxLength)
    if (item === '' || seen.has(item)) continue
    seen.add(item)
    items.push(item)
    if (items.length >= maxItems) break
  }
  return items
}

export function asObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined
}

export function summarizeToolArgs(name, raw) {
  const tool = String(name ?? '')
  const lower = tool.toLowerCase()
  const parsed = safeParseJson(String(raw ?? ''), undefined)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return truncate(redactSecrets(raw ?? ''), 500)
  }
  const object = parsed
  const pick = (...keys) => {
    for (const key of keys) {
      if (object[key] !== undefined && object[key] !== null && object[key] !== '') {
        return typeof object[key] === 'string' ? object[key] : JSON.stringify(object[key])
      }
    }
    return ''
  }
  if (lower.includes('patch')) {
    const path = pick('path', 'file_path', 'target')
    return path ? JSON.stringify({ path: redactSecrets(path) }) : '[patch]'
  }
  if (lower.includes('bash') || lower.includes('shell') || lower.includes('terminal') || lower.includes('powershell')) {
    return truncate(redactSecrets(JSON.stringify({ command: pick('command', 'cmd', 'script') })), 500)
  }
  if (lower.includes('run_code')) {
    return '[code]'
  }
  const selected = {}
  for (const key of ['path', 'file_path', 'command', 'query', 'url', 'pattern', 'description', 'name', 'id']) {
    const value = object[key]
    if (value !== undefined && value !== null && value !== '') {
      selected[key] = typeof value === 'string' ? redactSecrets(value) : redactSecrets(JSON.stringify(value))
    }
  }
  if (Object.keys(selected).length > 0) return truncate(redactSecrets(JSON.stringify(selected)), 500)
  return truncate(redactSecrets(JSON.stringify(object)), 500)
}

export function safeParseJson(text, fallback) {
  try {
    return JSON.parse(text)
  } catch {
    return fallback
  }
}

export function readJsonFile(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

export function atomicWriteFileSync(file, content, mode = 0o600) {
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf8', mode })
    try {
      fs.renameSync(tmp, file)
    } catch {
      // Windows can refuse a replace rename while another process holds the
      // target. A direct write is less atomic, but preserves the data path.
      fs.writeFileSync(file, content, { encoding: 'utf8', mode })
      try { fs.unlinkSync(tmp) } catch {}
    }
  } catch (error) {
    try { fs.unlinkSync(tmp) } catch {}
    throw error
  }
}

export function atomicWriteJsonSync(file, value, mode = 0o600) {
  atomicWriteFileSync(file, `${JSON.stringify(value, null, 2)}\n`, mode)
}

export function appendJsonlSync(file, records) {
  const rows = records.map(record => JSON.stringify(record)).join('\n')
  if (rows === '') return
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.appendFileSync(file, `${rows}\n`, { encoding: 'utf8', mode: 0o600 })
}

export function stripCodeFence(text) {
  let value = String(text ?? '').trim()
  if (value.startsWith('```')) {
    value = value.replace(/^```[a-zA-Z0-9_-]*\s*/, '').replace(/\s*```\s*$/, '').trim()
  }
  return value
}

/**
 * Return the first balanced `{...}` block that actually parses as a JSON
 * object. Prose before the answer may itself contain braces (for example
 * "说明 {示例} 然后 {...}"), so a failed candidate must not stop the search.
 */
export function firstJsonObject(text) {
  const value = stripCodeFence(text)
  let start = -1
  while ((start = value.indexOf('{', start + 1)) >= 0) {
    let depth = 0
    let inString = false
    let escaped = false
    for (let i = start; i < value.length; i += 1) {
      const ch = value[i]
      if (inString) {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === '"') inString = false
        continue
      }
      if (ch === '"') {
        inString = true
        continue
      }
      if (ch === '{') depth += 1
      else if (ch === '}') {
        depth -= 1
        if (depth === 0) {
          const candidate = value.slice(start, i + 1)
          try {
            const parsed = JSON.parse(candidate)
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
          } catch {}
          break
        }
      }
    }
  }
  return undefined
}

export function eventTime(value) {
  if (value && typeof value === 'object' && 'time' in value) return isoFrom(value.time)
  return nowIso()
}
