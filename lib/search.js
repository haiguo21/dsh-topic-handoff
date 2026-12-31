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
 * "光猫的 MC 服务器", "光猫MC服务器" and "光猫 mc 服务器（Cuberite）" share the
 * same canonical prefix while still keeping meaningful characters.
 */
// Decorative separators that carry no identity. Semantic symbols such as
// "+", "#", "*" and "." are kept so "C++" can never collapse into "C".
const CANONICAL_DROP = /[\s\u3000\u00a0()（）\[\]【】{}<>《》「」『』"'“”‘’。，,、；;：:！!？?…·~～—\-_/\\|]+/gu

export function canonicalTopic(value) {
  let text = normalizeText(value)
  // Drop the possessive particle only when it links a Han character to a
  // following word ("光猫的 MC 服务器"). A trailing "的" belongs to the word
  // itself ("目的" must stay "目的", not "目").
  text = text.replace(/(?<=[\p{Script=Han}])\s*的\s*(?=[\p{L}\p{N}])/gu, '')
  return text.replace(CANONICAL_DROP, '')
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * ASCII words (mc, v7, root, ecs...) must match as whole words, not as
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
  // A state word glued to the topic name belongs to the name ("服务器状态");
  // only strip a separated question suffix ("服务器 状态", "服务器的状态").
  text = text.replace(/(?:\s+|的)(?:状态|情况)(?=(?:吗|呢|啊|吧)?$)/g, '').trim()
  text = text.replace(/[?？!！。.,，;；:：]+$/g, '').trim()
  text = text.replace(
    /(?:现在|目前|最近|之前|以前|后来)?(?:的)?(?:运行状态查询|运行情况查询|运行状态|运行情况|运行中|在运行|状态查询|情况查询|是什么情况|什么情况|怎么样|怎样|如何|查询)?(?:吗|呢|啊|吧)?$/g,
    '',
  ).trim()
  return text || original
}

/**
 * A less aggressive variant used only to probe exact card names: strip polite
 * framing and trailing question particles/queries, but keep state words such
 * as "状态"/"情况" because they may be part of the topic name.
 */
export function gentleFocusQuery(value) {
  const original = normalizeText(value).trim()
  let text = original.replace(/[?？!！。.,，;；:：]+$/g, '').trim()
  text = text.replace(/^(?:请帮我|麻烦帮我|帮我|帮忙|给我|我想|我要|能不能|可以|请|麻烦)\s*/g, '')
  text = text.replace(/^(?:看看|看一下|查一下|查查|告诉我|说说|讲一下|了解一下|取一下)\s*/g, '')
  text = text.replace(/(?:吗|呢|啊|吧|查询)+$/g, '').trim()
  return text || original
}

/** Reject empty, single-character or pure-stopword queries before any lookup. */
export function isMeaningfulTopicQuery(value) {
  const original = normalizeText(value).trim()
  if (!original) return false
  const focused = focusQuery(original)
  const compact = normalizeText(focused).replace(/\s+/g, '')
  if (!compact) return false
  // Reject single Han characters ("电") but keep single-letter ASCII topics
  // such as "X" usable.
  if (compact.length < 2 && !/[a-z0-9]/.test(compact)) return false
  if (STOP_WORDS.has(compact) || STOP_WORDS.has(focused.trim())) return false
  if (tokenize(focused).length > 0) return true
  return /[a-z0-9]/.test(compact)
}

/**
 * A label matches a text when the whole normalized label appears, or when
 * enough of its distinct content terms appear.
 *
 * Long CJK phrases overlap heavily in bigrams: "测试主题交接插件效果" contains
 * 测试 / 主题 / 交接 / 插件 / 效果, and "平板服务器" shares "服务 / 务器" with any
 * mention of 服务器. A pure CJK label therefore needs one contiguous substring
 * covering at least 70% of the label, not scattered bigrams.
 *
 * Mixed or multi-term labels (for example "平板 root") use their distinct
 * terms: two-term labels need both, longer labels need 70% of them. Short
 * subjects (two characters or fewer, for example "平板") match on one term.
 */
export function labelMatchesText(label, text) {
  const normalizedLabel = normalizeText(label).trim()
  if (!normalizedLabel) return false
  const normalizedText = normalizeText(text)
  if (textContainsTerm(normalizedText, normalizedLabel)) return true
  // Short CJK subjects ("平板", "光猫") match as substrings; short ASCII
  // labels ("mc", "v7") must keep the whole-word rule, otherwise "mc" would
  // match "mcp" again.
  if (normalizedLabel.length <= 2 && /^[\u3400-\u9fff]+$/.test(normalizedLabel)) {
    return normalizedText.includes(normalizedLabel)
  }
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
  // ASCII tokens in a mixed query (mc, minecraft, root, ecs...) are strong
  // identity hints. Without this, "光猫 MC服务器" could match any turn that
  // merely mentions 光猫 and 服务器, including MCP/other-server discussions.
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

// ---------------------------------------------------------------------------
// Natural-language query understanding + relevance ranking.
//
// A short topic label ("平板", "光猫 MC服务器") is matched strictly above:
// most of the label must appear together. A real question ("海果 曾经做过
// 的功能 历史功能清单", "海果还有什么功能") is not a label: the old matcher
// required ~70% of all its bigrams — including junk bigrams such as 经做 /
// 史功 — to appear in one old turn, so it almost never matched.
//
// Here a question is split into framing ("你知道 / 曾经 / 做过 / 什么 / 清单")
// and content runs ("海果", "功能"). Every content run must be present in the
// turn (allowing normal glue like 海果的语音功能 for longer runs), and matching
// turns are then ranked by how central the terms are to the turn, how close
// they sit, and whether the user asked about them directly. That keeps
// precision high without the old brittle whole-sentence coverage rule.
// ---------------------------------------------------------------------------

// Multi-character question / request framing. Longest phrases are tried
// first. We deliberately avoid single-character entries so that words such
// as 目的 / 功能 can never lose a character to framing removal.
const QUERY_FRAMING_WORDS = [
  '你知道', '知不知道', '我想知道', '我想问', '请问一下', '请帮我', '麻烦帮我',
  '帮忙看看', '帮我看看', '帮我查', '帮忙查', '告诉我', '说说', '讲一下', '聊一下',
  '了解一下', '查一下', '查一查', '查查', '看一下', '看看', '找一下', '找找',
  '搜一下', '搜搜', '整理一下', '梳理一下', '总结一下', '盘点一下', '列一下',
  '列出', '整理', '梳理', '盘点', '总结', '回顾一下', '回顾',
  '身上', '到底', '究竟', '到目前为止', '到今天为止', '到现在', '至今',
  '曾经做过', '曾经干过', '曾经', '以前', '之前', '历史上', '历史', '过去',
  '后来', '现在', '目前', '最近',
  '做过什么', '干过什么', '做过哪些', '干过哪些', '做过的事', '做过的事情',
  '做过', '干过', '做过的', '干过的', '做的', '干的',
  '有哪些', '有什么', '是什么', '还有哪些', '还有什么', '都有哪些', '都有什么',
  '都有过哪些', '都有过什么', '会什么', '会干什么', '会做什么', '能干什么',
  '能做什么', '能做', '干什么', '干嘛',
  '什么', '哪些', '哪个', '哪里', '怎么样', '怎样', '如何', '是否', '有没有',
  '还会不会', '还会', '能不能', '可不可以', '可以',
  '所有', '全部', '一切', '各种', '那些', '这些', '这个', '那个', '一个', '一些',
  '东西', '事情', '方面', '相关', '有关', '关于',
  '清单', '列表', '一览', '汇总', '大全', '合集', '全记录',
  '我们', '你们', '他们', '咱们', '请问',
].sort((a, b) => b.length - a.length)

const BROAD_QUERY_CUE = /(?:曾经|做过|干过|历史|以前|之前|过往|停用|清单|列表|一览|汇总|大全|合集|盘点|梳理|总结|回顾|有哪些|有什么|哪些|什么|所有|全部|一切|会什么|能做什么|能干什么|做什么|干什么)/
const HISTORY_QUERY_CUE = /(?:曾经|做过|干过|历史|以前|之前|过往|停用|后来|过去)/
// Broad "what could X do / what features did it ever have" answers usually
// enumerate capabilities whose exact words differ from the question ("功能"
// is answered with 记忆 / 语音 / 看图 / 平板 ...). Reward turns that name many
// distinct capability areas so overview answers outrank one-off mentions.
const CAPABILITY_HINTS = [
  '记忆', '语音', '音色', '唱歌', '翻唱', '表情包', '识图', '看图', '视觉',
  '日记', '主动', '提醒', '平板', 'b站', 'bilibili', 'qq', 'livingmemory',
  '工具', '插件', '技能', '模型', '视频', '音乐', '学习', '陪伴', '看番',
  '搜索', '文件', '截图', '对话', '聊天', '人生', '好感', '情绪', '生图',
]

function stripQueryFraming(chunk) {
  let output = ''
  for (let index = 0; index < chunk.length;) {
    let skipped = false
    for (const word of QUERY_FRAMING_WORDS) {
      if (chunk.startsWith(word, index)) {
        if (output !== '' && !output.endsWith(' ')) output += ' '
        index += word.length
        skipped = true
        break
      }
    }
    if (!skipped) {
      output += chunk[index]
      index += 1
    }
  }
  // A possessive 的 between two Han runs separates content ("海果的功能" ->
  // "海果 功能"). It is only split when a Han character follows, so words
  // ending in 的 (目的) stay intact.
  output = output.replace(/(?<=[\u3400-\u9fff])的(?=[\u3400-\u9fff])/g, ' ')
  output = output.replace(/^[的之和与跟及]+/u, '').replace(/[吗呢啊吧呀嘛了哦哈]+$/u, '').trim()
  return output
}

/** Split one content run into match units: ASCII words and Han bigrams. */
function runUnits(run) {
  const units = []
  for (const match of normalizeText(run).matchAll(/[a-z0-9_]+|[\u3400-\u9fff]+/g)) {
    const part = match[0]
    if (/^[a-z0-9_]+$/.test(part)) {
      if (!units.includes(part)) units.push(part)
      continue
    }
    if (part.length === 1) {
      if (!units.includes(part)) units.push(part)
      continue
    }
    for (let i = 0; i + 1 < part.length; i += 1) {
      const bigram = part.slice(i, i + 2)
      if (!units.includes(bigram)) units.push(bigram)
    }
  }
  return units
}

/**
 * Turn a raw natural-language query into a small retrieval plan.
 * `groups` are content runs (e.g. 海果 / 功能) with their match units.
 */
export function planQuery(query) {
  const original = normalizeText(query).trim()
  const broad = BROAD_QUERY_CUE.test(original)
  const history = HISTORY_QUERY_CUE.test(original)
  const chunks = original
    .replace(/[?？!！。.,，;；:：]+$/g, '')
    .split(/[\s\u3000\u00a0,，、；;：:!！?？。.()（）\[\]【】{}<>《》「」『』"'“”‘’/\\|]+/u)
    .filter(Boolean)
  const runs = []
  const seen = new Set()
  for (const chunk of chunks) {
    for (const piece of stripQueryFraming(chunk).split(/\s+/u)) {
      const run = piece.trim()
      if (!run) continue
      if (run.length === 1 && /^[\u3400-\u9fff]$/.test(run)) continue
      const key = normalizeText(run)
      if (seen.has(key)) continue
      seen.add(key)
      runs.push(run)
    }
  }
  if (runs.length === 0) {
    const fallback = focusQuery(original)
    if (fallback) runs.push(fallback)
  }
  const groups = runs.map(run => ({ run, units: runUnits(run) })).filter(group => group.units.length > 0)
  const highlightTerms = [...new Set([
    ...groups.map(group => group.run),
    ...groups.flatMap(group => group.units),
  ])]
  return {
    original,
    broad,
    history,
    relevance: broad || groups.length >= 2,
    runs: groups.map(group => group.run),
    groups,
    highlightTerms,
  }
}

function countOccurrences(normalizedText, unit) {
  if (!unit) return 0
  if (/^[a-z0-9_]+$/.test(unit)) {
    const pattern = new RegExp(`(?:^|[^a-z0-9_])${escapeRegExp(unit)}(?=$|[^a-z0-9_])`, 'g')
    let count = 0
    while (pattern.exec(normalizedText)) count += 1
    return count
  }
  let count = 0
  let at = 0
  while (true) {
    const index = normalizedText.indexOf(unit, at)
    if (index < 0) break
    count += 1
    at = index + unit.length
  }
  return count
}

function positionsOf(normalizedText, units, limit = 40) {
  const positions = []
  for (const unit of units) {
    if (/^[a-z0-9_]+$/.test(unit)) {
      const pattern = new RegExp(`(?:^|[^a-z0-9_])${escapeRegExp(unit)}(?=$|[^a-z0-9_])`, 'g')
      let match
      while ((match = pattern.exec(normalizedText)) && positions.length < limit) {
        positions.push(match.index)
      }
      continue
    }
    let at = 0
    while (positions.length < limit) {
      const index = normalizedText.indexOf(unit, at)
      if (index < 0) break
      positions.push(index)
      at = index + unit.length
    }
  }
  return positions
}

/**
 * One content run is present when its first and last units appear and enough
 * of its bigrams are covered. Short runs therefore stay strict ("平板" must
 * appear), while longer runs tolerate normal glue ("海果功能" matches
 * "海果的语音功能" through 海果 + 语音 + 功能, but not through 海果 alone).
 */
export function runMatchesText(runOrGroup, text) {
  const group = typeof runOrGroup === 'string' ? { run: runOrGroup, units: runUnits(runOrGroup) } : runOrGroup
  const units = group?.units ?? []
  if (units.length === 0) return false
  const normalizedText = normalizeText(text)
  const matched = units.filter(unit => countOccurrences(normalizedText, unit) > 0)
  if (matched.length === 0) return false
  const first = units[0]
  const last = units[units.length - 1]
  if (!matched.includes(first) || !matched.includes(last)) return false
  const required = units.length <= 2 ? units.length : Math.ceil(units.length * 0.6)
  return matched.length >= required
}

export function planMatchesText(plan, text) {
  if (!plan || plan.groups.length === 0) return false
  const normalizedText = normalizeText(text)
  const matched = plan.groups.filter(group => runMatchesText(group, normalizedText)).length
  // Multi-name questions ("光猫 mc服务器 minecraft") sometimes list an alias
  // next to the main name. With three or more content runs one secondary run
  // may be absent; two-run questions (海果 + 功能) still require both.
  const missingAllowed = plan.groups.length >= 3 ? Math.max(1, Math.floor(plan.groups.length * 0.3)) : 0
  const required = plan.groups.length - missingAllowed
  return matched >= Math.max(1, required)
}

/**
 * Rank a turn for a retrieval plan. Returns null when any content run is
 * missing. Tool arguments are intentionally not part of the relevance text:
 * a keyword inside a grep/pwsh command must not make a turn look relevant.
 */
export function scoreTurnRelevance(plan, turn) {
  if (!plan || plan.groups.length === 0) return null
  const userText = normalizeText(turn?.user ?? '')
  const assistantText = normalizeText(turn?.assistant ?? '')
  const combined = userText ? `${userText}\n${assistantText}` : assistantText
  const matchedGroups = plan.groups.filter(group => runMatchesText(group, combined))
  const missingAllowed = plan.groups.length >= 3 ? Math.max(1, Math.floor(plan.groups.length * 0.3)) : 0
  const required = plan.groups.length - missingAllowed
  if (matchedGroups.length < Math.max(1, required)) return null

  let score = 0
  // A short user message is usually the actual question. Long pasted prompts
  // (audit briefs, logs, system context) mention a name many times without
  // asking about the facet; count those mentions only lightly.
  const userWeight = userText.length <= 600 ? 2.2 : 0.6
  for (const group of matchedGroups) {
    for (const unit of group.units) {
      const inUser = countOccurrences(userText, unit)
      const inAssistant = countOccurrences(assistantText, unit)
      score += Math.min(inUser, 3) * userWeight + Math.min(inAssistant, 8) * 0.9
    }
  }

  let near = 0
  if (matchedGroups.length > 1) {
    const anchorPositions = positionsOf(assistantText, matchedGroups[0].units)
    const otherUnits = matchedGroups.slice(1).flatMap(group => group.units)
    const otherPositions = positionsOf(assistantText, otherUnits, 120)
    if (anchorPositions.length > 0 && otherPositions.length > 0) {
      for (const position of anchorPositions) {
        if (otherPositions.some(other => Math.abs(other - position) <= 120)) near += 1
      }
    }
    score += Math.min(near, 3) * 4.5
  }

  if (matchedGroups.length === plan.groups.length
    && matchedGroups.every(group => runMatchesText(group, userText))) {
    score += userText.length <= 40 ? 30
      : userText.length <= 200 ? 22
        : userText.length <= 600 ? 10 : 2
  }
  // An assistant-only continuation turn has no direct user intent; keep it
  // available but below turns where the user actually asked about the topic.
  if (userText.length === 0) score -= 8

  // Structured answers (lists, headings, tables) are more likely to be a
  // feature/state catalogue than a passing narrative mention.
  const listLines = (assistantText.match(/^\s*(?:[-*•]\s|\d+[.)、]\s?|#{1,4}\s|\|)/gm) ?? []).length
  score += Math.min(listLines, 8) * 0.25
  if (plan.broad && /(?:功能|能力|工具|技能|会什么|能做什么|能干什么|做过什么|干过什么)/.test(plan.original)) {
    const areas = CAPABILITY_HINTS.filter(hint => assistantText.includes(hint)).length
    score += Math.min(areas, 10) * 1.4
  }

  return { score, near }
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
