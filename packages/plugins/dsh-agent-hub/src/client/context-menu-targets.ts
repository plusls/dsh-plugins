/** Hub 客户端扩展的 contextMenu 目标与目标构造。 */

import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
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
}

export interface AgentHubWorkspaceMenuTarget {
  readonly workspaceId: string
  readonly title: string
  readonly displayTitle: string
  readonly path: string
}

declare module '@deepseek-ai/dsh-client-ui-context-menu/client' {
  interface ContextMenuTargetMap {
    'agent-hub-checkout': AgentHubCheckoutMenuTarget
    'agent-hub-workspace': AgentHubWorkspaceMenuTarget
  }
}

export function checkoutMenuTarget(target: AgentHubCheckoutMenuTarget): ContextMenuTarget {
  return { kind: 'agent-hub-checkout', value: target }
}

/** 复用原生 session 菜单目标：权限检查、快捷键提示、重命名与归档弹窗由 ui-workspace 提供。 */
export function hubSessionMenuTarget(target: AgentHubSessionMenuTarget): ContextMenuTarget {
  return {
    kind: 'session',
    value: {
      sessionId: brandString<SessionId>(target.sessionId),
      displayTitle: target.displayTitle,
    },
  }
}

export function workspaceMenuTarget(target: AgentHubWorkspaceMenuTarget): ContextMenuTarget {
  return { kind: 'agent-hub-workspace', value: target }
}

/** Slot inject 的右键菜单 opener 源；用于打开菜单时保持行高亮并抑制悬停卡片。 */
export type ContextMenuOpenerHooks = {
  readonly contextMenuOpener: HostObservable<string | null>
}

export type ContextMenuOpenerHook = PropsHooks<ContextMenuOpenerHooks>['useContextMenuOpener']
