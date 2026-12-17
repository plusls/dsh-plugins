/** 外部 harness 工具调用的主线标准卡片与自定义渲染分发。 */

import { createElement, memo, useState, type ReactNode } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import {
  DisclosureRow,
  IconAgentsOutlineRegular,
  IconChecklistOutlineRegular,
  IconCodeOutlineRegular,
  IconEditOutlineRegular,
  IconEyeOutlineRegular,
  IconGlobeOutlineRegular,
  IconPlanOutlineRegular,
  IconSaveOutlineRegular,
  IconSearchOutlineRegular,
  IconSparkleRegular,
  IconTerminalOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ExternalToolInput, ExternalToolView } from '../shared/contract.ts'
import {
  externalToolDisplayModel,
  useHarnessExternalToolRenderer,
} from './external-tools.ts'
import { EXTERNAL_TOOL_STYLES } from './styles.ts'

function unreachable(value: never): never {
  throw new Error('unreachable external tool value: ' + JSON.stringify(value))
}

function iconOf(kind: ExternalToolInput['kind']): ReactNode {
  switch (kind) {
    case 'shell': return <IconTerminalOutlineRegular />
    case 'read': return <IconEyeOutlineRegular />
    case 'write': return <IconSaveOutlineRegular />
    case 'edit': return <IconEditOutlineRegular />
    case 'search': return <IconSearchOutlineRegular />
    case 'fetch': return <IconGlobeOutlineRegular />
    case 'code': return <IconCodeOutlineRegular />
    case 'subagent': return <IconAgentsOutlineRegular />
    case 'plan': return <IconPlanOutlineRegular />
    case 'todo': return <IconChecklistOutlineRegular />
    case 'other': return <IconSparkleRegular />
    default: return unreachable(kind)
  }
}

function kindTitle(t: PropsLocale<'agentHub'>['t'], input: ExternalToolInput, name: string): string {
  switch (input.kind) {
    case 'shell': return t('externalToolKindShell')
    case 'read': return t('externalToolKindRead')
    case 'write': return t('externalToolKindWrite')
    case 'edit': return t('externalToolKindEdit')
    case 'search': return t('externalToolKindSearch')
    case 'fetch': return t('externalToolKindFetch')
    case 'code': return t('externalToolKindCode')
    case 'subagent': return t('externalToolKindSubagent')
    case 'plan': return t('externalToolKindPlan')
    case 'todo': return t('externalToolKindTodo')
    case 'other': return name
    default: return unreachable(input)
  }
}

type ExternalToolNodeProps =
  PropsRuntime<'conversation.chat.node', 'agent-hub-external-tool'>
  & PropsLocale<'agentHub'>

/** 主线外部工具节点：优先 adapter 自定义渲染器，否则渲染标准卡片。 */
export const ExternalToolNode = memo(function ExternalToolNode({ node, sessionId, t }: ExternalToolNodeProps) {
  const view = node.data
  const renderer = useHarnessExternalToolRenderer(view.adapterId, view.call.name)
  if (renderer !== undefined) {
    return <>{createElement(renderer, { sessionId, seq: node.anchorSeq, view })}</>
  }
  return <StandardExternalToolView view={view} t={t} />
})

function StandardExternalToolView(props: {
  readonly view: ExternalToolView
  readonly t: PropsLocale<'agentHub'>['t']
}): ReactNode {
  const { view, t } = props
  const [open, setOpen] = useState(false)
  const model = externalToolDisplayModel(view)
  const { status, running } = model
  const input = view.call.input
  const title = view.call.title ?? kindTitle(t, input, view.call.name)
  const statusText = status === 'failed'
    ? t('timelineStatusFailed')
    : status === 'cancelled' ? t('timelineStatusCancelled') : null
  return (
    <div className='ahb-extTool' data-agent-hub-external-tool={view.call.callId} data-tool-kind={input.kind} data-status={status}>
      <style>{EXTERNAL_TOOL_STYLES}</style>
      <DisclosureRow
        icon={iconOf(input.kind)}
        title={title}
        open={open}
        expandable
        onToggle={() => { setOpen(current => !current) }}
        running={running}
        expandOnRowClick
        collapsedContent={<span className='ahb-extToolTarget' title={model.summary}>{model.summary}</span>}
        headerAccessory={statusText === null
          ? undefined
          : <span className={status === 'failed' ? 'ahb-extToolStateFailed' : 'ahb-extToolStateMuted'}>{statusText}</span>}
      >
        <div className='ahb-extToolBody'>
          <div className='ahb-extToolSection'>
            <span className='ahb-extToolLabel'>{t('externalToolInput')}</span>
            <pre className='ahb-pre'>{model.inputText}</pre>
          </div>
          {model.errorText === null ? null : (
            <div className='ahb-extToolSection'>
              <span className='ahb-extToolLabel'>{t('externalToolError')}</span>
              <pre className='ahb-pre ahb-extToolError'>{model.errorText}</pre>
            </div>
          )}
          {model.outputText === null ? null : (
            <div className='ahb-extToolSection'>
              <span className='ahb-extToolLabel'>{t('externalToolOutput')}</span>
              <pre className='ahb-pre'>{model.outputText}</pre>
            </div>
          )}
          {model.truncated ? <span className='ahb-extToolLabel'>{t('externalToolTruncated')}</span> : null}
        </div>
      </DisclosureRow>
    </div>
  )
}
