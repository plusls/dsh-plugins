/** 面向工具的视图裁剪、活动投影与游标分页辅助。 */

import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { HarnessCatalogInfo, HarnessConfigControl, HarnessConfigState } from '../shared/contract.ts'
import { externalToolsOf, timelineOf } from './records.ts'
import type { JsonValue } from '../shared/schema/common.ts'

export const DEFAULT_QUERY_LIMIT = 50
export const MAX_QUERY_LIMIT = 200
export const DEFAULT_ACTIVITY_LIMIT = 20
export const MAX_ACTIVITY_LIMIT = 100

export interface HubAgentToolView {
  readonly sessionId: string
  readonly title?: string
  readonly adapterId: string
  readonly status: 'running' | 'idle' | 'cold'
  readonly checkoutId: string
  readonly cwd: string
  readonly model?: string
  readonly createdBy?: string
  readonly createdAt: number
  readonly updatedAt: number
  readonly archived: boolean
}

export interface HubSessionToolView {
  readonly sessionId: string
  readonly title?: string
  readonly adapterId: string
  readonly checkoutId: string
  readonly cwd: string
  readonly status: 'running' | 'idle' | 'cold'
  readonly archived: boolean
  readonly createdBy?: string
  readonly createdAt: number
  readonly updatedAt: number
  readonly config: HarnessConfigState
}

export interface HubCheckoutToolView {
  readonly checkoutId: string
  readonly title?: string
  readonly path: string
  readonly kind: 'local' | 'worktree'
  readonly workspaceId?: string
  readonly archived: boolean
  readonly createdAt: number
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

function isJsonValue(value: unknown): value is JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (Array.isArray(value)) return value.every(isJsonValue)
  if (typeof value !== 'object') return false
  return Object.values(value).every(isJsonValue)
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
  for (const view of timelineOf(events)) {
    const entry = view.entry
    if (entry.owner !== 'hub' || entry.kind !== 'external-harness-tool-call') continue
    entries.push({
      seq: view.seq,
      time: view.time,
      kind: 'tool',
      name: entry.data.name,
      status: entry.data.status,
      ...entry.data.summary === undefined ? {} : { summary: entry.data.summary },
    })
  }
  for (const entry of externalToolsOf(events)) {
    const outcome = entry.view.outcome
    const summary = outcome === null || outcome.status === 'cancelled'
      ? undefined
      : compactActivitySummary(outcome.status === 'failed' ? outcome.error : outcome.output)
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
