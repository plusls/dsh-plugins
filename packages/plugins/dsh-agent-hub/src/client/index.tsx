/** Agent Hub 浏览器入口：左侧栏入口、Hub 管理页与 Session Panel section。 */

import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { IWorkspaces } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import type { ContextMenus, MenuAction } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { UiWorkspace } from '@deepseek-ai/dsh-client-ui-workspace/client'
import { writeClipboard } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { createHubCheckoutSession } from './api.ts'
import { CheckoutArchiveOverlay, toggleCheckoutArchive } from './CheckoutArchiveDialog.tsx'
import { CheckoutRenameOverlay, requestCheckoutRename } from './CheckoutRenameDialog.tsx'
import { AgentHubIcon, AgentHubPage } from './Panel.tsx'
import { AgentHubSessionPanel } from './SessionPanel.tsx'
import { TimelineNode } from './TimelineNode.tsx'
import { timelineNodeDefinition } from './timeline-definition.ts'
import { AgentHubSidebar, type AgentHubSidebarInjected } from './AgentHubSidebar.tsx'
import {
  AgentHubCheckoutProgress,
  AgentHubCheckoutSection,
  type AgentHubCheckoutSectionInjected,
} from './CheckoutSection.tsx'
import type { ActivityEntry } from './activity.ts'
import { z } from 'zod'
import { requestSessionArchiveConfirm, SessionArchiveOverlay } from './SessionArchiveDialog.tsx'
import { requestSessionRename, SessionRenameOverlay } from './SessionRenameDialog.tsx'
import { HubModelSelect } from './HubModelSelect.tsx'
import { HubPermissionSelect } from './HubPermissionSelect.tsx'
import { RuntimeSelect, type RuntimeSelectInjected } from './RuntimeSelect.tsx'
import { HubWorkspacePicker } from './HeroWorkspaceChip.tsx'
import { NewCheckoutFields } from './NewCheckoutFields.tsx'
import {
  checkoutOfSession,
  currentHubState,
  installHubStateSync,
  isHubSessionId,
  mainViewSessionId,
  mainViewSessionIds,
  subscribeHubStateSnapshot,
} from './hub-data.ts'
import { en, zh } from './locales.ts'
import { TIMELINE_NODE_KIND } from './timeline.ts'
import { MessageRevertAction, type MessageRevertActionInjected } from './MessageRevertAction.tsx'
import { createMessageRevertController } from './message-revert.ts'

export {
  registerHarnessExternalToolRenderer,
  registerHarnessTimelineRenderer,
} from './timeline.ts'
export type {
  HarnessExternalToolRenderProps,
  HarnessExternalToolRenderer,
  HarnessTimelineRenderProps,
  HarnessTimelineRenderer,
} from './timeline.ts'

export const inject = ['slots', 'locale', 'sessions', 'workspaces', 'uiWorkspace', 'contextMenus', 'uiSession', 'uiSession.sessionStatus', 'uiConversation']

const NS = 'agentHub'
const PANEL_ID = 'agent-hub'

export function apply(ctx: Context): void {
  const locale: LocaleRuntime = ctx.locale
  const slots: SlotRegistry = ctx.slots
  const sessions: ISessions = ctx.sessions
  const workspaces: IWorkspaces = ctx.workspaces
  const uiWorkspace: UiWorkspace = ctx.uiWorkspace
  const contextMenus: ContextMenus = ctx.contextMenus
  const uiSession = ctx.uiSession
  ctx.effect(() => installHubStateSync(), 'agentHub:stateSync')
  ctx.effect(() => locale.register(NS, 'zh', zh), 'agentHub:zh dictionary')
  ctx.effect(() => locale.register(NS, 'en', en), 'agentHub:en dictionary')
  const t = locale.bind(NS)
  const openSession = (sessionId: string): void => {
    uiWorkspace.openSession(brandString<SessionId>(sessionId))
  }
  const revertController = createMessageRevertController({
    sessions,
    openSession,
    failureLabel: () => t('actionFailed'),
    notifyFailure: (text) => { contextMenus.notify(text, false) },
  })
  const revertInject = (): MessageRevertActionInjected => ({
    hooks: { reverting: revertController.reverting },
    revert: (sessionId, messageId) => revertController.revert(sessionId, messageId),
  })
  ctx.effect(() => () => { revertController.dispose() }, 'agentHub:messageRevertController')
  const exposeSlot = (
    key: Parameters<SlotRegistry['inject']>[0],
    callback: () => () => void,
  ): void => {
    ctx.effect(() => slots.inject(key, callback), 'agentHub:' + key)
  }
  // priority -1 低于内置 ui-workspace 的默认 0，单槽按最低 priority 渲染，从而替换内置 Sidebar。
  exposeSlot('sidebar.workspaces', () => slots.register({
    name: 'sidebar.workspaces',
    priority: -1,
    locale: NS,
    inject: (): AgentHubSidebarInjected => ({
      openSession,
      hooks: { contextMenuOpener: contextMenus.opener },
      createWorkspace: input => workspaces.create(input),
      startWorkspace: workspaceId => { uiWorkspace.startSession(workspaceId, { clearPreviousDraft: false }) },
      hasDirectoryFlow: () => slots.entries('sidebar.workspaces.directoryFlow').length > 0,
      subscribeDirectoryFlow: listener => slots.subscribe('sidebar.workspaces.directoryFlow', listener),
    }),
  }, AgentHubSidebar))
  // Hero 工作区控件由 Hub 接管：绑定 Checkout 或待创建 Checkout 的会话显示锁定标签，普通会话委托原生选择器。
  exposeSlot('conversation.hero.workspace', () => slots.register({
    name: 'conversation.hero.workspace',
    priority: -1,
    locale: NS,
  }, HubWorkspacePicker))
  exposeSlot('conversation.input.dock', () => slots.register({
    name: 'conversation.input.dock',
    id: 'agent-hub-new-checkout',
    order: 1,
    locale: NS,
  }, NewCheckoutFields))
  ctx.effect(() => ctx.uiConversation.events.register(timelineNodeDefinition), 'agentHub:timelineDefinition')
  exposeSlot('conversation.chat.node', () => slots.register({
    name: 'conversation.chat.node',
    key: TIMELINE_NODE_KIND,
    locale: 'conversation',
  }, TimelineNode))
  exposeSlot('sidebar.panellist', () => slots.register({
    name: 'sidebar.panellist',
    id: PANEL_ID,
    order: 40,
    label: () => t('panel'),
    locale: NS,
  }, AgentHubIcon))
  exposeSlot('main', () => slots.register({
    name: 'main',
    key: PANEL_ID,
    locale: NS,
  }, AgentHubPage))
  exposeSlot('conversation.session.panel.section', () => slots.register({
    name: 'conversation.session.panel.section',
    id: PANEL_ID,
    order: 350,
    label: () => t('panel'),
    locale: NS,
  }, AgentHubSessionPanel))
  exposeSlot('conversation.session.panel.section', () => slots.register({
    name: 'conversation.session.panel.section',
    id: 'agent-hub-checkout',
    order: 210,
    label: () => t('checkoutSection'),
    locale: NS,
    inject: (): AgentHubCheckoutSectionInjected => ({
      openSession,
      hooks: { contextMenuOpener: contextMenus.opener },
    }),
  }, AgentHubCheckoutSection))
  exposeSlot('conversation.session.panel.section.actions', () => slots.register({
    name: 'conversation.session.panel.section.actions',
    key: 'agent-hub-checkout',
    locale: NS,
  }, AgentHubCheckoutProgress))
  exposeSlot('shell.overlay', () => slots.register({
    name: 'shell.overlay',
    id: 'agent-hub-checkout-rename',
    locale: NS,
  }, CheckoutRenameOverlay))
  exposeSlot('shell.overlay', () => slots.register({
    name: 'shell.overlay',
    id: 'agent-hub-checkout-archive',
    locale: NS,
  }, CheckoutArchiveOverlay))
  exposeSlot('shell.overlay', () => slots.register({
    name: 'shell.overlay',
    id: 'agent-hub-session-rename',
    locale: NS,
  }, SessionRenameOverlay))
  exposeSlot('shell.overlay', () => slots.register({
    name: 'shell.overlay',
    id: 'agent-hub-session-archive',
    locale: NS,
  }, SessionArchiveOverlay))
  ctx.effect(() => contextMenus.register({
    id: 'agent-hub.checkout',
    target: 'agent-hub-checkout',
    order: 100,
    resolve: (target) => {
      const actions: MenuAction[] = []
      if (!target.archived) {
        actions.push({
          id: 'new-session',
          label: t('newSession'),
          failureLabel: t('actionFailed'),
          run: async () => {
            const created = await createHubCheckoutSession(target.checkoutId)
            openSession(created.sessionId)
          },
        })
      }
      actions.push({
        id: 'rename',
        label: t('rename'),
        run: () => {
          requestCheckoutRename({
            checkoutId: target.checkoutId,
            title: target.title,
            displayTitle: target.displayTitle,
          })
        },
      })
      actions.push({
        id: 'copy-path',
        label: t('copyPath'),
        failureLabel: t('actionFailed'),
        run: async () => {
          const copied = await writeClipboard(target.path)
          if (!copied) throw new Error('clipboard write failed')
          contextMenus.notify(t('pathCopied'), true)
        },
      })
      actions.push({
        id: 'archive',
        label: target.archived ? t('unarchive') : t('archive'),
        separatorBefore: true,
        afterContent: true,
        failureLabel: t('actionFailed'),
        run: async () => {
          await toggleCheckoutArchive(target, {
            t,
            sessionTitle: (sessionId) =>
              sessions.list.getSnapshot().byId[brandString<SessionId>(sessionId)]?.displayTitle ?? sessionId,
            notify: (text, success) => { contextMenus.notify(text, success) },
          })
        },
      })
      return actions
    },
  }), 'agentHub:checkoutContextMenu')
  ctx.effect(() => contextMenus.register({
    id: 'agent-hub.session',
    target: 'agent-hub-session',
    order: 100,
    resolve: (target) => {
      const sessionId = brandString<SessionId>(target.sessionId)
      const actions: MenuAction[] = [
        {
          id: target.pinned ? 'unpin' : 'pin',
          label: t(target.pinned ? 'unpinSession' : 'pinSession'),
          icon: { key: target.pinned ? 'workspace.unpin' : 'workspace.pin' },
          failureLabel: t('actionFailed'),
          run: async () => {
            if (target.pinned) await uiWorkspace.unpinSession(sessionId)
            else await uiWorkspace.pinSession(sessionId)
          },
        },
        {
          id: 'rename',
          label: t('rename'),
          icon: { key: 'workspace.rename' },
          run: () => {
            requestSessionRename({
              sessionId: target.sessionId,
              displayTitle: target.displayTitle,
              submit: async (title) => {
                const result = await sessions.using(
                  sessionId,
                  { source: 'agentHubSessionAction' },
                  reference => reference.binding.session.rename(title),
                )
                if (!result.ok) throw new Error(result.error.message)
              },
            })
          },
        },
        {
          id: 'read-state',
          label: t(target.unread ? 'markRead' : 'markUnread'),
          icon: { key: target.unread ? 'workspace.markRead' : 'workspace.markUnread' },
          failureLabel: t('actionFailed'),
          run: async () => { await uiSession.sessionStatus.mark(sessionId, !target.unread) },
        },
      ]
      if (target.forkable) {
        actions.push({
          id: 'fork',
          label: t('forkSession'),
          icon: { key: 'workspace.fork' },
          failureLabel: t('actionFailed'),
          run: async () => { await uiWorkspace.forkSession(sessionId, undefined, { allowMigration: false }) },
        })
      }
      actions.push(
        {
          id: 'copy-session-id',
          label: t('copySessionId'),
          icon: { key: 'workspace.copy' },
          failureLabel: t('actionFailed'),
          run: async () => {
            const copied = await writeClipboard(target.sessionId)
            if (!copied) throw new Error('clipboard write failed')
            contextMenus.notify(t('sessionIdCopied'), true)
          },
        },
        {
          id: 'archive',
          label: t('archive'),
          icon: { key: 'workspace.archive' },
          separatorBefore: true,
          afterContent: true,
          failureLabel: t('actionFailed'),
          run: async () => {
            try {
              await uiWorkspace.archiveSession(sessionId)
              contextMenus.notify(t('sessionArchived'), true)
            } catch (error: unknown) {
              const activity = activeSessionRefusal(error)
              if (activity === undefined) throw error
              requestSessionArchiveConfirm({
                sessionId: target.sessionId,
                displayTitle: target.displayTitle,
                activity,
                stopAndArchive: async () => {
                  await uiWorkspace.archiveSession(sessionId, { stopActivity: true })
                  contextMenus.notify(t('sessionArchived'), true)
                },
              })
            }
          },
        },
      )
      return actions
    },
  }), 'agentHub:sessionContextMenu')
  exposeSlot('conversation.input.right', () => slots.register({
    name: 'conversation.input.right',
    id: 'agent-hub-runtime',
    order: 10,
    locale: NS,
    inject: (): RuntimeSelectInjected => ({ openSession }),
  }, RuntimeSelect))
  // Hub Session 的模型目录与权限模式都不在 DSH 原生控件中，主视图切到 Hub Session 时
  // 用更低 priority 占用对应槽；其他 Session 仍渲染原生选择器。
  ctx.effect(() => {
    let modelSeat: (() => void) | undefined
    let permissionSeat: (() => void) | undefined
    let userRevertSeat: (() => void) | undefined
    let assistantRevertSeat: (() => void) | undefined
    const closeSeats = (): void => {
      modelSeat?.()
      modelSeat = undefined
      permissionSeat?.()
      permissionSeat = undefined
      userRevertSeat?.()
      userRevertSeat = undefined
      assistantRevertSeat?.()
      assistantRevertSeat = undefined
    }
    const syncHubSeats = (): void => {
      const active = [...mainViewSessionIds(sessions.list.getSnapshot())][0]
      const hub = active !== undefined && isHubSessionId(active)
      if (hub) {
        if (modelSeat === undefined) {
          modelSeat = slots.inject('conversation.input.model', () => slots.register({
            name: 'conversation.input.model',
            priority: -1,
            locale: NS,
          }, HubModelSelect))
        }
        if (permissionSeat === undefined) {
          permissionSeat = slots.inject('conversation.input.permission', () => slots.register({
            name: 'conversation.input.permission',
            priority: -1,
            locale: NS,
          }, HubPermissionSelect))
        }
        if (userRevertSeat === undefined) {
          userRevertSeat = slots.inject('conversation.chat.user-actions', () => slots.register({
            name: 'conversation.chat.user-actions',
            id: 'rewind-retract',
            priority: -1,
            locale: NS,
            inject: revertInject,
          }, MessageRevertAction))
        }
        if (assistantRevertSeat === undefined) {
          assistantRevertSeat = slots.inject('conversation.chat.assistant-actions', () => slots.register({
            name: 'conversation.chat.assistant-actions',
            id: 'agent-hub-revert',
            order: 20,
            locale: NS,
            inject: revertInject,
          }, MessageRevertAction))
        }
      } else if (modelSeat !== undefined || permissionSeat !== undefined
        || userRevertSeat !== undefined || assistantRevertSeat !== undefined) {
        closeSeats()
      }
    }
    const unsubscribe = sessions.list.subscribe(syncHubSeats)
    syncHubSeats()
    return () => {
      unsubscribe()
      closeSeats()
    }
  }, 'agentHub:hubComposerSeats')
  // 已有 Checkout 中新建会话时隐藏 Forge 原生 Hero 工作树开关，避免在 Checkout 内再套一层工作树；
  // 新建 Checkout 的待创建会话仍保留该开关，直接复用 Forge 首会话工作树流程。
  ctx.effect(() => {
    let shadow: (() => void) | undefined
    const closeShadow = (): void => {
      shadow?.()
      shadow = undefined
    }
    const syncShadow = (): void => {
      const state = sessions.list.getSnapshot()
      const active = mainViewSessionId(state)
      const bound = active !== undefined && checkoutOfSession(currentHubState(), active) !== undefined
      if (bound) {
        if (shadow === undefined) {
          shadow = slots.inject('conversation.hero.options', () => slots.register({
            name: 'conversation.hero.options',
            id: 'forge-panel.worktree',
            priority: -1,
            order: 0,
            locale: NS,
          }, () => null))
        }
      } else {
        closeShadow()
      }
    }
    const unsubscribeSessions = sessions.list.subscribe(syncShadow)
    const unsubscribeHub = subscribeHubStateSnapshot(syncShadow)
    syncShadow()
    return () => {
      unsubscribeSessions()
      unsubscribeHub()
      closeShadow()
    }
  }, 'agentHub:forgeWorktreeShadow')
}

/** 从 DSH 原生归档拒绝错误里提取运行活动列表；其它错误返回 undefined。 */
function activeSessionRefusal(reason: unknown): readonly ActivityEntry[] | undefined {
  if (!(reason instanceof Error) || reason.name !== 'WorkspaceArchiveError') return undefined
  const parsed = archiveFailureSchema.safeParse(reason)
  return parsed.success && parsed.data.rpcError.code === 'workspace/session-active'
    ? parsed.data.rpcError.details.activity
    : undefined
}

const archiveFailureSchema = z.object({
  rpcError: z.object({
    code: z.string(),
    details: z.object({
      activity: z.array(z.object({
        kind: z.string(),
        items: z.array(z.object({
          id: z.string(),
          label: z.string().optional(),
        })).optional(),
      })),
    }),
  }),
})
