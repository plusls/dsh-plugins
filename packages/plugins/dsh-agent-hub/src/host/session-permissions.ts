/** 外部 harness 会话的 DSH 权限：固定全通并显式写入权限事件，避免被 Auto review 默认设为 auto。 */

import type { KnobState } from '@deepseek-ai/dsh-permission-presets'
import type { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import type { ApprovalPolicy } from '@deepseek-ai/dsh-user-approval'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { SessionData } from '@deepseek-ai/dsh-session-data'

/** 外部 harness 在 DSH 侧使用的全通权限预设名与两个 knob 的目标值。 */
export const HARNESS_FULL_ACCESS_PRESET = 'danger-full-access'
type SandboxMode = Parameters<typeof setSandboxMode>[1]
const HARNESS_SANDBOX_MODE: SandboxMode = 'danger-full-access'
const HARNESS_APPROVAL_POLICY: ApprovalPolicy = 'never'

function permissionStateOf(events: readonly SessionEvent[]): KnobState {
  let preset: string | null = null
  let sandbox: KnobState['sandbox'] = null
  let approval: KnobState['approval'] = null
  for (const event of events) {
    if (event.type === 'permission/preset') preset = event.data.preset
    else if (event.type === 'sandbox/mode') sandbox = event.data.mode
    else if (event.type === 'approval/policy') approval = event.data.policy
  }
  return { preset, sandbox, approval }
}

/**
 * 在 session/created announce 之前把 Hub 会话权限写为显式全通（danger-full-access + approval never）。
 * 权限事件直接追加到未发布的 SessionData 初始历史，只补与目标不同的事件；
 * 这样 dsh-auto-review-default 的 prepend agent/created 监听器读到的是创建方显式权限而跳过默认 auto。
 */
export function applyHarnessFullAccessPermission(
  data: SessionData,
  events: readonly SessionEvent[],
): readonly SessionEvent[] {
  const state = permissionStateOf(events)
  const time = Date.now()
  const appended: SessionEvent[] = []
  let seq = data.seq
  if (state.preset !== HARNESS_FULL_ACCESS_PRESET) {
    appended.push({
      seq: SessionSeq(seq++),
      time,
      type: 'permission/preset',
      data: { preset: HARNESS_FULL_ACCESS_PRESET },
    })
  }
  if (state.sandbox !== HARNESS_SANDBOX_MODE) {
    appended.push({
      seq: SessionSeq(seq++),
      time,
      type: 'sandbox/mode',
      data: { mode: HARNESS_SANDBOX_MODE },
    })
  }
  if (state.approval !== HARNESS_APPROVAL_POLICY) {
    appended.push({
      seq: SessionSeq(seq++),
      time,
      type: 'approval/policy',
      data: { policy: HARNESS_APPROVAL_POLICY },
    })
  }
  if (appended.length === 0) return events
  data.append(appended)
  return [...events, ...appended]
}
