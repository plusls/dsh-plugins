/** 面向工具的视图裁剪、活动投影与游标分页辅助。 */

import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { HarnessCatalogInfo, HarnessConfigControl } from '../shared/contract.ts'
import type { AdapterView } from './adapter-registry.ts'
import { externalToolsOf } from './records.ts'
import { isJsonValue, isRecord, type JsonValue } from '../shared/schema/common.ts'
import type { CheckoutRecord } from '../shared/schema/storage.ts'
import type { AgentSnapshot, SessionSnapshot } from './session-operations.ts'

export const DEFAULT_QUERY_LIMIT = 50
export const MAX_QUERY_LIMIT = 200
export const DEFAULT_ACTIVITY_LIMIT = 20
export const MAX_ACTIVITY_LIMIT = 100

export interface AgentOutput {
  readonly sessionId: string
  readonly title?: string
  /** Hub adapter id；绑定 Checkout 的原生 DSH 会话为 null。 */
  readonly adapterId: string | null
  readonly status: 'running' | 'idle' | 'cold'
  readonly checkoutId: string
  readonly cwd: string
  readonly model?: string
  readonly createdBy?: string
  readonly createdAt: number
  readonly updatedAt: number
  readonly archived: boolean
}

export interface SessionOutput {
  readonly sessionId: string
  readonly title?: string
  /** Hub adapter id；绑定 Checkout 的原生 DSH 会话为 null。 */
  readonly adapterId: string | null
  readonly checkoutId: string
  readonly cwd: string
  readonly status: 'running' | 'idle' | 'cold'
  readonly archived: boolean
  readonly createdBy?: string
  readonly createdAt: number
  readonly updatedAt: number
  readonly config: SessionSnapshot['config']
}

export interface CheckoutOutput {
  readonly checkoutId: string
  readonly title?: string
  readonly path: string
  readonly kind: 'local' | 'worktree'
  readonly workspaceId: string
  readonly archived: boolean
  readonly createdAt: number
}

export interface AdapterOutput {
  readonly id: string
  readonly available: boolean
  readonly reason?: string
  readonly warnings?: readonly string[]
}

export type HubSendDisposition = 'started' | 'queued' | 'steered' | 'interrupted'
export type HubActiveTurnBehavior = 'queue' | 'steer' | 'interrupt'

export interface HubSendMessageResult {
  readonly messageId: string
  readonly disposition: HubSendDisposition
  readonly status: 'running' | 'idle'
  readonly resumed: boolean
}

export function encodeCursor(value: JsonValue): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
}

export function decodeCursorJson(value: string): JsonValue {
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'))
  } catch (error: unknown) {
    throw new TypeError('invalid cursor', { cause: error })
  }
  if (!isJsonValue(parsed)) throw new TypeError('invalid cursor')
  return parsed
}

export function normalizeLimit(value: number | undefined, fallback: number, max: number): number {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError('limit must be a positive integer')
  if (value > max) throw new TypeError('limit must be at most ' + String(max))
  return value
}

export function titleOfEvents(events: readonly SessionEvent[]): string | undefined {
  const event = events.findLast(candidate => candidate.type === 'session/title')
  if (event === undefined || event.type !== 'session/title') return undefined
  return event.data.title.length === 0 ? undefined : event.data.title
}

export function lastEventTime(events: readonly SessionEvent[]): number | undefined {
  return events.at(-1)?.time
}

function textOfContentBlocks(blocks: readonly ContentBlock[]): string {
  return blocks.flatMap(block => block.type === 'text' ? [block.text] : []).join('')
}

function compactActivitySummary(text: string): string | undefined {
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (normalized.length === 0) return undefined
  return normalized.length <= 160 ? normalized : normalized.slice(0, 160) + '...'
}

export interface InspectAdapterResult {
  readonly defaults: HarnessCatalogInfo['config']
  readonly models: readonly {
    readonly id: string
    readonly name?: string
    readonly reasoningEfforts?: readonly string[]
    readonly defaultReasoningEffort?: string
  }[]
  readonly modes: readonly {
    readonly id: string
    readonly name: string
    readonly description?: string
    readonly isUnattended?: boolean
  }[]
  readonly providerOptions: readonly {
    readonly key: string
    readonly type: HarnessConfigControl['type']
    readonly defaultValue?: string | boolean
    readonly description?: string
    readonly choices?: readonly { readonly value: string; readonly label: string }[]
  }[]
}

export function projectAdapterCatalog(info: HarnessCatalogInfo): InspectAdapterResult {
  return {
    defaults: info.config,
    models: info.catalog.models.map(model => ({
      id: model.id,
      ...model.name === undefined ? {} : { name: model.name },
      ...model.reasoningEfforts === undefined
        ? {} : { reasoningEfforts: model.reasoningEfforts.map(effort => effort.id) },
      ...model.defaultReasoningEffort === undefined ? {} : { defaultReasoningEffort: model.defaultReasoningEffort },
    })),
    modes: info.catalog.modes.map(mode => ({
      id: mode.id,
      name: mode.name,
      ...mode.description === undefined ? {} : { description: mode.description },
      ...mode.isUnattended === undefined ? {} : { isUnattended: mode.isUnattended },
    })),
    providerOptions: info.catalog.controls.map(control => ({
      key: control.key,
      type: control.type,
      ...control.defaultValue === undefined ? {} : { defaultValue: control.defaultValue },
      ...control.description === undefined ? {} : { description: control.description },
      ...control.type !== 'select'
        ? {} : { choices: control.choices.map(choice => ({ value: choice.value, label: choice.label })) },
    })),
  }
}

export type ActivityEntry =
  | {
    readonly seq: number
    readonly time: number
    readonly kind: 'message'
    readonly text: string
    readonly senderSessionId?: string
  }
  | {
    readonly seq: number
    readonly time: number
    readonly kind: 'assistant'
    readonly text: string
  }
  | {
    readonly seq: number
    readonly time: number
    readonly kind: 'tool'
    readonly name: string
    readonly status: string
    readonly summary?: string
  }
  | {
    readonly seq: number
    readonly time: number
    readonly kind: 'turn-end'
    readonly reason: string
    readonly error?: string
  }

/** 只投影 Agent 决策需要的消息、可见回复、工具摘要和回合结束，排除思考、内部注入与原始工具载荷。 */
export function projectActivity(events: readonly SessionEvent[]): ActivityEntry[] {
  const entries: ActivityEntry[] = []
  const toolCalls = new Map<string, { readonly seq: number; readonly time: number; readonly name: string }>()
  const toolResults = new Map<string, { readonly status: string; readonly summary?: string }>()
  for (const event of events) {
    switch (event.type) {
      case 'user/message': {
        const source = event.data.source
        if (source.kind !== 'user' && source.kind !== 'agent-message') break
        const text = textOfContentBlocks(event.data.content)
        if (text.length === 0) break
        entries.push({
          seq: Number(event.seq),
          time: event.time,
          kind: 'message',
          text,
          ...source.kind !== 'agent-message' ? {} : { senderSessionId: String(source.senderSessionId) },
        })
        break
      }
      case 'assistant/message': {
        const text = textOfContentBlocks(event.data.message.content)
        if (text.length === 0) break
        entries.push({ seq: Number(event.seq), time: event.time, kind: 'assistant', text })
        break
      }
      case 'turn/end': {
        const reason = event.data.reason
        entries.push({
          seq: Number(event.seq),
          time: event.time,
          kind: 'turn-end',
          reason: reason.kind,
          ...reason.kind !== 'error' ? {} : { error: reason.error.message },
        })
        break
      }
      case 'tool/call': {
        toolCalls.set(String(event.data.callId), {
          seq: Number(event.seq),
          time: event.time,
          name: event.data.name,
        })
        break
      }
      case 'tool/result': {
        toolResults.set(String(event.data.message.toolCallId), {
          status: event.data.message.isError === true ? 'failed' : 'completed',
          ...event.data.error?.reason === undefined ? {} : { summary: event.data.error.reason },
        })
        break
      }
      default:
        break
    }
  }
  for (const [callId, call] of toolCalls) {
    const result = toolResults.get(callId)
    entries.push({
      seq: call.seq,
      time: call.time,
      kind: 'tool',
      name: call.name,
      status: result?.status ?? 'running',
      ...result?.summary === undefined ? {} : { summary: result.summary },
    })
  }
  for (const entry of externalToolsOf(events)) {
    const outcome = entry.view.result?.outcome ?? null
    const summarySource = outcome === null ? null : outcome.status === 'failed' ? outcome.error : outcome.output
    const summary = summarySource === null ? undefined : compactActivitySummary(summarySource)
    entries.push({
      seq: entry.seq,
      time: entry.time,
      kind: 'tool',
      name: entry.view.call.name,
      status: outcome?.status ?? 'running',
      ...summary === undefined ? {} : { summary },
    })
  }
  return entries.toSorted((left, right) => left.seq - right.seq)
}

export function selectActivity(
  entries: readonly ActivityEntry[],
  options: { readonly limit: number; readonly beforeSeq?: number },
): ActivityEntry[] {
  const beforeSeq = options.beforeSeq
  const bounded = beforeSeq === undefined
    ? entries
    : entries.filter(entry => entry.seq < beforeSeq)
  return bounded.slice(-options.limit)
}

/** 工具输出只暴露 adapter 可用性与告警，不泄漏内部 capabilities 与显示字段。 */
export function projectAdapterList(views: readonly AdapterView[]): { readonly adapters: readonly AdapterOutput[] } {
  return {
    adapters: views.map(view => ({
      id: view.id,
      available: view.status.available,
      ...view.status.available ? {} : { reason: view.status.diagnostic },
      ...view.status.warnings === undefined || view.status.warnings.length === 0
        ? {} : { warnings: view.status.warnings },
    })),
  }
}

export function projectSessionOutput(snapshot: SessionSnapshot): SessionOutput {
  return {
    sessionId: snapshot.sessionId,
    ...snapshot.title === undefined ? {} : { title: snapshot.title },
    adapterId: snapshot.adapterId,
    checkoutId: snapshot.checkoutId,
    cwd: snapshot.cwd,
    status: snapshot.status,
    archived: snapshot.archived,
    ...snapshot.createdBy === undefined ? {} : { createdBy: snapshot.createdBy },
    createdAt: snapshot.createdAt,
    updatedAt: snapshot.updatedAt,
    config: snapshot.config,
  }
}

function agentOutput(snapshot: AgentSnapshot): AgentOutput {
  return {
    sessionId: snapshot.sessionId,
    ...snapshot.title === undefined ? {} : { title: snapshot.title },
    adapterId: snapshot.adapterId,
    status: snapshot.status,
    checkoutId: snapshot.checkoutId,
    cwd: snapshot.cwd,
    ...snapshot.model === undefined ? {} : { model: snapshot.model },
    ...snapshot.createdBy === undefined ? {} : { createdBy: snapshot.createdBy },
    createdAt: snapshot.createdAt,
    updatedAt: snapshot.updatedAt,
    archived: snapshot.archived,
  }
}

export interface AgentPageCursor {
  readonly archived: boolean
  readonly statusRank: number
  readonly updatedAt: number
  readonly sessionId: string
}

export interface AgentListPage {
  readonly limit: number
  readonly cursorKey?: AgentPageCursor
}

function agentStatusRank(status: AgentSnapshot['status']): number {
  if (status === 'running') return 0
  if (status === 'idle') return 1
  if (status === 'cold') return 2
  throw new TypeError('unknown agent status ' + JSON.stringify(status))
}

function agentSortKey(output: AgentOutput): AgentPageCursor {
  return {
    archived: output.archived,
    statusRank: agentStatusRank(output.status),
    updatedAt: output.updatedAt,
    sessionId: output.sessionId,
  }
}

function compareAgentSortKeys(left: AgentPageCursor, right: AgentPageCursor): number {
  if (left.archived !== right.archived) return left.archived ? 1 : -1
  if (left.statusRank !== right.statusRank) return left.statusRank - right.statusRank
  if (left.updatedAt !== right.updatedAt) return right.updatedAt - left.updatedAt
  return left.sessionId.localeCompare(right.sessionId)
}

function encodeAgentCursor(output: AgentOutput): string {
  return encodeCursor({
    v: 1,
    archived: output.archived,
    status: output.status,
    updatedAt: output.updatedAt,
    sessionId: output.sessionId,
  })
}

function decodeAgentCursor(value: string): AgentPageCursor {
  const parsed = decodeCursorJson(value)
  if (!isRecord(parsed)
    || parsed['v'] !== 1
    || typeof parsed['archived'] !== 'boolean'
    || !isHubAgentStatus(parsed['status'])
    || typeof parsed['updatedAt'] !== 'number'
    || typeof parsed['sessionId'] !== 'string') {
    throw new TypeError('invalid cursor')
  }
  return {
    archived: parsed['archived'],
    statusRank: agentStatusRank(parsed['status']),
    updatedAt: parsed['updatedAt'],
    sessionId: parsed['sessionId'],
  }
}

function isHubAgentStatus(value: unknown): value is AgentSnapshot['status'] {
  return value === 'running' || value === 'idle' || value === 'cold'
}

export function isAgentStatus(value: unknown): value is AgentSnapshot['status'] {
  return isHubAgentStatus(value)
}

/** 在读取会话存储前完成 limit 与 cursor 校验，非法参数立刻抛出 TypeError。 */
export function prepareAgentListPage(options: { readonly limit?: number; readonly cursor?: string }): AgentListPage {
  const limit = normalizeLimit(options.limit, DEFAULT_QUERY_LIMIT, MAX_QUERY_LIMIT)
  if (options.cursor === undefined) return { limit }
  return { limit, cursorKey: decodeAgentCursor(options.cursor) }
}

/** 工具侧统一负责 agent 列表的排序、游标分页与字段裁剪。 */
export function projectAgentList(
  snapshots: readonly AgentSnapshot[],
  page: AgentListPage,
): { readonly agents: readonly AgentOutput[]; readonly nextCursor?: string } {
  const outputs = snapshots.map(agentOutput)
  let filtered = outputs.toSorted((left, right) => compareAgentSortKeys(agentSortKey(left), agentSortKey(right)))
  const cursorKey = page.cursorKey
  if (cursorKey !== undefined) {
    filtered = filtered.filter(output => compareAgentSortKeys(agentSortKey(output), cursorKey) > 0)
  }
  const outputsPage = filtered.slice(0, page.limit)
  const last = outputsPage.at(-1)
  const nextCursor = filtered.length > page.limit && last !== undefined ? encodeAgentCursor(last) : undefined
  return { agents: outputsPage, ...nextCursor === undefined ? {} : { nextCursor } }
}

export interface CheckoutPageCursor {
  readonly archived: boolean
  readonly createdAt: number
  readonly checkoutId: string
}

export interface CheckoutListPage {
  readonly limit: number
  readonly cursorKey?: CheckoutPageCursor
}

function checkoutSortKey(output: CheckoutOutput): CheckoutPageCursor {
  return { archived: output.archived, createdAt: output.createdAt, checkoutId: output.checkoutId }
}

function compareCheckoutSortKeys(left: CheckoutPageCursor, right: CheckoutPageCursor): number {
  if (left.archived !== right.archived) return left.archived ? 1 : -1
  if (left.createdAt !== right.createdAt) return right.createdAt - left.createdAt
  return left.checkoutId.localeCompare(right.checkoutId)
}

function encodeCheckoutCursor(output: CheckoutOutput): string {
  return encodeCursor({
    v: 1,
    archived: output.archived,
    createdAt: output.createdAt,
    checkoutId: output.checkoutId,
  })
}

function decodeCheckoutCursor(value: string): CheckoutPageCursor {
  const parsed = decodeCursorJson(value)
  if (!isRecord(parsed)
    || parsed['v'] !== 1
    || typeof parsed['archived'] !== 'boolean'
    || typeof parsed['createdAt'] !== 'number'
    || typeof parsed['checkoutId'] !== 'string') {
    throw new TypeError('invalid cursor')
  }
  return { archived: parsed['archived'], createdAt: parsed['createdAt'], checkoutId: parsed['checkoutId'] }
}

function checkoutOutput(record: CheckoutRecord): CheckoutOutput {
  return {
    checkoutId: record.id,
    ...record.title === null ? {} : { title: record.title },
    path: record.path,
    kind: record.kind,
    workspaceId: record.workspaceId,
    archived: record.archived,
    createdAt: record.createdAt,
  }
}

/** 在读取 Checkout 记录前完成 limit 与 cursor 校验，非法参数立刻抛出 TypeError。 */
export function prepareCheckoutListPage(options: { readonly limit?: number; readonly cursor?: string }): CheckoutListPage {
  const limit = normalizeLimit(options.limit, DEFAULT_QUERY_LIMIT, MAX_QUERY_LIMIT)
  if (options.cursor === undefined) return { limit }
  return { limit, cursorKey: decodeCheckoutCursor(options.cursor) }
}

/** 工具侧统一负责 checkout 列表的排序、游标分页与字段裁剪。 */
export function projectCheckoutList(
  records: readonly CheckoutRecord[],
  page: CheckoutListPage,
): { readonly checkouts: readonly CheckoutOutput[]; readonly nextCursor?: string } {
  let filtered = records.map(checkoutOutput)
    .toSorted((left, right) => compareCheckoutSortKeys(checkoutSortKey(left), checkoutSortKey(right)))
  const cursorKey = page.cursorKey
  if (cursorKey !== undefined) {
    filtered = filtered.filter(output => compareCheckoutSortKeys(checkoutSortKey(output), cursorKey) > 0)
  }
  const outputsPage = filtered.slice(0, page.limit)
  const last = outputsPage.at(-1)
  const nextCursor = filtered.length > page.limit && last !== undefined ? encodeCheckoutCursor(last) : undefined
  return { checkouts: outputsPage, ...nextCursor === undefined ? {} : { nextCursor } }
}
