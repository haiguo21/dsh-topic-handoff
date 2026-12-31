import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { HandoffStore } from '../lib/store.js'
import { HandoffService } from '../lib/service.js'
import { focusExcerpt, serializeTurn } from '../lib/llm.js'
import { planQuery, runMatchesText, scoreTurnRelevance } from '../lib/search.js'
import { TOOL_DESCRIPTION } from '../index.js'

delete process.env.TOPIC_HANDOFF_API_KEY
delete process.env.DSH_TOPIC_HANDOFF_API_KEY

const silent = { warn() {}, info() {}, error() {} }
const iso = '2026-12-31T04:00:00.000Z'

function mergeReply(value) {
  return { choices: [{ message: { role: 'assistant', content: JSON.stringify(value) } }] }
}

async function startApi(handler) {
  const requests = []
  const server = http.createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    let body
    try { body = JSON.parse(raw) } catch {}
    const entry = { method: req.method, url: req.url, headers: req.headers, raw, body }
    requests.push(entry)
    try {
      const result = await handler(entry, requests.length)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(result))
    } catch (error) {
      res.writeHead(500, { 'content-type': 'text/plain' })
      res.end(String(error?.message ?? error))
    }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    url: `http://127.0.0.1:${port}/merge`,
    requests,
    close: () => new Promise(resolve => server.close(resolve)),
  }
}

async function setup(handler, settings = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'topic-handoff-intel-'))
  const api = await startApi(handler)
  const store = new HandoffStore({ dir, logger: silent })
  store.setSettings({
    apiEndpoint: api.url,
    apiModel: 'mock-model',
    apiEnabled: true,
    apiKey: 'test-key',
    autoBackfill: false,
    ...settings,
  })
  const service = new HandoffService({ ctx: { get: () => undefined }, store, logger: silent })
  return {
    dir,
    api,
    store,
    service,
    async cleanup() {
      service.dispose()
      await api.close()
      await rm(dir, { recursive: true, force: true })
    },
  }
}

function addTurn(store, sessionId, user, assistant = '', tools = []) {
  return store.addTurn({
    sessionId,
    turn: store.getTurns().length + 1,
    time: iso,
    user,
    assistant,
    tools,
    followed: [],
    origin: 'live',
  })
}

function payloadOf(entry) {
  return JSON.parse(entry.body.messages[1].content)
}

function catalogCard(overrides = {}) {
  return {
    changed: true,
    title: '海果功能历史清单',
    status: '按历史记录整理的能力目录',
    summary: '海果曾经具备及后来停用的功能',
    facts: ['聊天与记忆：人格对话、长期记忆、查记忆、写日记（现存/历史先后有调整）'],
    changes: [],
    details: [],
    links: [],
    ...overrides,
  }
}

test('a natural-language history question is split into content runs instead of one giant label', () => {
  const plan = planQuery('海果 曾经做过的功能 历史功能清单')
  assert.deepEqual(plan.runs, ['海果', '功能'])
  assert.equal(plan.broad, true)
  assert.equal(plan.history, true)
  assert.equal(plan.relevance, true)

  const direct = planQuery('你知道海果身上曾经做过什么功能吗')
  assert.deepEqual(direct.runs, ['海果', '功能'])
})

test('longer glued runs tolerate normal phrasing but not a passing mention', () => {
  const group = planQuery('海果功能').groups[0]
  assert.equal(runMatchesText(group, '海果的语音功能还在'), true)
  assert.equal(runMatchesText(group, '海果很可爱'), false)
})

test('relevance requires every core facet and ignores tool-argument keywords', () => {
  const plan = planQuery('海果 曾经做过的功能 历史功能清单')
  const relevant = scoreTurnRelevance(plan, {
    user: '海果还有什么功能',
    assistant: '当时有记忆、看图、写日记、语音、唱歌、平板控制，后来 B站 和表情包停了。',
  })
  assert.ok(relevant && relevant.score > 0)
  assert.equal(scoreTurnRelevance(plan, { user: '苹果手机信号不错', assistant: '功能测试通过' }), null)
  assert.equal(scoreTurnRelevance(plan, { user: '海果的平板坏了', assistant: '已经修复服务器' }), null)
  assert.equal(scoreTurnRelevance(plan, {
    user: '今天天气怎么样',
    assistant: '我看一下。',
    tools: [{ name: 'grep', args: '海果 功能 历史清单' }],
  }), null, 'a keyword inside a tool argument is not evidence about the topic')
})

test('focused excerpts keep the part around the query terms instead of the preamble', () => {
  const text = `${'前言甲乙丙。'.repeat(1200)}海果的完整功能清单：记忆、语音、唱歌、看图、写日记、平板控制。${'收尾丁戊己。'.repeat(1200)}`
  const excerpt = focusExcerpt(text, ['海果', '功能'], 400)
  assert.ok(excerpt.length <= 400)
  assert.match(excerpt, /功能清单/)
  assert.match(excerpt, /记忆/)
})

test('the failing question now retrieves relevant turns and sends one bounded merge call', async () => {
  const { api, store, service, cleanup } = await setup(entry => {
    const current = payloadOf(entry).currentCard
    if (current !== null) {
      assert.equal(current.title, '海果功能历史清单')
      return mergeReply({ changed: false, reason: 'test keeps existing card' })
    }
    return mergeReply(catalogCard())
  })
  try {
    addTurn(store, 's-old', '海果还有什么功能', '当时有记忆、语音唱歌、翻唱、看图、写日记、平板控制、B站，后来 QQ 专属部分停用了。')
    addTurn(store, 's-history', '海果以前做过哪些功能', '曾经有语音唱歌和翻唱，后来停了；记忆、日记、看图还在。')
    addTurn(store, 's-mixed', '那海果和琥珀各自还剩什么功能，记忆注入正常吗', '记忆和语音都检查过。')
    addTurn(store, 's-noise', '全面体检这台机器的配置', '已经看完所有配置。')
    addTurn(store, 's-passing', '今天整理海果的资料', '资料整理完了。')
    addTurn(store, 's-tools', '今天天气怎么样', '我看一下。', [{ name: 'pwsh', args: 'echo 海果 功能' }])
    // The asking session's own in-flight answer must not be fed back as evidence.
    addTurn(store, 'reader-1', '你知道海果身上曾经做过什么功能吗', '海果的功能很多：记忆、语音、唱歌、翻唱、看图和写日记。')

    const out = await service.handleTool(
      { query: '海果 曾经做过的功能 历史功能清单' },
      { agent: { id: 'reader-1' } },
    )
    assert.match(out, /Topic handoff: 海果功能历史清单/)
    assert.equal(api.requests.length, 1, 'one lookup makes exactly one merge call')
    const payload = payloadOf(api.requests[0])
    const users = payload.newRecords.map(record => record.user)
    assert.ok(users.includes('海果还有什么功能'), 'the overview answer is selected')
    assert.ok(users.includes('海果以前做过哪些功能'), 'historical feature answer is selected')
    assert.ok(!users.includes('全面体检这台机器的配置'))
    assert.ok(!users.includes('今天整理海果的资料'))
    assert.ok(!users.includes('今天天气怎么样'), 'tool-argument keywords do not pull in a turn')
    assert.ok(!payload.newRecords.some(record => record.session === 'reader-1'),
      'the current session must not retrieve its own answer')
    assert.ok(payload.newRecords.every(record => !Object.hasOwn(record, 'tools')),
      'relevance mode omits bulky tool arguments')
    const system = api.requests[0].body.messages[0].content
    assert.match(system, /BROAD \/ HISTORICAL QUERY MODE/)
    assert.match(system, /retired/i)

    const created = Object.values(store.cards).find(item => item.title === '海果功能历史清单')
    assert.ok(created.historyBaseline, 'relevance-built card records the history baseline')
    // Old turns that merely match a broad alias must not become a hidden
    // refresh backlog on the next lookup.
    addTurn(store, 's-stale-alias', '海果功能史 海果功能清单', '海果功能清单：记忆、语音、看图')
    const cached = await service.handleTool({ query: created.title }, { agent: { id: 'reader-2' } })
    assert.match(cached, /Topic handoff: 海果功能历史清单/)
    assert.equal(api.requests.length, 1, 'historical backlog before the baseline must not spend a second call')

    // The conversation that is reading the card talks about it too; its own
    // turns must not be mistaken for independent updates to the card.
    store.addTurn({
      sessionId: 'reader-1',
      turn: 9000,
      time: new Date(Date.now() + 30_000).toISOString(),
      user: '海果功能历史清单里说记忆和语音是现存功能',
      assistant: '是的，这张卡整理了海果功能史。',
      tools: [],
      followed: [created.id],
      origin: 'live',
    })
    await service.handleTool({ query: created.title }, { agent: { id: 'reader-1' } })
    assert.equal(api.requests.length, 1, 'the asking session cannot refresh the card with its own discussion')

    // A genuinely new turn after creation is still a refresh candidate.
    store.addTurn({
      sessionId: 's-future',
      turn: 9001,
      time: new Date(Date.now() + 60_000).toISOString(),
      user: '海果功能历史清单有更新：新增朗读功能',
      assistant: '海果现在新增了朗读功能。',
      tools: [],
      followed: [],
      origin: 'live',
    })
    await service.handleTool({ query: created.title }, { agent: { id: 'reader-3' } })
    assert.equal(api.requests.length, 2, 'a real post-creation update still refreshes the card')
  } finally {
    await cleanup()
  }
})

test('relevance injection has a hard per-record and per-call budget', async () => {
  const maxChars = 2000
  const { api, store, service, cleanup } = await setup(() => mergeReply(catalogCard()), { maxCharsPerMerge: maxChars })
  try {
    for (let index = 0; index < 30; index += 1) {
      addTurn(
        store,
        `s-${index}`,
        `海果有什么功能 ${index}`,
        `海果的功能记录 ${index}：\n${'说明文字。'.repeat(500)}\n记忆、语音、看图、写日记、平板、B站。`,
      )
    }
    const out = await service.handleTool({ query: '海果曾经做过什么功能' }, { agent: { id: 'reader-x' } })
    assert.match(out, /Topic handoff: 海果功能历史清单/)
    assert.equal(api.requests.length, 1)
    const payload = payloadOf(api.requests[0])
    assert.ok(payload.newRecords.length >= 1 && payload.newRecords.length < 10,
      `only the highest-ranked records that fit are sent, got ${payload.newRecords.length}`)
    for (const record of payload.newRecords) {
      assert.ok(record.user.length <= 400)
      assert.ok(record.assistant.length <= 700)
    }
    const recordsSize = payload.newRecords.reduce((sum, record) => sum + JSON.stringify(record).length + 2, 0)
    assert.ok(recordsSize <= maxChars, `records must fit maxCharsPerMerge, got ${recordsSize}`)
    assert.ok(JSON.stringify(payload).length < maxChars + 1200, 'whole payload stays bounded')
  } finally {
    await cleanup()
  }
})

test('serializeTurn truncation limits are honored for unicode-heavy text', () => {
  const record = serializeTurn({
    time: iso,
    sessionId: 's',
    user: '海果功能记录'.repeat(500),
    assistant: `海果的功能：${'记忆语音'.repeat(1000)}`,
    tools: [{ name: 'pwsh', args: 'x'.repeat(5000) }],
  }, { includeTools: false, userMax: 300, assistantMax: 500, excerptTerms: ['海果', '功能'] })
  assert.ok(record.user.length <= 300)
  assert.ok(record.assistant.length <= 500)
  assert.equal(Object.hasOwn(record, 'tools'), false)
})

test('tool description keeps cost-aware on-demand positioning instead of forcing a first call', () => {
  assert.match(TOOL_DESCRIPTION, /Use it only when that cross-session context is actually needed and likely to help/)
  assert.match(TOOL_DESCRIPTION, /Prefer cheaper or more authoritative tools when they can answer directly/)
  assert.match(TOOL_DESCRIPTION, /for live status, inspect the live system/)
  assert.match(TOOL_DESCRIPTION, /for the contents of a known local file, read or search it/)
  assert.match(TOOL_DESCRIPTION, /do not make it a mandatory first step before ordinary local tools/i)
  assert.match(TOOL_DESCRIPTION, /may trigger a merge API call/)
  assert.match(TOOL_DESCRIPTION, /fall back to ordinary tools instead of repeating the same query/)
  assert.doesNotMatch(TOOL_DESCRIPTION, /Call it proactively on demand even when the user did not name the topic explicitly/)
})
