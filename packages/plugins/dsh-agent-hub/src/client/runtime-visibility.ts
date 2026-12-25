/** 运行时控件可见性：隐藏会话的伪造 origin 不参与判断。 */

import type { SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { HubDraftSessionView } from '../shared/schema/hub.ts'
import type { HubSessionAdapterInfo } from './hub-data.ts'

export function runtimeControlVisible(
  summary: SessionSummary | undefined,
  adapter: HubSessionAdapterInfo | undefined,
  draft: HubDraftSessionView | undefined,
): boolean {
  return summary !== undefined && (adapter !== undefined || draft !== undefined)
}
