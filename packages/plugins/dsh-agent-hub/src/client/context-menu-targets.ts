/** Hub 客户端扩展的 contextMenu 目标与目标构造。 */

import type { ContextMenuTarget } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type { HostObservable, PropsHooks } from '@deepseek-ai/dsh-client-ui-slots/client'

export interface AgentHubCheckoutMenuTarget {
  readonly checkoutId: string
  readonly title: string | null
  readonly displayTitle: string
  readonly path: string
  readonly kind: 'local' | 'worktree'
  readonly archived: boolean
}

export interface AgentHubSessionMenuTarget {
  readonly sessionId: string
  readonly displayTitle: string
  readonly forkable: boolean
  readonly unread: boolean
  readonly pinned: boolean
}

declare module '@deepseek-ai/dsh-client-ui-context-menu/client' {
  interface ContextMenuTargetMap {
    'agent-hub-checkout': AgentHubCheckoutMenuTarget
    'agent-hub-session': AgentHubSessionMenuTarget
  }
}

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap {
    agentHubSessionAction: unknown
  }
}

export function checkoutMenuTarget(target: AgentHubCheckoutMenuTarget): ContextMenuTarget {
  return { kind: 'agent-hub-checkout', value: target }
}

export function hubSessionMenuTarget(target: AgentHubSessionMenuTarget): ContextMenuTarget {
  return { kind: 'agent-hub-session', value: target }
}

/** Slot inject 的右键菜单 opener 源；用于打开菜单时保持行高亮并抑制悬停卡片。 */
export type ContextMenuOpenerHooks = {
  readonly contextMenuOpener: HostObservable<string | null>
}

export type ContextMenuOpenerHook = PropsHooks<ContextMenuOpenerHooks>['useContextMenuOpener']
