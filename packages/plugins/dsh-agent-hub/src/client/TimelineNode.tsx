/** 统一 timeline 主线节点：标准工具卡片、adapter 自定义工具与自定义事件渲染分发。 */

import { createElement, memo, type ReactNode } from 'react'
import type {
  PropsLocale,
  PropsRuntime,
  TranslateNS,
} from '@deepseek-ai/dsh-client-ui-slots/client'
import {
  DiffBlock,
  DisclosureRow,
  IconApiOutlineRegular,
  IconBrowseOutlineRegular,
  IconEditOutlineRegular,
  IconGlobeOutlineRegular,
  IconSearchOutlineRegular,
  IconSparkleRegular,
  TerminalBlock,
  TextShimmer,
  type DiffBlockLabels,
  type TerminalBlockLabels,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ExternalToolCall, ExternalToolView, StandardToolKind } from '../shared/contract.ts'
import type { JsonValue } from '../shared/schema/common.ts'
import { hubSessionAdapter, useHubStateSnapshot } from './hub-data.ts'
import {
  externalToolDisplayModel,
  unreachable,
  type ExternalToolDisplayModel,
} from './tool-display.ts'
import {
  useHarnessExternalToolRenderer,
  useHarnessTimelineRenderer,
  type AdapterCustomNodeEvent,
} from './timeline.ts'
import { EXTERNAL_TOOL_STYLES } from './styles.ts'

function iconOf(kind: ExternalToolCall['kind']): ReactNode {
  switch (kind) {
    case 'shell':
      return <IconApiOutlineRegular size={14} />
    case 'read':
      return <IconBrowseOutlineRegular size={14} />
    case 'write':
    case 'edit_replace':
    case 'edit_patch':
      return <IconEditOutlineRegular size={14} />
    case 'file_search':
    case 'content_search':
      return <IconSearchOutlineRegular size={14} />
    case 'web_search':
      return <IconGlobeOutlineRegular size={14} />
    case 'fetch':
      return <IconBrowseOutlineRegular size={14} />
    case 'adapter_custom':
      return <IconSparkleRegular size={14} />
    default:
      return unreachable(kind)
  }
}

function kindTitle(t: TranslateNS<'conversation'>, kind: StandardToolKind): string {
  switch (kind) {
    case 'shell':
      return t('tool.title.bash')
    case 'read':
      return t('tool.title.read')
    case 'write':
      return t('tool.title.write')
    case 'edit_replace':
      return t('tool.title.edit')
    case 'edit_patch':
      return t('tool.title.applyPatch')
    case 'file_search':
      return t('tool.title.glob')
    case 'content_search':
      return t('tool.title.grep')
    case 'web_search':
      return t('tool.title.webSearch')
    case 'fetch':
      return t('tool.title.webFetch')
    default:
      return unreachable(kind)
  }
}

function codeToolbarLabels(t: TranslateNS<'conversation'>): DiffBlockLabels {
  return {
    codeLabel: t('codeBlock.title'),
    wrapLabel: t('codeBlock.wrap'),
    unwrapLabel: t('codeBlock.unwrap'),
    copy: t('copy'),
    copied: t('copied'),
    collapseAria: t('diff.collapseAria'),
    expandAria: (count) => t('diff.expandAria', { count }),
    collapse: t('collapse'),
    expand: (count) => t('diff.expandRest', { count }),
  }
}

function terminalBlockLabels(t: TranslateNS<'conversation'>): TerminalBlockLabels {
  return {
    commandLine: (line) => t('terminal.commandLine', { n: line }),
    signal: (signal) => t('terminal.signal', { signal }),
    exitCode: (code) => t('terminal.exitCode', { code }),
    noExitCode: t('terminal.noExitCode'),
    running: t('terminal.running'),
    failed: t('terminal.failed'),
    done: t('terminal.done'),
    copy: t('copy'),
    copied: t('copied'),
    noOutput: t('terminal.noOutput'),
    collapseAria: t('terminal.collapseAria'),
    collapse: t('collapse'),
    expandAria: (hidden) => t('terminal.expandAria', { n: hidden }),
    expand: (hidden) => t('terminal.expandRest', { n: hidden }),
  }
}

type TimelineNodeProps = PropsRuntime<'conversation.chat.node', 'agent-hub-timeline'> &
  PropsLocale<'conversation'>

/** 主线统一 timeline 节点入口。 */
export const TimelineNode = memo(function TimelineNode({
  node,
  sessionId,
  t,
  useDisclosure,
}: TimelineNodeProps) {
  const data = node.data
  if (data.type === 'external-tool') {
    return (
      <TimelineToolNode
        view={data.view}
        sessionId={sessionId}
        seq={node.anchorSeq}
        t={t}
        useDisclosure={useDisclosure}
      />
    )
  }
  return (
    <AdapterCustomEventNode
      event={data}
      sessionId={sessionId}
      seq={node.anchorSeq}
      t={t}
      useDisclosure={useDisclosure}
    />
  )
})

function TimelineToolNode(props: {
  readonly view: ExternalToolView
  readonly sessionId: string
  readonly seq: number
  readonly t: TranslateNS<'conversation'>
  readonly useDisclosure: TimelineNodeProps['useDisclosure']
}): ReactNode {
  const { view, sessionId, seq, t, useDisclosure } = props
  if (view.call.kind === 'adapter_custom') {
    return (
      <AdapterCustomToolNode
        view={view}
        call={view.call}
        sessionId={sessionId}
        seq={seq}
        t={t}
        useDisclosure={useDisclosure}
      />
    )
  }
  const kind = view.call.kind
  return (
    <ToolCard
      view={view}
      model={externalToolDisplayModel(view)}
      title={kindTitle(t, kind)}
      icon={iconOf(kind)}
      t={t}
      useDisclosure={useDisclosure}
    />
  )
}

function AdapterCustomToolNode(props: {
  readonly view: ExternalToolView
  readonly call: Extract<ExternalToolCall, { readonly kind: 'adapter_custom' }>
  readonly sessionId: string
  readonly seq: number
  readonly t: TranslateNS<'conversation'>
  readonly useDisclosure: TimelineNodeProps['useDisclosure']
}): ReactNode {
  const { view, call, sessionId, seq, t, useDisclosure } = props
  const hub = useHubStateSnapshot()
  const adapterType = hubSessionAdapter(hub, sessionId)?.adapterType
  const renderer = useHarnessExternalToolRenderer(
    adapterType,
    call.name,
    call.adapterCustomKindVersion,
  )
  if (adapterType !== undefined && renderer !== undefined) {
    return <>{createElement(renderer, { adapterType, sessionId, seq, view })}</>
  }
  return (
    <ToolCard
      view={view}
      model={externalToolDisplayModel(view)}
      title={call.name}
      icon={iconOf(call.kind)}
      t={t}
      useDisclosure={useDisclosure}
    />
  )
}

function AdapterCustomEventNode(props: {
  readonly event: AdapterCustomNodeEvent
  readonly sessionId: string
  readonly seq: number
  readonly t: TranslateNS<'conversation'>
  readonly useDisclosure: TimelineNodeProps['useDisclosure']
}): ReactNode {
  const { event, sessionId, seq, t, useDisclosure } = props
  const hub = useHubStateSnapshot()
  const adapterType = hubSessionAdapter(hub, sessionId)?.adapterType
  const renderer = useHarnessTimelineRenderer(adapterType, event.kind, event.kindVersion)
  if (adapterType !== undefined && renderer !== undefined) {
    return (
      <>
        {createElement(renderer, {
          adapterType,
          sessionId,
          seq,
          id: event.id,
          kind: event.kind,
          kindVersion: event.kindVersion,
          data: event.data,
        })}
      </>
    )
  }
  return <GenericEventCard event={event} t={t} useDisclosure={useDisclosure} />
}

function ToolCard(props: {
  readonly view: ExternalToolView
  readonly model: ExternalToolDisplayModel
  readonly title: string
  readonly icon: ReactNode
  readonly t: TranslateNS<'conversation'>
  readonly useDisclosure: TimelineNodeProps['useDisclosure']
}): ReactNode {
  const { view, model, title, icon, t, useDisclosure } = props
  const { expanded, toggle } = useDisclosure()
  const expandable =
    model.terminal !== null ||
    model.diff !== null ||
    model.inputText !== null ||
    model.outputText !== null ||
    model.errorText !== null
  const open = expanded && expandable
  const statusSummary = model.errorSummary ?? model.summary
  const summaryText = model.state === 'error' ? statusSummary : model.summary
  const summaryClass =
    model.state === 'error'
      ? 'ahb-extToolSummary ahb-extToolErrorSummary'
      : model.state === 'stopped'
        ? 'ahb-extToolSummary ahb-extToolStoppedSummary'
        : 'ahb-extToolSummary'
  const hiddenStatus =
    model.state === 'running'
      ? t('row.running')
      : model.state === 'error'
        ? t('row.failed')
        : model.state === 'stopped'
          ? t('row.stopped')
          : null
  const resultText =
    model.errorText !== null && model.outputText !== null
      ? model.outputText + '\n' + model.errorText
      : (model.errorText ?? model.outputText)
  const collapsedContent =
    summaryText === '' ? null : (
      <>
        <span className="ahb-extToolSep" data-shimmer-decoration aria-hidden />
        <span className={summaryClass}>
          <TextShimmer>{summaryText}</TextShimmer>
        </span>
      </>
    )
  const body = contentOf(model, t, resultText)
  return (
    <div
      className="ahb-extTool"
      data-agent-hub-timeline={view.call.id}
      data-tool-kind={view.call.kind}
      data-state={model.state}
    >
      <style>{EXTERNAL_TOOL_STYLES}</style>
      {hiddenStatus === null ? null : (
        <span className="ahb-extToolVisuallyHidden">{hiddenStatus}</span>
      )}
      <DisclosureRow
        rowClassName="ahb-extToolRow"
        titleClassName="ahb-extToolTitle"
        icon={icon}
        title={title}
        running={model.running}
        open={open}
        expandable={expandable}
        expandOnRowClick
        keepContentWhenOpen
        onToggle={toggle}
        collapsedContent={collapsedContent}
      >
        {open ? body : null}
      </DisclosureRow>
    </div>
  )
}

function contentOf(
  model: ExternalToolDisplayModel,
  t: TranslateNS<'conversation'>,
  resultText: string | null,
): ReactNode {
  if (model.terminal !== null) {
    const { exitCode } = model.terminal
    return (
      <div className="ahb-extToolBody">
        <TerminalBlock
          command={model.terminal.command}
          {...(model.terminal.cwd === null ? {} : { cwd: model.terminal.cwd })}
          {...(resultText === null ? {} : { output: resultText })}
          {...(exitCode === undefined ? {} : { exitCode })}
          running={model.running}
          maxLines={Infinity}
          labels={terminalBlockLabels(t)}
          className="ahb-extToolTerminal"
        />
      </div>
    )
  }
  if (model.diff !== null) {
    return (
      <div className="ahb-extToolBody">
        <DiffBlock
          diffs={[...model.diff]}
          labels={codeToolbarLabels(t)}
          maxLines={8}
          className="ahb-extToolDiff"
        />
        {model.state === 'error' && resultText !== null ? (
          <div className="ahb-extToolIoCard">
            <div className="ahb-extToolIoSection">
              <span className="ahb-extToolIoLabel">{t('row.output')}</span>
              <span className="ahb-extToolIoText" data-error>
                {resultText}
              </span>
            </div>
          </div>
        ) : null}
      </div>
    )
  }
  if (model.inputText === null && resultText === null) return null
  return (
    <div className="ahb-extToolBody">
      <div className="ahb-extToolIoCard">
        {model.inputText === null ? null : (
          <div className="ahb-extToolIoSection">
            <span className="ahb-extToolIoLabel">{t('row.input')}</span>
            <span className="ahb-extToolIoText">{model.inputText}</span>
          </div>
        )}
        {model.inputText !== null && resultText !== null ? (
          <span className="ahb-extToolIoDivider" aria-hidden />
        ) : null}
        {resultText === null ? null : (
          <div className="ahb-extToolIoSection">
            <span className="ahb-extToolIoLabel">{t('row.output')}</span>
            <span className="ahb-extToolIoText" data-error={model.state === 'error' || undefined}>
              {resultText}
            </span>
          </div>
        )}
      </div>
    </div>
  )
}

function GenericEventCard(props: {
  readonly event: AdapterCustomNodeEvent
  readonly t: TranslateNS<'conversation'>
  readonly useDisclosure: TimelineNodeProps['useDisclosure']
}): ReactNode {
  const { event, t, useDisclosure } = props
  const { expanded, toggle } = useDisclosure()
  return (
    <div
      className="ahb-extTool"
      data-agent-hub-timeline={event.id}
      data-timeline-type="adapter_custom"
      data-timeline-kind={event.kind}
    >
      <style>{EXTERNAL_TOOL_STYLES}</style>
      <DisclosureRow
        rowClassName="ahb-extToolRow"
        titleClassName="ahb-extToolTitle"
        icon={<IconSparkleRegular size={14} />}
        title={event.kind}
        running={false}
        open={expanded}
        expandable
        expandOnRowClick
        keepContentWhenOpen
        onToggle={toggle}
        collapsedContent={null}
      >
        {expanded ? (
          <div className="ahb-extToolBody">
            <div className="ahb-extToolIoCard">
              <div className="ahb-extToolIoSection">
                <span className="ahb-extToolIoLabel">{t('row.input')}</span>
                <span className="ahb-extToolIoText">{formatJson(event.data)}</span>
              </div>
            </div>
          </div>
        ) : null}
      </DisclosureRow>
    </div>
  )
}

function formatJson(value: JsonValue): string {
  return JSON.stringify(value, null, 2)
}
