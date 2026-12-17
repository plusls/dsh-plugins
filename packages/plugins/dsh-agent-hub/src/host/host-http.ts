/** Hub 同源 HTTP 接口：请求经共享 schema 校验后调用宿主服务。 */

import type { Context } from '@deepseek-ai/cordis'
import type { AgentHubService } from './service.ts'
import { parseSchema } from '../shared/schema/common.ts'
import { hubActionSchema } from '../shared/schema/hub.ts'
import { HUB_ACTION_PATH, HUB_EVENTS_PATH, HUB_SESSION_PATH, HUB_STATE_PATH } from '../shared/hub-paths.ts'
import { hubEventStream } from './host-events.ts'
import './ambient.ts'

function fail(status: number, message: string): Response {
  return Response.json({ error: message }, { status, headers: { 'cache-control': 'no-store' } })
}

export { HUB_ACTION_PATH, HUB_EVENTS_PATH, HUB_SESSION_PATH, HUB_STATE_PATH }

export function registerHubHttp(ctx: Context, hub: AgentHubService): void {
  ctx.inject(['connection'], (scope) => {
    const connection = scope.get('connection')
    if (connection === undefined) return
    scope.effect(() => connection.fetch.register({
      path: HUB_STATE_PATH,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async () => Response.json(await hub.describe(), { headers: { 'cache-control': 'no-store' } }),
    }), 'agentHub.http.state')
    scope.effect(() => connection.fetch.register({
      path: HUB_EVENTS_PATH,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async (request) => new Response(hubEventStream(scope, request.signal), {
        headers: {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-store',
        },
      }),
    }), 'agentHub.http.events')
    scope.effect(() => connection.fetch.register({
      path: HUB_SESSION_PATH,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const sessionId = new URL(request.url).searchParams.get('sessionId')
        if (sessionId === null || sessionId.length === 0) return fail(400, 'sessionId is required')
        try {
          return Response.json(await hub.getSessionState(sessionId), { headers: { 'cache-control': 'no-store' } })
        } catch (error: unknown) {
          return fail(400, error instanceof Error ? error.message : 'session state failed')
        }
      },
    }), 'agentHub.http.session')
    scope.effect(() => connection.fetch.register({
      path: HUB_ACTION_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        let body: unknown
        try {
          body = await request.json()
        } catch {
          return fail(400, 'request body is not JSON')
        }
        try {
          const action = parseSchema(hubActionSchema, body, 'Agent Hub action')
          switch (action.type) {
            case 'refreshAdapters':
              return Response.json(await hub.refreshAdapters())
            case 'createCheckoutSession':
              return Response.json(await hub.createCheckoutSession(action.checkoutId))
            case 'beginPendingCheckout':
              return Response.json(await hub.beginPendingCheckout(action.workspaceId))
            case 'finalizePendingCheckout':
              return Response.json(await hub.finalizePendingCheckout(action.sessionId, action.title))
            case 'renameCheckout':
              return Response.json(await hub.renameCheckout(action.id, action.title))
            case 'setCheckoutArchived':
              return Response.json(await hub.setCheckoutArchived(
                action.id,
                action.archived,
                action.stopActivity === true ? { stopActivity: true } : {},
              ))
            case 'previewCheckoutArchive':
              return Response.json(await hub.previewCheckoutArchive(action.id))
            case 'describeCatalog':
              return Response.json(await hub.describeCatalog({
                adapterId: action.adapterId,
                ...action.checkoutId === undefined ? {} : { checkoutId: action.checkoutId },
                ...action.cwd === undefined ? {} : { cwd: action.cwd },
                ...action.model === undefined ? {} : { model: action.model },
                ...action.reasoningEffort === undefined ? {} : { reasoningEffort: action.reasoningEffort },
                config: action.config,
                signal: request.signal,
              }))
            case 'registerCheckout':
              return Response.json(await hub.registerCheckout({
                path: action.path,
                ...action.title === undefined ? {} : { title: action.title },
                ...action.workspaceId === undefined ? {} : { workspaceId: action.workspaceId },
                ...action.kind === undefined ? {} : { kind: action.kind },
              }))
            case 'configure':
              return Response.json(await hub.configureAgentState(action.sessionId, action.changes))
            case 'selectModel':
              return Response.json(await hub.selectModel(action.sessionId, {
                model: action.model,
                ...action.reasoningEffort === undefined ? {} : { reasoningEffort: action.reasoningEffort },
              }))
            case 'revert':
              return Response.json(await hub.revertAgent(action.sessionId,
                action.atSeq === undefined ? {} : { atSeq: action.atSeq }))
            case 'listSessions':
              return Response.json(await hub.listRemoteSessions(action.adapterId, {
                ...action.query === undefined ? {} : { query: action.query },
                ...action.cwd === undefined ? {} : { cwd: action.cwd },
                ...action.limit === undefined ? {} : { limit: action.limit },
              }))
            case 'importSession':
              return Response.json(await hub.importSession(action))
            case 'replaceBlankRuntime':
              return Response.json(await hub.replaceBlankRuntime({
                sessionId: action.sessionId,
                runtime: action.runtime.kind === 'native' ? { kind: 'native' } : {
                  kind: 'hub',
                  adapterId: action.runtime.adapterId,
                  ...action.runtime.model === undefined ? {} : { model: action.runtime.model },
                  ...action.runtime.reasoningEffort === undefined
                    ? {} : { reasoningEffort: action.runtime.reasoningEffort },
                  ...action.runtime.agentPreset === undefined ? {} : { agentPreset: action.runtime.agentPreset },
                  ...action.runtime.config === undefined ? {} : { config: action.runtime.config },
                },
                signal: request.signal,
              }))
            default:
              return fail(400, 'unknown action')
          }
        } catch (error: unknown) {
          if (error instanceof TypeError) return fail(400, error.message)
          ctx.logger.warn('agentHub: HTTP action failed: ' + String(error))
          return fail(500, error instanceof Error ? error.message : 'action failed')
        }
      },
    }), 'agentHub.http.action')
  })
}
