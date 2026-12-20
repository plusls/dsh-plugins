/** 浏览器端 Hub HTTP 客户端：请求直接发送强类型 payload，同源响应按 JSON 解析。 */

import type { HarnessConfigChanges, HarnessSessionSummary } from '../shared/contract.ts'
import type {
  HubAction,
  HubAdapterView,
  HubAgentSummary,
  HubBirthView,
  HubCheckoutActivity,
  HubCheckoutArchivePreview,
  HubDraftSessionTarget,
  HubDraftSessionView,
  HubImportSessionPayload,
  BeginDraftSessionTarget,
  HubSessionState,
  HubState,
  HubWorkspaceView,
  HubCheckoutView,
  HubCheckoutSessionCreated,
  HubDraftPromptContentPart,
} from '../shared/schema/hub.ts'
import type { CheckoutRecord } from '../shared/schema/storage.ts'
import type { SessionRuntimeTarget } from '../shared/schema/session-runtime.ts'
import {
  HUB_ACTION_PATH,
  HUB_EVENTS_PATH,
  HUB_SESSION_PATH,
  HUB_STATE_PATH,
} from '../shared/hub-paths.ts'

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
    if (!isRecord(payload)) return
    const sessionId = payload['sessionId']
    if (typeof sessionId !== 'string' || sessionId.length === 0) return
    window.dispatchEvent(new CustomEvent(HUB_SESSION_CHANGED_EVENT, { detail: { sessionId } }))
  })
  return () => {
    if (timer !== undefined) clearTimeout(timer)
    source.close()
  }
}

export type HubConfigChanges = HarnessConfigChanges
export type HubSessionSummary = HarnessSessionSummary
export type HubAgentView = HubAgentSummary
export type { HubCheckoutView }
export type HubImportSessionOptions = HubImportSessionPayload
export type {
  HubAdapterView,
  HubBirthView,
  HubCheckoutActivity,
  HubCheckoutArchivePreview,
  BeginDraftSessionTarget,
  HubDraftSessionTarget,
  HubDraftSessionView,
  HubSessionState,
  HubState,
  HubWorkspaceView,
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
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
  const message =
    isRecord(body) && typeof body['error'] === 'string' && body['error'].length > 0
      ? body['error']
      : fallback
  throw new HubHttpError(response.status, message)
}

async function requestJson<T>(url: string, init: RequestInit, operation: string): Promise<T> {
  const response = await fetch(url, init)
  if (!response.ok) return await failure(response, operation)
  // 同源响应按调用方声明类型直接解析，不在浏览器重复校验。
  const payload: T = await response.json()
  return payload
}

async function postAction<T>(body: HubAction, operation: string, signal?: AbortSignal): Promise<T> {
  const result = await requestJson<T>(
    HUB_ACTION_PATH,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      ...(signal === undefined ? {} : { signal }),
    },
    operation,
  )
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(HUB_STATE_CHANGED_EVENT))
  return result
}

export async function fetchHubState(signal?: AbortSignal): Promise<HubState> {
  return await requestJson<HubState>(
    HUB_STATE_PATH,
    {
      headers: { accept: 'application/json' },
      ...(signal === undefined ? {} : { signal }),
    },
    'Agent Hub state',
  )
}

export async function refreshHubAdapters(): Promise<HubState> {
  return await postAction<HubState>({ type: 'refreshAdapters' }, 'Agent Hub refresh adapters')
}

export async function fetchHubSession(
  sessionId: string,
  signal?: AbortSignal,
): Promise<HubSessionState> {
  const query = new URLSearchParams({ sessionId })
  return await requestJson<HubSessionState>(
    HUB_SESSION_PATH + '?' + query.toString(),
    {
      headers: { accept: 'application/json' },
      ...(signal === undefined ? {} : { signal }),
    },
    'Agent Hub session state',
  )
}

export async function configureHubSession(
  sessionId: string,
  changes: HubConfigChanges,
): Promise<HubSessionState> {
  const next = await postAction<HubSessionState>(
    {
      type: 'configure',
      sessionId,
      changes,
    },
    'Agent Hub configure',
  )
  hubSessionStateObserver?.(sessionId, next)
  return next
}

export async function selectHubModel(
  sessionId: string,
  selection: { model: string; reasoningEffort?: string },
): Promise<HubSessionState> {
  const next = await postAction<HubSessionState>(
    {
      type: 'selectModel',
      sessionId,
      model: selection.model,
      ...(selection.reasoningEffort === undefined
        ? {}
        : { reasoningEffort: selection.reasoningEffort }),
    },
    'Agent Hub select model',
  )
  hubSessionStateObserver?.(sessionId, next)
  return next
}

export async function listHubSessions(adapterId: string): Promise<readonly HubSessionSummary[]> {
  return await postAction<readonly HubSessionSummary[]>(
    { type: 'listSessions', adapterId },
    'Agent Hub native session list',
  )
}

export async function importHubSession(options: HubImportSessionOptions): Promise<HubAgentView> {
  return await postAction<HubAgentView>({ type: 'importSession', ...options }, 'Agent Hub import')
}

export async function revertHubSession(
  sessionId: string,
  messageId: string,
): Promise<HubAgentView> {
  return await postAction<HubAgentView>(
    { type: 'revert', sessionId, messageId },
    'Agent Hub revert',
  )
}

export async function beginHubDraftSession(
  target: BeginDraftSessionTarget,
): Promise<HubCheckoutSessionCreated> {
  return await postAction<HubCheckoutSessionCreated>(
    { type: 'beginDraftSession', target },
    'Agent Hub begin draft session',
  )
}

export async function setHubDraftRuntime(
  sessionId: string,
  runtime: SessionRuntimeTarget,
): Promise<HubDraftSessionView> {
  return await postAction<HubDraftSessionView>(
    { type: 'setDraftRuntime', sessionId, runtime },
    'Agent Hub set draft runtime',
  )
}

export async function configureHubDraft(
  sessionId: string,
  changes: {
    readonly model?: string
    readonly reasoningEffort?: string
    readonly mode?: string | null
    readonly providerOptions?: Record<string, import('../shared/schema/common.ts').JsonValue>
  },
): Promise<HubDraftSessionView> {
  return await postAction<HubDraftSessionView>(
    { type: 'configureDraft', sessionId, ...changes },
    'Agent Hub configure draft',
  )
}

export async function fetchHubDraftCatalog(
  sessionId: string,
  options: { readonly model?: string; readonly reasoningEffort?: string } = {},
): Promise<import('../shared/contract.ts').HarnessCatalogInfo> {
  return await postAction<import('../shared/contract.ts').HarnessCatalogInfo>(
    { type: 'describeDraftCatalog', sessionId, ...options },
    'Agent Hub describe draft catalog',
  )
}

export async function setHubDraftCheckoutTitle(
  sessionId: string,
  title: string | null,
): Promise<void> {
  await postAction<{ readonly ok: true }>(
    { type: 'setDraftCheckoutTitle', sessionId, title },
    'Agent Hub set draft checkout title',
  )
}

/** 草稿首条消息经 Hub 直接创建 adapter 会话；导航由发送桥在 Composer 结算后处理。 */
export async function submitHubDraftPrompt(
  sessionId: string,
  request: {
    readonly requestId: string
    readonly mode: 'queue' | 'steer'
    readonly content: readonly HubDraftPromptContentPart[]
    readonly clientTimeZone?: string
  },
): Promise<{ readonly accepted: true; readonly sessionId: string }> {
  return await postAction<{ readonly accepted: true; readonly sessionId: string }>(
    {
      type: 'submitDraftPrompt',
      sessionId,
      requestId: request.requestId,
      mode: request.mode,
      content: [...request.content],
      ...(request.clientTimeZone === undefined ? {} : { clientTimeZone: request.clientTimeZone }),
    },
    'Agent Hub submit draft prompt',
  )
}

export async function renameHubCheckout(id: string, title: string | null): Promise<CheckoutRecord> {
  return await postAction<CheckoutRecord>(
    { type: 'renameCheckout', id, title },
    'Agent Hub checkout rename',
  )
}

export async function previewHubCheckoutArchive(id: string): Promise<HubCheckoutArchivePreview> {
  return await postAction<HubCheckoutArchivePreview>(
    { type: 'previewCheckoutArchive', id },
    'Agent Hub checkout archive preview',
  )
}

export async function setHubCheckoutArchived(
  id: string,
  archived: boolean,
  options: { readonly stopActivity?: boolean } = {},
): Promise<CheckoutRecord> {
  return await postAction<CheckoutRecord>(
    {
      type: 'setCheckoutArchived',
      id,
      archived,
      ...(options.stopActivity === true ? { stopActivity: true } : {}),
    },
    'Agent Hub checkout archive',
  )
}
