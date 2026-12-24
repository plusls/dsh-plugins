/** 复用原生 session 右键菜单目标。 */

import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ContextMenuTarget } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type { HostObservable, PropsHooks } from '@deepseek-ai/dsh-client-ui-slots/client'

export interface AgentHubSessionMenuTarget {
  readonly sessionId: string
  readonly displayTitle: string
}

/** 复用原生 session 菜单目标：重命名、归档等操作由 ui-workspace 提供。 */
export function hubSessionMenuTarget(target: AgentHubSessionMenuTarget): ContextMenuTarget {
  return {
    kind: 'session',
    value: {
      sessionId: brandString<SessionId>(target.sessionId),
      displayTitle: target.displayTitle,
    },
  }
}

export type ContextMenuOpenerHooks = {
  readonly contextMenuOpener: HostObservable<string | null>
}

export type ContextMenuOpenerHook = PropsHooks<ContextMenuOpenerHooks>['useContextMenuOpener']
