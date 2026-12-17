/** Session plugin record 读写：数据形状全部来自共享 schema。 */

import { appendPluginRecord, pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import {
  EXTERNAL_TOOL_CALL_RECORD,
  EXTERNAL_TOOL_RESULT_RECORD,
  timelineEntryId,
  type ExternalToolCall,
  type ExternalToolCallRecord,
  type ExternalToolOutcome,
  type ExternalToolResult,
  type ExternalToolResultRecord,
  type ExternalToolView,
  type HarnessPersistence,
} from '../shared/contract.ts'
import { parseSchema } from '../shared/schema/common.ts'
import {
  checkpointRecordSchema,
  configRecordSchema,
  pendingCheckoutRecordSchema,
  sessionRecordSchema,
  type CheckpointRecord,
  type ConfigRecord,
  type PendingCheckoutRecord,
  type SessionRecord,
} from '../shared/schema/records.ts'
import { persistenceSchema } from '../shared/schema/adapter.ts'
import {
  timelineRecordSchema,
  timelineViewEntrySchema,
  type TimelineEntry,
  type TimelineRecord,
  type TimelineViewEntry,
} from '../shared/schema/timeline.ts'
import {
  externalToolCallRecordSchema,
  externalToolResultRecordSchema,
} from '../shared/schema/external-tools.ts'

export type { CheckpointRecord, ConfigRecord, PendingCheckoutRecord, SessionRecord, TimelineRecord }
export type { TimelineViewEntry }
export type { ExternalToolCall, ExternalToolResult, ExternalToolView }

export const SESSION_RECORD = 'plugin:agent-hub/session'
export const CONFIG_RECORD = 'plugin:agent-hub/config'
export const CHECKPOINT_RECORD = 'plugin:agent-hub/checkpoint'
export const PERSISTENCE_RECORD = 'plugin:agent-hub/persistence'
export const TIMELINE_RECORD = 'plugin:agent-hub/timeline'
export const PENDING_CHECKOUT_RECORD = 'plugin:agent-hub/pending-checkout'

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    'plugin:agent-hub/session': SessionRecord
    'plugin:agent-hub/config': ConfigRecord
    'plugin:agent-hub/checkpoint': CheckpointRecord
    'plugin:agent-hub/persistence': HarnessPersistence
    'plugin:agent-hub/timeline': TimelineRecord
    'plugin:agent-hub/pending-checkout': PendingCheckoutRecord
    'plugin:agent-hub/external-tool-call': ExternalToolCallRecord
    'plugin:agent-hub/external-tool-result': ExternalToolResultRecord
  }
}

function recordSubject(type: string, seq: number): string {
  return 'malformed ' + type + ' record at seq ' + String(seq)
}

function recordsOf(events: readonly SessionEvent[]): { type: string; seq: number; time: number; data: unknown }[] {
  return events.flatMap(event => {
    const record = pluginRecordOf(event)
    return record === undefined
      ? []
      : [{ type: record.type, seq: record.seq, time: record.time, data: record.data }]
  })
}

export class HubRecords {
  private sessionValue: SessionRecord | undefined
  private configValue: ConfigRecord = { providerOptions: {} }
  private persistenceValue: HarnessPersistence | undefined
  private checkpointValue: CheckpointRecord | undefined
  private readonly checkpointValues: CheckpointRecord[] = []
  private readonly timelineEntries = new Map<string, TimelineEntry>()
  private readonly externalToolCalls = new Map<string, ExternalToolView>()

  constructor(private readonly session: Session, events: readonly SessionEvent[]) {
    for (const record of recordsOf(events)) {
      switch (record.type) {
        case SESSION_RECORD:
          this.sessionValue = parseSchema(sessionRecordSchema, record.data, recordSubject(record.type, record.seq))
          break
        case CONFIG_RECORD:
          this.configValue = parseSchema(configRecordSchema, record.data, recordSubject(record.type, record.seq))
          break
        case PERSISTENCE_RECORD:
          this.persistenceValue = parseSchema(persistenceSchema, record.data, recordSubject(record.type, record.seq))
          break
        case CHECKPOINT_RECORD:
          this.checkpointValue = parseSchema(checkpointRecordSchema, record.data, recordSubject(record.type, record.seq))
          this.checkpointValues.push(this.checkpointValue)
          break
        case TIMELINE_RECORD:
          parseSchema(timelineRecordSchema, record.data, recordSubject(record.type, record.seq))
          break
        default:
          break
      }
    }
    for (const view of timelineOf(events)) this.timelineEntries.set(timelineEntryId(view.entry), view.entry)
    for (const entry of externalToolsOf(events)) {
      this.externalToolCalls.set(entry.view.call.callId, entry.view)
    }
  }

  writeSession(record: SessionRecord): void {
    const parsed = parseSchema(sessionRecordSchema, record, recordSubject(SESSION_RECORD, this.session.seq))
    if (JSON.stringify(this.sessionValue) === JSON.stringify(parsed)) return
    appendPluginRecord(this.session, SESSION_RECORD, parsed)
    this.sessionValue = parsed
  }

  config(): ConfigRecord {
    return this.configValue
  }

  writeConfig(record: ConfigRecord): void {
    const parsed = parseSchema(configRecordSchema, record, recordSubject(CONFIG_RECORD, this.session.seq))
    if (JSON.stringify(this.configValue) === JSON.stringify(parsed)) return
    appendPluginRecord(this.session, CONFIG_RECORD, parsed)
    this.configValue = parsed
  }

  async persistenceRead(): Promise<HarnessPersistence | undefined> {
    if (this.persistenceValue === undefined) return undefined
    return parseSchema(persistenceSchema, this.persistenceValue, recordSubject(PERSISTENCE_RECORD, this.session.seq))
  }

  async persistenceWrite(value: HarnessPersistence): Promise<void> {
    const parsed = parseSchema(persistenceSchema, value, recordSubject(PERSISTENCE_RECORD, this.session.seq))
    appendPluginRecord(this.session, PERSISTENCE_RECORD, parsed)
    this.persistenceValue = parsed
  }

  writeCheckpoint(token: import('../shared/schema/common.ts').JsonValue, eventSeq: number): void {
    const parsed = parseSchema(checkpointRecordSchema, { token, eventSeq }, recordSubject(CHECKPOINT_RECORD, this.session.seq))
    appendPluginRecord(this.session, CHECKPOINT_RECORD, parsed)
    this.checkpointValue = parsed
    this.checkpointValues.push(parsed)
  }

  checkpoint(): CheckpointRecord | undefined {
    return this.checkpointValue
  }

  checkpoints(): readonly CheckpointRecord[] {
    return this.checkpointValues
  }

  writeTimeline(entry: TimelineEntry): number {
    const subject = recordSubject(TIMELINE_RECORD, this.session.seq)
    const parsed = parseSchema(timelineRecordSchema, { entry }, subject)
    const id = timelineEntryId(entry)
    const previous = this.timelineEntries.get(id)
    if (previous !== undefined) {
      validateTimelineUpdate(previous, entry, subject)
    } else if (entry.owner === 'hub' && entry.data.status !== 'running') {
      throw new Error(subject + ': external harness tool must start as running')
    }
    const seq = Number(appendPluginRecord(this.session, TIMELINE_RECORD, parsed))
    this.timelineEntries.set(id, entry)
    return seq
  }

  /** 写入一条外部工具调用记录；callId 在会话内必须唯一。 */
  writeExternalToolCall(adapterId: string, call: ExternalToolCall): number {
    const subject = recordSubject(EXTERNAL_TOOL_CALL_RECORD, this.session.seq)
    const record = parseSchema(externalToolCallRecordSchema, { adapterId, call }, subject)
    if (this.externalToolCalls.has(record.call.callId)) {
      throw new Error(subject + ': duplicate external tool call id ' + JSON.stringify(record.call.callId))
    }
    const seq = Number(appendPluginRecord(this.session, EXTERNAL_TOOL_CALL_RECORD, record))
    this.externalToolCalls.set(record.call.callId, {
      adapterId: record.adapterId,
      call: record.call,
      outcome: null,
    })
    return seq
  }

  /** 写入外部工具结果；必须存在未结束的同名调用，且 adapterId 一致。 */
  writeExternalToolResult(adapterId: string, result: ExternalToolResult): number {
    const subject = recordSubject(EXTERNAL_TOOL_RESULT_RECORD, this.session.seq)
    const record = parseSchema(externalToolResultRecordSchema, { adapterId, result }, subject)
    const current = this.externalToolCalls.get(record.result.callId)
    if (current === undefined) throw new Error(subject + ': external tool result has no call')
    if (current.adapterId !== record.adapterId) throw new Error(subject + ': external tool adapter changed')
    if (current.outcome !== null) throw new Error(subject + ': external tool already finished')
    const seq = Number(appendPluginRecord(this.session, EXTERNAL_TOOL_RESULT_RECORD, record))
    this.externalToolCalls.set(record.result.callId, { ...current, outcome: record.result.outcome })
    return seq
  }

  /** 结束所有尚未收到结果的调用，避免 turn 关闭后界面仍显示运行中。 */
  settleOpenExternalTools(settlement: { readonly status: 'cancelled' } | { readonly status: 'failed'; readonly error: string }): void {
    for (const current of this.externalToolCalls.values()) {
      if (current.outcome !== null) continue
      const outcome: ExternalToolOutcome = settlement.status === 'cancelled'
        ? { status: 'cancelled', output: null, error: null, truncated: false }
        : { status: 'failed', output: null, error: settlement.error, truncated: false }
      this.writeExternalToolResult(current.adapterId, { callId: current.call.callId, outcome })
    }
  }
}

export function sessionRecordOf(events: readonly SessionEvent[]): SessionRecord | undefined {
  let found: SessionRecord | undefined
  for (const record of recordsOf(events)) {
    if (record.type !== SESSION_RECORD) continue
    const parsed = parseSchema(sessionRecordSchema, record.data, recordSubject(record.type, record.seq))
    if (found !== undefined && found.adapterId !== parsed.adapterId) {
      throw new TypeError('Agent Hub session records name different adapters')
    }
    found = parsed
  }
  return found
}

export function configOf(events: readonly SessionEvent[]): ConfigRecord {
  let value: ConfigRecord = { providerOptions: {} }
  for (const record of recordsOf(events)) {
    if (record.type !== CONFIG_RECORD) continue
    value = parseSchema(configRecordSchema, record.data, recordSubject(record.type, record.seq))
  }
  return value
}

export function persistenceOf(events: readonly SessionEvent[]): HarnessPersistence | undefined {
  let value: HarnessPersistence | undefined
  for (const record of recordsOf(events)) {
    if (record.type !== PERSISTENCE_RECORD) continue
    value = parseSchema(persistenceSchema, record.data, recordSubject(record.type, record.seq))
  }
  return value
}

/** 读取原生 Session 日志里最新一条待创建 Checkout 记录。 */
export function pendingCheckoutOf(events: readonly SessionEvent[]): PendingCheckoutRecord | undefined {
  let value: PendingCheckoutRecord | undefined
  for (const event of events) {
    const record = pluginRecordOf(event)
    if (record?.type !== PENDING_CHECKOUT_RECORD) continue
    const parsed = parseSchema(pendingCheckoutRecordSchema, record.data, recordSubject(PENDING_CHECKOUT_RECORD, record.seq))
    value = parsed
  }
  return value
}

/** 追加一条待创建 Checkout 记录，后续读取以最新一条为准。 */
export function appendPendingCheckout(session: Session, record: PendingCheckoutRecord): void {
  const parsed = parseSchema(pendingCheckoutRecordSchema, record, recordSubject(PENDING_CHECKOUT_RECORD, session.seq))
  appendPluginRecord(session, PENDING_CHECKOUT_RECORD, parsed)
}

export function checkpointsOf(events: readonly SessionEvent[]): CheckpointRecord[] {
  const results: CheckpointRecord[] = []
  for (const record of recordsOf(events)) {
    if (record.type !== CHECKPOINT_RECORD) continue
    results.push(parseSchema(checkpointRecordSchema, record.data, recordSubject(record.type, record.seq)))
  }
  return results
}

/** 按稳定身份折叠 append-only timeline record；Hub 外部工具条目校验完整生命周期。 */
export function timelineOf(events: readonly SessionEvent[]): TimelineViewEntry[] {
  const positions = new Map<string, number>()
  const results: TimelineViewEntry[] = []
  for (const record of recordsOf(events)) {
    if (record.type !== TIMELINE_RECORD) continue
    const subject = recordSubject(record.type, record.seq)
    const parsed = parseSchema(timelineRecordSchema, record.data, subject)
    const entry = parsed.entry
    const id = timelineEntryId(entry)
    const position = positions.get(id)
    if (position !== undefined) {
      const previous = results[position]!.entry
      validateTimelineUpdate(previous, entry, subject)
      results[position] = parseSchema(timelineViewEntrySchema, { seq: record.seq, time: record.time, entry }, subject)
      continue
    }
    if (entry.owner === 'hub' && entry.data.status !== 'running') {
      throw new Error(subject + ': external harness tool must start as running')
    }
    positions.set(id, results.length)
    results.push(parseSchema(timelineViewEntrySchema, { seq: record.seq, time: record.time, entry }, subject))
  }
  return results
}

export interface ExternalToolRecordView {
  readonly seq: number
  readonly time: number
  readonly view: ExternalToolView
}

/** 按 callId 折叠外部工具调用和结果记录；校验调用唯一和结果只出现一次。 */
export function externalToolsOf(events: readonly SessionEvent[]): ExternalToolRecordView[] {
  const entries: ExternalToolRecordView[] = []
  const positions = new Map<string, number>()
  for (const record of recordsOf(events)) {
    if (record.type === EXTERNAL_TOOL_CALL_RECORD) {
      const subject = recordSubject(record.type, record.seq)
      const parsed = parseSchema(externalToolCallRecordSchema, record.data, subject)
      if (positions.has(parsed.call.callId)) {
        throw new Error(subject + ': duplicate external tool call id ' + JSON.stringify(parsed.call.callId))
      }
      positions.set(parsed.call.callId, entries.length)
      entries.push({
        seq: record.seq,
        time: record.time,
        view: { adapterId: parsed.adapterId, call: parsed.call, outcome: null },
      })
      continue
    }
    if (record.type !== EXTERNAL_TOOL_RESULT_RECORD) continue
    const subject = recordSubject(record.type, record.seq)
    const parsed = parseSchema(externalToolResultRecordSchema, record.data, subject)
    const position = positions.get(parsed.result.callId)
    if (position === undefined) throw new Error(subject + ': external tool result has no call')
    const entry = entries[position]
    if (entry === undefined) throw new Error(subject + ': external tool result has no call')
    if (entry.view.adapterId !== parsed.adapterId) throw new Error(subject + ': external tool adapter changed')
    if (entry.view.outcome !== null) throw new Error(subject + ': external tool already finished')
    entries[position] = { ...entry, view: { ...entry.view, outcome: parsed.result.outcome } }
  }
  return entries
}

function validateTimelineUpdate(previous: TimelineEntry, entry: TimelineEntry, subject: string): void {
  if (previous.owner === 'hub') {
    if (entry.owner !== 'hub') throw new Error(subject + ': timeline entry owner changed')
    if (previous.data.name !== entry.data.name) throw new Error(subject + ': external tool name changed')
    if (previous.data.status !== 'running') throw new Error(subject + ': external tool already finished')
    if (entry.data.status === 'running') throw new Error(subject + ': external tool result must be terminal')
    return
  }
  if (entry.owner === 'hub') throw new Error(subject + ': timeline entry owner changed')
  if (previous.kind !== entry.kind || previous.version !== entry.version) {
    throw new Error(subject + ': plugin timeline kind or version changed for the same id')
  }
}
