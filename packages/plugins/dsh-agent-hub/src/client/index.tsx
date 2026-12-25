/** Agent Hub 浏览器入口：原生侧栏之上的 Hub 管理页、Agents 面板与 composer 集成。 */

import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import type { ContextMenus } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { SidebarPanelMetadata } from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type { UiWorkspace } from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { AgentsPanel, type AgentsPanelInjected } from './AgentsPanel.tsx'
import { AgentHubIcon, AgentHubPage } from './Panel.tsx'
import { AgentHubSessionPanel } from './SessionPanel.tsx'
import { TimelineNode } from './TimelineNode.tsx'
import { timelineNodeDefinition } from './timeline-definition.ts'
import { HubModelSelect } from './HubModelSelect.tsx'
import { HubPermissionSelect } from './HubPermissionSelect.tsx'
import { RuntimeSelect } from './RuntimeSelect.tsx'
import { HubWorkspacePicker } from './HubWorkspacePicker.tsx'
import { HubHeaderLineage } from './HubHeaderLineage.tsx'
import {
  applyHubDraftView,
  currentHubState,
  draftOfSession,
  forgetHubDraft,
  forgetUsedDrafts,
  isHubAdapterSession,
  installHubStateSync,
  mainViewSessionIds,
  subscribeHubStateSnapshot,
} from './hub-data.ts'
import { ownershipPathOf } from './ownership.ts'
import { claimHubDraftWorkspace } from './api.ts'
import { stillAwaitingCommittedSession, waitForSessionListed } from './session-catalog.ts'
import { errorText } from '../shared/error-text.ts'
import { en, zh } from './locales.ts'
import { TIMELINE_NODE_KIND } from './timeline.ts'
import { MessageRevertAction, type MessageRevertActionInjected } from './MessageRevertAction.tsx'
import { createMessageRevertController } from './message-revert.ts'
import {
  installAdapterCommandGuard,
  installDraftSendBridge,
  installHubStatusBridge,
  installHubViewBridge,
  installWorkspaceNewSessionBridge,
} from './dsh-compat/index.ts'
import {
  DraftProviderOptionsDock,
  HUB_DRAFT_PROVIDER_OPTIONS_SLOT,
} from './draft-provider-options.tsx'

export { registerHarnessExternalToolRenderer, registerHarnessTimelineRenderer } from './timeline.ts'
export type {
  HarnessExternalToolRenderProps,
  HarnessExternalToolRenderer,
  HarnessTimelineRenderProps,
  HarnessTimelineRenderer,
} from './timeline.ts'

export { configureHubSession, fetchHubSession } from './api.ts'
export type { HubConfigChanges, HubSessionState } from './api.ts'
export { HUB_DRAFT_PROVIDER_OPTIONS_SLOT } from './draft-provider-options.tsx'
export type { DraftProviderOptionsOwnerProps } from './draft-provider-options.tsx'

export const inject = [
  'slots',
  'locale',
  'sessions',
  'workspaces',
  'uiWorkspace',
  'contextMenus',
  'uiSession',
  'uiSession:sessionStatus',
  'uiConversation',
]

const NS = 'agentHub'
const PANEL_ID: SidebarPanelMetadata['id'] = brandString<SidebarPanelMetadata['id']>('agent-hub')

type SessionsListService = Pick<ISessions, 'list'> & {
  readonly refresh?: ISessions['refresh']
}

// 宿主 SessionStore 与客户端 ISessions 都会扩充 Context.sessions，这里是服务入口按实际使用的 list 接口收窄。
function isSessionsService(value: unknown): value is SessionsListService {
  if (typeof value !== 'object' || value === null) return false
  const list: unknown = Reflect.get(value, 'list')
  return (
    typeof list === 'object' &&
    list !== null &&
    typeof Reflect.get(list, 'getSnapshot') === 'function' &&
    typeof Reflect.get(list, 'subscribe') === 'function'
  )
}

export function apply(ctx: Context): void {
  const locale: LocaleRuntime = ctx.locale
  const slots: SlotRegistry = ctx.slots
  const sessionsValue: unknown = ctx.get('sessions')
  if (!isSessionsService(sessionsValue)) {
    throw new TypeError('Agent Hub requires the client sessions service')
  }
  const sessions: SessionsListService = sessionsValue
  const refreshSessions = sessions.refresh?.bind(sessions)
  const sessionCatalog = {
    list: sessions.list,
    ...(refreshSessions === undefined ? {} : { refresh: refreshSessions }),
  }
  const uiWorkspace: UiWorkspace = ctx.uiWorkspace
  const workspaces = ctx.workspaces
  const contextMenus: ContextMenus = ctx.contextMenus
  ctx.effect(() => installHubStateSync(), 'agentHub:stateSync')
  ctx.effect(() => installHubViewBridge(sessions, workspaces), 'agentHub:hubViewBridge')
  ctx.effect(() => installHubStatusBridge(ctx.uiSession.sessionStatus), 'agentHub:hubStatusBridge')
  ctx.effect(() => locale.register(NS, 'zh', zh), 'agentHub:zh dictionary')
  ctx.effect(() => locale.register(NS, 'en', en), 'agentHub:en dictionary')
  ctx.effect(() => {
    const clearUsedDrafts = (): void => {
      forgetUsedDrafts(sessions.list.getSnapshot().byId)
    }
    const unsubscribe = sessions.list.subscribe(clearUsedDrafts)
    clearUsedDrafts()
    return unsubscribe
  }, 'agentHub:forgetUsedDrafts')
  const t = locale.bind(NS)
  const openSession = async (sessionId: string): Promise<void> => {
    const id = brandString<SessionId>(sessionId)
    await waitForSessionListed(sessionCatalog, id)
    uiWorkspace.openSession(id)
  }
  const pendingCommittedOpens = new Set<AbortController>()
  ctx.effect(
    () => () => {
      for (const controller of pendingCommittedOpens) controller.abort()
      pendingCommittedOpens.clear()
    },
    'agentHub:pendingCommittedOpens',
  )
  ctx.effect(
    () =>
      installWorkspaceNewSessionBridge(uiWorkspace, sessions, workspaces, openSession, {
        claimNativeDraft: async (sessionId, workspaceId) => {
          const view = await claimHubDraftWorkspace(sessionId, workspaceId)
          if (view !== null) applyHubDraftView(view)
        },
        onError: (caught: unknown) => {
          contextMenus.notify(t('createSessionFailed') + ': ' + errorText(caught), false)
        },
      }),
    'agentHub:workspaceNewSessionBridge',
  )
  const openCommittedSession = async (draftSessionId: string, sessionId: string): Promise<void> => {
    forgetHubDraft(draftSessionId)
    const awaiting = (): boolean =>
      stillAwaitingCommittedSession(
        sessions.list.getSnapshot(),
        workspaces.list.getSnapshot().archivedSessionIds,
        draftSessionId,
      )
    if (!awaiting()) return
    const controller = new AbortController()
    pendingCommittedOpens.add(controller)
    try {
      const id = brandString<SessionId>(sessionId)
      const opened = await waitForSessionListed(sessionCatalog, id, {
        signal: controller.signal,
        isActive: awaiting,
      })
      if (!opened) return
      uiWorkspace.openSession(id)
    } catch (caught: unknown) {
      contextMenus.notify(t('createSessionFailed') + ': ' + errorText(caught), false)
    } finally {
      pendingCommittedOpens.delete(controller)
    }
  }
  ctx.inject(['conversation'], (scope) => {
    scope.effect(
      () => installDraftSendBridge(scope, openCommittedSession),
      'agentHub:draftSendBridge',
    )
  })
  ctx.inject(['commandUi'], (scope) => {
    scope.effect(
      () =>
        installAdapterCommandGuard(scope.get('commandUi'), {
          isAdapterDraft: (sessionId) =>
            draftOfSession(currentHubState(), sessionId)?.runtime.kind === 'adapter',
          isAdapterSession: (sessionId) => isHubAdapterSession(currentHubState(), sessionId),
        }),
      'agentHub:commandGuard',
    )
  })
  const revertController = createMessageRevertController({
    sessions,
    openSession,
    failureLabel: () => t('actionFailed'),
    notifyFailure: (text) => {
      contextMenus.notify(text, false)
    },
  })
  const revertInject = (): MessageRevertActionInjected => ({
    hooks: { reverting: revertController.reverting },
    revert: (sessionId, messageId) => revertController.revert(sessionId, messageId),
  })
  ctx.effect(
    () => () => {
      revertController.dispose()
    },
    'agentHub:messageRevertController',
  )
  const exposeSlot = (
    key: Parameters<SlotRegistry['inject']>[0],
    callback: () => () => void,
  ): void => {
    ctx.effect(() => slots.inject(key, callback), 'agentHub:' + key)
  }
  exposeSlot('sidebar.panellist', () =>
    slots.register(
      {
        name: 'sidebar.panellist',
        id: PANEL_ID,
        order: 40,
        label: () => t('panel'),
        locale: NS,
      },
      AgentHubIcon,
    ),
  )
  exposeSlot('main', () =>
    slots.register(
      {
        name: 'main',
        key: PANEL_ID,
        locale: NS,
      },
      AgentHubPage,
    ),
  )
  exposeSlot('conversation.session.panel.section', () =>
    slots.register(
      {
        name: 'conversation.session.panel.section',
        id: PANEL_ID,
        order: 350,
        label: () => t('panel'),
        locale: NS,
      },
      AgentHubSessionPanel,
    ),
  )
  exposeSlot('conversation.session.panel.section', () =>
    slots.register(
      {
        name: 'conversation.session.panel.section',
        id: 'agent-hub-agents',
        order: 200,
        label: () => t('agentsSection'),
        locale: NS,
        inject: (): AgentsPanelInjected => ({
          openSession,
          hooks: { contextMenuOpener: contextMenus.opener },
        }),
      },
      AgentsPanel,
    ),
  )
  exposeSlot('conversation.input.dock', () =>
    slots.register(
      {
        name: 'conversation.input.dock',
        id: 'agent-hub-draft-provider-options',
        order: 2,
        children: {
          [HUB_DRAFT_PROVIDER_OPTIONS_SLOT]: { kind: 'keyed', scope: 'session' },
        },
      },
      DraftProviderOptionsDock,
    ),
  )
  ctx.effect(
    () => ctx.uiConversation.events.register(timelineNodeDefinition),
    'agentHub:timelineDefinition',
  )
  exposeSlot('conversation.chat.node', () =>
    slots.register(
      {
        name: 'conversation.chat.node',
        key: TIMELINE_NODE_KIND,
        locale: 'conversation',
      },
      TimelineNode,
    ),
  )
  exposeSlot('conversation.input.right', () =>
    slots.register(
      {
        name: 'conversation.input.right',
        id: 'agent-hub-runtime',
        order: 10,
        locale: NS,
      },
      RuntimeSelect,
    ),
  )
  exposeSlot('conversation.hero.workspace', () =>
    slots.register(
      {
        name: 'conversation.hero.workspace',
        priority: -1,
        locale: NS,
      },
      HubWorkspacePicker,
    ),
  )
  // Hub adapter 会话与 adapter 草稿由 Hub 自己渲染模型与权限控件。
  ctx.effect(() => {
    let modelSeat: (() => void) | undefined
    let permissionSeat: (() => void) | undefined
    let userRevertSeat: (() => void) | undefined
    let assistantRevertSeat: (() => void) | undefined
    let lineageSeat: (() => void) | undefined
    const closeSeats = (): void => {
      modelSeat?.()
      modelSeat = undefined
      permissionSeat?.()
      permissionSeat = undefined
      userRevertSeat?.()
      userRevertSeat = undefined
      assistantRevertSeat?.()
      assistantRevertSeat = undefined
      lineageSeat?.()
      lineageSeat = undefined
    }
    const syncHubSeats = (): void => {
      const active = [...mainViewSessionIds(sessions.list.getSnapshot())][0]
      const state = currentHubState()
      const hub = active !== undefined && isHubAdapterSession(state, active)
      const draftAdapter =
        active !== undefined && draftOfSession(state, active)?.runtime.kind === 'adapter'
      const hubAgent = active !== undefined && ownershipPathOf(state, active)?.agentOwned === true
      if (hubAgent) {
        if (lineageSeat === undefined) {
          lineageSeat = slots.inject('conversation.session.header.lineage', () =>
            slots.register(
              {
                name: 'conversation.session.header.lineage',
                priority: -1,
                locale: NS,
                inject: () => ({ openSession }),
              },
              HubHeaderLineage,
            ),
          )
        }
      } else if (lineageSeat !== undefined) {
        lineageSeat()
        lineageSeat = undefined
      }
      if (hub || draftAdapter) {
        if (modelSeat === undefined) {
          modelSeat = slots.inject('conversation.input.model', () =>
            slots.register(
              { name: 'conversation.input.model', priority: -1, locale: NS },
              HubModelSelect,
            ),
          )
        }
        if (permissionSeat === undefined) {
          permissionSeat = slots.inject('conversation.input.permission', () =>
            slots.register(
              { name: 'conversation.input.permission', priority: -1, locale: NS },
              HubPermissionSelect,
            ),
          )
        }
      }
      if (hub) {
        if (userRevertSeat === undefined) {
          userRevertSeat = slots.inject('conversation.chat.user-actions', () =>
            slots.register(
              {
                name: 'conversation.chat.user-actions',
                id: 'rewind-retract',
                priority: -1,
                locale: NS,
                inject: revertInject,
              },
              MessageRevertAction,
            ),
          )
        }
        if (assistantRevertSeat === undefined) {
          assistantRevertSeat = slots.inject('conversation.chat.assistant-actions', () =>
            slots.register(
              {
                name: 'conversation.chat.assistant-actions',
                id: 'agent-hub-revert',
                order: 20,
                locale: NS,
                inject: revertInject,
              },
              MessageRevertAction,
            ),
          )
        }
      } else {
        if (userRevertSeat !== undefined) {
          userRevertSeat()
          userRevertSeat = undefined
        }
        if (assistantRevertSeat !== undefined) {
          assistantRevertSeat()
          assistantRevertSeat = undefined
        }
      }
      if (!hub && !draftAdapter) {
        if (modelSeat !== undefined) {
          modelSeat()
          modelSeat = undefined
        }
        if (permissionSeat !== undefined) {
          permissionSeat()
          permissionSeat = undefined
        }
      }
    }
    const unsubscribe = sessions.list.subscribe(syncHubSeats)
    const unsubscribeHub = subscribeHubStateSnapshot(syncHubSeats)
    syncHubSeats()
    return () => {
      unsubscribe()
      unsubscribeHub()
      closeSeats()
    }
  }, 'agentHub:hubComposerSeats')
}
