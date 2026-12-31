import os from 'node:os'
import path from 'node:path'
import { HandoffStore } from './lib/store.js'
import { HandoffService } from './lib/service.js'

/** One tool exposes the on-demand handoff path; all cards are fetched through it. */
export const inject = ['tools']

export const TOOL_DESCRIPTION = [
  'Look up a compact topic handoff card from earlier DSH sessions: a model-maintained summary of a device, server, project, script, configuration, decision, or unfinished work that may be spread across many past sessions.',
  'Use it only when that cross-session context is actually needed and likely to help: for example the user asks what was previously done or decided, asks for the history or current state of a named topic, or re-reading local docs and records would take several steps or miss earlier sessions.',
  'Prefer cheaper or more authoritative tools when they can answer directly: for live status, inspect the live system; for the contents of a known local file, read or search it. Do not call topic_handoff merely because a file, device, or project is mentioned, and do not make it a mandatory first step before ordinary local tools.',
  'The tool costs a round-trip and may trigger a merge API call when new records need to be distilled, so do not call it for unrelated work or for topics you already know. The card is rewritten current state, not raw transcripts. When the user asks about a more specific facet, or the result suggests a relevant detail or related topic, call again with that detail or topic only if it matters.',
  'If it returns no card or records, fall back to ordinary tools instead of repeating the same query.',
].join(' ')

export function apply(ctx) {
  const store = new HandoffStore({ logger: ctx.logger })
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const service = new HandoffService({
    ctx,
    store,
    logger: ctx.logger,
    sessionsDir: path.join(dshHome, 'sessions'),
  })

  const tool = {
    name: 'topic_handoff',
    description: TOOL_DESCRIPTION,
    host: 'independent',
    timeoutMs: 120_000,
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Short topic name, alias, or concise description of the cross-session information needed (for example "平板", "ECS build node", or "清理平板相关脚本"). Prefer the stable topic or entity name over a full question.',
        },
        detail: {
          type: 'string',
          description: 'Optional detail title exactly as listed by a card. Returns that stored historical detail instead of the current card.',
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render(_args, value) {
        return [{ type: 'text', text: String(value ?? '') }]
      },
    },
    execute(args, exec) {
      return service.handleTool(args, exec)
    },
  }

  ctx.effect(() => ctx.tools.register(tool), 'topic-handoff: model tool')

  // Live capture. The event is synchronous and the store appends small rows;
  // cards are still assembled lazily only when a session asks for one.
  ctx.on('session/event', (session, event) => {
    try {
      service.captureEvent(session, event)
    } catch (error) {
      ctx.logger?.warn?.('[topic-handoff] capture failed', error?.message ?? String(error))
    }
  })
  ctx.on('session/disposed', session => {
    try {
      service.disposeSession(session)
    } catch (error) {
      ctx.logger?.warn?.('[topic-handoff] session cleanup failed', error?.message ?? String(error))
    }
  })

  // Historical scan uses DSH's own session-query service when this profile has
  // one. A profile without it still gets live capture and the model tool.
  const existingQuery = ctx.get('sessionQuery')
  if (existingQuery !== undefined) service.setSessionQuery(existingQuery)
  ctx.inject(['sessionQuery'], scope => {
    const query = scope.sessionQuery ?? scope.get('sessionQuery')
    service.setSessionQuery(query)
    scope.effect(() => () => service.setSessionQuery(undefined), 'topic-handoff: session-query provider')
  })

  // Optional: live-card refresh notices. The tool still works without the
  // agent registry; already-open sessions simply keep the revision they read.
  ctx.inject(['agents'], scope => {
    const agents = scope.agents ?? scope.get('agents')
    service.setAgents(agents)
    scope.effect(() => () => service.setAgents(undefined), 'topic-handoff: agent registry')
  })

  // Small management page RPC channel, carried by the same connection as the
  // Web/Desktop client. The Host registry owns the channel's lifetime.
  ctx.inject(['connection', 'webServer'], scope => {
    const connection = scope.connection ?? scope.get('connection')
    if (!connection?.rpc?.handle) return
    try {
      connection.rpc.handle('/topic-handoff', async (endpoint, payload, signal) => {
        try {
          const value = await service.rpc(endpoint, payload, signal)
          return { ok: true, value }
        } catch (error) {
          return {
            ok: false,
            error: {
              code: error?.code || 'topic-handoff/error',
              message: error?.message ?? String(error),
              details: {},
            },
          }
        }
      })
    } catch (error) {
      ctx.logger?.warn?.('[topic-handoff] management channel unavailable', error?.message ?? String(error))
    }
  })

  ctx.effect(() => () => service.dispose(), 'topic-handoff: service lifetime')
}
