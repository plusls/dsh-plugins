/** Agent Hub 浏览器端共享样式字符串；Session Panel 与控件外观对齐 DSH 原生 token 与规格。 */

export const SHARED_STYLES = `
.ahb-error { color: var(--dsw-alias-state-error-primary); font-size: 12px; line-height: 18px; white-space: pre-wrap; overflow-wrap: anywhere; }
.ahb-warning { color: var(--dsw-alias-state-warn-label); font-size: 12px; line-height: 18px; white-space: pre-wrap; }
.ahb-muted { color: var(--dsw-alias-label-tertiary); }
.ahb-code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
.ahb-pre { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; white-space: pre-wrap; overflow-wrap: anywhere; margin: 0; padding: 8px 10px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-3); color: var(--dsw-alias-label-secondary); }
.ahb-select { box-sizing: border-box; padding: 6px 12px; border: 0.5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-3); color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; line-height: 20px; outline: none; }
.ahb-select:focus-visible { border-color: var(--dsw-alias-state-business-primary); }
.ahb-select:disabled { opacity: 0.55; cursor: default; }
.ahb-cwdInput { min-width: 240px; }
.ahb-field { display: inline-flex; align-items: center; gap: 6px; }
.ahb-fieldStack { display: flex; flex-direction: column; gap: 8px; }
.ahb-panelNotice { padding: 4px 6px; color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 17px; overflow-wrap: anywhere; }
.ahb-panelError { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; margin: 2px 0 4px; padding: 5px 6px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-interactive-bg-hover-danger); color: var(--dsw-alias-state-error-primary); font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }
.ahb-panelErrorAction { padding: 0; border: none; background: transparent; color: inherit; font: inherit; font-weight: 600; text-decoration: underline; cursor: pointer; }
`

export const PANEL_STYLES = SHARED_STYLES + `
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
.ahb-pageRowTags { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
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

/** Sidebar 树与成员行样式；颜色来自 DSH theme tokens。 */
export const HUB_LIST_STYLES = SESSION_MARK_STYLES + `
.ahb-hubNotice { padding: 8px; color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 16px; }
.ahb-hubError { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; margin: 4px 0; padding: 5px 6px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-interactive-bg-hover-danger); color: var(--dsw-alias-state-error-primary); font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }
.ahb-hubRetry { flex: none; padding: 0; border: 0; border-radius: var(--dsw-radius-sm); background: transparent; color: inherit; font: inherit; font-weight: 600; cursor: pointer; }
.ahb-hubRetry:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
`

export const SIDEBAR_STYLES = HUB_LIST_STYLES + `
.ahb-hubSidebar { display: flex; flex: 1; flex-direction: column; box-sizing: border-box; width: 100%; min-width: 0; min-height: 0; max-height: 100cqh; color: var(--dsw-alias-label-primary); font-size: 13px; line-height: 18px; }
.ahb-hubSidebarHeader { flex: none; display: flex; align-items: center; justify-content: space-between; gap: 4px; height: 36px; margin-right: -4px; padding-right: 1px; padding-left: var(--dsh-sidebar-row-padding, 8px); color: var(--dsw-alias-label-tertiary); }
.ahb-hubSidebarTitle { min-width: 0; overflow: hidden; line-height: 20px; text-overflow: ellipsis; white-space: nowrap; }
.ahb-hubAttention { flex: none; display: flex; flex-direction: column; gap: 4px; max-height: 40cqh; overflow-y: auto; padding: 0 4px 6px; margin-bottom: 2px; border-bottom: 1px solid var(--dsw-alias-border-l4); }
.ahb-hubAttentionBlocks { display: flex; flex-direction: column; gap: 4px; }
.ahb-hubAttentionBlock { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.ahb-hubAttentionTitle { padding: 2px 8px; color: var(--dsw-alias-state-warn-primary); font-size: 11px; font-weight: 500; line-height: 16px; }
.ahb-hubAttentionToggle { display: flex; align-items: center; gap: 2px; width: 100%; padding: 2px 8px; border: 0; border-radius: var(--dsw-radius-sm); background: transparent; color: var(--dsw-alias-label-tertiary); font: inherit; font-size: 11px; line-height: 16px; text-align: left; cursor: pointer; }
.ahb-hubAttentionToggle:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: -1px; }
.ahb-hubAttentionToggle[aria-expanded='true'] .ahb-hubChevron svg { transform: rotate(90deg); }
@media (hover: hover) { .ahb-hubAttentionToggle:hover { background: var(--dsw-alias-interactive-bg-hover); } }
.ahb-hubAttentionRow { display: flex; align-items: center; gap: 2px; box-sizing: border-box; width: 100%; min-width: 0; border-radius: var(--dsw-radius-md); }
.ahb-hubAttentionBody { display: flex; flex: 1; align-items: flex-start; gap: 6px; min-width: 0; padding: 4px 8px; border: 0; background: transparent; color: var(--dsw-alias-label-primary); font: inherit; text-align: left; cursor: pointer; }
.ahb-hubAttentionBody:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: -1px; border-radius: var(--dsw-radius-md); }
.ahb-hubAttentionSlot { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 16px; min-height: 18px; }
.ahb-hubAttentionText { display: flex; flex: 1; flex-direction: column; min-width: 0; }
.ahb-hubAttentionName { overflow: hidden; font-size: 14px; line-height: 20px; text-overflow: ellipsis; white-space: nowrap; }
.ahb-hubAttentionMeta { overflow: hidden; color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 17px; text-overflow: ellipsis; white-space: nowrap; }
.ahb-hubIconButton { flex: none; width: 28px; padding: 0; color: var(--dsw-alias-label-secondary); }
.ahb-hubHeaderActions { display: inline-flex; flex: none; align-items: center; gap: 2px; }
.ahb-hubViewToggle { flex: none; width: 28px; padding: 0; color: var(--dsw-alias-label-secondary); }
.ahb-hubViewToggle[data-active] { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
@media (hover: hover) { .ahb-hubViewToggle:hover { color: var(--dsw-alias-label-primary); } }
.ahb-hubSidebarBody { flex: 1; min-height: 0; margin-left: -4px; margin-right: calc(2px - var(--dsh-sidebar-inline-padding, 8px)); padding-left: 4px; padding-right: calc(var(--dsh-sidebar-inline-padding, 8px) - var(--dsh-scrollbar-width, 8px) - 2px); padding-bottom: 16px; overflow-x: hidden; overflow-y: auto; scrollbar-gutter: stable; }
.ahb-hubTree { display: flex; flex-direction: column; gap: 2px; }
.ahb-hubWorkspace { display: flex; flex-direction: column; gap: 2px; }
.ahb-hubWorkspace + .ahb-hubWorkspace { margin-top: 2px; }
.ahb-hubWorkspaceHeader, .ahb-hubCheckoutHead { display: flex; align-items: center; gap: 2px; box-sizing: border-box; width: 100%; min-width: 0; border: 0; border-inline: var(--dsh-sidebar-paint-inset, 0px) solid transparent; border-radius: var(--dsw-radius-md); background-clip: padding-box; }
.ahb-hubWorkspaceHeader:hover, .ahb-hubCheckoutHead:hover, .ahb-hubAttentionRow:hover,
.ahb-hubWorkspaceHeader[data-menu-open], .ahb-hubCheckoutHead[data-menu-open], .ahb-hubAttentionRow[data-menu-open] { background: var(--dsw-alias-interactive-bg-hover); }
.ahb-hubWorkspaceToggle { display: flex; flex: 1; align-items: center; gap: var(--dsh-sidebar-label-gap, 7px); box-sizing: border-box; min-width: 0; height: 32px; padding: 0 8px; padding-inline-start: calc(var(--dsh-sidebar-row-padding, 8px) - var(--dsh-sidebar-paint-inset, 0px)); border: 0; background: transparent; color: var(--dsw-alias-label-primary); font: inherit; text-align: left; cursor: pointer; }
.ahb-hubWorkspaceToggle:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: -1px; }
.ahb-hubWorkspaceFolder { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 16px; height: 20px; color: var(--dsw-alias-label-tertiary); }
.ahb-hubWorkspaceFolder svg, .ahb-hubCheckoutIcon svg { width: 16px; height: 16px; }
.ahb-hubWorkspaceChevron { flex: none; display: none; align-items: center; justify-content: center; width: 16px; height: 20px; color: var(--dsw-alias-label-tertiary); }
.ahb-hubWorkspaceChevron svg { transition: transform 150ms var(--ds-ease-in-out, ease); }
.ahb-hubWorkspaceToggle[aria-expanded='false'] .ahb-hubWorkspaceChevron svg { transform: rotate(0deg); }
.ahb-hubWorkspaceToggle[aria-expanded='true'] .ahb-hubWorkspaceChevron svg { transform: rotate(90deg); }
@media (prefers-reduced-motion: reduce) { .ahb-hubWorkspaceChevron svg, .ahb-hubChevron svg { transition: none; } }
@media (hover: hover) {
  .ahb-hubWorkspaceToggle:hover .ahb-hubWorkspaceFolder { display: none; }
  .ahb-hubWorkspaceToggle:hover .ahb-hubWorkspaceChevron { display: inline-flex; }
}
.ahb-hubWorkspaceToggle:focus-visible .ahb-hubWorkspaceFolder { display: none; }
.ahb-hubWorkspaceToggle:focus-visible .ahb-hubWorkspaceChevron { display: inline-flex; }
.ahb-hubWorkspaceTitle { flex: 1; min-width: 0; overflow: hidden; color: var(--dsw-alias-label-primary); font-size: 14px; font-weight: 400; line-height: 20px; text-overflow: ellipsis; white-space: nowrap; }
.ahb-hubHeaderAction { flex: none; width: 28px; padding: 0; color: var(--dsw-alias-label-secondary); }
.ahb-hubHeaderAction svg { width: 14px; height: 14px; }
@media (hover: hover) { .ahb-hubHeaderAction:not(:disabled):hover { color: var(--dsw-alias-label-primary); } }
.ahb-hubRowActions { flex: none; display: none; align-items: center; gap: 2px; margin-right: 4px; }
@media (hover: hover) {
  .ahb-hubWorkspaceHeader:hover .ahb-hubRowActions, .ahb-hubCheckoutHead:hover .ahb-hubRowActions, .ahb-hubAttentionRow:hover .ahb-hubRowActions,
  .ahb-hubWorkspaceHeader[data-menu-open] .ahb-hubRowActions, .ahb-hubCheckoutHead[data-menu-open] .ahb-hubRowActions, .ahb-hubAttentionRow[data-menu-open] .ahb-hubRowActions { display: inline-flex; }
}
html[data-input-modality='keyboard'] .ahb-hubWorkspaceHeader:focus-within .ahb-hubRowActions,
html[data-input-modality='keyboard'] .ahb-hubCheckoutHead:focus-within .ahb-hubRowActions,
html[data-input-modality='keyboard'] .ahb-hubAttentionRow:focus-within .ahb-hubRowActions { display: inline-flex; }
@media (hover: none) { .ahb-hubRowActions { display: inline-flex; } }
.ahb-hubCheckout { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.ahb-hubCheckoutHead { align-items: center; }
.ahb-hubCheckoutRow { display: flex; flex: 1; align-items: center; gap: 4px; box-sizing: border-box; min-width: 0; height: 32px; padding: 0 8px; padding-inline-start: calc(4px - var(--dsh-sidebar-paint-inset, 0px)); border: 0; border-radius: var(--dsw-radius-md); background: transparent; color: var(--dsw-alias-label-primary); font: inherit; text-align: left; cursor: pointer; }
.ahb-hubCheckoutRow:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: -1px; }
.ahb-hubCheckoutRow[aria-current='page'] { background: var(--dsw-alias-interactive-bg-hover); }
.ahb-hubCheckoutStatus { flex: none; display: inline-flex; align-items: center; justify-content: flex-start; min-width: 16px; height: 20px; }
.ahb-hubCheckoutIcon { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 16px; height: 20px; color: var(--dsw-alias-label-tertiary); }
.ahb-hubCheckoutRow[aria-current='page'] .ahb-hubCheckoutIcon { color: var(--dsw-alias-state-business-primary); }
.ahb-hubChevron { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 16px; height: 20px; color: var(--dsw-alias-label-tertiary); }
.ahb-hubChevron svg { transition: transform 120ms ease; }
.ahb-hubArchivedTag { flex: none; margin-left: auto; color: var(--dsw-alias-label-tertiary); font-size: 11px; line-height: 16px; }
.ahb-hubCheckoutRow[data-archived] .ahb-hubCheckoutTitle, .ahb-hubCheckoutRow[data-archived] .ahb-hubCheckoutIcon { color: var(--dsw-alias-label-tertiary); }
.ahb-hubCheckoutTitle { flex: 1; min-width: 0; overflow: hidden; color: var(--dsw-alias-label-primary); font-size: 14px; font-weight: 400; line-height: 20px; text-overflow: ellipsis; white-space: nowrap; }
.ahb-hubBadges { display: inline-flex; flex: none; align-items: center; gap: 3px; }
.ahb-hubBadge { display: inline-flex; align-items: center; gap: 2px; color: var(--dsw-alias-label-tertiary); font-size: 11px; line-height: 16px; font-variant-numeric: tabular-nums; }
.ahb-hubBadge[data-state='warning'] { color: var(--dsw-alias-state-warn-primary); }
.ahb-hubBadge[data-state='done'] { color: var(--dsw-alias-state-success-primary); }
.ahb-hubBadge[data-state='error'] { color: var(--dsw-alias-state-error-primary); }
.ahb-hubBadgeDot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
.ahb-hoverContent { display: flex; flex-direction: column; gap: 8px; }
.ahb-hoverTitle { color: var(--dsw-alias-hovercard-label-primary); font-size: 14px; line-height: 20px; overflow-wrap: anywhere; }
.ahb-hoverPath { color: var(--dsw-alias-hovercard-label-secondary); font-size: 12px; line-height: 16px; word-break: break-all; }
.ahb-hoverTime { color: var(--dsw-alias-hovercard-label-secondary); font-size: 12px; line-height: 16px; }
.ahb-hoverStatus { display: flex; align-items: center; gap: 8px; color: var(--dsw-alias-hovercard-label-tertiary); font-size: 12px; line-height: 20px; }
.ahb-hoverStatus svg { flex-shrink: 0; }
`

/** Session Panel Checkout section：概览行、成员行与新建按钮；行结构使用原生的 data-row-part 契约。 */
export const CHECKOUT_SECTION_STYLES = SHARED_STYLES + SESSION_MARK_STYLES + `
.ahb-checkoutSection { display: flex; flex-direction: column; min-width: 0; }
.ahb-checkoutProgress { min-width: 0; overflow: hidden; color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 17px; font-variant-numeric: tabular-nums; text-overflow: ellipsis; white-space: nowrap; }
.ahb-checkoutRows { display: flex; flex-direction: column; min-width: 0; }
.ahb-checkoutRows [data-session-panel-row]:has(> [data-row-part='body'][aria-current='page']) { background: var(--dsw-alias-interactive-bg-hover); }
.ahb-checkoutRows [data-session-panel-row][data-menu-open] { background: var(--dsw-alias-interactive-bg-hover); }
.ahb-checkoutSection [data-session-panel-row][data-menu-open] { background: var(--dsw-alias-interactive-bg-hover); }
.ahb-checkoutIcon { display: inline-flex; align-items: center; justify-content: center; width: 16px; height: 16px; color: var(--dsw-alias-label-tertiary); }
.ahb-checkoutTrailing { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; line-height: 17px; color: var(--dsw-alias-label-tertiary); white-space: nowrap; }
.ahb-checkoutTrailing[data-state='warning'] { color: var(--dsw-alias-state-warn-primary); }
.ahb-checkoutAdapterTag { max-width: 96px; overflow: hidden; padding: 0 4px; border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-layer-3); color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 16px; text-overflow: ellipsis; }
.ahb-checkoutColdTag { color: var(--dsw-alias-label-caption); font-size: 11px; line-height: 16px; }
`

/** Checkout 对话框：遮罩、卡片与标题由 ui-primitives Modal 提供，这里只保留 Hub 内容布局。 */
export const CHECKOUT_DIALOG_STYLES = SHARED_STYLES + `
.ahb-dialogWide { width: min(520px, 100%); }
.ahb-dialogBody { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.ahb-dialogField { display: flex; flex-direction: column; gap: 6px; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; }
.ahb-dialogInput { box-sizing: border-box; width: 100%; min-width: 0; }
.ahb-dialogText { margin: 0; color: var(--dsw-alias-label-primary); font-size: 14px; line-height: 22px; overflow-wrap: anywhere; }
.ahb-dialogHint { margin: 0; color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; overflow-wrap: anywhere; }
.ahb-dialogList { display: flex; flex-direction: column; gap: 6px; max-height: 220px; margin: 0; padding: 0; overflow: auto; list-style: none; }
.ahb-dialogListItem { display: flex; flex-direction: column; gap: 2px; padding: 6px 8px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-3); }
.ahb-dialogListTitle { min-width: 0; overflow: hidden; color: var(--dsw-alias-label-primary); font-size: 13px; line-height: 18px; text-overflow: ellipsis; white-space: nowrap; }
.ahb-dialogListDetail { color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 17px; overflow-wrap: anywhere; }
.ahb-dialogForm { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
.ahb-runtimeOption { display: flex; flex-direction: column; align-items: flex-start; gap: 2px; box-sizing: border-box; width: 100%; padding: 8px 10px; border: none; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-3); color: inherit; font: inherit; text-align: left; cursor: pointer; }
@media (hover: hover) { .ahb-runtimeOption:hover { background: var(--dsw-alias-interactive-bg-hover); } }
.ahb-runtimeOption:focus-visible { box-shadow: 0 0 0 2px var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline: none; }
`

/** Session Panel Harness section：状态行与配置表单，字段规格对齐原生 ConfigField 与 Checkbox。 */
export const SESSION_PANEL_STYLES = SHARED_STYLES + SESSION_MARK_STYLES + `
.ahb-harness { display: flex; flex-direction: column; min-width: 0; color: var(--dsw-alias-label-primary); }
.ahb-harnessFields { display: flex; flex-direction: column; min-width: 0; }
.ahb-harnessStatus { display: flex; align-items: center; gap: 8px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ahb-harnessSection { display: flex; flex-direction: column; gap: 6px; min-width: 0; padding-top: 10px; margin-top: 2px; border-top: 0.5px solid var(--dsw-alias-border-l2); }
.ahb-harnessField { display: flex; flex-direction: column; gap: 6px; min-width: 0; padding: 10px 0; }
.ahb-harnessField + .ahb-harnessField { border-top: 0.5px solid var(--dsw-alias-border-l2); }
.ahb-harnessFieldLabel { color: var(--dsw-alias-label-primary); font-size: 13px; line-height: 18px; font-weight: 500; }
.ahb-harnessSelectWrap { position: relative; display: flex; align-items: center; min-width: 0; }
.ahb-harnessSelectChevron { position: absolute; right: 10px; display: inline-flex; pointer-events: none; color: var(--dsw-alias-label-caption); }
.ahb-harnessSelect { appearance: none; box-sizing: border-box; width: 100%; padding: 6px 12px; border: 0.5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-3); color: var(--dsw-alias-label-primary); font-family: inherit; font-size: 13px; line-height: 20px; outline: none; }
.ahb-harnessSelect:focus-visible { border-color: var(--dsw-alias-state-business-primary); }
.ahb-harnessSelect:disabled { opacity: 0.55; cursor: default; }
.ahb-harnessHint { margin: 0; color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; }
.ahb-harnessCheck { font-size: 13px; line-height: 20px; font-weight: 500; color: var(--dsw-alias-label-primary); }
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

/** 新建 Checkout 的 Hero 锁定标签与待创建表单样式。 */
export const NEW_CHECKOUT_STYLES = SHARED_STYLES + `
.ahb-heroWorkspaceChip { display: inline-flex; align-items: center; gap: 4px; max-width: min(100%, 360px); min-height: 28px; padding: 0 8px; border-radius: var(--dsw-radius-sm); color: var(--dsw-alias-label-primary); font-size: 13px; line-height: 20px; font-weight: 500; }
.ahb-heroWorkspaceChip .ahb-heroWorkspaceLabel { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ahb-heroWorkspaceFolder { flex: none; display: inline-flex; align-items: center; color: var(--dsw-alias-label-primary); }
.ahb-heroWorkspaceLock { flex: none; display: inline-flex; align-items: center; color: var(--dsw-alias-label-caption); }
.ahb-newCheckoutCard { box-sizing: border-box; display: flex; flex-direction: column; gap: 8px; width: 100%; padding: 10px 12px; border: 0.5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-lg); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); font-size: 13px; line-height: 20px; }
.ahb-newCheckoutHead { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
.ahb-newCheckoutTitle { font-weight: 500; }
.ahb-newCheckoutHint { color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; }
.ahb-newCheckoutRow { display: flex; align-items: center; gap: 8px; min-width: 0; }
.ahb-newCheckoutCheck { flex: none; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.ahb-newCheckoutInput { flex: 1; min-width: 0; }
`

/** 外部工具主线标准卡片样式；行结构由原生 DisclosureRow 提供。 */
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
