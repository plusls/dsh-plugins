/** Session 行与注意力队列共用的状态标记、等待文案和相对时间格式化。 */

import type { ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { relativeTime, StateDot } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { HubLocaleKey } from './locales.ts'

export function pendingKindLabel(kind: string): HubLocaleKey {
  switch (kind) {
    case 'approval':
      return 'waitingApproval'
    case 'plan-review':
      return 'planReview'
    default:
      return 'waitingAnswer'
  }
}

export interface SessionMarkProps {
  readonly pendingInteraction: string | undefined
  readonly running: boolean
  readonly unread: boolean
  readonly failed: boolean
  readonly cold?: boolean
  readonly t: TranslateNS<'agentHub'>
}

export type SessionState = 'warning' | 'ongoing' | 'done' | 'error' | 'idle'

export interface SessionStateView {
  readonly state: SessionState
  readonly label: string
}

/** 状态槽优先级与原生侧栏一致：等待交互 > 运行中 > 原生未读 > 冷会话未启动 > 空闲。 */
export function sessionStateOf(props: SessionMarkProps): SessionStateView {
  const { pendingInteraction, running, unread, failed, cold, t } = props
  if (pendingInteraction !== undefined) {
    return { state: 'warning', label: t(pendingKindLabel(pendingInteraction)) }
  }
  if (running) return { state: 'ongoing', label: t('running') }
  if (unread)
    return { state: failed ? 'error' : 'done', label: t(failed ? 'unreadFailed' : 'unread') }
  if (cold === true) return { state: 'idle', label: t('cold') }
  return { state: 'idle', label: t('idle') }
}

/** 状态槽优先级与原生侧栏一致：等待交互 > 运行中 > 原生未读 > 空闲。 */
export function SessionMark(props: SessionMarkProps): ReactNode {
  const view = sessionStateOf(props)
  return (
    <>
      {view.state === 'idle' && props.cold !== true ? null : <StateDot state={view.state} />}
      <span className="ahb-hubVisuallyHidden">{view.label}</span>
    </>
  )
}

/** 行尾相对时间；没有 update 时省略。 */
export function sessionTimeLabel(
  updatedAt: number,
  now: number,
  t: TranslateNS<'agentHub'>,
): string {
  const { unit, n } = relativeTime(updatedAt, now)
  const keys = {
    now: 'timeNow',
    minutes: 'timeMinutes',
    hours: 'timeHours',
    days: 'timeDays',
    months: 'timeMonths',
    years: 'timeYears',
  } as const
  return t(keys[unit], { n })
}
