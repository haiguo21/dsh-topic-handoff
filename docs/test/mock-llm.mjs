import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const port = Number(process.env.MOCK_PORT || 18080)
const logFile = process.env.MOCK_LOG || path.join(os.tmpdir(), 'dsh-topic-handoff-mock.log.jsonl')
let sequence = 0
let mergeCalls = 0
let chatCalls = 0

function log(entry) {
  fs.appendFileSync(logFile, `${JSON.stringify(entry)}\n`, 'utf8')
}

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map(block => typeof block === 'string' ? block : block?.type === 'text' ? block.text ?? '' : '')
    .join('\n')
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

function mergeResult(payload) {
  const current = payload.currentCard
  if (!current) {
    return card()
  }
  const hasRoot = payload.newRecords?.some(turn =>
    /\[MOCK-ROOT\]|root\s*平板/i.test(turn.user ?? '') && /root 失败|变砖/.test(turn.assistant ?? ''))
  if (hasRoot) {
    return card({
      status: '已停用（变砖）',
      summary: 'root 失败的平板',
      facts: ['root 失败，设备已变砖'],
      changes: ['设为服务器', 'root 失败变砖'],
      details: current.details,
      links: current.links,
    })
  }
  return { changed: false, reason: 'no durable new facts' }
}

function chatMessage(body) {
  const messages = Array.isArray(body.messages) ? body.messages : []
  const last = messages[messages.length - 1]
  if (!last) return { message: { role: 'assistant', content: 'mock: no input' }, finish: 'stop' }
  const hasTools = Array.isArray(body.tools) && body.tools.length > 0
  if (!hasTools) {
    return { message: { role: 'assistant', content: '测试会话' }, finish: 'stop' }
  }
  if (last.role === 'tool') {
    const toolText = textOf(last.content)
    return {
      message: { role: 'assistant', content: `工具结果：\n${toolText}` },
      finish: 'stop',
    }
  }
  // DSH may append a separate system-reminder user message after the task.
  // Search the whole user side for the test marker instead of only the last message.
  const task = messages
    .filter(message => message.role === 'user')
    .map(message => textOf(message.content))
    .join('\n')
  if (task.includes('[MOCK-HANDOFF]')) {
    let query = '平板'
    const queryMatch = task.match(/\[MOCK-QUERY:([^\]]+)\]/)
    if (queryMatch) query = queryMatch[1]
    const detailMatch = task.match(/\[MOCK-DETAIL:([^\]]+)\]/)
    const args = detailMatch ? { query, detail: detailMatch[1] } : { query }
    return {
      message: {
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: `call_mock_${++sequence}`,
          type: 'function',
          function: { name: 'topic_handoff', arguments: JSON.stringify(args) },
        }],
      },
      finish: 'tool_calls',
    }
  }
  if (task.includes('[MOCK-ROOT]')) {
    return {
      message: { role: 'assistant', content: 'root 失败，设备已变砖。' },
      finish: 'stop',
    }
  }
  if (task.includes('[MOCK-POPULATE]')) {
    return {
      message: { role: 'assistant', content: '配置完成：型号 A1，通过电脑连接，IP 10.0.0.5。' },
      finish: 'stop',
    }
  }
  return { message: { role: 'assistant', content: `已记录：${task}` }, finish: 'stop' }
}

function sendJson(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(value))
}

function sendSse(res, value) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  })
  const base = {
    id: value.id,
    object: 'chat.completion.chunk',
    created: value.created,
    model: value.model,
  }
  const message = value.choices[0].message
  res.write(`data: ${JSON.stringify({
    ...base,
    choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
  })}\n\n`)
  if (message.content) {
    res.write(`data: ${JSON.stringify({
      ...base,
      choices: [{ index: 0, delta: { content: message.content }, finish_reason: null }],
    })}\n\n`)
  }
  if (Array.isArray(message.tool_calls)) {
    message.tool_calls.forEach((toolCall, index) => {
      res.write(`data: ${JSON.stringify({
        ...base,
        choices: [{
          index: 0,
          delta: {
            tool_calls: [{
              index,
              id: toolCall.id,
              type: 'function',
              function: { name: toolCall.function.name, arguments: toolCall.function.arguments },
            }],
          },
          finish_reason: null,
        }],
      })}\n\n`)
    })
  }
  res.write(`data: ${JSON.stringify({
    ...base,
    choices: [{ index: 0, delta: {}, finish_reason: value.choices[0].finish_reason }],
  })}\n\n`)
  res.write('data: [DONE]\n\n')
  res.end()
}

const server = http.createServer(async (req, res) => {
  let raw = ''
  for await (const chunk of req) raw += chunk
  let body = {}
  try { body = JSON.parse(raw) } catch {}

  if (req.method === 'GET' && req.url === '/stats') {
    sendJson(res, 200, { mergeCalls, chatCalls, sequence })
    return
  }

  if (req.method === 'POST' && req.url === '/merge') {
    mergeCalls += 1
    const payload = JSON.parse(body.messages?.[1]?.content ?? '{}')
    const result = mergeResult(payload)
    log({ kind: 'merge', call: mergeCalls, payload, result })
    sendJson(res, 200, {
      choices: [{ message: { role: 'assistant', content: JSON.stringify(result) } }],
    })
    return
  }

  if (req.method === 'POST' && req.url === '/v1/chat/completions') {
    chatCalls += 1
    const hasTools = Array.isArray(body.tools) && body.tools.length > 0
    const { message, finish } = chatMessage(body)
    const value = {
      id: `chatcmpl-mock-${chatCalls}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: body.model || 'mock-model',
      choices: [{ index: 0, message, finish_reason: finish }],
      usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
    }
    log({
      kind: 'chat',
      call: chatCalls,
      stream: body.stream === true,
      lastRole: body.messages?.[body.messages.length - 1]?.role,
      hasTools,
      messageCount: body.messages?.length,
      message,
      finish,
    })
    if (body.stream === true) sendSse(res, value)
    else sendJson(res, 200, value)
    return
  }

  log({ kind: 'unknown', method: req.method, url: req.url })
  sendJson(res, 404, { error: { message: `mock: unknown route ${req.method} ${req.url}` } })
})

server.listen(port, '127.0.0.1', () => {
  console.log(`mock-openai listening on http://127.0.0.1:${port}`)
  console.log(`log: ${logFile}`)
})

process.on('SIGTERM', () => server.close(() => process.exit(0)))
process.on('SIGINT', () => server.close(() => process.exit(0)))
