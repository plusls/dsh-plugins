/** Hub 同源 HTTP 接口：请求经共享 schema 校验后调用宿主服务。 */

import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { AgentHubService } from './service.ts'
import { HubSessionNotFoundError } from './session-operations.ts'
import { parseSchema } from '../shared/schema/common.ts'
import { hubActionSchema } from '../shared/schema/hub.ts'
import {
  HUB_ACTION_PATH,
  HUB_EVENTS_PATH,
  HUB_SESSION_PATH,
  HUB_STATE_PATH,
} from '../shared/hub-paths.ts'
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
    scope.effect(
      () =>
        connection.fetch.register({
          path: HUB_STATE_PATH,
          methods: ['GET'],
          requestBody: 'buffered',
          fetch: async () =>
            Response.json(await hub.describe(), { headers: { 'cache-control': 'no-store' } }),
        }),
      'agentHub.http.state',
    )
    scope.effect(
      () =>
        connection.fetch.register({
          path: HUB_EVENTS_PATH,
          methods: ['GET'],
          requestBody: 'buffered',
          fetch: async (request) =>
            new Response(hubEventStream(scope, request.signal), {
              headers: {
                'content-type': 'text/event-stream; charset=utf-8',
                'cache-control': 'no-cache, no-store',
              },
            }),
        }),
      'agentHub.http.events',
    )
    scope.effect(
      () =>
        connection.fetch.register({
          path: HUB_SESSION_PATH,
          methods: ['GET'],
          requestBody: 'buffered',
          fetch: async (request) => {
            const sessionId = new URL(request.url).searchParams.get('sessionId')
            if (sessionId === null || sessionId.length === 0)
              return fail(400, 'sessionId is required')
            try {
              return Response.json(await hub.getSessionState(sessionId), {
                headers: { 'cache-control': 'no-store' },
              })
            } catch (error: unknown) {
              if (error instanceof HubSessionNotFoundError) return fail(404, error.message)
              ctx.logger.warn('agentHub: HTTP session state failed: ' + String(error))
              return fail(500, error instanceof Error ? error.message : 'session state failed')
            }
          },
        }),
      'agentHub.http.session',
    )
    scope.effect(
      () =>
        connection.fetch.register({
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
                case 'beginDraftSession':
                  return Response.json(await hub.beginDraftSession(action.target))
                case 'setDraftRuntime':
                  return Response.json(await hub.setDraftRuntime(action.sessionId, action.runtime))
                case 'configureDraft':
                  return Response.json(
                    await hub.configureDraft(action.sessionId, {
                      ...(action.model === undefined ? {} : { model: action.model }),
                      ...(action.reasoningEffort === undefined
                        ? {}
                        : { reasoningEffort: action.reasoningEffort }),
                      ...(action.mode === undefined ? {} : { mode: action.mode }),
                      ...(action.providerOptions === undefined
                        ? {}
                        : { providerOptions: action.providerOptions }),
                    }),
                  )
                case 'describeDraftCatalog':
                  return Response.json(
                    await hub.describeDraftCatalog(action.sessionId, {
                      ...(action.model === undefined ? {} : { model: action.model }),
                      ...(action.reasoningEffort === undefined
                        ? {}
                        : { reasoningEffort: action.reasoningEffort }),
                    }),
                  )
                case 'setDraftCheckoutTitle':
                  return Response.json(
                    await hub.setDraftCheckoutTitle(action.sessionId, action.title),
                  )
                case 'submitDraftPrompt':
                  return Response.json(
                    await hub.submitDraftPrompt(
                      {
                        requestId: action.requestId,
                        sessionId: brandString<SessionId>(action.sessionId),
                        mode: action.mode,
                        content: action.content.map((part) => {
                          if (part.type === 'text')
                            return { type: 'text' as const, text: part.text }
                          if (part.type === 'file')
                            return { type: 'file' as const, receiptId: part.receiptId }
                          return {
                            type: 'image' as const,
                            mediaType: part.mediaType,
                            data: part.data,
                            ...(part.name === undefined ? {} : { name: part.name }),
                          }
                        }),
                        ...(action.clientTimeZone === undefined
                          ? {}
                          : { clientTimeZone: action.clientTimeZone }),
                      },
                      request.signal,
                    ),
                  )
                case 'renameCheckout':
                  return Response.json(await hub.renameCheckout(action.id, action.title))
                case 'setCheckoutArchived':
                  return Response.json(
                    await hub.setCheckoutArchived(
                      action.id,
                      action.archived,
                      action.stopActivity === true ? { stopActivity: true } : {},
                    ),
                  )
                case 'previewCheckoutArchive':
                  return Response.json(await hub.previewCheckoutArchive(action.id))
                case 'describeCatalog':
                  return Response.json(
                    await hub.describeCatalog({
                      adapterId: action.adapterId,
                      ...(action.target === undefined ? {} : { target: action.target }),
                      ...(action.model === undefined ? {} : { model: action.model }),
                      ...(action.reasoningEffort === undefined
                        ? {}
                        : { reasoningEffort: action.reasoningEffort }),
                      config: action.config,
                      signal: request.signal,
                    }),
                  )
                case 'configure':
                  return Response.json(
                    await hub.configureAgentState(action.sessionId, action.changes),
                  )
                case 'selectModel':
                  return Response.json(
                    await hub.selectModel(action.sessionId, {
                      model: action.model,
                      ...(action.reasoningEffort === undefined
                        ? {}
                        : { reasoningEffort: action.reasoningEffort }),
                    }),
                  )
                case 'revert':
                  return Response.json(
                    await hub.revertAgent(action.sessionId, { messageId: action.messageId }),
                  )
                case 'listSessions':
                  return Response.json(
                    await hub.listRemoteSessions(action.adapterId, {
                      ...(action.query === undefined ? {} : { query: action.query }),
                      ...(action.cwd === undefined ? {} : { cwd: action.cwd }),
                      ...(action.limit === undefined ? {} : { limit: action.limit }),
                    }),
                  )
                case 'importSession':
                  return Response.json(await hub.importSession(action))
                default:
                  return fail(400, 'unknown action')
              }
            } catch (error: unknown) {
              if (error instanceof TypeError) return fail(400, error.message)
              ctx.logger.warn('agentHub: HTTP action failed: ' + String(error))
              return fail(500, error instanceof Error ? error.message : 'action failed')
            }
          },
        }),
      'agentHub.http.action',
    )
  })
}
