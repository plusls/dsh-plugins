/** Session plugin record 读写：统一 timeline 与 Forge 工作树请求仍写入日志。 */

import { appendPluginRecord, pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { z } from 'zod'
import {
  TIMELINE_RECORD,
  type ExternalToolCall,
  type ExternalToolOutcome,
  type ExternalToolResult,
  type ExternalToolView,
  type TimelineRecord,
  type TimelineViewEntry,
} from '../shared/contract.ts'
import { parseSchema } from '../shared/schema/common.ts'
import {
  timelineRecordKey,
  timelineRecordSchema,
  timelineViewEntrySchema,
  type ExternalToolCallTimelineRecord,
} from '../shared/schema/timeline.ts'
import {
  externalToolCallSchema,
  externalToolResultSchema,
} from '../shared/schema/external-tools.ts'
import {
  externalToolCallOfTimelineRecord,
  externalToolResultMatchesCall,
  externalToolResultOfTimelineRecord,
} from '../shared/timeline-record.ts'

export type { TimelineRecord }
export type { TimelineViewEntry }
export type { ExternalToolCall, ExternalToolResult, ExternalToolView }
export { TIMELINE_RECORD }

const WORKTREE_REQUEST_RECORD = 'plugin:worktree/request'
const EARLIER_WORKTREE_REQUEST_RECORD = 'plugin:client-ui-forge/worktree'
const WORKTREE_CREATED_RECORD = 'plugin:worktree/created'

const createdWorktreeSchema = z
  .object({
    path: z.string().min(1),
    branch: z.string().min(1),
    baseCommit: z.string().min(1),
    repositoryRoot: z.string().min(1),
  })
  .strict()

const forgeWorktreePayloadSchema = z
  .object({
    path: z.string().min(1),
    branch: z.string().min(1),
    from: z.string().min(1).nullable(),
    baseCommit: z.string().min(1),
    repositoryRoot: z.string().min(1),
  })
  .strict()

const forgeWorktreeRecordSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('request'),
    from: z.string().min(1).nullable(),
    name: z.string().min(1).optional(),
  }),
  z.strictObject({ action: z.literal('cancel') }),
  z.strictObject({ action: z.literal('created'), worktree: forgeWorktreePayloadSchema }),
  z.strictObject({ action: z.literal('restoring') }),
  z.strictObject({ action: z.literal('restored') }),
])

export type PendingForgeWorktreeRequest =
  | { readonly action: 'request'; readonly from: string | null }
  | { readonly action: 'request'; readonly from: string | null; readonly name: string }

type ForgeWorktreeRecordPayload =
  | PendingForgeWorktreeRequest
  | { readonly action: 'cancel' }
  | {
      readonly action: 'created'
      readonly worktree: {
        readonly path: string
        readonly branch: string
        readonly from: string | null
        readonly baseCommit: string
        readonly repositoryRoot: string
      }
    }
  | { readonly action: 'restoring' }
  | { readonly action: 'restored' }

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    'plugin:agent-hub/timeline': TimelineRecord
    'plugin:worktree/request': ForgeWorktreeRecordPayload
    'plugin:client-ui-forge/worktree': ForgeWorktreeRecordPayload
  }
}

interface TimelineRecordEntry {
  readonly seq: number
  readonly time: number
  readonly record: TimelineRecord
}

function recordSubject(type: string, seq: number): string {
  return 'malformed ' + type + ' record at seq ' + String(seq)
}

function recordsOf(
  events: readonly SessionEvent[],
): { type: string; seq: number; time: number; data: unknown }[] {
  return events.flatMap((event) => {
    const record = pluginRecordOf(event)
    return record === undefined
      ? []
      : [{ type: record.type, seq: record.seq, time: record.time, data: record.data }]
  })
}

function validateToolResultMatchesCall(
  call: ExternalToolCall,
  result: ExternalToolResult,
  subject: string,
): void {
  if (!externalToolResultMatchesCall(call, result)) {
    throw new Error(subject + ': external tool result kind or version does not match its call')
  }
}

/** 按稳定身份折叠 timeline record，并校验工具调用只开始一次、结果只结束一次。 */
function foldTimelineRecords(events: readonly SessionEvent[]): TimelineRecordEntry[] {
  const positions = new Map<string, number>()
  const entries: TimelineRecordEntry[] = []
  for (const record of recordsOf(events)) {
    if (record.type !== TIMELINE_RECORD) continue
    const subject = recordSubject(record.type, record.seq)
    const parsed = parseSchema(timelineRecordSchema, record.data, subject)
    const key = timelineRecordKey(parsed)
    const position = positions.get(key)
    if (parsed.type === 'external-tool-call') {
      if (position !== undefined) {
        throw new Error(subject + ': duplicate external tool call id ' + JSON.stringify(parsed.id))
      }
      positions.set(key, entries.length)
      entries.push({ seq: record.seq, time: record.time, record: parsed })
      continue
    }
    if (parsed.type === 'external-tool-result') {
      if (position === undefined) throw new Error(subject + ': external tool result has no call')
      const previous = entries[position]
      if (previous === undefined) throw new Error(subject + ': external tool result has no call')
      const previousRecord = previous.record
      if (previousRecord.type === 'external-tool-result') {
        throw new Error(subject + ': external tool already finished')
      }
      if (previousRecord.type !== 'external-tool-call') {
        throw new Error(subject + ': external tool result has no call')
      }
      validateToolResultMatchesCall(previousRecord, parsed, subject)
      entries[position] = { seq: record.seq, time: record.time, record: parsed }
      continue
    }
    if (position !== undefined) {
      const previous = entries[position]
      if (previous === undefined || previous.record.type !== 'adapter_custom') {
        throw new Error(subject + ': adapter timeline entry conflicts with another entry')
      }
      if (
        previous.record.kind !== parsed.kind ||
        previous.record.kindVersion !== parsed.kindVersion
      ) {
        throw new Error(subject + ': adapter timeline kind or version changed for the same id')
      }
      entries[position] = { seq: record.seq, time: record.time, record: parsed }
      continue
    }
    positions.set(key, entries.length)
    entries.push({ seq: record.seq, time: record.time, record: parsed })
  }
  return entries
}

function settleResultForCall(
  call: ExternalToolCallTimelineRecord,
  outcome: ExternalToolOutcome,
  subject: string,
): ExternalToolResult {
  let payload: unknown
  if (call.kind === 'adapter_custom') {
    payload = {
      id: call.id,
      kind: 'adapter_custom',
      adapterCustomKindVersion: call.adapterCustomKindVersion,
      outcome,
      data: null,
    }
  } else if (call.kind === 'shell') {
    payload = { id: call.id, kind: 'shell', kindVersion: 1, outcome, data: { exitCode: null } }
  } else {
    payload = { id: call.id, kind: call.kind, kindVersion: 1, outcome, data: null }
  }
  return parseSchema(externalToolResultSchema, payload, subject)
}

export class HubRecords {
  private readonly timelineRecords = new Map<string, TimelineRecord>()

  constructor(
    private readonly session: Session,
    events: readonly SessionEvent[],
  ) {
    for (const entry of foldTimelineRecords(events)) {
      this.timelineRecords.set(timelineRecordKey(entry.record), entry.record)
    }
  }

  writeTimeline(record: TimelineRecord): number {
    const subject = recordSubject(TIMELINE_RECORD, this.session.seq)
    const parsed = parseSchema(timelineRecordSchema, record, subject)
    const key = timelineRecordKey(parsed)
    const previous = this.timelineRecords.get(key)
    if (parsed.type === 'external-tool-call') {
      if (previous !== undefined) {
        throw new Error(subject + ': duplicate external tool call id ' + JSON.stringify(parsed.id))
      }
    } else if (parsed.type === 'external-tool-result') {
      if (previous === undefined) throw new Error(subject + ': external tool result has no call')
      if (previous.type === 'external-tool-result')
        throw new Error(subject + ': external tool already finished')
      if (previous.type !== 'external-tool-call')
        throw new Error(subject + ': external tool result has no call')
      validateToolResultMatchesCall(previous, parsed, subject)
    } else if (previous !== undefined) {
      if (previous.type !== 'adapter_custom') {
        throw new Error(subject + ': adapter timeline entry conflicts with another entry')
      }
      if (previous.kind !== parsed.kind || previous.kindVersion !== parsed.kindVersion) {
        throw new Error(subject + ': adapter timeline kind or version changed for the same id')
      }
    }
    const seq = Number(appendPluginRecord(this.session, TIMELINE_RECORD, parsed))
    this.timelineRecords.set(key, parsed)
    return seq
  }

  /** 写入一条外部工具调用 timeline 记录；id 在会话内必须唯一。 */
  writeExternalToolCall(call: ExternalToolCall): number {
    const subject = recordSubject(TIMELINE_RECORD, this.session.seq)
    const parsed = parseSchema(externalToolCallSchema, call, subject)
    const record = parseSchema(
      timelineRecordSchema,
      {
        timelineVersion: 1,
        type: 'external-tool-call',
        ...parsed,
      },
      subject,
    )
    return this.writeTimeline(record)
  }

  /** 写入外部工具结果 timeline 记录；必须存在未结束的同名调用。 */
  writeExternalToolResult(result: ExternalToolResult): number {
    const subject = recordSubject(TIMELINE_RECORD, this.session.seq)
    const parsed = parseSchema(externalToolResultSchema, result, subject)
    const record = parseSchema(
      timelineRecordSchema,
      {
        timelineVersion: 1,
        type: 'external-tool-result',
        ...parsed,
      },
      subject,
    )
    return this.writeTimeline(record)
  }

  /** 结束所有尚未收到结果的调用，避免 turn 关闭后界面仍显示运行中。 */
  settleOpenExternalTools(
    settlement:
      { readonly status: 'cancelled' } | { readonly status: 'failed'; readonly error: string },
  ): void {
    const subject = recordSubject(TIMELINE_RECORD, this.session.seq)
    for (const record of this.timelineRecords.values()) {
      if (record.type !== 'external-tool-call') continue
      const outcome: ExternalToolOutcome =
        settlement.status === 'cancelled'
          ? { status: 'cancelled', output: null, error: null, truncated: false }
          : { status: 'failed', output: null, error: settlement.error, truncated: false }
      this.writeExternalToolResult(settleResultForCall(record, outcome, subject))
    }
  }
}

/**
 * 折叠仍有效的 Forge 工作树请求，用于首轮绑定判定：turn/start 之后不再接受新的 request/cancel，
 * 但已经存在的未决请求在首轮内仍然算未决，不能因为 locked 就当作没有请求。
 */
export function openForgeWorktreeRequestOf(
  events: readonly SessionEvent[],
): PendingForgeWorktreeRequest | undefined {
  let request: PendingForgeWorktreeRequest | undefined
  let created = false
  let locked = false
  let stepped = false
  for (const event of events) {
    if (event.type === 'turn/start') {
      locked = true
      continue
    }
    if (event.type === 'step/start') {
      stepped = true
      continue
    }
    const record = pluginRecordOf(event)
    if (record?.type === WORKTREE_CREATED_RECORD) {
      if (created || stepped || request === undefined) continue
      if (createdWorktreeSchema.safeParse(record.data).success) created = true
      continue
    }
    if (
      record?.type !== WORKTREE_REQUEST_RECORD &&
      record?.type !== EARLIER_WORKTREE_REQUEST_RECORD
    ) {
      continue
    }
    const parsed = forgeWorktreeRecordSchema.safeParse(record.data)
    if (!parsed.success) continue
    const data = parsed.data
    switch (data.action) {
      case 'request':
        if (locked || created) break
        request =
          data.name === undefined
            ? { action: 'request', from: data.from }
            : { action: 'request', from: data.from, name: data.name }
        break
      case 'cancel':
        if (!locked && !created && request !== undefined) request = undefined
        break
      case 'created':
        if (!created && !stepped && request !== undefined) created = true
        break
      default:
        break
    }
  }
  return !stepped && !created ? request : undefined
}

/** 是否存在尚未处理完的 Forge 工作树请求。 */
export function hasOpenForgeWorktreeRequest(events: readonly SessionEvent[]): boolean {
  return openForgeWorktreeRequestOf(events) !== undefined
}

/** 把草稿首条消息携带的 Forge 请求写入新会话；记录格式只由本模块维护。 */
export function appendForgeWorktreeRequest(
  session: Session,
  request: PendingForgeWorktreeRequest,
): void {
  appendPluginRecord(session, WORKTREE_REQUEST_RECORD, request)
}

/** 清除草稿壳会话上残留的 Forge 请求，避免下一次借用时重复创建 worktree。 */
export function clearForgeWorktreeRequest(session: Session): void {
  if (!hasOpenForgeWorktreeRequest(session.snapshotEvents())) return
  appendPluginRecord(session, WORKTREE_REQUEST_RECORD, { action: 'cancel' })
}

/** 按稳定身份折叠 append-only timeline record；view.seq/time 指向该身份最新记录。 */
export function timelineOf(events: readonly SessionEvent[]): TimelineViewEntry[] {
  return foldTimelineRecords(events).map((entry) =>
    parseSchema(timelineViewEntrySchema, entry, recordSubject(TIMELINE_RECORD, entry.seq)),
  )
}

export interface ExternalToolRecordView {
  readonly seq: number
  readonly time: number
  readonly view: ExternalToolView
}

/** 按工具 id 合并调用和结果 timeline 记录；校验调用唯一和结果只出现一次。 */
export function externalToolsOf(events: readonly SessionEvent[]): ExternalToolRecordView[] {
  const entries: ExternalToolRecordView[] = []
  const positions = new Map<string, number>()
  for (const record of recordsOf(events)) {
    if (record.type !== TIMELINE_RECORD) continue
    const subject = recordSubject(record.type, record.seq)
    const parsed = parseSchema(timelineRecordSchema, record.data, subject)
    if (parsed.type === 'adapter_custom') continue
    if (parsed.type === 'external-tool-call') {
      if (positions.has(parsed.id)) {
        throw new Error(subject + ': duplicate external tool call id ' + JSON.stringify(parsed.id))
      }
      positions.set(parsed.id, entries.length)
      entries.push({
        seq: record.seq,
        time: record.time,
        view: { call: externalToolCallOfTimelineRecord(parsed), result: null },
      })
      continue
    }
    const position = positions.get(parsed.id)
    if (position === undefined) throw new Error(subject + ': external tool result has no call')
    const entry = entries[position]
    if (entry === undefined) throw new Error(subject + ': external tool result has no call')
    if (entry.view.result !== null) throw new Error(subject + ': external tool already finished')
    const result = externalToolResultOfTimelineRecord(parsed)
    validateToolResultMatchesCall(entry.view.call, result, subject)
    entries[position] = {
      ...entry,
      view: { call: entry.view.call, result },
    }
  }
  return entries
}
