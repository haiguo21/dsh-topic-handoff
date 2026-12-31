import assert from 'node:assert/strict'
import http from 'node:http'
import zlib from 'node:zlib'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { HandoffStore } from '../lib/store.js'
import { HandoffService } from '../lib/service.js'
import { buildMergeMessages, sanitizeMergeResult } from '../lib/llm.js'
import { queryTurnMatch } from '../lib/search.js'

delete process.env.TOPIC_HANDOFF_API_KEY
delete process.env.DSH_TOPIC_HANDOFF_API_KEY

const silent = { warn() {}, info() {}, error() {} }
const iso = '2026-12-31T04:00:00.000Z'

function mergeReply(value) {
  return {
    choices: [{
      message: {
        role: 'assistant',
        content: JSON.stringify(value),
      },
    }],
  }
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

async function setup(handler, settings = {}, serviceOptions = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'topic-handoff-test-'))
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
  const service = new HandoffService({
    ctx: { get: () => undefined },
    store,
    logger: silent,
    ...serviceOptions,
  })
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

function addTurn(store, sessionId, user, assistant = '', tools = [], followed = []) {
  return store.addTurn({
    sessionId,
    turn: store.getTurns().length + 1,
    time: iso,
    user,
    assistant,
    tools,
    followed,
    origin: 'live',
  })
}

function payloadOf(entry) {
  return JSON.parse(entry.body.messages[1].content)
}

function card(overrides = {}) {
  return {
    changed: true,
    title: '平板',
    status: '可用（服务器）',
    summary: '一台通过电脑连接的平板服务器',
    facts: ['型号 A1', '通过电脑连接', 'IP 10.0.0.5'],
    changes: ['设为服务器'],
    details: [{ title: '连接方式', content: '第 1 天：通过 USB 连接电脑并开启调试。' }],
    links: [{ topic: 'ECS', note: '备份任务会用到' }],
    ...overrides,
  }
}

test('live capture records user text, assistant text and tool arguments', async () => {
  const { store, service, cleanup } = await setup(() => mergeReply({ changed: false }))
  try {
    const session = { id: 'live-1', header: { origin: undefined } }
    service.captureEvent(session, { type: 'turn/start', data: { turn: 1 }, time: 1 })
    service.captureEvent(session, {
      type: 'user/message',
      data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '把平板配置成服务器' }] },
      time: 2,
    })
    service.captureEvent(session, {
      type: 'tool/call',
      data: { name: 'pwsh', arguments: JSON.stringify({ command: 'echo configure-tablet' }) },
      time: 3,
    })
    service.captureEvent(session, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '已经配置好了。' }] } },
      time: 4,
    })
    service.captureEvent(session, { type: 'turn/end', data: { turn: 1 }, time: 5 })

    assert.equal(store.getTurns().length, 1)
    const turn = store.getTurns()[0]
    assert.equal(turn.user, '把平板配置成服务器')
    assert.equal(turn.assistant, '已经配置好了。')
    assert.equal(turn.tools[0].name, 'pwsh')
    assert.match(turn.tools[0].args, /configure-tablet/)

    const reopened = new HandoffStore({ dir: store.dir, logger: silent })
    assert.equal(reopened.getTurns().length, 1)
    assert.equal(reopened.getTurns()[0].user, '把平板配置成服务器')
  } finally {
    await cleanup()
  }
})

test('identical turns in one session are both retained', async () => {
  const { store, service, cleanup } = await setup(() => mergeReply({ changed: false }))
  try {
    const session = { id: 'dup-1', header: {} }
    for (const turn of [1, 2]) {
      service.captureEvent(session, { type: 'turn/start', data: { turn }, time: turn })
      service.captureEvent(session, {
        type: 'user/message',
        data: { role: 'user', source: { kind: 'user' }, content: '继续' },
        time: turn,
      })
      service.captureEvent(session, {
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: '好的。' }] } },
        time: turn,
      })
      service.captureEvent(session, { type: 'turn/end', data: { turn }, time: turn })
    }
    assert.equal(store.getTurns().length, 2, 'two separate turns with identical text should both be stored')
  } finally {
    await cleanup()
  }
})

test('backfill reads closed sessions and bootstraps live-session history while skipping subagent and migration records', async () => {
  const { store, service, cleanup } = await setup(() => mergeReply({ changed: false }), { autoBackfill: true })
  try {
    const records = [
      { header: { id: 'closed-1', createdAt: iso }, live: false, formatStatus: 'current' },
      { header: { id: 'live-1', createdAt: iso }, live: true, formatStatus: 'current' },
      { header: { id: 'sub-1', createdAt: iso, origin: 'subagent' }, live: false, formatStatus: 'current' },
      { header: { id: 'old-1', createdAt: iso }, live: false, formatStatus: 'migration-required' },
    ]
    let listCalls = 0
    service.setSessionQuery({
      async listSessions() {
        listCalls += 1
        return records
      },
      async readSurface(id) {
        assert.ok(id === 'closed-1' || id === 'live-1', `unexpected readSurface id: ${id}`)
        return {
          events: [
            { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: id === 'closed-1' ? '把平板配置成服务器' : '把旧平板改成测试机' }] }, time: 1 },
            { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: id === 'closed-1' ? '配置完成' : '旧平板历史补录成功' }] } }, time: 2 },
            { type: 'tool/result', data: { message: { content: [{ type: 'text', text: 'hidden tool output' }] } }, time: 3 },
          ],
        }
      },
    })
    const status = await service.waitForBackfill()
    assert.equal(listCalls, 1)
    assert.equal(status.running, false)
    assert.equal(status.error, null)
    assert.equal(status.scanned, 2)
    assert.equal(status.bootstrappedLive, 1)
    assert.equal(status.skippedLive, 0)
    assert.equal(store.getTurns().length, 2)
    assert.ok(store.getTurns().some(turn => turn.user === '把平板配置成服务器' && turn.tools.length === 0))
    assert.ok(store.getTurns().some(turn => turn.user === '把旧平板改成测试机' && turn.origin === 'backfill'))
  } finally {
    await cleanup()
  }
})

test('new topic creates a card; a cached lookup with no new turns does not call the API again', async () => {
  const { api, store, service, cleanup } = await setup(entry => {
    const payload = payloadOf(entry)
    return mergeReply(card({ title: payload.currentCard ? '平板' : '平板' }))
  })
  try {
    addTurn(store, 's1', '把平板配置成服务器', '配置完成')
    const first = await service.handleTool({ query: '平板' }, { agent: { id: 'reader-1' } })
    assert.match(first, /Topic handoff: 平板/)
    assert.match(first, /Status: 可用（服务器）/)
    assert.match(first, /Current facts:/)
    assert.doesNotMatch(first, /第 1 天：通过 USB/)
    assert.equal(api.requests.length, 1)

    const second = await service.handleTool({ query: '平板' }, { agent: { id: 'reader-1' } })
    assert.match(second, /Status: 可用（服务器）/)
    assert.equal(api.requests.length, 1)
  } finally {
    await cleanup()
  }
})

test('new records rewrite the current status and preserve historical detail', async () => {
  const { api, store, service, cleanup } = await setup(entry => {
    const payload = payloadOf(entry)
    if (!payload.currentCard) return mergeReply(card())
    if (payload.newRecords.some(turn => `${turn.user} ${turn.assistant}`.includes('root 失败'))) {
      return mergeReply(card({
        status: '已停用（变砖）',
        summary: 'root 失败的平板',
        facts: ['root 失败，设备已变砖'],
        changes: ['设为服务器', 'root 失败变砖'],
      }))
    }
    return mergeReply({ changed: false, reason: 'no durable new facts' })
  })
  try {
    addTurn(store, 's1', '把平板配置成服务器', '配置完成')
    await service.handleTool({ query: '平板' }, { agent: { id: 'reader-1' } })
    const before = Object.values(store.cards)[0]
    assert.equal(before.status, '可用（服务器）')

    addTurn(store, 's2', 'root 平板', 'root 失败，设备已变砖')
    const result = await service.handleTool({ query: '平板' }, { agent: { id: 'reader-2' } })
    assert.match(result, /Status: 已停用（变砖）/)
    assert.doesNotMatch(result, /Status: 可用/)
    assert.match(result, /Further details available on request/)
    const after = store.getCard(before.id)
    assert.equal(after.revision, 2)
    assert.equal(after.versions.length, 1)
    assert.equal(after.details[0].title, '连接方式')
    assert.equal(api.requests.length, 2)
  } finally {
    await cleanup()
  }
})

test('detail lookup returns stored historical detail and current status', async () => {
  const { store, service, cleanup } = await setup(() => mergeReply(card()))
  try {
    addTurn(store, 's1', '把平板配置成服务器', '配置完成')
    await service.handleTool({ query: '平板' }, { agent: { id: 'reader-1' } })
    const detail = await service.handleTool({ query: '平板', detail: '连接方式' }, { agent: { id: 'reader-1' } })
    assert.match(detail, /Topic handoff detail: 平板 \/ 连接方式/)
    assert.match(detail, /This is stored historical detail, not the current status/)
    assert.match(detail, /Current status: 可用（服务器）/)
    assert.match(detail, /通过 USB 连接电脑/)
  } finally {
    await cleanup()
  }
})

test('a query with no matching records does not create a card or call the API', async () => {
  const { api, store, service, cleanup } = await setup(() => mergeReply(card()))
  try {
    addTurn(store, 's1', '做游戏项目', '开始做游戏')
    const result = await service.handleTool({ query: '平板' }, { agent: { id: 'reader-1' } })
    assert.match(result, /No handoff card or earlier-session records found/)
    assert.equal(Object.keys(store.cards).length, 0)
    assert.equal(api.requests.length, 0)
  } finally {
    await cleanup()
  }
})

test('a lexically overlapping but unrelated query does not call the merge API', async () => {
  const { api, store, service, cleanup } = await setup(() => mergeReply({ changed: false, reason: 'unrelated' }))
  try {
    addTurn(store, 's1', '苹果很好吃', '适合做水果沙拉')
    const result = await service.handleTool({ query: '苹果手机怎么样' }, { agent: { id: 'reader-1' } })
    assert.match(result, /No handoff card or earlier-session records found|No durable handoff information/)
    assert.equal(api.requests.length, 0, 'semantically unrelated query should not spend a merge API call')
  } finally {
    await cleanup()
  }
})

test('archiving a card prevents the same topic from being served again', async () => {
  const { api, store, service, cleanup } = await setup(() => mergeReply(card()))
  try {
    addTurn(store, 's1', '把平板配置成服务器', '配置完成')
    await service.handleTool({ query: '平板' }, { agent: { id: 'reader-1' } })
    const original = Object.values(store.cards)[0]
    await service.archiveCard(original.id, true)
    assert.equal(store.getCard(original.id).archived, true)

    const result = await service.handleTool({ query: '平板' }, { agent: { id: 'reader-2' } })
    assert.equal(Object.values(store.cards).filter(item => !item.archived).length, 0,
      `archived topic was regenerated; tool returned: ${result.slice(0, 120)}`)
    assert.equal(api.requests.length, 1, 'an archived topic must not be regenerated from its old turns')
  } finally {
    await cleanup()
  }
})

test('editing a card can remove an alias', async () => {
  const { store, service, cleanup } = await setup(() => mergeReply({ changed: false }))
  try {
    store.putCard({
      id: 'edit-1',
      title: '平板',
      aliases: ['tab', '平板电脑'],
      status: '可用',
      summary: '一台平板',
      facts: ['事实'],
      changes: [],
      details: [],
      links: [],
      archived: false,
      revision: 1,
    })
    const updated = await service.saveCardEdits('edit-1', { aliases: ['tab'], status: '', summary: '' })
    assert.deepEqual(updated.aliases, ['tab'])
    assert.equal(updated.status, '')
    assert.equal(updated.summary, '')
  } finally {
    await cleanup()
  }
})

test('archiving during an in-flight refresh is not overwritten by the refresh result', async () => {
  let release
  let started
  const gate = new Promise(resolve => { release = resolve })
  const hit = new Promise(resolve => { started = resolve })
  const { store, service, cleanup } = await setup(async () => {
    started()
    await gate
    return mergeReply(card({
      status: '已停用（变砖）',
      summary: 'root 失败的平板',
      facts: ['root 失败，设备已变砖'],
      changes: ['root 失败变砖'],
    }))
  })
  try {
    store.putCard({
      id: 'race-1',
      title: '平板',
      aliases: [],
      status: '可用（服务器）',
      summary: '一台平板',
      facts: ['型号 A1'],
      changes: [],
      details: [],
      links: [],
      archived: false,
      revision: 1,
    })
    addTurn(store, 's2', 'root 平板', 'root 失败，设备已变砖')
    const pending = service.handleTool({ query: '平板' }, { agent: { id: 'reader-2' } })
    await hit
    const archiving = service.archiveCard('race-1', true)
    release()
    await pending
    await archiving
    assert.equal(store.getCard('race-1').archived, true, 'archive must win over an in-flight merge')
  } finally {
    release()
    await cleanup()
  }
})

test('merge API receives only short summaries, without raw secrets', async () => {
  const { api, store, service, cleanup } = await setup(() => mergeReply({ changed: false, reason: 'no durable facts' }))
  try {
    const fakeUserSecret = 'FAKE_USER_SECRET_9f2c1d'
    const fakeToolSecret = 'FAKE_TOOL_SECRET_7b4a8e'
    addTurn(
      store,
      's1',
      `把平板配置成服务器，顺便记下 ${fakeUserSecret}`,
      `已配置完成，密钥是 ${fakeUserSecret}`,
      [{ name: 'pwsh', args: JSON.stringify({ command: `echo ${fakeToolSecret}` }) }],
    )
    await service.handleTool({ query: '平板' }, { agent: { id: 'reader-1' } })
    assert.equal(api.requests.length, 1)
    const sent = api.requests[0].body.messages[1].content
    assert.doesNotMatch(sent, /FAKE_USER_SECRET_9f2c1d/)
    assert.doesNotMatch(sent, /FAKE_TOOL_SECRET_7b4a8e/)
  } finally {
    await cleanup()
  }
})

test('disabled API with pending records fails instead of returning a stale card', async () => {
  const { api, store, service, cleanup } = await setup(() => mergeReply(card()), { apiEnabled: false })
  try {
    store.putCard({
      id: 'disabled-1',
      title: '平板',
      aliases: [],
      status: '可用',
      summary: '一台平板',
      facts: ['旧事实'],
      changes: [],
      details: [],
      links: [],
      archived: false,
      revision: 1,
    })
    addTurn(store, 's1', '平板又出问题了', '变砖了')
    await assert.rejects(
      () => service.handleTool({ query: '平板' }, { agent: { id: 'reader-1' } }),
      /主题交接 API 已被关闭|API_DISABLED/,
    )
    assert.equal(api.requests.length, 0)
  } finally {
    await cleanup()
  }
})

test('a reader notice contains the revision but not the new card facts', async () => {
  const injected = []
  const { store, service, cleanup } = await setup(entry => {
    const payload = payloadOf(entry)
    if (!payload.currentCard) return mergeReply(card())
    return mergeReply(card({
      status: '已停用（变砖）',
      summary: 'root 失败的平板',
      facts: ['root 失败，设备已变砖'],
      changes: ['root 失败变砖'],
    }))
  })
  try {
    service.setAgents({
      get(id) {
        return id === 'reader-1'
          ? { inject(message) { injected.push(message) } }
          : undefined
      },
    })
    addTurn(store, 's1', '把平板配置成服务器', '配置完成')
    await service.handleTool({ query: '平板' }, { agent: { id: 'reader-1' } })
    addTurn(store, 's2', 'root 平板', 'root 失败，设备已变砖')
    await service.handleTool({ query: '平板' }, { agent: { id: 'reader-2' } })

    assert.equal(injected.length, 1)
    const text = injected[0].content.map(block => block.text).join('')
    assert.match(text, /revision 2/)
    assert.doesNotMatch(text, /已停用|变砖|root 失败/)
  } finally {
    await cleanup()
  }
})

test('a natural short query still finds an old topic after stricter matching', async () => {
  const { api, store, service, cleanup } = await setup(() => mergeReply(card()))
  try {
    addTurn(store, 's1', '把平板配置成服务器', '配置完成')
    const result = await service.handleTool({ query: '帮我看看平板' }, { agent: { id: 'reader-1' } })
    assert.match(result, /Topic handoff: 平板/)
    assert.equal(api.requests.length, 1)
  } finally {
    await cleanup()
  }
})

test('a lookup-only turn does not become a new record on the next lookup', async () => {
  const { api, store, service, cleanup } = await setup(() => mergeReply({ changed: false, reason: 'no new facts' }))
  try {
    store.putCard({
      id: 'lookup-1',
      title: '平板',
      aliases: [],
      status: '已停用（变砖）',
      summary: 'root 失败的平板',
      facts: ['root 失败，设备已变砖'],
      changes: [],
      details: [],
      links: [],
      archived: false,
      revision: 1,
    })
    const session = { id: 'reader-1', header: {} }
    await service.handleTool({ query: '平板' }, { agent: { id: 'reader-1' } })

    service.captureEvent(session, { type: 'turn/start', data: { turn: 1 }, time: 1 })
    service.captureEvent(session, {
      type: 'user/message',
      data: { role: 'user', source: { kind: 'user' }, content: '平板现在怎么样' },
      time: 2,
    })
    service.captureEvent(session, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'Status: 已停用（变砖）' }] } },
      time: 3,
    })
    service.captureEvent(session, { type: 'turn/end', data: { turn: 1 }, time: 4 })

    assert.equal(store.getTurns().length, 1)
    assert.equal(store.getTurns()[0].lookupOnly, true)
    await service.handleTool({ query: '平板' }, { agent: { id: 'reader-2' } })
    assert.equal(api.requests.length, 0, 'a pure lookup/restatement must not spend another merge call')
  } finally {
    await cleanup()
  }
})

test('stored turn secrets are redacted on load and the turns file is rewritten', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'topic-handoff-scrub-'))
  try {
    const rawTurn = {
      id: 1,
      key: 'legacy-key',
      sessionId: 'legacy-session',
      turn: 1,
      time: iso,
      user: '密码：hunter2',
      assistant: 'OPENAI_API_KEY=sk-secret123456',
      tools: [{ name: 'pwsh', args: 'echo FAKE_TOOL_SECRET_7b4a8e' }],
      followed: [],
      origin: 'live',
    }
    await writeFile(path.join(dir, 'turns.jsonl'), `${JSON.stringify(rawTurn)}\n`, 'utf8')
    const store = new HandoffStore({ dir, logger: silent })
    const turn = store.getTurns()[0]
    assert.doesNotMatch(turn.user, /hunter2/)
    assert.doesNotMatch(turn.assistant, /sk-secret123456/)
    assert.doesNotMatch(turn.tools[0].args, /FAKE_TOOL_SECRET/)
    const rewritten = await readFile(path.join(dir, 'turns.jsonl'), 'utf8')
    assert.doesNotMatch(rewritten, /hunter2|sk-secret123456|FAKE_TOOL_SECRET/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('long phrases need real coverage instead of two stray bigrams', () => {
  assert.equal(queryTurnMatch('测试主题交接插件效果', '测试一下这个插件，效果不错'), false,
    '测试 + 插件/效果 alone must not match the whole topic phrase')
  assert.equal(queryTurnMatch('测试主题交接插件效果', '主题已切换，插件也换了'), false)
  assert.equal(queryTurnMatch('测试主题交接插件效果', '整理「测试主题交接插件效果」的记录'), true)
  assert.equal(queryTurnMatch('苹果手机怎么样', '苹果很好吃'), false)
  assert.equal(queryTurnMatch('苹果手机怎么样', '苹果手机信号不错'), true)
  assert.equal(queryTurnMatch('平板 root', 'root 平板失败'), true)
  assert.equal(queryTurnMatch('平板 root', '平板很流畅'), false)
  assert.equal(queryTurnMatch('平板服务器', '我关了梯子后 Failed to fetch，服务还在，面板服务也正常'), false,
    '服务器 / 面板服务 must not add up to 平板服务器')
  assert.equal(queryTurnMatch('平板服务器', '把平板服务器重新配一下'), true)
  assert.equal(queryTurnMatch('光猫 MC服务器', '这台闲置光猫以前没当服务器用，只当路由器'), false,
    '光猫 + 服务器 alone must not satisfy a query that explicitly says MC')
  assert.equal(queryTurnMatch('光猫 MC服务器', '光猫上跑了 MC 服务器，端口 25565'), true)
  assert.equal(queryTurnMatch('Minecraft 服务端', 'mcp 服务端和它无关'), false,
    'mc must not match inside mcp')
})

test('a generic long phrase does not pull unrelated sessions into a new card', async () => {
  const { api, store, service, cleanup } = await setup(() => mergeReply(card({
    title: '测试主题交接插件效果',
    status: '仅一条相关记录',
    summary: '插件验收',
    facts: ['只整理真正相关的轮次'],
    changes: [],
  })))
  try {
    addTurn(store, 's1', '今天测试一下这个插件，看看效果怎么样', '界面效果不错，测试通过')
    addTurn(store, 's2', '主题颜色换成深色', '主题已调整')
    addTurn(store, 's3', '把平板 root 了', 'root 失败')
    addTurn(store, 's-genuine', '请整理「测试主题交接插件效果」这条会话', '结论：插件已安装，待配置 API')
    const result = await service.handleTool({ query: '测试主题交接插件效果' }, { agent: { id: 'reader-1' } })
    assert.match(result, /Topic handoff: 测试主题交接插件效果/)
    assert.equal(api.requests.length, 1)
    const sent = payloadOf(api.requests[0])
    assert.deepEqual(sent.newRecords.map(turn => turn.user), ['请整理「测试主题交接插件效果」这条会话'])
    assert.equal(Object.keys(store.cards).length, 1)
  } finally {
    await cleanup()
  }
})

test('an existing generic-titled card is refreshed only by turns naming the whole topic', async () => {
  const { api, store, service, cleanup } = await setup(() => mergeReply({ changed: false, reason: 'nothing new' }))
  try {
    store.putCard({
      id: 'generic-1',
      title: '测试主题交接插件效果',
      aliases: [],
      status: '已安装',
      summary: '测试主题',
      facts: [],
      changes: [],
      details: [],
      links: [],
      archived: false,
      revision: 1,
    })
    addTurn(store, 's1', '测试一下插件效果', '测试通过，效果不错')
    addTurn(store, 's2', '换个主题，装个插件', '主题已切换')
    const cached = await service.handleTool({ query: '测试主题交接插件效果' }, { agent: { id: 'reader-1' } })
    assert.match(cached, /Status: 已安装/)
    assert.equal(api.requests.length, 0, 'incidental 测试/插件/主题/效果 mentions must not trigger a refresh')
    addTurn(store, 's3', '整理「测试主题交接插件效果」', '没有新增状态')
    await service.handleTool({ query: '测试主题交接插件效果' }, { agent: { id: 'reader-2' } })
    assert.equal(api.requests.length, 1)
    const sent = payloadOf(api.requests[0])
    assert.equal(sent.newRecords.length, 1)
    assert.match(sent.newRecords[0].user, /测试主题交接插件效果/)
  } finally {
    await cleanup()
  }
})

test('a large backlog spends at most one model call per lookup and prefers the newest turns', async () => {
  const { api, store, service, cleanup } = await setup(() => mergeReply(card()), { maxTurnsPerMerge: 2 })
  try {
    for (let i = 1; i <= 5; i += 1) addTurn(store, `s${i}`, `平板记录 ${i}`, `状态 ${i}`)
    const result = await service.handleTool({ query: '平板' }, { agent: { id: 'reader-1' } })
    assert.match(result, /Topic handoff: 平板/)
    assert.equal(api.requests.length, 1, 'one lookup must make a single model call even when candidates span several batches')
    const payload = payloadOf(api.requests[0])
    assert.equal(payload.newRecords.length, 2)
    assert.deepEqual(payload.newRecords.map(turn => turn.user), ['平板记录 4', '平板记录 5'])
    const cardRecord = Object.values(store.cards)[0]
    assert.equal(service.findTurnCandidatesForCard(cardRecord).length, 0, 'handled backlog must not keep re-triggering refreshes')
    await service.handleTool({ query: '平板' }, { agent: { id: 'reader-2' } })
    assert.equal(api.requests.length, 1)
  } finally {
    await cleanup()
  }
})

test('an alias built from common compounds is not matched by stray substrings', async () => {
  const { api, store, service, cleanup } = await setup(() => mergeReply({ changed: false, reason: 'unrelated' }))
  try {
    store.putCard({
      id: 'alias-1',
      title: '荣耀平板 V7',
      aliases: ['平板服务器', '平板'],
      status: '可用',
      summary: '一台平板',
      facts: ['事实'],
      changes: [],
      details: [],
      links: [],
      archived: false,
      revision: 1,
    })
    addTurn(store, 's1', '我关了梯子后 Failed to fetch', '服务还在，面板服务也正常，控制面板服务有点慢')
    const result = await service.handleTool({ query: '荣耀平板 V7' }, { agent: { id: 'reader-1' } })
    assert.match(result, /Status: 可用/)
    assert.equal(api.requests.length, 0, '服务/面板服务 substrings must not trigger a refresh through the 平板服务器 alias')
  } finally {
    await cleanup()
  }
})

test('an all-empty rewrite with unchanged headline does not wipe facts, details or links', async () => {
  const { api, store, service, cleanup } = await setup(() => mergeReply({
    changed: true,
    title: '平板',
    status: '可用（服务器）',
    summary: '一台通过电脑连接的平板服务器',
    facts: [],
    changes: [],
    details: [],
    links: [],
    reason: 'model returned empty lists',
  }))
  try {
    store.putCard({
      id: 'guard-1',
      title: '平板',
      aliases: [],
      status: '可用（服务器）',
      summary: '一台通过电脑连接的平板服务器',
      facts: ['型号 A1', 'IP 10.0.0.5'],
      changes: ['设为服务器'],
      details: [{ title: '连接方式', content: 'USB' }],
      links: [{ topic: 'ECS', note: '备份任务会用到' }],
      archived: false,
      revision: 1,
    })
    addTurn(store, 's1', '平板又出问题了？', '看看')
    const result = await service.handleTool({ query: '平板' }, { agent: { id: 'reader-1' } })
    assert.equal(api.requests.length, 1)
    const kept = store.getCard('guard-1')
    assert.equal(kept.revision, 1, 'a destructive empty rewrite must not create a new revision')
    assert.equal(kept.facts.length, 2)
    assert.equal(kept.details.length, 1)
    assert.equal(kept.links.length, 1)
    assert.match(result, /Current facts:/)
    await service.handleTool({ query: '平板' }, { agent: { id: 'reader-2' } })
    assert.equal(api.requests.length, 1, 'rejected rewrite still advances cursors')
  } finally {
    await cleanup()
  }
})

test('changed=false with empty arrays still cannot wipe an existing card', async () => {
  const { api, store, service, cleanup } = await setup(() => mergeReply({
    changed: false,
    title: '平板',
    status: '平板已变砖，只剩屏幕',
    summary: '荣耀平板 V7 报废，改用小主机',
    facts: [],
    changes: [],
    details: [],
    links: [],
    aliases: ['平板替代品'],
    reason: 'no durable new facts',
  }))
  try {
    store.putCard({
      id: 'guard-2',
      title: '平板',
      aliases: ['平板'],
      status: '平板已变砖，只剩屏幕',
      summary: '荣耀平板 V7 报废，改用小主机',
      facts: ['替代小主机：8GB 内存 / 128GB SSD'],
      changes: ['已购买替代小主机'],
      details: [{ title: '小主机接替方案', content: '待装 Linux' }],
      links: [{ topic: '迷你主机', note: '替代平板的服务器' }],
      archived: false,
      revision: 1,
    })
    addTurn(store, 's1', '关于平板替代品的配置，查一下', '小主机 8GB 内存')
    const result = await service.handleTool({ query: '平板' }, { agent: { id: 'reader-1' } })
    assert.equal(api.requests.length, 1)
    const kept = store.getCard('guard-2')
    assert.equal(kept.revision, 1, 'changed=false must not turn an empty payload into a new revision')
    assert.deepEqual(kept.facts, ['替代小主机：8GB 内存 / 128GB SSD'])
    assert.equal(kept.changes.length, 1)
    assert.equal(kept.details.length, 1)
    assert.equal(kept.links.length, 1)
    assert.deepEqual(kept.aliases, ['平板'])
    assert.match(result, /Current facts:/)
    await service.handleTool({ query: '平板' }, { agent: { id: 'reader-2' } })
    assert.equal(api.requests.length, 1, 'rejected rewrite still advances cursors')
  } finally {
    await cleanup()
  }
})

test('any payload without changed=true is a complete no-op for an existing card', () => {
  const base = {
    title: '平板',
    aliases: ['平板'],
    status: '原状态',
    summary: '原摘要',
    facts: ['原要点'],
    changes: ['原变化'],
    details: [{ title: '原细节', content: '原内容' }],
    links: [{ topic: '原主题', note: '原说明' }],
  }
  const explicitFalse = sanitizeMergeResult({
    changed: false,
    title: '被改名',
    aliases: ['别的名字'],
    status: '新状态',
    summary: '新摘要',
    facts: [],
    changes: [],
    details: [],
    links: [],
  }, base, '平板')
  assert.equal(explicitFalse.changed, false)
  assert.equal(explicitFalse.fields.title, '平板')
  assert.deepEqual(explicitFalse.fields.aliases, ['平板'])
  assert.equal(explicitFalse.fields.status, '原状态')
  assert.deepEqual(explicitFalse.fields.facts, ['原要点'])
  assert.deepEqual(explicitFalse.fields.details, [{ title: '原细节', content: '原内容' }])
  assert.deepEqual(explicitFalse.fields.links, [{ topic: '原主题', note: '原说明' }])

  const missingFlag = sanitizeMergeResult({ status: '新状态', facts: ['新要点'] }, base, '平板')
  assert.equal(missingFlag.changed, false)
  assert.equal(missingFlag.fields.status, '原状态')
  assert.deepEqual(missingFlag.fields.facts, ['原要点'])
})

test('merge prompt tells the model to ignore tool-debugging noise and never return partial empty cards', () => {
  const [system] = buildMergeMessages({
    card: { title: '平板', status: '变砖', summary: '平板报废', facts: ['事实'], changes: [], details: [], links: [] },
    turns: [{ sessionId: 's1', user: '测试插件', assistant: '测试平板卡片查询', tools: [] }],
    query: '平板替代品（小主机）的配置',
    now: iso,
  })
  assert.match(system.content, /NOT state changes for this topic/)
  assert.match(system.content, /handoff tool\/plugin itself/)
  assert.match(system.content, /Return changed=true ONLY if at least one current field should actually change/)
  assert.match(system.content, /DO NOT include title, aliases, status, summary, facts, changes, details, or links/)
  assert.match(system.content, /COMPLETE rewritten card/)
  assert.match(system.content, /Never send an empty facts\/changes\/details\/links array/)
  assert.match(system.content, /Prefer changed=false over inventing/)
})

test('a specific facet query points to relevant linked topics and details without dumping detail content', async () => {
  const { api, store, service, cleanup } = await setup(() => mergeReply({ changed: false, reason: 'no change' }))
  try {
    store.putCard({
      id: 'hint-1',
      title: '平板',
      aliases: ['平板'],
      status: '平板已变砖，只剩屏幕',
      summary: '平板报废后买了小主机接替',
      facts: ['替代小主机：8GB 内存 / 128GB SSD'],
      changes: ['已购买替代小主机'],
      details: [
        { title: '小主机接替平板服务器的方案草案', content: 'SECRET_DETAIL_CONTENT 待装 Linux，用 U 盘做 Live 测试兼救援盘。' },
        { title: '网络与外出使用注意', content: '外出连手机热点。' },
      ],
      links: [
        { topic: '迷你主机（替代平板的服务器）', note: '接替平板角色的 x86 小主机装机与部署话题' },
        { topic: 'topic_handoff 主题交接插件', note: '插件调试记录' },
      ],
      archived: false,
      revision: 1,
    })
    const out = await service.handleTool({ query: '平板替代品（小主机）的配置' }, { agent: { id: 'reader-1' } })
    assert.match(out, /Suggested follow-ups for this query/)
    assert.match(out, /Related topic "迷你主机（替代平板的服务器）" looks relevant/)
    assert.match(out, /Stored historical detail "小主机接替平板服务器的方案草案" looks relevant/)
    assert.doesNotMatch(out, /topic_handoff 主题交接插件" looks relevant/)
    assert.doesNotMatch(out, /网络与外出使用注意" looks relevant/)
    assert.doesNotMatch(out, /SECRET_DETAIL_CONTENT/, 'detail content must stay behind an explicit detail fetch')
    assert.equal(api.requests.length, 0)

    const plain = await service.handleTool({ query: '平板' }, { agent: { id: 'reader-2' } })
    assert.doesNotMatch(plain, /Suggested follow-ups/, 'an exact topic query needs no follow-up noise')

    const detail = await service.handleTool({
      query: '平板',
      detail: '小主机接替平板服务器的方案草案',
    }, { agent: { id: 'reader-3' } })
    assert.match(detail, /SECRET_DETAIL_CONTENT/)
    assert.doesNotMatch(detail, /Suggested follow-ups/)
  } finally {
    await cleanup()
  }
})

test('a query naming a linked topic exactly is not hijacked by a short alias inside that name', async () => {
  const linkedTopic = '迷你主机（替代平板的服务器）'
  const { api, store, service, cleanup } = await setup((entry) => {
    const payload = payloadOf(entry)
    assert.equal(payload.currentCard, null, 'the linked topic must be built as its own new card, not merged into 平板')
    return mergeReply(card({
      title: linkedTopic,
      status: '待安装 Linux',
      summary: '替代平板角色的 x86 小主机',
      facts: ['x86 2 核 4 线程 / 8GB / 128GB SSD'],
      changes: ['已购买小主机'],
      details: [{ title: '部署方案', content: 'Debian 12 或 Ubuntu Server 24.04' }],
      links: [{ topic: '平板', note: '其前身设备已变砖' }],
    }))
  })
  try {
    store.putCard({
      id: 'parent-1',
      title: '平板',
      aliases: ['平板'],
      status: '已变砖',
      summary: '平板报废',
      facts: ['只剩屏幕'],
      changes: [],
      details: [{ title: '小主机接替平板服务器的方案草案', content: '待装 Linux' }],
      links: [{ topic: linkedTopic, note: '接替平板角色的 x86 小主机' }],
      archived: false,
      revision: 1,
    })
    addTurn(store, 's1', `关于${linkedTopic}的配置`, '小主机配置：8GB 内存 / 128GB SSD')
    const out = await service.handleTool({ query: linkedTopic }, { agent: { id: 'reader-1' } })
    assert.equal(api.requests.length, 1)
    assert.match(out, new RegExp(`Topic handoff: ${linkedTopic.replace(/[()（）]/g, '.')}`))
    assert.match(out, /Status: 待安装 Linux/)
    const cards = Object.values(store.cards)
    assert.equal(cards.length, 2, 'the linked topic gets its own card')
    assert.equal(store.getCard('parent-1').revision, 1, 'the parent tablet card stays untouched')
  } finally {
    await cleanup()
  }
})

test('an unrelated query sharing one generic word with a card body does not return that card', async () => {
  const { api, store, service, cleanup } = await setup(() => mergeReply({ changed: false, reason: 'unrelated' }))
  try {
    store.putCard({
      id: 'narrow-1',
      title: '迷你主机',
      aliases: ['小主机'],
      status: '待安装 Linux',
      summary: '接替平板的小主机',
      facts: ['原平板主板已掰断，不再维修'],
      changes: [],
      details: [],
      links: [],
      archived: false,
      revision: 1,
    })
    const out = await service.handleTool({ query: '量子望远镜维修' }, { agent: { id: 'reader-1' } })
    assert.match(out, /No handoff card or earlier-session records found/)
    assert.doesNotMatch(out, /Topic handoff: 迷你主机/)
    assert.equal(api.requests.length, 0)
  } finally {
    await cleanup()
  }
})

test('a multi-term facet query can still find a card through its body text', async () => {
  const { api, store, service, cleanup } = await setup(() => mergeReply({ changed: false, reason: 'unrelated' }))
  try {
    store.putCard({
      id: 'facet-1',
      title: '个人网站',
      aliases: [],
      status: '已 HTTPS 上线',
      summary: '个人论坛',
      facts: ['ICP 备案通过', '公安联网备案待办'],
      changes: [],
      details: [{ title: '公安备案办理与免办选项', content: '在全国互联网安全管理服务平台线上提交' }],
      links: [],
      archived: false,
      revision: 1,
    })
    const out = await service.handleTool({ query: '公安备案' }, { agent: { id: 'reader-1' } })
    assert.match(out, /Topic handoff: 个人网站/)
    assert.match(out, /Status: 已 HTTPS 上线/)
    assert.match(out, /Stored historical detail "公安备案办理与免办选项" looks relevant/)
    assert.equal(api.requests.length, 0)
  } finally {
    await cleanup()
  }
})

test('live-session history bootstrap is replaced by the richer live turn instead of duplicated', async () => {
  const { store, service, cleanup } = await setup(() => mergeReply({ changed: false }), { autoBackfill: true })
  try {
    service.setSessionQuery({
      async listSessions() {
        return [{ header: { id: 'live-old', createdAt: iso }, live: true, formatStatus: 'current' }]
      },
      async readSurface() {
        return {
          events: [
            { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '查一下 MC 服务器' }] }, time: 100 },
            { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '先看配置' }] } }, time: 101 },
          ],
        }
      },
    })
    const status = await service.waitForBackfill()
    assert.equal(status.bootstrappedLive, 1)
    assert.equal(store.getTurns().length, 1)
    assert.equal(store.getTurns()[0].origin, 'backfill')

    const session = { id: 'live-old', header: {} }
    service.captureEvent(session, { type: 'turn/start', data: { turn: 1 }, time: 100 })
    service.captureEvent(session, { type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '查一下 MC 服务器' }] }, time: 100 })
    service.captureEvent(session, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '先看配置' }] } }, time: 101 })
    service.captureEvent(session, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '服务器在线 0/8' }] } }, time: 102 })
    service.captureEvent(session, { type: 'tool/call', data: { name: 'pwsh', arguments: JSON.stringify({ command: 'ping mc' }) }, time: 103 })
    service.captureEvent(session, { type: 'turn/end', data: { turn: 1 }, time: 104 })

    const turns = store.getTurns()
    assert.equal(turns.length, 1, 'snapshot turn must be replaced by the live turn, not duplicated')
    assert.equal(turns[0].origin, 'live')
    assert.equal(turns[0].assistant, '先看配置\n\n服务器在线 0/8')
    assert.equal(turns[0].tools.length, 1)

    const reopened = new HandoffStore({ dir: store.dir, logger: silent })
    assert.equal(reopened.getTurns().length, 1)
    assert.equal(reopened.getTurns()[0].tools.length, 1)
    assert.equal(reopened.getTurns()[0].assistant, '先看配置\n\n服务器在线 0/8')
  } finally {
    await cleanup()
  }
})

test('a completed backfill still bootstraps previously skipped live sessions on the next startup', async () => {
  const { store, service, cleanup } = await setup(() => mergeReply({ changed: false }), { autoBackfill: true })
  try {
    store.setBackfillMeta({
      backfillCompletedAt: '2026-12-31T04:25:00.000Z',
      backfilledSessions: { 'closed-1': '2026-12-31T04:25:00.000Z' },
    })
    const read = []
    service.setSessionQuery({
      async listSessions() {
        return [
          { header: { id: 'closed-1', createdAt: iso }, live: false, formatStatus: 'current' },
          { header: { id: 'live-skipped', createdAt: iso }, live: true, formatStatus: 'current' },
        ]
      },
      async readSurface(id) {
        read.push(id)
        return {
          events: [
            { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '光猫的 MC 服务器怎么配的' }] }, time: 1000 },
            { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '用 Cuberite，端口 25565，开机自启' }] } }, time: 2000 },
          ],
        }
      },
    })
    const status = await service.waitForBackfill()
    assert.deepEqual(read, ['live-skipped'], 'already-backfilled closed session is skipped; the previously skipped live session is imported')
    assert.equal(status.bootstrappedLive, 1)
    assert.equal(store.getTurns().length, 1)
    assert.equal(store.getTurns()[0].sessionId, 'live-skipped')
  } finally {
    await cleanup()
  }
})

test('a backfill snapshot does not duplicate a turn already captured live', async () => {
  const { store, service, cleanup } = await setup(() => mergeReply({ changed: false }), { autoBackfill: true })
  try {
    const session = { id: 'live-3', header: {} }
    service.captureEvent(session, { type: 'turn/start', data: { turn: 1 }, time: 1000 })
    service.captureEvent(session, { type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: '光猫 MC 服务器在运行吗' }, time: 1000 })
    service.captureEvent(session, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '运行中，0/8 在线' }] }, turn: 1 }, time: 2000 })
    service.captureEvent(session, { type: 'turn/end', data: { turn: 1 }, time: 2001 })
    assert.equal(store.getTurns().length, 1)
    assert.equal(store.getTurns()[0].origin, 'live')

    service.setSessionQuery({
      async listSessions() {
        return [{ header: { id: 'live-3', createdAt: iso }, live: true, formatStatus: 'current' }]
      },
      async readSurface() {
        return {
          events: [
            { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '光猫 MC 服务器在运行吗' }] }, time: 1000 },
            { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '运行中，0/8 在线' }] } }, time: 2000 },
          ],
        }
      },
    })
    const status = await service.waitForBackfill()
    assert.equal(status.bootstrappedLive, 1)
    assert.equal(store.getTurns().length, 1, 'existing live turn must suppress the snapshot duplicate')
    assert.equal(store.getTurns()[0].origin, 'live')
  } finally {
    await cleanup()
  }
})

test('a card that merely mentions another device in facts or detail titles cannot steal a new topic', async () => {
  const { api, store, service, cleanup } = await setup((entry) => {
    const payload = payloadOf(entry)
    assert.equal(payload.currentCard, null, 'the MC server topic must be created as its own card')
    return mergeReply(card({
      title: '光猫 MC 服务器',
      status: '运行中',
      summary: '运行在光猫上的 Cuberite Minecraft 服务器',
      facts: ['端口 25565', 'Cuberite 1.12.2'],
      changes: ['已设置开机自启'],
      details: [{ title: '运行状态', content: '0/8 在线，TPS 20' }],
      links: [{ topic: '光猫', note: '宿主设备' }],
    }))
  })
  try {
    store.putCard({
      id: 'mini-1',
      title: '迷你主机（替代平板的服务器）',
      aliases: ['小主机'],
      status: '待装 Linux',
      summary: '接替平板的 x86 小主机',
      facts: ['闲置的九联 UNG153H 光猫不能替代平板当服务器'],
      changes: [],
      details: [{ title: '九联 UNG153H 闲置光猫（已 root）', content: '只能当备用 AP' }],
      links: [{ topic: '平板', note: '原服务器' }],
      archived: false,
      revision: 1,
    })
    addTurn(store, 's1', '光猫的 MC 服务器怎么搭的', '在光猫上装了 Cuberite，端口 25565，已设开机自启')
    const out = await service.handleTool({ query: '光猫 mc服务器 minecraft' }, { agent: { id: 'reader-1' } })
    assert.equal(api.requests.length, 1)
    assert.match(out, /Topic handoff: 光猫 MC 服务器/)
    assert.match(out, /Status: 运行中/)
    assert.equal(store.getCard('mini-1').revision, 1, 'the unrelated mini-PC card stays untouched')
    assert.equal(Object.keys(store.cards).length, 2, 'the MC server gets its own card')
  } finally {
    await cleanup()
  }
})

test('topic label variants differing only by spaces, possessive 的 or a suffix reuse the same card', async () => {
  const { api, store, service, cleanup } = await setup(() => mergeReply({ changed: false, reason: 'no change' }))
  try {
    store.putCard({
      id: 'mc-1',
      title: '光猫 MC 服务器（Cuberite）',
      aliases: ['光猫 MC 服务器（Cuberite）', '光猫MC服务器', 'ONT-MC'],
      status: '运行中',
      summary: '光猫上的 Minecraft 服务端',
      facts: ['Cuberite 1.12.2，端口 25565 运行中'],
      changes: [],
      details: [{ title: '开机自启验证与注意事项', content: 'reboot 后约 2 分钟自动开服' }],
      links: [],
      archived: false,
      revision: 1,
    })
    for (const query of ['光猫的mc服务器在运行吗', '光猫MC服务器', '光猫 MC 服务器', '光猫MC服务器运行状态查询']) {
      const out = await service.handleTool({ query }, { agent: { id: 'reader-1' } })
      assert.match(out, /Topic handoff: 光猫 MC 服务器（Cuberite）/, `query ${query} should reuse the existing card`)
      assert.equal(api.requests.length, 0, `cached card lookup for ${query} must not call the API`)
    }
    assert.equal(Object.keys(store.cards).length, 1, 'no duplicate card is created for label variants')
  } finally {
    await cleanup()
  }
})

test('raw archive scan extracts every turn with tools while skipping reminders and hidden reasoning', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'topic-handoff-archive-'))
  const sessionsDir = path.join(base, 'sessions')
  const sessionId = 'raw-full-1'
  const sessionDir = path.join(sessionsDir, 'workspace-a', sessionId)
  await mkdir(sessionDir, { recursive: true })
  const baseMs = 1798696800000
  const events = [
    { type: 'session', version: 4, id: sessionId, createdAt: baseMs, cwd: 'X:/demo' },
    { type: 'turn/start', time: baseMs + 1000, data: { turn: 1 } },
    { type: 'user/message', time: baseMs + 1100, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '把光猫做成 MC 服务器' }] } },
    { type: 'user/message', time: baseMs + 1200, data: { source: { kind: 'dsh-system-reminder' }, content: [{ type: 'text', text: 'REMINDER SHOULD BE SKIPPED' }] } },
    { type: 'assistant/message', time: baseMs + 2000, data: { turn: 1, message: { content: [{ type: 'reasoning', text: 'HIDDEN_REASONING' }, { type: 'text', text: '先检查环境' }] } } },
    { type: 'tool/call', time: baseMs + 2100, data: { name: 'pwsh', arguments: JSON.stringify({ command: 'echo FAKE_TOOL_SECRET_7b4a8e' }) } },
    { type: 'tool/call', time: baseMs + 2200, data: { name: 'topic_handoff', arguments: JSON.stringify({ query: '平板' }) } },
    { type: 'assistant/message', time: baseMs + 3000, data: { turn: 1, message: { content: [{ type: 'text', text: '配置完成，端口 25565' }] } } },
    { type: 'turn/end', time: baseMs + 4000, data: { turn: 1 } },
    { type: 'turn/start', time: baseMs + 5000, data: { turn: 2 } },
    { type: 'user/message', time: baseMs + 5100, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '现在 TPS 多少' }] } },
    { type: 'assistant/message', time: baseMs + 6000, data: { turn: 2, message: { content: [{ type: 'text', text: 'TPS 20' }] } } },
    { type: 'turn/end', time: baseMs + 7000, data: { turn: 2 } },
  ]
  const file = path.join(sessionDir, 'session.v4.jsonl.zstd')
  await writeFile(file, zlib.zstdCompressSync(Buffer.from(`${events.map(event => JSON.stringify(event)).join('\n')}\n`)))
  const { store, service, cleanup } = await setup(() => mergeReply({ changed: false }), { autoBackfill: false }, { sessionsDir })
  try {
    await service.startArchiveScan({ force: true })
    const status = await service.waitForArchive()
    assert.equal(status.scanned, 1)
    assert.equal(status.addedTurns, 2)
    assert.equal(status.failed, 0)
    assert.equal(status.error, null)
    const turns = store.getTurns()
    assert.equal(turns.length, 2)
    assert.equal(turns[0].turn, 1)
    assert.equal(turns[0].user, '把光猫做成 MC 服务器')
    assert.doesNotMatch(turns[0].user, /REMINDER SHOULD BE SKIPPED/)
    assert.match(turns[0].assistant, /先检查环境/)
    assert.match(turns[0].assistant, /配置完成，端口 25565/)
    assert.doesNotMatch(turns[0].assistant, /HIDDEN_REASONING/)
    assert.equal(turns[0].tools.length, 1)
    assert.equal(turns[0].tools[0].name, 'pwsh')
    assert.doesNotMatch(turns[0].tools[0].args, /FAKE_TOOL_SECRET_7b4a8e/)
    assert.equal(turns[0].origin, 'backfill')
    assert.equal(turns[1].turn, 2)
    assert.equal(turns[1].user, '现在 TPS 多少')
    const reopened = new HandoffStore({ dir: store.dir, logger: silent })
    assert.equal(reopened.getTurns().length, 2)

    await service.startArchiveScan({ force: false })
    const second = await service.waitForArchive()
    assert.equal(second.skipped, 1)
    assert.equal(second.addedTurns, 0)
    assert.equal(store.getTurns().length, 2)

    const updatedEvents = events.map(event => (
      event.type === 'assistant/message' && event.time === baseMs + 3000
        ? { ...event, data: { turn: 1, message: { content: [{ type: 'text', text: '配置完成，端口 25565，已启动' }] } } }
        : event
    ))
    const turnOneEnd = updatedEvents.findIndex(event => event.type === 'turn/end' && event.data?.turn === 1)
    updatedEvents.splice(turnOneEnd, 0, {
      type: 'tool/call',
      time: baseMs + 3500,
      data: { name: 'read', arguments: JSON.stringify({ file_path: '/etc/config' }) },
    })
    await writeFile(file, zlib.zstdCompressSync(Buffer.from(`${updatedEvents.map(event => JSON.stringify(event)).join('\n')}\n`)))
    await service.startArchiveScan({ force: false })
    const third = await service.waitForArchive()
    assert.equal(third.scanned, 1, 'changed raw file must be rescanned')
    assert.equal(third.addedTurns, 0)
    const enriched = store.getTurns()
    assert.equal(enriched.length, 2, 'same turn number is updated, not duplicated')
    assert.match(enriched[0].assistant, /已启动/)
    assert.equal(enriched[0].tools.length, 2)
    assert.equal(enriched[1].assistant, 'TPS 20')
  } finally {
    await cleanup()
    await rm(base, { recursive: true, force: true })
  }
})

test('raw archive dedupes surface turns, advances old cursors and leaves only newer turns pending', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'topic-handoff-archive-'))
  const sessionsDir = path.join(base, 'sessions')
  const sessionId = 'raw-dedupe-1'
  const sessionDir = path.join(sessionsDir, 'workspace-a', sessionId)
  await mkdir(sessionDir, { recursive: true })
  const oldMs = Date.parse('2026-12-31T08:00:00.000Z')
  const midMs = Date.parse('2026-12-31T09:00:00.000Z')
  const newMs = Date.parse('2026-12-31T11:00:00.000Z')
  const turnEvents = (turn, at, user, assistant) => [
    { type: 'turn/start', time: at + 100, data: { turn } },
    { type: 'user/message', time: at + 200, data: { source: { kind: 'user' }, content: [{ type: 'text', text: user }] } },
    { type: 'assistant/message', time: at + 300, data: { turn, message: { content: [{ type: 'text', text: assistant }] } } },
    { type: 'turn/end', time: at + 1000, data: { turn } },
  ]
  const events = [
    { type: 'session', version: 4, id: sessionId, createdAt: oldMs },
    ...turnEvents(1, oldMs, '平板初始化', '初始化完成'),
    ...turnEvents(2, midMs, '平板的设置', '旧设置完成'),
    ...turnEvents(3, newMs, '平板最新状态', '最新状态：运行中'),
  ]
  await writeFile(path.join(sessionDir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(`${events.map(event => JSON.stringify(event)).join('\n')}\n`)))
  const { store, service, cleanup } = await setup(() => mergeReply({ changed: false }), { autoBackfill: false }, { sessionsDir })
  try {
    store.putCard({
      id: 'archive-card-1',
      title: '平板',
      aliases: ['平板'],
      status: '旧状态',
      summary: '旧摘要',
      facts: ['旧事实'],
      changes: [],
      details: [],
      links: [],
      archived: false,
      revision: 1,
      lastCheckedAt: '2026-12-31T10:00:00.000Z',
      updatedAt: '2026-12-31T10:00:00.000Z',
    })
    // Existing visible-surface turn (no turn number, no tools) corresponding to raw turn 2.
    store.addTurn({
      sessionId,
      time: new Date(midMs + 300).toISOString(),
      user: '平板的设置',
      assistant: '旧设置完成',
      tools: [],
      origin: 'backfill',
    })
    await service.startArchiveScan({ force: true })
    const status = await service.waitForArchive()
    assert.equal(status.scanned, 1)
    assert.equal(status.addedTurns, 3, 'surface backfill turns are rebuilt from the complete raw log on the first deep scan')
    const turns = store.getTurns()
    assert.equal(turns.length, 3)
    assert.deepEqual(turns.map(turn => turn.turn), [1, 2, 3])
    assert.ok(turns.every(turn => turn.origin === 'backfill'))
    const kept = store.getCard('archive-card-1')
    assert.equal(kept.facts.length, 1)
    assert.equal(kept.updatedAt, '2026-12-31T10:00:00.000Z', 'archive scan must not rewrite card content')
    assert.equal(kept.cursors[sessionId], turns[1].id, 'cursor advances over raw turns 1 and 2 that are not newer than lastCheckedAt')
    const pending = service.findTurnCandidatesForCard(kept)
    assert.equal(pending.length, 1, 'only the raw turn newer than lastCheckedAt remains pending')
    assert.equal(pending[0].user, '平板最新状态')
  } finally {
    await cleanup()
    await rm(base, { recursive: true, force: true })
  }
})

test('raw archive rebuild keeps repeated user messages from distinct turn numbers', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'topic-handoff-archive-'))
  const sessionsDir = path.join(base, 'sessions')
  const sessionId = 'raw-repeat-1'
  const sessionDir = path.join(sessionsDir, 'workspace-a', sessionId)
  await mkdir(sessionDir, { recursive: true })
  const t1 = Date.parse('2026-12-31T08:00:00.000Z')
  const t2 = Date.parse('2026-12-31T08:05:00.000Z')
  const events = [
    { type: 'session', version: 4, id: sessionId, createdAt: t1 },
    { type: 'turn/start', time: t1, data: { turn: 1 } },
    { type: 'user/message', time: t1 + 10, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] } },
    { type: 'assistant/message', time: t1 + 20, data: { turn: 1, message: { content: [{ type: 'text', text: '好的 A' }] } } },
    { type: 'turn/end', time: t1 + 30, data: { turn: 1 } },
    { type: 'turn/start', time: t2, data: { turn: 2 } },
    { type: 'user/message', time: t2 + 10, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] } },
    { type: 'assistant/message', time: t2 + 20, data: { turn: 2, message: { content: [{ type: 'text', text: '好的 B' }] } } },
    { type: 'turn/end', time: t2 + 30, data: { turn: 2 } },
  ]
  await writeFile(path.join(sessionDir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(`${events.map(event => JSON.stringify(event)).join('\n')}\n`)))
  const { store, service, cleanup } = await setup(() => mergeReply({ changed: false }), { autoBackfill: false }, { sessionsDir })
  try {
    store.addTurn({ sessionId, time: new Date(t1 + 20).toISOString(), user: '继续', assistant: '好的 A', tools: [], origin: 'backfill' })
    await service.startArchiveScan({ force: true })
    const status = await service.waitForArchive()
    assert.equal(status.addedTurns, 2)
    const turns = store.getTurns()
    assert.equal(turns.length, 2, 'both raw turns with identical user text must be retained')
    assert.deepEqual(turns.map(turn => turn.turn), [1, 2])
    assert.deepEqual(turns.map(turn => turn.assistant), ['好的 A', '好的 B'])
  } finally {
    await cleanup()
    await rm(base, { recursive: true, force: true })
  }
})
