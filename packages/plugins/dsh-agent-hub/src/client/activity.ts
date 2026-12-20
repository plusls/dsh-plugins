/** 会话活动族的展示文案：Checkout 归档确认与 Session 归档确认共用。 */

import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'

export interface ActivityEntry {
  readonly kind: string
  readonly items?:
    readonly { readonly id: string; readonly label?: string | undefined }[] | undefined
}

export function activityKindLabel(kind: string, t: TranslateNS<'agentHub'>): string {
  switch (kind) {
    case 'turn':
      return t('activityTurn')
    case 'harness':
      return t('activityHarness')
    case 'job':
      return t('activityJob')
    case 'subagent':
      return t('activitySubagent')
    case 'schedule':
      return t('activitySchedule')
    default:
      return t('activityOther', { kind })
  }
}

export function activityText(activity: ActivityEntry, t: TranslateNS<'agentHub'>): string {
  const label = activityKindLabel(activity.kind, t)
  const items = activity.items ?? []
  if (items.length === 0) return label
  return label + ' · ' + items.map((item) => item.label ?? item.id).join(', ')
}
