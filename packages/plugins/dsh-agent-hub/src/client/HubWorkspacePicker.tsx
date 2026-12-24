/** Hero 工作区控件：子 Agent 草稿显示只读归属链路并屏蔽原生工作区与 worktree 选项，其余委托原生选择器。 */

import { Fragment, useEffect, useLayoutEffect, useState, type ReactNode } from 'react'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { EmptyWorkspaceOwnerProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { IconFolderOpenRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {
  PropsLocale,
  PropsRenderFactories,
  PropsRuntime,
} from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { mainViewSessionId, useHubStateSnapshot } from './hub-data.ts'
import { ownershipPathParts } from './ownership.ts'
import { OWNERSHIP_CHIP_STYLES } from './styles.ts'

export type HubWorkspacePickerProps = PropsRuntime<'conversation.hero.workspace'> &
  PropsLocale<'agentHub'> &
  PropsRenderFactories

function selectorAttributeValue(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')
}

export function HubWorkspacePicker(props: HubWorkspacePickerProps): ReactNode {
  const {
    open,
    anchorRef,
    selectedId,
    onPick,
    onClose,
    renderFactorySlot,
    t,
    useSessions,
    useWorkspaces,
  } = props
  const sessions = useSessions((state) => state)
  const workspaces = useWorkspaces((state) => state)
  const hub = useHubStateSnapshot()
  const [sessionId, setSessionId] = useState<string | undefined>(undefined)

  // 该插槽是 root scope，嵌入会话与主视图会同时挂载；按当前 Hero 所在的对话根节点识别实例。
  useLayoutEffect(() => {
    const element = anchorRef?.current
    const host = element?.closest('[data-conversation-session]')
    const fromDom = host?.getAttribute('data-conversation-session') ?? undefined
    const next = fromDom ?? mainViewSessionId(sessions)
    setSessionId((previous) => (previous === next ? previous : next))
  }, [anchorRef, sessions])

  const blank =
    sessionId !== undefined && sessions.byId[brandString<SessionId>(sessionId)]?.blank === true
  const parts =
    blank && sessionId !== undefined
      ? ownershipPathParts(
          hub,
          sessionId,
          (ownerId) => {
            const row = sessions.byId[brandString<SessionId>(ownerId)]
            return row?.title?.trim() || row?.displayTitle
          },
          t('untitled'),
          (workspaceId) =>
            workspaces.items.find((workspace) => String(workspace.workspaceId) === workspaceId)
              ?.title,
        )
      : undefined
  const locked = parts !== undefined

  useEffect(() => {
    if (locked && open) onClose()
  }, [locked, open, onClose])

  useLayoutEffect(() => {
    if (!locked) return undefined
    const element = anchorRef?.current
    if (element === null || element === undefined) return undefined
    const previous = element.style.display
    element.style.display = 'none'
    return () => {
      element.style.display = previous
    }
  }, [locked, anchorRef, sessionId])

  if (!locked) {
    const pickerInput: EmptyWorkspaceOwnerProps = {
      open,
      ...(anchorRef === undefined ? {} : { anchorRef }),
      ...(selectedId === undefined ? {} : { selectedId }),
      onPick,
      onClose,
    }
    return renderFactorySlot('workspace.picker', pickerInput)
  }

  const label = parts.join(' / ')
  const hideWorktree =
    sessionId === undefined
      ? ''
      : `[data-conversation-session="${selectorAttributeValue(sessionId)}"] [data-forge-worktree] label { display: none !important; }`
  return (
    <>
      <style>{OWNERSHIP_CHIP_STYLES + '\n' + hideWorktree}</style>
      <span className="ahb-ownerChip" title={label} aria-label={label}>
        <span className="ahb-ownerChipIcon" aria-hidden="true">
          <IconFolderOpenRegular size={16} />
        </span>
        <span className="ahb-ownerChipLabel">
          {parts.map((part, index) => (
            <Fragment key={String(index) + ':' + part}>
              {index > 0 ? (
                <span className="ahb-ownerSep" aria-hidden="true">
                  /
                </span>
              ) : null}
              <span
                className="ahb-ownerPart"
                data-priority={
                  index === parts.length - 1 ? 'current' : index === 0 ? 'workspace' : 'ancestor'
                }
              >
                {part}
              </span>
            </Fragment>
          ))}
        </span>
      </span>
    </>
  )
}
