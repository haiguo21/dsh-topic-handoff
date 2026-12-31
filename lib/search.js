// A deliberately small, zero-service lexical index. The current session's
// model decides relevance; this only narrows candidate cards/turns.

const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'has', 'have',
  'i', 'in', 'is', 'it', 'its', 'me', 'my', 'of', 'on', 'or', 'that', 'the',
  'their', 'this', 'to', 'was', 'we', 'were', 'what', 'when', 'where', 'which',
  'who', 'why', 'will', 'with', 'you', 'your',
  '的', '了', '我', '你', '他', '她', '它', '我们', '你们', '他们', '这', '那',
  '这个', '那个', '这些', '那些', '什么', '怎么', '怎样', '为什么', '哪里', '哪个',
  '一个', '一下', '一些', '之前', '以前', '昨天', '今天', '明天', '现在', '然后',
  '可以', '能不能', '是不是', '有没有', '需要', '应该',
])

export function normalizeText(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase()
}

/**
 * Canonical topic label for routing/exact matching: ignore case, width,
 * spaces, punctuation and the Chinese possessive particle "的". Thus
 * "路由的 MC 服务器", "路由MC服务器" and "路由 mc 服务器（Cuberite）" share the
 * same canonical prefix while still keeping meaningful characters.
 */
export function canonicalTopic(value) {
  return normalizeText(value).replace(/[^\p{L}\p{N}]+/gu, '').replace(/的/g, '')
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * ASCII words (mc, v7, root, nas...) must match as whole words, not as
 * interior substrings. Otherwise "mc" matches "mcp", "root" matches "rootfs",
 * and generic English tokens pull in unrelated cards/turns. CJK terms keep
 * substring matching because they are bigrams without word boundaries.
 */
export function textContainsTerm(text, term) {
  const normalized = normalizeText(text)
  const needle = normalizeText(term).trim()
  if (!needle) return false
  if (/^[a-z0-9_]+$/.test(needle)) {
    const pattern = new RegExp(`(?:^|[^a-z0-9_])${escapeRegExp(needle)}(?=$|[^a-z0-9_])`)
    return pattern.test(normalized)
  }
  return normalized.includes(needle)
}

export function tokenize(value) {
  const text = normalizeText(value)
  const tokens = new Set()
  for (const match of text.matchAll(/[a-z0-9_]+|[\u3400-\u9fff]+/g)) {
    const part = match[0]
    if (/^[a-z0-9_]+$/.test(part)) {
      if (part.length >= 2 && !STOP_WORDS.has(part)) tokens.add(part)
      continue
    }
    if (part.length === 1) {
      if (!STOP_WORDS.has(part)) tokens.add(part)
      continue
    }
    for (let i = 0; i + 1 < part.length; i += 1) {
      const bigram = part.slice(i, i + 2)
      if (!STOP_WORDS.has(bigram)) tokens.add(bigram)
    }
  }
  return [...tokens]
}

export function termsFromQuery(query) {
  const text = normalizeText(query).trim()
  const tokens = new Set(tokenize(text))
  if (text.length >= 2 && text.length <= 40) tokens.add(text)
  return [...tokens]
}

/**
 * Remove common command/question framing so a new-topic lookup can be matched
 * on its subject instead of on "帮我看看" / "现在怎么样" filler.
 */
export function focusQuery(value) {
  const original = normalizeText(value).trim()
  let text = original.replace(/[?？!！。.,，;；:：]+$/g, '').trim()
  text = text.replace(/^(?:请帮我|麻烦帮我|帮我|帮忙|给我|我想|我要|能不能|可以|请|麻烦)\s*/g, '')
  text = text.replace(/^(?:看看|看一下|查一下|查查|告诉我|说说|讲一下|了解一下|取一下)\s*/g, '')
  text = text.replace(
    /(?:现在|目前|最近|之前|以前|后来)?(?:的)?(?:运行状态查询|运行情况查询|运行状态|运行情况|运行中|在运行|状态查询|情况查询|是什么情况|什么情况|怎么样|怎样|如何|状态|情况|查询)?(?:吗|呢|啊|吧)?$/g,
    '',
  ).trim()
  return text || original
}

/**
 * A label matches a text when the whole normalized label appears, or when
 * enough of its distinct content terms appear.
 *
 * Long CJK phrases overlap heavily in bigrams: "测试主题交接插件效果" contains
 * 测试 / 主题 / 交接 / 插件 / 效果, and "电视服务器" shares "服务 / 务器" with any
 * mention of 服务器. A pure CJK label therefore needs one contiguous substring
 * covering at least 70% of the label, not scattered bigrams.
 *
 * Mixed or multi-term labels (for example "电视 root") use their distinct
 * terms: two-term labels need both, longer labels need 70% of them. Short
 * subjects (two characters or fewer, for example "电视") match on one term.
 */
export function labelMatchesText(label, text) {
  const normalizedLabel = normalizeText(label).trim()
  if (!normalizedLabel) return false
  const normalizedText = normalizeText(text)
  if (textContainsTerm(normalizedText, normalizedLabel)) return true
  if (normalizedLabel.length <= 2) return normalizedText.includes(normalizedLabel)
  if (/^[\u3400-\u9fff]+$/.test(normalizedLabel)) {
    // Check the longest common contiguous substring without a full DP: any
    // common substring of length >= need contains a length-need substring of
    // the label that appears in the text.
    const need = Math.ceil(normalizedLabel.length * 0.7)
    for (let i = 0; i + need <= normalizedLabel.length; i += 1) {
      if (normalizedText.includes(normalizedLabel.slice(i, i + need))) return true
    }
    return false
  }
  const terms = tokenize(normalizedLabel)
  if (terms.length === 0) return false
  const asciiTerms = terms.filter(term => /^[a-z0-9_]+$/.test(term))
  let matched = 0
  let matchedAscii = 0
  for (const term of terms) {
    if (textContainsTerm(normalizedText, term)) {
      matched += 1
      if (/^[a-z0-9_]+$/.test(term)) matchedAscii += 1
    }
  }
  // ASCII tokens in a mixed query (mc, minecraft, root, nas...) are strong
  // identity hints. Without this, "路由 MC服务器" could match any turn that
  // merely mentions 路由 and 服务器, including MCP/other-server discussions.
  if (asciiTerms.length > 0 && matchedAscii === 0) return false
  if (terms.length === 1) return matched === 1
  if (terms.length === 2) return matched === 2
  return matched >= Math.ceil(terms.length * 0.7)
}

/**
 * A new topic should not be created from one accidental bigram match, and a
 * generic phrase must not drag in unrelated sessions. `focusQuery` removes
 * command/question framing first, then the label-coverage rule above decides.
 */
export function queryTurnMatch(query, turnText) {
  const focus = focusQuery(query)
  if (!focus) return false
  return labelMatchesText(focus, turnText)
}

export function textContains(text, term) {
  if (term === '') return false
  return normalizeText(text).includes(term)
}

export function textHasAnyTerm(text, terms) {
  const normalized = normalizeText(text)
  for (const term of terms) {
    if (term.length > 0 && normalized.includes(term)) return true
  }
  return false
}

export function textMatchScore(text, terms) {
  const normalized = normalizeText(text)
  let score = 0
  for (const term of terms) {
    if (term.length === 0) continue
    let at = 0
    while (true) {
      const index = normalized.indexOf(term, at)
      if (index < 0) break
      score += term.length >= 2 ? 2 : 1
      at = index + Math.max(1, term.length)
    }
  }
  return score
}

export function cardSearchText(card) {
  if (!card) return ''
  return [
    card.title,
    ...(card.aliases ?? []),
    card.status,
    card.summary,
    ...(card.facts ?? []),
    ...(card.changes ?? []),
    ...(card.details ?? []).map(detail => detail?.title),
    ...(card.links ?? []).map(link => link?.topic),
  ].filter(Boolean).join('\n')
}

/**
 * Structured routing text: what a card is explicitly *about* (title, aliases,
 * detail titles, linked topic names/notes), not incidental words in its
 * facts/summary. A card that merely mentions another device in a fact must
 * not steal a query about that device.
 */
export function cardRoutingText(card) {
  if (!card) return ''
  return [
    card.title,
    ...(card.aliases ?? []),
    ...(card.details ?? []).map(detail => detail?.title),
    ...(card.links ?? []).map(link => `${link?.topic ?? ''} ${link?.note ?? ''}`),
  ].filter(Boolean).join('\n')
}

export function turnSearchText(turn) {
  if (!turn) return ''
  const tools = Array.isArray(turn.tools)
    ? turn.tools.map(tool => typeof tool === 'string' ? tool : `${tool?.name ?? ''} ${tool?.args ?? ''}`).join('\n')
    : ''
  return [turn.user, turn.assistant, tools].filter(Boolean).join('\n')
}

export function turnTextLength(turn) {
  return turnSearchText(turn).length
}
