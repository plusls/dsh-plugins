/** Agent Hub 浏览器端共享样式字符串；Session Panel 与控件外观对齐 DSH 原生 token 与规格。 */

export const SHARED_STYLES = `
.ahb-error { color: var(--dsw-alias-state-error-primary); font-size: 12px; line-height: 18px; white-space: pre-wrap; overflow-wrap: anywhere; }
.ahb-warning { color: var(--dsw-alias-state-warn-label); font-size: 12px; line-height: 18px; white-space: pre-wrap; }
.ahb-muted { color: var(--dsw-alias-label-tertiary); }
.ahb-code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
.ahb-select { box-sizing: border-box; padding: 6px 12px; border: 0.5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-3); color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; line-height: 20px; outline: none; }
.ahb-select:focus-visible { border-color: var(--dsw-alias-state-business-primary); }
.ahb-select:disabled { opacity: 0.55; cursor: default; }
.ahb-panelNotice { padding: 4px 6px; color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 17px; overflow-wrap: anywhere; }
.ahb-panelError { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; margin: 2px 0 4px; padding: 5px 6px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-interactive-bg-hover-danger); color: var(--dsw-alias-state-error-primary); font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }
.ahb-panelErrorAction { padding: 0; border: none; background: transparent; color: inherit; font: inherit; font-weight: 600; text-decoration: underline; cursor: pointer; }
`

export const PANEL_STYLES =
  SHARED_STYLES +
  `
.ahb-page { display: flex; width: 100%; height: 100%; min-width: 0; min-height: 0; overflow: hidden; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-base); font-size: 14px; line-height: 1.6; }
.ahb-pageScroll { flex: 1; min-height: 0; overflow: auto; scrollbar-gutter: stable; --dsh-scrollbar-width: 9px; --dsh-scrollbar-thumb-border: 2px; }
.ahb-pageContent { box-sizing: border-box; display: flex; flex-direction: column; max-width: calc(960px + 2 * clamp(24px, 4vw, 48px)); min-height: 100%; margin: 0 auto; padding: 0 clamp(24px, 4vw, 48px) 48px; }
@media (max-width: 767px) { .ahb-pageContent { padding-inline: 20px; } }
.ahb-pageHeading { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 16px; padding-top: 28px; margin-bottom: 24px; }
.ahb-pageHeading h1 { margin: 0; font-size: 20px; line-height: 28px; font-weight: 500; }
.ahb-pageSection { display: flex; flex-direction: column; gap: 4px; padding-bottom: 28px; }
.ahb-sectionHead { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-height: 32px; margin-bottom: 6px; }
.ahb-sectionTitle { margin: 0; color: var(--dsw-alias-label-primary); font-size: 14px; line-height: 20px; font-weight: 500; }
.ahb-pageRows { display: flex; flex-direction: column; gap: 2px; margin: 0 -8px; }
.ahb-pageGroup { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.ahb-pageRow { display: flex; flex-direction: column; gap: 4px; min-width: 0; padding: 8px; border-radius: var(--dsw-radius-xl); }
.ahb-pageRowLine { display: flex; align-items: center; gap: 12px; min-width: 0; }
.ahb-pageRowMain { display: flex; flex: 1; flex-direction: column; gap: 2px; min-width: 0; }
.ahb-pageRowTitle { display: inline-flex; align-items: center; gap: 8px; min-width: 0; overflow: hidden; font-size: 14px; line-height: 20px; font-weight: 500; text-overflow: ellipsis; white-space: nowrap; }
.ahb-pageRowMeta { color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 17px; }
.ahb-pageRowActions { display: inline-flex; flex: none; align-items: center; gap: 6px; }
.ahb-pageRowBody { display: flex; flex-direction: column; gap: 6px; min-width: 0; padding-left: 2px; }
.ahb-adapterInfoList { gap: 2px; }
.ahb-adapterInfo { display: grid; grid-template-columns: fit-content(40%) minmax(0, 1fr); gap: 2px 10px; align-items: baseline; min-width: 0; font-size: 12px; line-height: 18px; }
.ahb-adapterInfoLabel { min-width: 0; color: var(--dsw-alias-label-tertiary); overflow-wrap: anywhere; }
.ahb-adapterInfoValue { min-width: 0; color: var(--dsw-alias-label-secondary); white-space: pre-wrap; overflow-wrap: anywhere; }
.ahb-adapterInfoDescription { grid-column: 2; min-width: 0; color: var(--dsw-alias-label-tertiary); white-space: pre-wrap; overflow-wrap: anywhere; }
.ahb-importList { display: flex; flex-direction: column; gap: 6px; }
.ahb-importItem { display: flex; align-items: flex-start; gap: 8px; padding: 4px 0; color: var(--dsw-alias-label-primary); font-size: 13px; cursor: pointer; }
.ahb-importMeta { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.ahb-wrap { overflow-wrap: anywhere; }
`

/** Session 行辅助样式；状态点与加载环由 ui-primitives StateDot 提供。 */
export const SESSION_MARK_STYLES = `
.ahb-hubVisuallyHidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
.ahb-hubSessionSlot { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 16px; height: 20px; }
`

/** Session Panel Agents section：当前会话与下级 Agent 行；行结构使用原生的 data-row-part 契约。 */
export const AGENTS_SECTION_STYLES =
  SHARED_STYLES +
  SESSION_MARK_STYLES +
  `
.ahb-agentsSection { display: flex; flex-direction: column; min-width: 0; }
.ahb-agentsRows { display: flex; flex-direction: column; min-width: 0; }
.ahb-agentsRows [data-session-panel-row]:has(> [data-row-part='body'][aria-current='page']) { background: var(--dsw-alias-interactive-bg-hover); }
.ahb-agentsRows [data-session-panel-row][data-menu-open] { background: var(--dsw-alias-interactive-bg-hover); }
.ahb-agentsSection [data-session-panel-row][data-menu-open] { background: var(--dsw-alias-interactive-bg-hover); }
.ahb-agentsIcon { display: inline-flex; align-items: center; justify-content: center; width: 16px; height: 16px; color: var(--dsw-alias-label-tertiary); }
.ahb-agentsTrailing { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; line-height: 17px; color: var(--dsw-alias-label-tertiary); white-space: nowrap; }
.ahb-agentsTrailing[data-state='warning'] { color: var(--dsw-alias-state-warn-primary); }
.ahb-agentsAdapterTag { max-width: 96px; overflow: hidden; padding: 0 4px; border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-layer-3); color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 16px; text-overflow: ellipsis; }
.ahb-agentsColdTag { color: var(--dsw-alias-label-caption); font-size: 11px; line-height: 16px; }
`

/** Session Panel Harness section：状态行。 */
export const SESSION_PANEL_STYLES =
  SHARED_STYLES +
  SESSION_MARK_STYLES +
  `
.ahb-harness { display: flex; flex-direction: column; min-width: 0; color: var(--dsw-alias-label-primary); }
.ahb-harnessStatus { display: flex; align-items: center; gap: 8px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
`

/** Composer 控件：模型、权限与运行时 dropdown chip 的统一外观；菜单对齐原生 MenuSurface。 */
export const COMPOSER_STYLES = `
.ahb-runtimeControl { display: inline-flex; align-items: center; gap: 4px; min-width: 0; max-width: 100%; }
.ahb-runtimeBadge { display: inline-flex; align-items: center; box-sizing: border-box; min-width: 0; max-width: 180px; height: 28px; padding: 0 8px; color: var(--dsw-alias-label-secondary); font-family: inherit; font-size: 13px; line-height: 20px; font-weight: 500; }
.ahb-composerSelect { display: inline-flex; align-items: center; gap: 4px; min-width: 0; }
.ahb-composerLeading { display: inline-flex; flex: none; color: var(--dsw-alias-label-secondary); }
.ahb-composerLeading svg { width: 16px; height: 16px; }
.ahb-composerSelectTrigger { display: inline-flex; align-items: center; gap: 4px; box-sizing: border-box; min-width: 0; max-width: 180px; height: 28px; padding: 0 4px 0 8px; border: none; border-radius: var(--dsw-radius-sm); background: transparent; color: var(--dsw-alias-label-secondary); font-family: inherit; font-size: 13px; line-height: 20px; font-weight: 500; text-align: left; outline: none; cursor: pointer; }
.ahb-composerSelectLabel { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ahb-composerEffort { flex: 0 1000 auto; min-width: 0; overflow: hidden; color: var(--dsw-alias-label-caption); text-overflow: ellipsis; white-space: nowrap; }
@media (hover: hover) { .ahb-composerSelectTrigger:not(:disabled):hover { background: var(--dsw-alias-interactive-bg-hover); } }
.ahb-composerSelectTrigger:focus-visible { box-shadow: 0 0 0 2px var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); }
.ahb-composerSelectTrigger:disabled { opacity: 0.5; cursor: default; }
.ahb-composerChevron { flex: none; display: inline-flex; color: var(--dsw-alias-label-caption); transition: transform 120ms ease; }
.ahb-composerChevron[data-open] { transform: rotate(180deg); }
@media (prefers-reduced-motion: reduce) { .ahb-composerChevron { transition: none; } }
.ahb-composerMuted { max-width: 140px; overflow: hidden; color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 20px; text-overflow: ellipsis; white-space: nowrap; }
.ahb-composerError { max-width: 220px; overflow: hidden; color: var(--dsw-alias-state-error-primary); font-size: 12px; line-height: 16px; text-overflow: ellipsis; white-space: nowrap; }
.ahb-menuRow { display: flex; align-items: center; gap: 12px; width: 100%; min-width: 0; }
.ahb-menuRowValue { margin-left: auto; min-width: 0; overflow: hidden; color: var(--dsw-alias-label-caption); text-overflow: ellipsis; white-space: nowrap; }
.ahb-menuOption { display: flex; align-items: center; gap: 8px; width: 100%; min-width: 0; }
.ahb-menuOptionLabel { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ahb-menuOptionCheck { flex: none; }
.ahb-permissionControl { display: inline-flex; align-items: center; gap: 6px; min-width: 0; }
@container (max-width: 560px) {
 .ahb-composerSelectTrigger { max-width: 112px; }
 .ahb-composerMuted { max-width: 96px; }
 .ahb-composerError { max-width: 140px; }
}
@container (max-width: 460px) {
 .ahb-composerSelectTrigger[data-leading] .ahb-composerSelectLabel { display: none; }
}
@container (max-width: 380px) {
 .ahb-composerSelectTrigger { max-width: 96px; }
 .ahb-composerMuted { max-width: 80px; }
}
`

/** Hero 归属链路标签：子 Agent 草稿替代原生工作区选择器的只读展示。 */
export const OWNERSHIP_CHIP_STYLES =
  SHARED_STYLES +
  `
.ahb-ownerChip { display: inline-flex; align-items: center; gap: 4px; box-sizing: border-box; min-width: 0; max-width: min(100%, 420px); min-height: 28px; padding: 0 8px; border-radius: var(--dsw-radius-sm); color: var(--dsw-alias-label-primary); font-size: 13px; line-height: 20px; font-weight: 500; }
.ahb-ownerChipIcon { flex: none; display: inline-flex; align-items: center; color: var(--dsw-alias-label-primary); }
.ahb-ownerChipLabel { display: inline-flex; align-items: center; gap: 4px; min-width: 0; overflow: hidden; }
.ahb-ownerPart { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ahb-ownerPart[data-priority='workspace'] { max-width: 150px; color: var(--dsw-alias-label-tertiary); font-weight: 400; }
.ahb-ownerPart[data-priority='ancestor'] { max-width: 120px; color: var(--dsw-alias-label-tertiary); font-weight: 400; }
.ahb-ownerPart[data-priority='current'] { max-width: 260px; color: var(--dsw-alias-label-primary); }
.ahb-ownerSep { flex: none; color: var(--dsw-alias-label-caption); font-size: 14px; line-height: 20px; }
`

/** 子 Agent 头部面包屑与 Agent 切换菜单样式。 */
export const HEADER_LINEAGE_STYLES =
  SESSION_MARK_STYLES +
  `
.ahb-lineageRoot { position: relative; display: inline-flex; align-items: center; gap: 10px; min-width: 0; }
.ahb-lineageSwitcherRoot { min-width: 0; margin-left: 6px; }
.ahb-lineageTrigger { display: inline-flex; align-items: center; gap: 4px; min-width: 0; max-width: 244px; min-height: 28px; padding: 3px 2px; border: 0; border-radius: var(--dsw-radius-sm); background: transparent; color: var(--dsw-alias-label-primary); font-size: 14px; line-height: 20px; font-weight: 500; cursor: pointer; }
.ahb-lineageTrigger.ahb-lineageAncestorTrigger, .ahb-lineageTrigger.ahb-lineageAncestor { color: var(--dsw-alias-label-tertiary); font-weight: 400; }
@media (hover: hover) { .ahb-lineageTrigger:hover { color: var(--dsw-alias-label-primary); } }
.ahb-lineageTrigger:focus-visible { color: var(--dsw-alias-label-primary); }
.ahb-lineageTrigger svg { flex: none; transition: transform 120ms ease; }
@media (prefers-reduced-motion: reduce) { .ahb-lineageTrigger svg { transition: none; } }
.ahb-lineageTitle { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ahb-lineageCrumbCurrent { display: inline-block; max-width: 244px; overflow: hidden; padding: 4px 2px; color: var(--dsw-alias-label-primary); font-size: 14px; line-height: 20px; font-weight: 500; text-overflow: ellipsis; white-space: nowrap; }
.ahb-lineageMenu { position: fixed; z-index: 100; box-sizing: border-box; display: flex; flex-direction: column; max-width: calc(100vw - 32px); max-height: min(560px, calc(100dvh - 140px)); padding: 6px; overflow: hidden; --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2); --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2); --dsw-elevation-stroke-color: var(--dsw-alias-border-l1); box-shadow: var(--dsw-elevation-prominent); --dsh-hub-agent-menu-width: min(360px, calc(100vw - 32px)); position-area: none; top: calc(anchor(bottom) + 5px); left: clamp(16px, anchor(left), calc(100vw - var(--dsh-hub-agent-menu-width) - 16px)); width: var(--dsh-hub-agent-menu-width); position-try-fallbacks: --dsh-hub-agents-above, --dsh-hub-agents-window; height: fit-content; min-height: 0; margin: 0; }
.ahb-lineageMenuBody { display: flex; flex-direction: column; flex: 1 1 auto; min-height: 0; overflow: auto; scrollbar-gutter: stable; --dsh-scrollbar-track-margin: 6px; }
@supports selector(::-webkit-scrollbar) { .ahb-lineageMenuBody { margin-right: calc(-1 * var(--dsh-scrollbar-width)); } }
.ahb-lineageNode { position: relative; min-width: 0; }
.ahb-lineageMenuBody > [role='tree'] > .ahb-lineageNode { margin-left: -2px; }
.ahb-lineageRow { position: relative; display: flex; align-items: flex-start; gap: 7px; box-sizing: border-box; width: 100%; min-height: 40px; padding: 4px 6px 4px 9px; border: 0; border-radius: var(--dsw-radius-md); background: transparent; color: var(--dsw-alias-label-primary); font-size: 12px; line-height: 17px; text-align: left; cursor: pointer; outline: none; }
.ahb-lineageRow:focus-visible > .ahb-lineageClickarea { background: var(--dsw-alias-interactive-bg-hover); }
@media (hover: hover) { .ahb-lineageClickarea:hover { background: var(--dsw-alias-interactive-bg-hover); } }
.ahb-lineageClickarea { box-sizing: border-box; display: flex; flex: 1; align-self: stretch; align-items: flex-start; gap: 7px; min-width: 0; margin: -4px -6px -4px; padding: 4px 6px; border-radius: var(--dsw-radius-md); }
.ahb-lineageRowActivitySlot { display: inline-flex; flex: none; align-items: center; justify-content: center; width: 14px; height: 17px; }
.ahb-lineageDisclosure, .ahb-lineageDisclosureSpace { flex: none; width: 14px; height: 17px; }
.ahb-lineageDisclosure { position: static; display: inline-flex; align-items: center; justify-content: center; padding: 0; border: 0; background: transparent; color: var(--dsw-alias-label-tertiary); cursor: pointer; }
.ahb-lineageDisclosure::after { content: ''; position: absolute; top: 0; bottom: 0; left: 0; width: 28px; z-index: 1; }
.ahb-lineageDisclosure svg { width: 12px; height: 12px; transition: transform 120ms ease; }
@media (prefers-reduced-motion: reduce) { .ahb-lineageDisclosure svg { transition: none; } }
@media (hover: hover) { .ahb-lineageDisclosure:hover { color: var(--dsw-alias-label-primary); } }
.ahb-lineageDisclosureOpen svg { transform: rotate(90deg); }
.ahb-lineageRowContent { display: flex; flex: 1; flex-direction: column; min-width: 0; }
.ahb-lineageRowLabel, .ahb-lineageSecondaryLabel { overflow-wrap: anywhere; }
.ahb-lineageRowLabel { color: inherit; font-size: 13px; font-weight: 400; }
.ahb-lineageCurrentLabel { font-weight: 500; }
.ahb-lineageSecondaryLabel { color: var(--dsw-alias-label-tertiary); }
.ahb-lineageMetrics { display: grid; grid-template-rows: 17px 15px; flex: none; color: var(--dsw-alias-label-tertiary); font-size: 10px; line-height: 15px; font-variant-numeric: tabular-nums; text-align: right; white-space: nowrap; }
.ahb-lineageMetricToken { grid-row: 1; line-height: 17px; }
.ahb-lineageMetricDuration { grid-row: 2; }
.ahb-lineageSidebarSpace { box-sizing: border-box; flex: none; width: 28px; height: 28px; margin: 4px 0; }
.ahb-lineageCurrentCheck { display: grid; place-items: center; color: var(--dsw-alias-label-primary); }
.ahb-lineageSidebarButton { box-sizing: border-box; display: inline-flex; flex: none; align-items: center; justify-content: center; width: 24px; height: 24px; margin: 6px 2px; padding: 0; border: 0; border-radius: var(--dsw-radius-xs); background: transparent; color: var(--dsw-alias-label-tertiary); cursor: pointer; }
.ahb-lineageSidebarButton:focus-visible, .ahb-lineageSidebarButton[data-hover] { color: var(--dsw-alias-label-primary); }
@media (hover: hover) { .ahb-lineageSidebarButton:hover { color: var(--dsw-alias-label-primary); } }
.ahb-lineageChildren { --branch-anchor-y: 12.5px; position: relative; margin-left: 16px; padding-left: 3px; }
.ahb-lineageChildren::before, .ahb-lineageChildren > .ahb-lineageNode::before { content: ''; position: absolute; left: 0; border-left: 0.5px solid var(--dsw-alias-border-l3); }
.ahb-lineageChildren::before { top: -23px; height: 23px; }
.ahb-lineageChildren > .ahb-lineageNode::before { top: 0; bottom: 0; left: -3px; }
.ahb-lineageChildren > .ahb-lineageNode:last-child::before { bottom: auto; height: var(--branch-anchor-y); }
.ahb-lineageChildren > .ahb-lineageNode > .ahb-lineageRow::before { content: ''; position: absolute; top: calc(var(--branch-anchor-y) - 0.25px); left: -3px; width: 12px; border-top: 0.5px solid var(--dsw-alias-border-l3); }
.ahb-lineageChildren > .ahb-lineageNode > .ahb-lineageRow:has(> .ahb-lineageDisclosureSpace)::before { width: 33px; }
@position-try --dsh-hub-agents-above { top: auto; bottom: calc(anchor(top) + 5px); }
@position-try --dsh-hub-agents-window { top: max(16px, var(--dsh-frame-overlay-top, 16px)); bottom: 16px; align-self: safe start; justify-self: safe start; }
`

/** 外部工具主线标准卡片样式；布局与字号参考 DSH ui-tool 的 ToolRow 与 BashRow。 */
export const EXTERNAL_TOOL_STYLES = `
.ahb-extTool { display: flex; flex-direction: column; min-width: 0; }
.ahb-extToolRow { display: flex; align-items: center; min-width: 0; }
.ahb-extToolTitle { font-weight: 400; }
.ahb-extToolSep { flex: none; width: 2px; height: 2px; border-radius: 1px; margin: 0 8px; background: var(--dsw-alias-label-caption); }
.ahb-extToolSummary { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--dsh-content-font-size-secondary, 13px); line-height: calc(24px + var(--dsh-content-font-delta, 0px)); }
.ahb-extToolErrorSummary { color: var(--dsw-alias-state-error-primary); }
.ahb-extToolStoppedSummary { color: var(--dsw-alias-state-warn-label); }
.ahb-extToolVisuallyHidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
.ahb-extToolBody { display: flex; flex-direction: column; }
.ahb-extToolTerminal { --dsl-terminal-font: var(--dsw-font-markdown-code-block-small); --dsl-terminal-line-height: 18px; --dsl-terminal-output-max-height: 224px; --dsl-terminal-command-whitespace: pre-wrap; margin: 4px 0 4px 4px; border: 0.5px solid var(--dsw-alias-border-l1); }
.ahb-extToolDiff { margin: 4px 0 4px 4px; }
.ahb-extToolIoCard { display: grid; grid-template-columns: max-content minmax(0, 1fr); column-gap: 14px; margin: 4px 0 4px 4px; border: 0.5px solid var(--dsw-alias-border-l1); border-radius: var(--dsw-radius-lg); background: var(--dsw-alias-markdown-code-block); font: var(--dsw-font-markdown-code-block-small); }
.ahb-extToolIoSection { display: grid; grid-column: 1 / -1; grid-template-columns: subgrid; align-items: baseline; padding: 12px 16px; max-height: 150px; overflow-y: auto; }
.ahb-extToolIoSection::-webkit-scrollbar-thumb { border: 2px solid transparent; background-clip: padding-box; border-radius: var(--dsw-radius-sm); }
.ahb-extToolIoSection::-webkit-scrollbar-track { margin: 6px 0; }
.ahb-extToolIoLabel { position: sticky; top: 0; align-self: start; color: var(--dsw-alias-label-caption); }
.ahb-extToolIoDivider { grid-column: 1 / -1; height: 0.5px; background: var(--dsw-alias-border-l2); }
.ahb-extToolIoText { min-width: 0; white-space: pre-wrap; word-break: break-word; color: var(--dsw-alias-label-secondary); }
.ahb-extToolIoText[data-error] { color: var(--dsw-alias-state-error-primary); }
`

export const MESSAGE_REVERT_STYLES = `
.ahb-messageRevert { display: inline-flex; align-items: center; justify-content: center; width: calc(28px + var(--dsh-content-font-delta, 0px)); height: calc(28px + var(--dsh-content-font-delta, 0px)); padding: 6px; border: none; border-radius: var(--dsw-radius-sm); background: transparent; color: var(--dsw-alias-label-tertiary); cursor: pointer; }
.ahb-messageRevert svg { flex: none; width: calc(15px + var(--dsh-content-font-delta, 0px)); height: calc(15px + var(--dsh-content-font-delta, 0px)); }
[data-clock='end'] .ahb-messageRevert svg { width: calc(16px + var(--dsh-content-font-delta, 0px)); height: calc(16px + var(--dsh-content-font-delta, 0px)); }
@media (hover: hover) { .ahb-messageRevert:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary); } }
.ahb-messageRevert:disabled { cursor: default; opacity: 0.4; }
`
