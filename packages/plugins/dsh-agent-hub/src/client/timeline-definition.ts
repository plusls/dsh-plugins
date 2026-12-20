/** 统一 timeline 插件记录到主线会话节点的匹配、调用结果合并与更新。 */

import type { SessionEventLike } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ChatNode } from '@deepseek-ai/dsh-client-ui-chat/client'
import type {
  ConversationMatchResult,
  ConversationNodeDefinition,
  ConversationStartMatch,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import {
  TIMELINE_RECORD,
  type AdapterCustomTimelineRecord,
  type ExternalToolView,
  type TimelineRecord,
} from '../shared/contract.ts'
import {
  externalToolCallOfTimelineRecord,
  externalToolResultMatchesCall,
  externalToolResultOfTimelineRecord,
} from '../shared/timeline-record.ts'
import { TIMELINE_NODE_KIND, type TimelineNodeData } from './timeline.ts'

declare module '@deepseek-ai/dsh-client-ui-chat/client' {
  interface ChatNodeDataMap {
    /** 统一 timeline 节点：外部工具合并视图或 adapter 自定义事件。 */
    'agent-hub-timeline': TimelineNodeData
  }
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 同源会话记录已由服务端协议校验；这里只做节点路由所需的最小类型收窄。 */
function isTimelineRecord(data: unknown): data is TimelineRecord {
  if (!isRecord(data) || data['timelineVersion'] !== 1 || typeof data['id'] !== 'string')
    return false
  const type = data['type']
  return (
    type === 'external-tool-call' || type === 'external-tool-result' || type === 'adapter_custom'
  )
}

function recordDataFor(event: SessionEventLike, type: string): unknown {
  if (Reflect.get(event, 'type') !== type) return undefined
  if (Reflect.get(event, 'ignorable') !== true) return undefined
  return Reflect.get(event, 'data')
}

/** 匹配 plugin:agent-hub/timeline 记录，向会话事件流声明节点身份与角色。 */
export function matchTimelineRecord(type: string, data: unknown): ConversationMatchResult | null {
  if (type !== TIMELINE_RECORD || !isTimelineRecord(data)) return null
  if (data.type === 'external-tool-call') return { id: 'tool:' + data.id, role: 'start' }
  if (data.type === 'external-tool-result') return { id: 'tool:' + data.id, role: 'update' }
  return { id: 'adapter:' + data.id, role: 'start' }
}

function adapterCustomState(record: AdapterCustomTimelineRecord): TimelineNodeData {
  return {
    type: 'adapter_custom',
    id: record.id,
    kind: record.kind,
    kindVersion: record.kindVersion,
    data: record.data,
  }
}

/** 从最早匹配记录创建 timeline 节点初始状态。 */
export function startTimelineRecord(data: unknown): TimelineNodeData {
  if (!isTimelineRecord(data)) throw new TypeError('timeline record: invalid record')
  if (data.type === 'external-tool-call') {
    return {
      type: 'external-tool',
      view: { call: externalToolCallOfTimelineRecord(data), result: null },
    }
  }
  if (data.type === 'adapter_custom') return adapterCustomState(data)
  throw new Error('timeline node must start with a tool call or adapter_custom event')
}

/** 合并工具结果或替换 adapter 自定义事件的展示数据。 */
export function updateTimelineRecord(state: TimelineNodeData, data: unknown): TimelineNodeData {
  if (!isTimelineRecord(data)) throw new TypeError('timeline record: invalid record')
  if (data.type === 'external-tool-result') {
    if (state.type !== 'external-tool')
      throw new Error('external tool result does not match a tool call node')
    const call = state.view.call
    const result = externalToolResultOfTimelineRecord(data)
    if (result.id !== call.id) throw new Error('external tool result does not match its call')
    if (!externalToolResultMatchesCall(call, result)) {
      throw new Error('external tool result kind or version does not match its call')
    }
    if (state.view.result !== null) throw new Error('external tool already finished for ' + call.id)
    const view: ExternalToolView = { call, result }
    return { type: 'external-tool', view }
  }
  if (data.type === 'adapter_custom') {
    if (state.type !== 'adapter_custom')
      throw new Error('adapter timeline update does not match an adapter node')
    if (state.id !== data.id) throw new Error('adapter timeline update does not match its id')
    if (state.kind !== data.kind || state.kindVersion !== data.kindVersion) {
      throw new Error('adapter timeline kind or version changed for ' + data.id)
    }
    return adapterCustomState(data)
  }
  throw new Error('duplicate external tool call timeline record for ' + data.id)
}

function startFromMatch(match: ConversationStartMatch): TimelineNodeData {
  return startTimelineRecord(recordDataFor(match.event, TIMELINE_RECORD))
}

export const timelineNodeDefinition: ConversationNodeDefinition<TimelineNodeData> = {
  kind: TIMELINE_NODE_KIND,
  target: 'chat',
  match: (event) => {
    const type: unknown = Reflect.get(event, 'type')
    if (typeof type !== 'string') return null
    return matchTimelineRecord(type, recordDataFor(event, type))
  },
  start: (_context, match) => startFromMatch(match),
  update: (context, match) =>
    updateTimelineRecord(context.state, recordDataFor(match.event, TIMELINE_RECORD)),
  buildViewNode: (context) => {
    if (context.state === undefined) return null
    const start = context.start ?? context.matches[0]
    if (start === undefined) return null
    return {
      key: context.key,
      kind: TIMELINE_NODE_KIND,
      id: context.id,
      target: 'chat',
      anchorSeq: Number(start.event.seq),
      location: start.location,
      visibility: 'visible',
      data: context.state,
    } satisfies ChatNode<'agent-hub-timeline'>
  },
}
