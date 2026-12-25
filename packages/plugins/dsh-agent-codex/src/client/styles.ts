/** Codex 设置页样式；颜色使用 DSH 主题 token。 */

export const SETTINGS_STYLES = `
.codex-settings { display: flex; flex-direction: column; gap: 16px; padding: 4px 0 16px; color: var(--dsw-alias-label-primary); font-size: 14px; line-height: 1.6; }
.codex-settings-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.codex-settings-title { margin: 0; font-size: 14px; font-weight: 500; line-height: 20px; }
.codex-settings-desc { margin: 2px 0 0; color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 17px; }
.codex-settings-button { box-sizing: border-box; padding: 4px 10px; border: 0.5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-3); color: var(--dsw-alias-label-primary); font: inherit; font-size: 12px; line-height: 18px; cursor: pointer; }
.codex-settings-button:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.codex-settings-button:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
.codex-settings-button:disabled { opacity: 0.55; cursor: default; }
.codex-settings-buttonPrimary { border-color: transparent; background: var(--dsw-alias-button-primary-fill); color: var(--dsw-alias-label-primary-foreground); }
.codex-settings-buttonPrimary:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover); }
.codex-settings-buttonDanger { color: var(--dsw-alias-state-error-primary); }
.codex-settings-rows { display: flex; flex-direction: column; gap: 8px; }
.codex-settings-row { display: flex; flex-direction: column; gap: 6px; padding: 10px 12px; border: 0.5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-xl); background: var(--dsw-alias-bg-layer-1); }
.codex-settings-rowHead { display: flex; align-items: center; gap: 8px; min-width: 0; }
.codex-settings-rowTitle { min-width: 0; overflow: hidden; font-weight: 500; text-overflow: ellipsis; white-space: nowrap; }
.codex-settings-rowId { min-width: 0; overflow: hidden; color: var(--dsw-alias-label-tertiary); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; text-overflow: ellipsis; white-space: nowrap; }
.codex-settings-rowActions { display: inline-flex; flex: none; align-items: center; gap: 6px; margin-left: auto; }
.codex-settings-summary { display: grid; grid-template-columns: fit-content(40%) minmax(0, 1fr); gap: 2px 10px; margin: 0; font-size: 12px; line-height: 18px; }
.codex-settings-summary dt { color: var(--dsw-alias-label-tertiary); }
.codex-settings-summary dd { min-width: 0; margin: 0; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.codex-settings-empty { padding: 16px 12px; border: 0.5px dashed var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-xl); color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; }
.codex-settings-editor { display: flex; flex-direction: column; gap: 12px; padding: 12px; border: 0.5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-xl); background: var(--dsw-alias-bg-layer-1); }
.codex-settings-editorHead { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.codex-settings-field { display: flex; flex-direction: column; gap: 4px; }
.codex-settings-label { color: var(--dsw-alias-label-primary); font-size: 12px; line-height: 18px; }
.codex-settings-checkbox { display: flex; align-items: center; gap: 8px; font-size: 13px; line-height: 20px; cursor: pointer; }
.codex-settings-checkbox input { margin: 0; accent-color: var(--dsw-alias-state-business-primary); }
.codex-settings-hint { color: var(--dsw-alias-label-tertiary); font-size: 11px; line-height: 16px; }
.codex-settings-input, .codex-settings-select, .codex-settings-textarea { box-sizing: border-box; width: 100%; padding: 6px 8px; border: 0.5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-3); color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; line-height: 20px; outline: none; }
.codex-settings-input:focus-visible, .codex-settings-select:focus-visible, .codex-settings-textarea:focus-visible { border-color: var(--dsw-alias-state-business-primary); }
.codex-settings-input:disabled, .codex-settings-select:disabled, .codex-settings-textarea:disabled { opacity: 0.6; }
.codex-settings-textarea { min-height: 76px; resize: vertical; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
.codex-settings-error { color: var(--dsw-alias-state-error-primary); font-size: 12px; line-height: 18px; white-space: pre-wrap; overflow-wrap: anywhere; }
.codex-settings-warning { padding: 8px 10px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-interactive-bg-hover-danger); color: var(--dsw-alias-state-error-primary); font-size: 12px; line-height: 18px; }
.codex-settings-actions { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 8px; }
.codex-settings-inline { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.codex-settings-inline .codex-settings-input, .codex-settings-inline .codex-settings-select { flex: 1 1 150px; width: auto; }
.codex-settings-override { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.codex-settings-overrideLabel { flex: 1 1 120px; min-width: 0; overflow: hidden; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; text-overflow: ellipsis; white-space: nowrap; }
.codex-settings-muted { color: var(--dsw-alias-label-tertiary); font-size: 12px; }
`
