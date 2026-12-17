/** 浏览器端 Hub HTTP 客户端：请求构造与网络响应都由共享 schema 解析。 */

import type { ZodType } from 'zod'
import type {
  HarnessConfigChanges,
  HarnessConfigControl,
  HarnessSessionSummary,
} from '../shared/contract.ts'
import type {
  HubAdapterView,
  HubAgentSummary,
  HubBirthView,
  HubCheckoutActivity,
  HubCheckoutArchivePreview,
  HubImportSessionPayload,
  HubPendingCheckoutView,
  HubReplaceBlankRuntimePayload,
  HubSessionState,
  HubState,
  HubWorkspaceView,
  HubCheckoutView,
  HubCheckoutSessionCreated,
} from '../shared/schema/hub.ts'
import type { CheckoutRecord } from '../shared/schema/storage.ts'
import { parseSchema } from '../shared/schema/common.ts'
import {
  hubActionSchema,
  hubActionOkSchema,
  hubAgentSummarySchema,
  hubCheckoutArchivePreviewSchema,
  hubErrorResponseSchema,
  hubNativeSessionsSchema,
  hubCheckoutSessionCreatedSchema,
  hubSessionStateSchema,
  hubStateSchema,
} from '../shared/schema/hub.ts'
import { checkoutRecordSchema } from '../shared/schema/storage.ts'
import { HUB_ACTION_PATH, HUB_EVENTS_PATH, HUB_SESSION_PATH, HUB_STATE_PATH } from '../shared/hub-paths.ts'

export { HUB_ACTION_PATH, HUB_EVENTS_PATH, HUB_SESSION_PATH, HUB_STATE_PATH }

/** postAction 成功后广播，Sidebar 与 Checkout section 监听后刷新 HubState。 */
export const HUB_STATE_CHANGED_EVENT = 'agent-hub/state-changed'
/** SSE 精确通知某个会话状态变化；共享会话状态 store 据此刷新对应 sessionId。 */
export const HUB_SESSION_CHANGED_EVENT = 'agent-hub/session-changed'
/** SSE 重连 open 后提示共享会话状态 store 刷新当前活跃会话。 */
export const HUB_SESSION_REFRESH_EVENT = 'agent-hub/session-refresh'

type HubSessionStateObserver = (sessionId: string, state: HubSessionState) => void
let hubSessionStateObserver: HubSessionStateObserver | undefined

/** 共享会话状态 store 注册写入回调，让模型/配置命令成功后直接同步所有订阅组件。 */
export function setHubSessionStateObserver(observer: HubSessionStateObserver): void {
  hubSessionStateObserver = observer
}

/** 订阅 Host 状态变化 SSE；断线由 EventSource 自动重连，重连打开时再广播一次以实现补偿刷新。 */
export function subscribeHubEvents(): () => void {
  if (typeof window === 'undefined' || typeof EventSource === 'undefined') return () => {}
  const source = new EventSource(HUB_EVENTS_PATH)
  let timer: ReturnType<typeof setTimeout> | undefined
  const broadcast = (): void => {
    if (timer !== undefined) return
    timer = setTimeout(() => {
      timer = undefined
      window.dispatchEvent(new CustomEvent(HUB_STATE_CHANGED_EVENT))
    }, 50)
  }
  source.addEventListener('changed', broadcast)
  source.addEventListener('open', () => {
    broadcast()
    window.dispatchEvent(new CustomEvent(HUB_SESSION_REFRESH_EVENT))
  })
  source.addEventListener('session-changed', (event) => {
    const data: unknown = Reflect.get(event, 'data')
    if (typeof data !== 'string') return
    let payload: unknown
    try {
      payload = JSON.parse(data)
    } catch {
      return
    }
    if (typeof payload !== 'object' || payload === null) return
    const sessionId = Reflect.get(payload, 'sessionId')
    if (typeof sessionId !== 'string' || sessionId.length === 0) return
    window.dispatchEvent(new CustomEvent(HUB_SESSION_CHANGED_EVENT, { detail: { sessionId } }))
  })
  return () => {
    if (timer !== undefined) clearTimeout(timer)
    source.close()
  }
}

export type HubConfigChanges = HarnessConfigChanges
export type HubConfigControl = HarnessConfigControl
export type HubSessionSummary = HarnessSessionSummary
export type HubAgentView = HubAgentSummary
export type { HubCheckoutView }
export type HubImportSessionOptions = HubImportSessionPayload
export type HubReplaceBlankRuntimeOptions = HubReplaceBlankRuntimePayload
export type {
  HubAdapterView,
  HubBirthView,
  HubCheckoutActivity,
  HubCheckoutArchivePreview,
  HubPendingCheckoutView,
  HubSessionState,
  HubState,
  HubWorkspaceView,
}

/** 服务端以非 2xx 加 { error } 表示请求失败；调用方可以按状态码判断语义。 */
export class HubHttpError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'HubHttpError'
    this.status = status
  }
}

async function failure(response: Response, operation: string): Promise<never> {
  const fallback = operation + ' failed (' + String(response.status) + ')'
  let body: unknown
  try {
    body = await response.json()
  } catch {
    throw new HubHttpError(response.status, fallback)
  }
  try {
    const parsed = parseSchema(hubErrorResponseSchema, body, 'Agent Hub error')
    throw new HubHttpError(response.status, parsed.error)
  } catch (error: unknown) {
    if (error instanceof HubHttpError) throw error
    throw new HubHttpError(response.status, fallback)
  }
}

async function requestJson<T>(
  url: string,
  init: RequestInit,
  schema: ZodType<T>,
  operation: string,
): Promise<T> {
  const response = await fetch(url, init)
  if (!response.ok) return await failure(response, operation)
  return parseSchema(schema, await response.json(), operation)
}

async function postAction<T>(
  body: unknown,
  schema: ZodType<T>,
  operation: string,
  signal?: AbortSignal,
): Promise<T> {
  const action = parseSchema(hubActionSchema, body, 'Agent Hub action')
  const result = await requestJson(HUB_ACTION_PATH, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(action),
    ...signal === undefined ? {} : { signal },
  }, schema, operation)
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(HUB_STATE_CHANGED_EVENT))
  return result
}

export async function fetchHubState(signal?: AbortSignal): Promise<HubState> {
  return await requestJson(HUB_STATE_PATH, {
    headers: { accept: 'application/json' },
    ...signal === undefined ? {} : { signal },
  }, hubStateSchema, 'Agent Hub state')
}

export async function refreshHubAdapters(): Promise<HubState> {
  return await postAction({ type: 'refreshAdapters' }, hubStateSchema, 'Agent Hub refresh adapters')
}

export async function fetchHubSession(sessionId: string, signal?: AbortSignal): Promise<HubSessionState> {
  const query = new URLSearchParams({ sessionId })
  return await requestJson(HUB_SESSION_PATH + '?' + query.toString(), {
    headers: { accept: 'application/json' },
    ...signal === undefined ? {} : { signal },
  }, hubSessionStateSchema, 'Agent Hub session state')
}

export async function configureHubSession(
  sessionId: string,
  changes: HubConfigChanges,
): Promise<HubSessionState> {
  const next = await postAction({
    type: 'configure',
    sessionId,
    changes,
  }, hubSessionStateSchema, 'Agent Hub configure')
  hubSessionStateObserver?.(sessionId, next)
  return next
}

export async function selectHubModel(
  sessionId: string,
  selection: { model: string; reasoningEffort?: string },
): Promise<HubSessionState> {
  const next = await postAction({
    type: 'selectModel',
    sessionId,
    model: selection.model,
    ...selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort },
  }, hubSessionStateSchema, 'Agent Hub select model')
  hubSessionStateObserver?.(sessionId, next)
  return next
}

export async function listHubSessions(adapterId: string): Promise<readonly HubSessionSummary[]> {
  return await postAction({ type: 'listSessions', adapterId }, hubNativeSessionsSchema, 'Agent Hub native session list')
}

export async function importHubSession(options: HubImportSessionOptions): Promise<HubAgentView> {
  return await postAction({ type: 'importSession', ...options }, hubAgentSummarySchema, 'Agent Hub import')
}

export async function revertHubSession(sessionId: string, messageId: string): Promise<HubAgentView> {
  return await postAction({ type: 'revert', sessionId, messageId }, hubAgentSummarySchema, 'Agent Hub revert')
}

/** 把 blank 普通 Session 的运行时替换为指定 harness；旧 Session 由服务端归档。 */
export async function replaceBlankRuntime(
  options: HubReplaceBlankRuntimeOptions,
): Promise<{ readonly sessionId: string }> {
  return await postAction({ type: 'replaceBlankRuntime', ...options }, hubCheckoutSessionCreatedSchema, 'Agent Hub replace runtime')
}

export async function createHubCheckoutSession(checkoutId: string): Promise<HubCheckoutSessionCreated> {
  return await postAction(
    { type: 'createCheckoutSession', checkoutId },
    hubCheckoutSessionCreatedSchema,
    'Agent Hub create checkout session',
  )
}

export async function beginHubPendingCheckout(workspaceId: string): Promise<HubCheckoutSessionCreated> {
  return await postAction(
    { type: 'beginPendingCheckout', workspaceId },
    hubCheckoutSessionCreatedSchema,
    'Agent Hub begin pending checkout',
  )
}

export async function finalizeHubPendingCheckout(sessionId: string, title: string | null): Promise<void> {
  await postAction(
    { type: 'finalizePendingCheckout', sessionId, title },
    hubActionOkSchema,
    'Agent Hub finalize pending checkout',
  )
}

const pendingCheckoutTitleSyncs = new Map<string, Promise<void>>()

/** 串行同步待建标题，保证切换运行时前能等待最后一次修改落到内存状态。 */
export function syncPendingCheckoutTitle(sessionId: string, title: string | null): Promise<void> {
  const previous = pendingCheckoutTitleSyncs.get(sessionId) ?? Promise.resolve()
  const next = previous.catch(() => undefined).then(() => finalizeHubPendingCheckout(sessionId, title))
  pendingCheckoutTitleSyncs.set(sessionId, next)
  const clear = (): void => {
    if (pendingCheckoutTitleSyncs.get(sessionId) === next) pendingCheckoutTitleSyncs.delete(sessionId)
  }
  void next.then(clear, clear)
  return next
}

export async function flushPendingCheckoutTitleSync(sessionId: string): Promise<void> {
  const pending = pendingCheckoutTitleSyncs.get(sessionId)
  if (pending !== undefined) await pending
}

export async function renameHubCheckout(id: string, title: string | null): Promise<CheckoutRecord> {
  return await postAction({ type: 'renameCheckout', id, title }, checkoutRecordSchema, 'Agent Hub checkout rename')
}

export async function previewHubCheckoutArchive(id: string): Promise<HubCheckoutArchivePreview> {
  return await postAction(
    { type: 'previewCheckoutArchive', id },
    hubCheckoutArchivePreviewSchema,
    'Agent Hub checkout archive preview',
  )
}

export async function setHubCheckoutArchived(
  id: string,
  archived: boolean,
  options: { readonly stopActivity?: boolean } = {},
): Promise<CheckoutRecord> {
  return await postAction({
    type: 'setCheckoutArchived',
    id,
    archived,
    ...options.stopActivity === true ? { stopActivity: true } : {},
  }, checkoutRecordSchema, 'Agent Hub checkout archive')
}
