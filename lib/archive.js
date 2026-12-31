import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { StringDecoder } from 'node:string_decoder'
import { isoFrom, redactSecrets, summarizeToolArgs, truncate } from './util.js'

const RAW_SESSION_FILE = 'session.v4.jsonl.zstd'
const USER_LIMIT = 4000
const ASSISTANT_LIMIT = 8000
const MAX_TOOLS_PER_TURN = 30
/** Reject a single raw log line larger than this many characters. */
export const MAX_ARCHIVE_LINE_CHARS = 4_000_000
/** Hard cap on the decompressed stream size for one session log. */
export const MAX_ARCHIVE_DECOMPRESSED_BYTES = 2 * 1024 * 1024 * 1024

/**
 * Find every raw v4 session log under a DSH sessions directory. The raw log is
 * the complete DSH transcript; unlike `sessionQuery.readSurface` it still
 * contains turns that were compacted away from the model-visible surface.
 */
export function listArchiveSessions(sessionsDir) {
  if (!sessionsDir || !fs.existsSync(sessionsDir)) return []
  const found = new Map()
  let workspaces = []
  try {
    workspaces = fs.readdirSync(sessionsDir, { withFileTypes: true })
  } catch {
    return []
  }
  for (const workspace of workspaces) {
    if (!workspace.isDirectory()) continue
    const workspaceDir = path.join(sessionsDir, workspace.name)
    let sessionDirs = []
    try {
      sessionDirs = fs.readdirSync(workspaceDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of sessionDirs) {
      if (!entry.isDirectory()) continue
      const sessionId = entry.name
      const file = path.join(workspaceDir, sessionId, RAW_SESSION_FILE)
      let stat
      try {
        stat = fs.statSync(file)
      } catch {
        continue
      }
      if (!stat.isFile() || stat.size === 0) continue
      const previous = found.get(sessionId)
      if (!previous || stat.mtimeMs > previous.mtimeMs) {
        found.set(sessionId, { sessionId, path: file, size: stat.size, mtimeMs: stat.mtimeMs })
      }
    }
  }
  return [...found.values()]
}

function extractText(content, limit) {
  let text = ''
  if (typeof content === 'string') {
    text = content
  } else if (Array.isArray(content)) {
    text = content
      .filter(block => block && block.type === 'text' && typeof block.text === 'string')
      .map(block => block.text)
      .join('\n')
  }
  if (!text) return ''
  // Bound the text before redacting: the redactor is linear now, but a huge
  // message should still not be processed beyond what can be stored.
  return redactSecrets(text.slice(0, limit).trim())
}

/**
 * Stream lines out of a zstd log with bounded memory. A tiny compressed file
 * may expand to a huge single line (zstd bomb); this aborts as soon as the
 * line buffer or total decompressed bytes exceed the limits instead of letting
 * readline accumulate unbounded text.
 */
async function* decompressedLines(file, stats) {
  if (typeof zlib.createZstdDecompress !== 'function') {
    if (typeof zlib.zstdDecompressSync !== 'function') {
      throw new Error('当前 DSH 运行环境不支持 zstd 解压，无法扫描原始会话日志。')
    }
    const text = zlib.zstdDecompressSync(fs.readFileSync(file), { maxOutputLength: MAX_ARCHIVE_DECOMPRESSED_BYTES }).toString('utf8')
    for (const line of text.split(/\r?\n/)) {
      if (line.length > MAX_ARCHIVE_LINE_CHARS) {
        stats.skippedLines += 1
        continue
      }
      yield line
    }
    return
  }
  const compressed = fs.createReadStream(file)
  const decompressed = zlib.createZstdDecompress()
  compressed.on('error', error => decompressed.destroy(error))
  decompressed.on('error', () => compressed.destroy())
  compressed.pipe(decompressed)
  const decoder = new StringDecoder('utf8')
  let carry = ''
  let skipping = false
  let total = 0
  try {
    for await (const chunk of decompressed) {
      total += chunk.length
      if (total > MAX_ARCHIVE_DECOMPRESSED_BYTES) {
        throw new Error(`原始会话日志解压后超过 ${Math.round(MAX_ARCHIVE_DECOMPRESSED_BYTES / 1048576)}MB 上限，已中止`)
      }
      let text = decoder.write(chunk)
      if (skipping) {
        // Discard the rest of an oversized line without buffering it.
        const newline = text.indexOf('\n')
        if (newline < 0) continue
        skipping = false
        text = text.slice(newline + 1)
      }
      let buffer = carry + text
      let index
      while ((index = buffer.indexOf('\n')) >= 0) {
        let line = buffer.slice(0, index)
        buffer = buffer.slice(index + 1)
        if (line.endsWith('\r')) line = line.slice(0, -1)
        if (line.length > MAX_ARCHIVE_LINE_CHARS) {
          stats.skippedLines += 1
          continue
        }
        yield line
      }
      if (buffer.length > MAX_ARCHIVE_LINE_CHARS) {
        // A single huge tool-result/event line: skip it, keep scanning the rest.
        stats.skippedLines += 1
        skipping = true
        buffer = ''
      }
      carry = buffer
    }
    const tail = carry + decoder.end()
    if (!skipping && tail) {
      if (tail.length > MAX_ARCHIVE_LINE_CHARS) stats.skippedLines += 1
      else yield tail
    }
  } finally {
    compressed.destroy()
    decompressed.destroy()
  }
}

function newBuffer(turn, time) {
  return { turn: Number.isFinite(Number(turn)) ? Math.floor(Number(turn)) : undefined, time, user: '', assistant: '', tools: [] }
}

function appendLimited(current, key, text, limit) {
  if (!text) return
  if (current[key]) {
    if (current[key].length >= limit + 500) return
    current[key] = `${current[key]}\n\n${text}`.slice(0, limit + 500)
  } else {
    current[key] = text.slice(0, limit + 500)
  }
}

/**
 * Stream-parse one raw DSH session log into compact turn summaries:
 * user text, assistant text (no reasoning/tool-result payloads), tool names and
 * short redacted argument summaries, with time and turn number preserved.
 */
export async function readArchiveSession(file, fallbackSessionId = '') {
  const stats = { skippedLines: 0 }
  const lines = decompressedLines(file, stats)
  const turns = []
  let current = null
  let headerId = fallbackSessionId

  const flush = (time) => {
    if (!current) return
    if (current.user || current.assistant || current.tools.length > 0) {
      turns.push({
        turn: current.turn,
        time: isoFrom(time, current.time),
        user: truncate(redactSecrets(current.user), USER_LIMIT),
        assistant: truncate(redactSecrets(current.assistant), ASSISTANT_LIMIT),
        tools: current.tools.slice(0, MAX_TOOLS_PER_TURN),
        origin: 'backfill',
      })
    }
    current = null
  }

  for await (const rawLine of lines) {
    const line = String(rawLine ?? '').trim()
    if (!line) continue
    let event
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    if (!event || typeof event !== 'object') continue
    const type = event.type
    const data = event.data || {}
    if (type === 'session') {
      if (typeof event.id === 'string' && event.id) headerId = event.id
      continue
    }
    if (type === 'turn/start') {
      if (current && (current.user || current.assistant || current.tools.length > 0)) flush(current.time)
      current = newBuffer(data.turn, isoFrom(event.time))
      continue
    }
    if (type === 'user/message') {
      const source = data.source
      if (source?.kind && source.kind !== 'user') continue
      const text = extractText(data.content, USER_LIMIT + 500)
      if (!text) continue
      if (!current) current = newBuffer(undefined, isoFrom(event.time))
      appendLimited(current, 'user', text, USER_LIMIT)
      current.time = isoFrom(event.time, current.time)
      continue
    }
    if (type === 'assistant/message') {
      const text = extractText(data.message?.content, ASSISTANT_LIMIT + 500)
      if (!text) continue
      if (!current) current = newBuffer(data.turn, isoFrom(event.time))
      appendLimited(current, 'assistant', text, ASSISTANT_LIMIT)
      current.time = isoFrom(event.time, current.time)
      continue
    }
    if (type === 'tool/call') {
      const name = String(data.name ?? '')
      if (!name || name === 'topic_handoff' || name === 'handoff') continue
      if (!current) current = newBuffer(undefined, isoFrom(event.time))
      if (current.tools.length < MAX_TOOLS_PER_TURN) {
        current.tools.push({
          name: truncate(name, 80),
          args: summarizeToolArgs(name, data.arguments),
        })
      }
      current.time = isoFrom(event.time, current.time)
      continue
    }
    if (type === 'turn/end') {
      // Use the last user/assistant/tool message time. turn/end can be much
      // later (a long-running turn); using it would make an already-checked
      // turn look newer than the card's lastCheckedAt.
      flush(current?.time)
    }
  }
  flush(current?.time)
  if (stats.skippedLines > 0 && turns.length === 0) {
    throw new Error(`原始会话日志有 ${stats.skippedLines} 行单行超过 ${MAX_ARCHIVE_LINE_CHARS} 字符上限，未提取到任何轮次`)
  }
  return { sessionId: headerId, turns, skippedLines: stats.skippedLines }
}
