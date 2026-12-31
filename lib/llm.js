import { asString, asStringArray, firstJsonObject, nowIso, redactSecrets, truncate } from './util.js'

export class HandoffApiError extends Error {
  constructor(message, code = 'API_ERROR') {
    super(message)
    this.name = 'HandoffApiError'
    this.code = code
  }
}

export function serializeTurn(turn) {
  return {
    time: turn.time,
    session: String(turn.sessionId ?? '').slice(0, 60),
    ...(turn.followed && turn.followed.length > 0 ? { followedTopics: turn.followed } : {}),
    user: truncate(redactSecrets(turn.user ?? ''), 2400),
    assistant: truncate(redactSecrets(turn.assistant ?? ''), 5000),
    tools: Array.isArray(turn.tools)
      ? turn.tools.slice(0, 20).map(tool => typeof tool === 'string'
        ? truncate(redactSecrets(tool), 500)
        : { name: truncate(tool?.name ?? '', 80), args: truncate(redactSecrets(tool?.args ?? ''), 700) })
      : [],
  }
}

export function buildMergeMessages({ card, turns, query, now = nowIso() }) {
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
    '- When present, details replaces the whole list: include every detail you want to keep, copying unchanged ones verbatim. Omit the details field when the list is unchanged.',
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
    '- When changed=true, return the COMPLETE rewritten card: include every fact, change, detail, link and alias you want to keep, copying unchanged items. Never send an empty facts/changes/details/links array just because the new records added nothing; preserve the existing items. Empty arrays are only allowed when that list genuinely should be empty after rewriting.',
    '- Prefer changed=false over inventing or padding low-value facts.',
    '- Follow the language of the current card or the records (usually Chinese).',
    '- Limits: facts <= 8, changes <= 4, details <= 10, links <= 6, aliases <= 8.',
    '',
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
    newRecords: turns.map(serializeTurn),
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

export async function callMergeApi({ card, turns, query, settings, apiKey, signal }) {
  if (settings.apiEnabled === false) {
    throw new HandoffApiError('主题交接 API 已被关闭。', 'API_DISABLED')
  }
  if (!apiKey) {
    throw new HandoffApiError('尚未配置主题交接 API 密钥。', 'API_NOT_CONFIGURED')
  }
  if (!settings.apiEndpoint || !settings.apiModel) {
    throw new HandoffApiError('尚未配置主题交接 API 地址或模型。', 'API_NOT_CONFIGURED')
  }
  const messages = buildMergeMessages({ card, turns, query })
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
      signal,
    })
  } catch (error) {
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
}

function safeDetails(value) {
  if (!Array.isArray(value)) return undefined
  const items = []
  const seen = new Set()
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') continue
    const title = asString(redactSecrets(raw.title), 160)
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
    const topic = asString(redactSecrets(raw.topic), 160)
    const note = asString(redactSecrets(raw.note), 300)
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

  if (typeof raw.title === 'string' && raw.title.trim() !== '') next.title = asString(redactSecrets(raw.title), 160)
  else if (base?.title) next.title = base.title
  else if (query) next.title = asString(redactSecrets(query), 160)

  if (Array.isArray(raw.aliases)) {
    const added = asStringArray(raw.aliases, { maxItems: 8, maxLength: 120 })
    next.aliases = [...new Set([...(base?.aliases ?? []), ...added])].slice(0, 12)
  } else if (base) next.aliases = base.aliases
  else next.aliases = []

  if (typeof raw.status === 'string' && raw.status.trim() !== '') next.status = asString(redactSecrets(raw.status), 500)
  else if (base) next.status = base.status
  else next.status = ''

  if (typeof raw.summary === 'string' && raw.summary.trim() !== '') next.summary = asString(redactSecrets(raw.summary), 1000)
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
    const baseHasContent = (base.facts?.length ?? 0) > 0 || (base.changes?.length ?? 0) > 0
      || (base.details?.length ?? 0) > 0 || (base.links?.length ?? 0) > 0
    const nextIsEmpty = (next.facts?.length ?? 0) === 0 && (next.changes?.length ?? 0) === 0
      && (next.details?.length ?? 0) === 0 && (next.links?.length ?? 0) === 0
    if (baseHasContent && nextIsEmpty) {
      return { changed: false, fields: baseFields, reason: reason || 'empty rewrite rejected' }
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
    const title = asString(redactSecrets(raw.title), 160)
    if (!title) throw new HandoffApiError('卡片标题不能为空。', 'INVALID_CARD')
    next.title = title
  }
  if (Object.hasOwn(raw, 'aliases')) {
    if (!Array.isArray(raw.aliases)) throw new HandoffApiError('别名必须是字符串数组。', 'INVALID_CARD')
    next.aliases = asStringArray(raw.aliases, { maxItems: 12, maxLength: 120 })
  }
  if (Object.hasOwn(raw, 'status')) {
    if (typeof raw.status !== 'string') throw new HandoffApiError('当前状态必须是字符串。', 'INVALID_CARD')
    next.status = asString(redactSecrets(raw.status), 500)
  }
  if (Object.hasOwn(raw, 'summary')) {
    if (typeof raw.summary !== 'string') throw new HandoffApiError('摘要必须是字符串。', 'INVALID_CARD')
    next.summary = asString(redactSecrets(raw.summary), 1000)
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
