import { asLine, asString, asStringArray, firstJsonObject, nowIso, redactSecrets, truncate } from './util.js'

export class HandoffApiError extends Error {
  constructor(message, code = 'API_ERROR') {
    super(message)
    this.name = 'HandoffApiError'
    this.code = code
  }
}

/**
 * Keep the parts of a long record that mention the retrieval terms instead of
 * blindly sending its first few thousand characters (which are often just a
 * preamble). Windows around the densest term hits are chosen first, kept in
 * document order, and their total size never exceeds `limit`.
 */
export function focusExcerpt(text, terms, limit) {
  const source = String(text ?? '')
  const max = Math.max(80, Number(limit) || 1500)
  if (source.length <= max) return source
  const lower = source.toLowerCase()
  const needles = [...new Set((terms ?? [])
    .map(term => String(term ?? '').toLowerCase().trim())
    .filter(term => term.length >= 2))]
  const hits = []
  for (const needle of needles) {
    let at = 0
    let seen = 0
    while (seen < 60) {
      const index = lower.indexOf(needle, at)
      if (index < 0) break
      hits.push({ index, needle })
      at = index + Math.max(1, needle.length)
      seen += 1
    }
  }
  if (hits.length === 0) return truncate(source, max)

  const windowSize = Math.min(900, Math.max(240, Math.floor(max * 0.65)))
  const windows = []
  for (const hit of hits) {
    let start = Math.max(0, hit.index - Math.floor(windowSize * 0.3))
    let end = Math.min(source.length, start + windowSize)
    start = Math.max(0, end - windowSize)
    const slice = lower.slice(start, end)
    const distinct = needles.filter(needle => slice.includes(needle)).length
    const occurrences = needles.reduce((sum, needle) => sum + slice.split(needle).length - 1, 0)
    windows.push({ start, end, score: distinct * 10 + Math.min(occurrences, 20) })
  }
  windows.sort((a, b) => b.score - a.score || a.start - b.start)
  const selected = []
  let used = 0
  for (const window of windows) {
    if (selected.some(chosen => window.start < chosen.end + 40 && chosen.start < window.end + 40)) continue
    const cost = window.end - window.start
    if (selected.length > 0 && used + cost > max - 8 * selected.length) continue
    if (selected.length === 0 && cost > max) continue
    selected.push(window)
    used += cost
  }
  if (selected.length === 0) return truncate(source, max)
  selected.sort((a, b) => a.start - b.start)
  const parts = []
  let remaining = max
  for (const window of selected) {
    const prefix = window.start > 0 ? '…' : ''
    const suffix = window.end < source.length ? '…' : ''
    const bodyBudget = remaining - prefix.length - suffix.length
    if (bodyBudget <= 0) break
    const body = source.slice(window.start, window.end).slice(0, bodyBudget)
    parts.push(`${prefix}${body}${suffix}`)
    remaining -= prefix.length + body.length + suffix.length
  }
  const joined = parts.join('\n')
  return joined.length <= max ? joined : joined.slice(0, max)
}

export function serializeTurn(turn, options = {}) {
  const includeTools = options.includeTools !== false
  const userLimit = Math.max(80, Number(options.userMax) || 2400)
  const assistantLimit = Math.max(120, Number(options.assistantMax) || 5000)
  const terms = Array.isArray(options.excerptTerms) ? options.excerptTerms : []
  const redactAndTrim = (value, limit) => {
    const redacted = redactSecrets(value ?? '')
    return terms.length > 0 ? focusExcerpt(redacted, terms, limit) : truncate(redacted, limit)
  }
  const record = {
    time: turn.time,
    session: String(turn.sessionId ?? '').slice(0, 60),
    ...(turn.followed && turn.followed.length > 0 ? { followedTopics: turn.followed } : {}),
    user: redactAndTrim(turn.user, userLimit),
    assistant: redactAndTrim(turn.assistant, assistantLimit),
  }
  if (includeTools) {
    record.tools = Array.isArray(turn.tools)
      ? turn.tools.slice(0, 20).map(tool => typeof tool === 'string'
        ? truncate(redactSecrets(tool), 500)
        : { name: truncate(tool?.name ?? '', 80), args: truncate(redactSecrets(tool?.args ?? ''), 700) })
      : []
  }
  return record
}

export function buildMergeMessages({ card, turns, query, now = nowIso(), options }) {
  const system = [
    'You maintain a compact, current "topic handoff card" for DeepSeek Harness.',
    'A future session will read this card only when its own model asks for this topic. The card must let that session understand the current state without reading old transcripts.',
    '',
    'You receive:',
    '1. the current card (or null for a new topic);',
    '2. new session records since the card was last updated;',
    '3. the search query that caused this retrieval.',
    '4. Note that candidate records were only pre-filtered lexically; you decide whether each record is actually about this topic and contains durable new information.',
    '',
    'Rewrite the card; never append a chronology to it.',
    'Rules:',
    '- Use only facts supported by the current card and the supplied records. Do not invent.',
    '- Put the latest current state in status, and a one-sentence identity/context in summary.',
    '- facts holds only information that is still current and useful for acting on the topic.',
    '- changes holds at most four short recent state changes, newest last, including the reason when known.',
    '- Move detailed procedures, old setup instructions, logs, and historical context into details. Detail content is NOT shown to future sessions by default; its title is listed so the model can ask for it.',
    '- When present, details replaces the whole list: include every detail you want to keep, copying unchanged ones verbatim. OMIT the details field whenever the list is unchanged.',
    '- Keep each detail concise (at most a few sentences).',
    '- If something is obsolete, contradicted, or superseded, remove it from status/facts/changes and keep only the still-useful historical part in details. Never leave a stale fact in the current fields.',
    '- Deduplicate. If a record merely restates the card, or adds no current fact, ignore it.',
    '- Questions, requests to show an old detail, acknowledgements, and lookup responses are not new facts. Do not change the card because of them.',
    '- The new records may be noisy. Records that only mention the topic in passing, use it as a test query, or are mostly about testing, verifying, debugging, or configuring the handoff tool/plugin itself are NOT state changes for this topic. Ignore them, and do not record that the topic was used as a test example.',
    '- Only a new action, observation, or explicit decision/state may change the card. Never infer a state change from someone asking about an old detail.',
    '- If the current card says the topic is disabled, obsolete, or broken, do not restore an active state unless a record explicitly says it was repaired, restored, or replaced.',
    '- If the query asks about one specific facet or component (for example a replacement device or its configuration), keep the whole card current and preserve existing facts/details about that facet; do not discard them just because the new records did not change them.',
    '- Do not store API keys, passwords, tokens, or other secrets. Refer to a credential abstractly.',
    '- Keep the title and existing aliases stable. Add a new alias only when the records use a genuinely different name for the same topic.',
    '- links names other topics that are relevant to this one. The plugin stores only the topic name and a short note; it does not copy their content. Do not add a link merely because another topic or the handoff tool was mentioned while debugging or testing; link only when the other topic is genuinely needed to understand this one.',
    '- Return changed=true ONLY if at least one current field should actually change. If there is no durable new information, or the new records are only noise/meta-discussion, return changed=false with reason and DO NOT include title, aliases, status, summary, facts, changes, details, or links.',
    '- When changed=true, return the COMPLETE rewritten card for title, aliases, status, summary, facts, changes and links: include every fact, change, link and alias you want to keep, copying unchanged items. For details: OMIT the details field whenever the list is unchanged; never echo unchanged detail contents. Only include details when you actually add, edit or remove a detail, and then include the complete list you want to keep. Never send an empty facts/changes/details/links array just because the new records added nothing; preserve the existing items. Empty arrays are only allowed when that list genuinely should be empty after rewriting.',
    '- Large card details are expensive to echo. Changing status, summary, facts or changes MUST NOT cause you to include the details field when the details list itself did not change.',
    '- Prefer changed=false over inventing or padding low-value facts.',
    '- Follow the language of the current card or the records (usually Chinese).',
    '- Limits: facts <= 8, changes <= 4, details <= 10, links <= 6, aliases <= 8.',
    '',
    ...(options?.plan?.broad || options?.plan?.history
      ? [
          'BROAD / HISTORICAL QUERY MODE:',
          '- The query is an overview or history question (for example "what features did X ever have", "X 曾经做过什么", "X 历史清单"), not a single scalar status.',
          '- Build the new card as a compact catalogue of the subject: status is a one-sentence scope; summary says what the catalogue covers; facts are grouped categories with an explicit status tag (现存 / 已停用 / 历史) and one-line details; details may hold fuller per-category lists.',
          '- Include retired, disabled and replaced features under an explicit historical/disabled label. Never present them as active, and do not omit them merely because they are no longer current.',
          '- Keep the always-visible fields compact: group related small features into one fact instead of spending one fact per small item.',
          '- The supplied records are relevance-ranked excerpts, not a guaranteed complete chronology. Use only supported facts; if they cover only part of the history, say so in summary instead of inventing a complete list.',
          '',
        ]
      : []),
    'Return ONLY one JSON object with this shape:',
    '{"changed":boolean,"title":string,"aliases":string[],"status":string,"summary":string,"facts":string[],"changes":string[],"details":[{"title":string,"content":string}],"links":[{"topic":string,"note":string}],"reason":string}',
  ].join('\n')

  const currentCard = card
    ? {
      title: card.title,
      aliases: card.aliases ?? [],
      status: card.status ?? '',
      summary: card.summary ?? '',
      facts: card.facts ?? [],
      changes: card.changes ?? [],
      details: card.details ?? [],
      links: card.links ?? [],
    }
    : null

  const payload = {
    now,
    query: query ?? '',
    currentCard,
    newRecords: turns.map(turn => serializeTurn(turn, options?.serialize)),
  }
  return [
    { role: 'system', content: system },
    { role: 'user', content: JSON.stringify(payload) },
  ]
}

function responseText(body) {
  const choice = body?.choices?.[0]
  let content = choice?.message?.content ?? choice?.text ?? body?.output_text
  if (Array.isArray(content)) {
    content = content.map(part => typeof part === 'string' ? part : part?.text ?? '').join('')
  }
  if (typeof content !== 'string') {
    throw new HandoffApiError('API 返回中没有可读的文本内容。', 'API_INVALID_RESPONSE')
  }
  return content
}

export async function callMergeApi({ card, turns, query, settings, apiKey, signal, options }) {
  if (settings.apiEnabled === false) {
    throw new HandoffApiError('主题交接 API 已被关闭。', 'API_DISABLED')
  }
  if (!apiKey) {
    throw new HandoffApiError('尚未配置主题交接 API 密钥。', 'API_NOT_CONFIGURED')
  }
  if (!settings.apiEndpoint || !settings.apiModel) {
    throw new HandoffApiError('尚未配置主题交接 API 地址或模型。', 'API_NOT_CONFIGURED')
  }
  const messages = buildMergeMessages({ card, turns, query, options })
  // Internal timeout: never rely only on the host's signal. If the API hangs,
  // the card lock must be released so queued queries/archive operations can
  // proceed instead of waiting forever.
  const timeoutMs = Math.max(100, Math.min(600_000, Number(settings.mergeTimeoutMs) || 90_000))

  const requestOnce = async () => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('merge timeout')), timeoutMs)
    const onAbort = () => controller.abort(signal?.reason)
    if (signal) {
      if (signal.aborted) controller.abort(signal.reason)
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    try {
      let response
      try {
        response = await fetch(settings.apiEndpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model: settings.apiModel,
            messages,
            temperature: 0,
            max_tokens: 8192,
          }),
          signal: controller.signal,
        })
      } catch (error) {
        if (signal?.aborted) throw error
        if (controller.signal.aborted) {
          throw new HandoffApiError(`交接 API 请求超时（${Math.round(timeoutMs / 1000)} 秒）。`, 'API_TIMEOUT')
        }
        if (error?.name === 'AbortError') throw error
        throw new HandoffApiError(`调用交接 API 失败：${error?.message ?? String(error)}`, 'API_NETWORK')
      }
      if (!response.ok) {
        let detail = ''
        try {
          detail = await response.text()
        } catch {}
        throw new HandoffApiError(
          `交接 API 返回 HTTP ${response.status}${detail ? `：${truncate(redactSecrets(detail.replace(/\s+/g, ' ')), 400)}` : ''}`,
          'API_HTTP',
        )
      }
      let body
      try {
        body = await response.json()
      } catch {
        throw new HandoffApiError('交接 API 返回了非法 JSON。', 'API_INVALID_RESPONSE')
      }
      const raw = firstJsonObject(responseText(body))
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new HandoffApiError('交接 API 没有返回约定的 JSON 对象。', 'API_INVALID_RESPONSE')
      }
      return raw
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', onAbort)
    }
  }

  // One automatic retry when the model returned unparseable/truncated JSON.
  // A persistent failure still surfaces after the second attempt.
  let lastError
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      return await requestOnce()
    } catch (error) {
      lastError = error
      const retryable = error instanceof HandoffApiError && error.code === 'API_INVALID_RESPONSE'
      if (!retryable || attempt === 2 || signal?.aborted) break
    }
  }
  throw lastError
}

function safeDetails(value) {
  if (!Array.isArray(value)) return undefined
  const items = []
  const seen = new Set()
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') continue
    const title = asLine(redactSecrets(raw.title), 160)
    const content = asString(redactSecrets(raw.content), 12_000)
    if (!title && !content) continue
    const key = `${title}\n${content}`
    if (seen.has(key)) continue
    seen.add(key)
    items.push({ title, content })
    if (items.length >= 10) break
  }
  return items
}

function safeLinks(value) {
  if (!Array.isArray(value)) return undefined
  const items = []
  const seen = new Set()
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') continue
    const topic = asLine(redactSecrets(raw.topic), 160)
    const note = asLine(redactSecrets(raw.note), 300)
    if (!topic) continue
    const key = `${topic}\n${note}`
    if (seen.has(key)) continue
    seen.add(key)
    items.push({ topic, note })
    if (items.length >= 6) break
  }
  return items
}

/**
 * Normalize an API answer against the existing card. Only an explicit
 * `changed:true` may edit the card; `changed:false` or a missing flag always
 * keeps the existing card untouched. When `changed:true`, missing fields keep
 * the current value. A destructive payload that empties every structured list
 * of an existing card is rejected as a hallucinated rewrite.
 */
export function sanitizeMergeResult(raw, existing, query) {
  if (!raw || typeof raw !== 'object') {
    throw new HandoffApiError('交接 API 返回格式不正确。', 'API_INVALID_RESPONSE')
  }
  const base = existing ?? null
  const next = {}
  const reason = typeof raw.reason === 'string' ? truncate(raw.reason.trim(), 400) : ''
  const baseFields = base
    ? {
        title: base.title,
        aliases: base.aliases ?? [],
        status: base.status ?? '',
        summary: base.summary ?? '',
        facts: base.facts ?? [],
        changes: base.changes ?? [],
        details: base.details ?? [],
        links: base.links ?? [],
      }
    : null

  // The model contract is one-way: a payload without changed=true is a
  // no-op. Some models return changed=false together with stale or empty
  // fields; never let such a contradictory payload rewrite the card.
  if (raw.changed !== true) {
    return { changed: false, fields: baseFields ?? next, reason }
  }

  if (typeof raw.title === 'string' && raw.title.trim() !== '') next.title = asLine(redactSecrets(raw.title), 160)
  else if (base?.title) next.title = base.title
  else if (query) next.title = asLine(redactSecrets(query), 160)

  if (Array.isArray(raw.aliases)) {
    const added = asStringArray(raw.aliases, { maxItems: 8, maxLength: 120 })
    next.aliases = [...new Set([...(base?.aliases ?? []), ...added])].slice(0, 12)
  } else if (base) next.aliases = base.aliases
  else next.aliases = []

  if (typeof raw.status === 'string' && raw.status.trim() !== '') next.status = asLine(redactSecrets(raw.status), 500)
  else if (base) next.status = base.status
  else next.status = ''

  if (typeof raw.summary === 'string' && raw.summary.trim() !== '') next.summary = asLine(redactSecrets(raw.summary), 1000)
  else if (base) next.summary = base.summary
  else next.summary = ''

  if (Array.isArray(raw.facts)) next.facts = asStringArray(raw.facts, { maxItems: 8, maxLength: 600 })
  else if (base) next.facts = base.facts
  else next.facts = []

  if (Array.isArray(raw.changes)) next.changes = asStringArray(raw.changes, { maxItems: 4, maxLength: 600 })
  else if (base) next.changes = base.changes
  else next.changes = []

  const details = safeDetails(raw.details)
  if (details !== undefined) next.details = details
  else if (base) next.details = base.details
  else next.details = []

  const links = safeLinks(raw.links)
  if (links !== undefined) next.links = links
  else if (base) next.links = base.links
  else next.links = []

  const fields = ['title', 'aliases', 'status', 'summary', 'facts', 'changes', 'details', 'links']
  const same = fields.every(key => JSON.stringify(next[key] ?? null) === JSON.stringify(base?.[key] ?? null))
  const hasNewContent = next.status !== '' || next.summary !== '' || (next.facts?.length ?? 0) > 0

  // Guard against a destructive hallucinated rewrite: even with changed=true,
  // an answer that wipes every structured list of a card that had content
  // (especially facts, historical details and links) is treated as no change.
  // A legitimate rewrite moves obsolete content into details rather than
  // leaving the card as an empty shell.
  if (base) {
    // Reject clearing a structured list that had content. Checking only the
    // case where ALL lists become empty allowed a rewrite to wipe facts and
    // changes while keeping a single detail.
    const wipedList = ['facts', 'changes', 'details', 'links'].find(key => {
      const before = Array.isArray(base[key]) ? base[key].length : 0
      const after = Array.isArray(next[key]) ? next[key].length : 0
      return before > 0 && after === 0
    })
    if (wipedList) {
      return { changed: false, fields: baseFields, reason: reason || `empty ${wipedList} rewrite rejected` }
    }
  }
  if (!base && !hasNewContent) return { changed: false, fields: next, reason }
  if (base && same) return { changed: false, fields: next, reason }
  return { changed: true, fields: next, reason }
}

/**
 * Manual edits replace the submitted fields. Unlike a merge result, an empty
 * alias list, status, summary, facts or changes list is meaningful and must not
 * be merged back with the old value.
 */
export function sanitizeCardEdit(raw, existing) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HandoffApiError('卡片编辑内容格式不正确。', 'INVALID_CARD')
  }
  if (!existing) throw new HandoffApiError('要编辑的卡片不存在。', 'INVALID_CARD')
  const next = {}
  if (Object.hasOwn(raw, 'title')) {
    const title = asLine(redactSecrets(raw.title), 160)
    if (!title) throw new HandoffApiError('卡片标题不能为空。', 'INVALID_CARD')
    next.title = title
  }
  if (Object.hasOwn(raw, 'aliases')) {
    if (!Array.isArray(raw.aliases)) throw new HandoffApiError('别名必须是字符串数组。', 'INVALID_CARD')
    next.aliases = asStringArray(raw.aliases, { maxItems: 12, maxLength: 120 })
  }
  if (Object.hasOwn(raw, 'status')) {
    if (typeof raw.status !== 'string') throw new HandoffApiError('当前状态必须是字符串。', 'INVALID_CARD')
    next.status = asLine(redactSecrets(raw.status), 500)
  }
  if (Object.hasOwn(raw, 'summary')) {
    if (typeof raw.summary !== 'string') throw new HandoffApiError('摘要必须是字符串。', 'INVALID_CARD')
    next.summary = asLine(redactSecrets(raw.summary), 1000)
  }
  if (Object.hasOwn(raw, 'facts')) {
    if (!Array.isArray(raw.facts)) throw new HandoffApiError('当前要点必须是字符串数组。', 'INVALID_CARD')
    next.facts = asStringArray(raw.facts, { maxItems: 16, maxLength: 600 })
  }
  if (Object.hasOwn(raw, 'changes')) {
    if (!Array.isArray(raw.changes)) throw new HandoffApiError('近期变化必须是字符串数组。', 'INVALID_CARD')
    next.changes = asStringArray(raw.changes, { maxItems: 8, maxLength: 600 })
  }
  if (Object.hasOwn(raw, 'details')) {
    if (!Array.isArray(raw.details)) throw new HandoffApiError('历史细节必须是数组。', 'INVALID_CARD')
    next.details = safeDetails(raw.details) ?? []
  }
  if (Object.hasOwn(raw, 'links')) {
    if (!Array.isArray(raw.links)) throw new HandoffApiError('相关主题必须是数组。', 'INVALID_CARD')
    next.links = safeLinks(raw.links) ?? []
  }
  return next
}
