/** 外部工具插件记录到主线会话节点的匹配与合并定义。 */

import type { SessionEventLike } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ChatNode } from '@deepseek-ai/dsh-client-ui-chat/client'
import type {
  ConversationMatchResult,
  ConversationNodeDefinition,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import {
  EXTERNAL_TOOL_CALL_RECORD,
  EXTERNAL_TOOL_RESULT_RECORD,
  type ExternalToolView,
} from '../shared/contract.ts'
import { parseSchema } from '../shared/schema/common.ts'
import {
  externalToolCallRecordSchema,
  externalToolResultRecordSchema,
} from '../shared/schema/external-tools.ts'
import { EXTERNAL_TOOL_NODE_KIND } from './external-tools.ts'

declare module '@deepseek-ai/dsh-client-ui-chat/client' {
  interface ChatNodeDataMap {
    /** 外部 harness 工具调用的合并视图；outcome 为 null 时仍在运行。 */
    'agent-hub-external-tool': ExternalToolView
  }
}

function recordDataFor(event: SessionEventLike, type: string): unknown {
  if (Reflect.get(event, 'type') !== type) return undefined
  if (Reflect.get(event, 'ignorable') !== true) return undefined
  return Reflect.get(event, 'data')
}

/** 按插件记录类型匹配外部工具调用或结果事件，供会话事件流投影使用。 */
export function matchExternalToolRecord(type: string, data: unknown): ConversationMatchResult | null {
  if (type === EXTERNAL_TOOL_CALL_RECORD) {
    const parsed = externalToolCallRecordSchema.safeParse(data)
    return parsed.success ? { id: parsed.data.call.callId, role: 'start' } : null
  }
  if (type === EXTERNAL_TOOL_RESULT_RECORD) {
    const parsed = externalToolResultRecordSchema.safeParse(data)
    return parsed.success ? { id: parsed.data.result.callId, role: 'update' } : null
  }
  return null
}

/** 从调用记录创建初始视图；outcome 为 null 表示尚未结束。 */
export function startExternalToolRecord(data: unknown): ExternalToolView {
  const parsed = parseSchema(externalToolCallRecordSchema, data, 'external tool call record')
  return { adapterId: parsed.adapterId, call: parsed.call, outcome: null }
}

/** 合并结果记录；adapterId 与 callId 必须和已有调用一致，且只能结束一次。 */
export function updateExternalToolRecord(view: ExternalToolView, data: unknown): ExternalToolView {
  const parsed = parseSchema(externalToolResultRecordSchema, data, 'external tool result record')
  if (parsed.adapterId !== view.adapterId) {
    throw new Error('external tool adapter changed for ' + view.call.callId)
  }
  if (parsed.result.callId !== view.call.callId) {
    throw new Error('external tool result does not match its call')
  }
  if (view.outcome !== null) {
    throw new Error('external tool already finished for ' + view.call.callId)
  }
  return { ...view, outcome: parsed.result.outcome }
}

export const externalToolNodeDefinition: ConversationNodeDefinition<ExternalToolView> = {
  kind: EXTERNAL_TOOL_NODE_KIND,
  target: 'chat',
  match: (event) => {
    const type: unknown = Reflect.get(event, 'type')
    if (type === EXTERNAL_TOOL_CALL_RECORD || type === EXTERNAL_TOOL_RESULT_RECORD) {
      return matchExternalToolRecord(type, recordDataFor(event, type))
    }
    return null
  },
  start: (_context, match) => startExternalToolRecord(recordDataFor(match.event, EXTERNAL_TOOL_CALL_RECORD)),
  update: (context, match) => updateExternalToolRecord(
    context.state,
    recordDataFor(match.event, EXTERNAL_TOOL_RESULT_RECORD),
  ),
  buildViewNode: (context) => {
    if (context.state === undefined) return null
    const start = context.start ?? context.matches[0]
    if (start === undefined) return null
    return {
      key: context.key,
      kind: EXTERNAL_TOOL_NODE_KIND,
      id: context.id,
      target: 'chat',
      anchorSeq: Number(start.event.seq),
      location: start.location,
      visibility: 'visible',
      data: context.state,
    } satisfies ChatNode<'agent-hub-external-tool'>
  },
}
