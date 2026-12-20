/** adapter 草稿的 providerOptions 扩展插槽：Hub 只提供数据与写入入口，界面由 adapter 客户端插件按类型注册。 */

import { useCallback, type ReactNode } from 'react'
import type { PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { HarnessCatalogInfo, HarnessProviderOptions } from '../shared/contract.ts'
import type { HubDraftSessionView } from './api.ts'
import { draftOfSession, useHubData } from './hub-data.ts'
import { configureDraftSession } from './draft-session.ts'
import { useDraftCatalog } from './useDraftCatalog.ts'

export const HUB_DRAFT_PROVIDER_OPTIONS_SLOT = 'agentHub.draft.providerOptions' as const

/** 草稿 providerOptions 扩展收到的数据与提交入口；插件按 adapterType 注册对应界面。 */
export interface DraftProviderOptionsOwnerProps {
  readonly adapterId: string
  readonly adapterType: string
  readonly draft: HubDraftSessionView
  readonly catalog: HarnessCatalogInfo | undefined
  readonly catalogLoading: boolean
  readonly catalogError: string | undefined
  readonly updateProviderOptions: (
    providerOptions: HarnessProviderOptions,
  ) => Promise<HubDraftSessionView>
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface SlotMap {
    /** adapter 草稿的专属配置面板，按 adapterType 选择注册项。 */
    'agentHub.draft.providerOptions': {
      kind: 'keyed'
      scope: 'session'
      owner: DraftProviderOptionsOwnerProps
    }
  }
}

export type DraftProviderOptionsDockProps = PropsRuntime<'conversation.input.dock'> &
  PropsRenderSlots<typeof HUB_DRAFT_PROVIDER_OPTIONS_SLOT>

export function DraftProviderOptionsDock(props: DraftProviderOptionsDockProps): ReactNode {
  const { sessionId, useSessions, useWorkspaces, useSessionStatus, renderSlot } = props
  const sessions = useSessions((state) => state)
  const workspaces = useWorkspaces((state) => state)
  const sessionStatuses = useSessionStatus((state) => state)
  const data = useHubData(sessions, workspaces, sessionStatuses)
  const draft = draftOfSession(data.hub, sessionId)
  const adapterDraft =
    draft?.runtime.kind === 'adapter' ? { draft, runtime: draft.runtime } : undefined
  const catalog = useDraftCatalog(sessionId, adapterDraft?.draft)
  const updateProviderOptions = useCallback(
    async (providerOptions: HarnessProviderOptions) => {
      return await configureDraftSession(sessionId, { providerOptions })
    },
    [sessionId],
  )
  if (adapterDraft === undefined) return null
  const { draft: currentDraft, runtime } = adapterDraft
  if (data.sessions.byId[sessionId]?.blank !== true) return null
  const adapter = data.hub?.adapters.find((candidate) => candidate.id === runtime.adapterId)
  if (adapter === undefined) return null
  return renderSlot(
    HUB_DRAFT_PROVIDER_OPTIONS_SLOT,
    {
      adapterId: runtime.adapterId,
      adapterType: adapter.type,
      draft: currentDraft,
      catalog: catalog.info,
      catalogLoading: catalog.loading,
      catalogError: catalog.error,
      updateProviderOptions,
    },
    { entryKey: adapter.type },
  )
}
