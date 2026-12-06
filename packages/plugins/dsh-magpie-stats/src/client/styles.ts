/** 统计栏 pill 与弹层样式，沿用 DSH 的设计变量。 */

export const STYLES = `
.mps-anchor {
  display: inline-flex;
  min-width: 0;
  font-size: calc(var(--dsh-content-font-size-secondary, 13px) - 1px);
  line-height: calc(20px + var(--dsh-content-font-delta-secondary, 0px));
}
.mps-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  box-sizing: border-box;
  max-width: 100%;
  padding: 1px 8px;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  font: inherit;
  font-variant-numeric: tabular-nums;
  line-height: inherit;
  white-space: nowrap;
  cursor: pointer;
}
.mps-pill svg { width: 14px; height: 14px; flex: none; }
.mps-pill[aria-expanded='true'] {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-secondary);
}
@media (hover: hover) {
  .mps-pill:hover {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-secondary);
  }
}
.mps-pill:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
}
.mps-pillLabel {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
.mps-pillIcon { display: inline-flex; flex: none; }
.mps-pillIcon[data-tone='warning'] { color: var(--dsw-alias-state-warn-label); }
.mps-pillIcon[data-tone='danger'] { color: var(--dsw-alias-state-error-primary); }
.mps-dialog {
  position: fixed;
  z-index: 1100;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  width: min(440px, calc(100vw - 24px));
  min-width: min(320px, calc(100vw - 24px));
  max-height: calc(100dvh - 12px - max(12px, var(--dsh-frame-overlay-top, 12px)));
  overflow: hidden;
  border: 0;
  border-radius: var(--dsw-radius-lg);
  background: var(--dsw-specific-menu);
  backdrop-filter: var(--dsw-menu-backdrop-filter);
  --dsw-elevation-stroke-color: var(--dsw-alias-border-l1);
  box-shadow: var(--dsw-elevation-prominent);
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
  cursor: default;
  outline: none;
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
  position-area: none;
  top: max(12px, var(--dsh-frame-overlay-top, 12px));
  bottom: calc(anchor(top) + 8px);
  left: anchor(left);
  right: 12px;
  position-try-fallbacks: --dsh-mps-window, --dsh-mps-opposite, --dsh-mps-wide-opposite, --dsh-mps-tall, --dsh-mps-viewport;
  align-self: end;
  justify-self: start;
  height: fit-content;
  min-height: 0;
  margin: 0;
}
.mps-dialogHeader {
  flex: none;
  display: flex;
  align-items: center;
  padding: 16px 16px 8px;
  color: var(--dsw-alias-label-primary);
  font-weight: 500;
}
.mps-dialogTitle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.mps-dialogTitle svg { width: 14px; height: 14px; flex: none; }
.mps-dialogRule {
  flex: none;
  margin: 0 16px 10px;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
}
.mps-dialogBody {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 0 16px 4px;
}
.mps-state { margin: 4px 0 12px; color: var(--dsw-alias-label-tertiary); }
.mps-alert {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 0 0 12px;
  padding: 10px 12px;
  border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 28%, transparent);
  border-radius: var(--dsw-radius-md);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, transparent);
}
.mps-alertTitle { color: var(--dsw-alias-state-error-primary); font-weight: 500; }
.mps-alertDetail { color: var(--dsw-alias-label-secondary); white-space: pre-wrap; overflow-wrap: anywhere; }
.mps-section { padding-bottom: 6px; }
.mps-section + .mps-section { border-top: 0.5px solid var(--dsw-alias-border-l2); padding-top: 10px; }
.mps-sectionHead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin: 4px 0 6px;
}
.mps-sectionTitle { color: var(--dsw-alias-label-primary); font-weight: 500; }
.mps-card { padding: 8px 0; }
.mps-card + .mps-card { border-top: 0.5px solid var(--dsw-alias-border-l2); }
.mps-cardHead {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
}
.mps-cardName {
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
}
.mps-cardMeta {
  min-width: 0;
  color: var(--dsw-alias-label-tertiary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mps-cardError { margin-top: 4px; color: var(--dsw-alias-state-error-primary); overflow-wrap: anywhere; }
.mps-balance { margin-top: 4px; color: var(--dsw-alias-label-secondary); }
.mps-emptyLine { margin-top: 4px; color: var(--dsw-alias-label-tertiary); }
.mps-window { margin-top: 8px; }
.mps-windowHead {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
}
.mps-windowName { color: var(--dsw-alias-label-secondary); }
.mps-windowValue {
  color: var(--dsw-alias-label-primary);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.mps-windowValue[data-tone='warning'] { color: var(--dsw-alias-state-warn-label); }
.mps-windowValue[data-tone='danger'] { color: var(--dsw-alias-state-error-primary); }
.mps-meter {
  display: block;
  height: 4px;
  margin: 5px 0 4px;
  border-radius: 999px;
  background: var(--dsw-alias-border-l2);
  overflow: hidden;
}
.mps-meter > span {
  display: block;
  height: 100%;
  border-radius: inherit;
  background: var(--dsw-alias-state-success-primary);
}
.mps-meter[data-tone='warning'] > span { background: var(--dsw-alias-state-warn-primary); }
.mps-meter[data-tone='danger'] > span { background: var(--dsw-alias-state-error-primary); }
.mps-windowMeta {
  display: flex;
  flex-wrap: wrap;
  gap: 2px 10px;
  color: var(--dsw-alias-label-tertiary);
  font-size: 11px;
  line-height: 16px;
  font-variant-numeric: tabular-nums;
}
.mps-ranges { display: inline-flex; gap: 2px; padding: 2px; border-radius: 999px; background: var(--dsw-alias-interactive-bg-hover); }
.mps-range {
  appearance: none;
  border: none;
  border-radius: 999px;
  padding: 1px 9px;
  font: inherit;
  font-size: 11px;
  line-height: 16px;
  color: var(--dsw-alias-label-secondary);
  background: transparent;
  cursor: pointer;
}
.mps-range[data-active='true'] { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
.mps-range:hover { color: var(--dsw-alias-label-primary); }
.mps-range:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 1px; }
.mps-todayLabel { color: var(--dsw-alias-label-tertiary); font-size: 11px; line-height: 16px; }
.mps-todayGrid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 6px;
  margin: 4px 0 4px;
}
.mps-todayCell {
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding: 7px 8px;
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-card-fill);
  min-width: 0;
}
.mps-todayValue {
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  overflow: hidden;
  text-overflow: ellipsis;
}
.mps-todayDetail { color: var(--dsw-alias-label-tertiary); font-size: 11px; line-height: 16px; font-variant-numeric: tabular-nums; }
.mps-chart { position: relative; margin-top: 10px; }
.mps-charts { display: flex; flex-direction: column; gap: 14px; margin-top: 10px; }
.mps-chartBlock { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.mps-chartHead { display: flex; justify-content: space-between; align-items: baseline; gap: 10px; }
.mps-chartName { color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 16px; overflow-wrap: anywhere; }
.mps-chartTotal { color: var(--dsw-alias-label-tertiary); font-size: 11px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.mps-charts .mps-chart { margin-top: 0; }
.mps-chartScroller { overflow-x: auto; overflow-y: hidden; padding-bottom: 2px; scrollbar-width: thin; scrollbar-color: var(--dsh-scrollbar-thumb, var(--dsw-alias-scrollbar-bg-l2)) transparent; }
.mps-bars { display: flex; align-items: flex-end; gap: 3px; min-width: 100%; padding: 0 1px; box-sizing: border-box; }
.mps-barCol { flex: 1 0 44px; display: flex; flex-direction: column; align-items: center; gap: 3px; min-width: 44px; padding: 2px 2px; border-radius: var(--dsw-radius-sm); cursor: pointer; outline: none; box-sizing: border-box; }
@media (hover: hover) {
  .mps-barCol:hover { background: color-mix(in srgb, var(--dsw-alias-label-secondary) 8%, transparent); }
}
.mps-barCol[data-active='true'] { background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, transparent); }
.mps-barCol:focus-visible { outline: 2px solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: -3px; }
.mps-barValue { color: var(--dsw-alias-label-tertiary); font-size: 10px; line-height: 14px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.mps-barCol[data-active='true'] .mps-barValue { color: var(--dsw-alias-label-primary); font-weight: 500; }
.mps-barDate { color: var(--dsw-alias-label-tertiary); font-size: 10px; line-height: 14px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.mps-barCol[data-active='true'] .mps-barDate { color: var(--dsw-alias-label-secondary); }
.mps-bar { width: 100%; height: 72px; display: flex; flex-direction: column; justify-content: flex-end; gap: 1px; border-radius: 3px 3px 2px 2px; }
.mps-chartCompact .mps-bar { height: 44px; }
.mps-bar[data-empty='true'] { background: transparent; border-bottom: 2px solid var(--dsw-alias-border-l2); border-radius: 0; }
.mps-barInput, .mps-barOutput, .mps-barCacheRead, .mps-barCacheWrite { display: block; min-height: 1px; border-radius: 2px; }
.mps-barInput { background: var(--dsw-alias-state-business-primary); }
.mps-barOutput { background: var(--dsw-alias-state-success-primary); opacity: 0.85; }
.mps-barCacheRead { background: var(--dsw-alias-state-business-primary); opacity: 0.4; }
.mps-barCacheWrite { background: var(--dsw-alias-state-warn-primary); opacity: 0.85; }
.mps-barCol[data-active='true'] .mps-bar span { filter: brightness(1.12); }
.mps-chartEmpty { position: absolute; inset: 14px 0 40px; display: flex; align-items: center; justify-content: center; color: var(--dsw-alias-label-tertiary); pointer-events: none; }
.mps-chartReadout { display: flex; flex-wrap: wrap; gap: 2px 10px; margin-top: 6px; color: var(--dsw-alias-label-tertiary); font-size: 11px; line-height: 16px; font-variant-numeric: tabular-nums; }
.mps-chartReadoutMain { color: var(--dsw-alias-label-primary); font-weight: 500; }
.mps-periodTotals {
  display: flex;
  justify-content: space-between;
  gap: 10px;
  margin-top: 8px;
  color: var(--dsw-alias-label-tertiary);
  font-variant-numeric: tabular-nums;
}
.mps-legend { display: flex; flex-wrap: wrap; gap: 4px 12px; margin-top: 4px; color: var(--dsw-alias-label-tertiary); font-size: 11px; }
.mps-legend > span { display: inline-flex; align-items: center; gap: 4px; }
.mps-swatch { display: inline-block; width: 7px; height: 7px; border-radius: 2px; }
.mps-swatchInput { background: var(--dsw-alias-state-business-primary); }
.mps-swatchOutput { background: var(--dsw-alias-state-success-primary); opacity: 0.85; }
.mps-swatchCacheRead { background: var(--dsw-alias-state-business-primary); opacity: 0.4; }
.mps-swatchCacheWrite { background: var(--dsw-alias-state-warn-primary); opacity: 0.85; }
.mps-dialogFooter {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 0 12px;
  color: var(--dsw-alias-label-tertiary);
}
.mps-refresh {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 6px;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  font: inherit;
  line-height: inherit;
  cursor: pointer;
}
@media (hover: hover) {
  .mps-refresh:hover:not([aria-disabled='true']) { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary); }
}
.mps-refresh[aria-disabled='true'] { cursor: progress; opacity: 0.6; }
.mps-refresh:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 1px; }
.mps-refreshIcon[data-busy='true'] { animation: mps-spin 900ms linear infinite; }
@keyframes mps-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .mps-refreshIcon[data-busy='true'] { animation: none; } }
@position-try --dsh-mps-window {
  position-area: none;
  top: max(12px, var(--dsh-frame-overlay-top, 12px));
  bottom: calc(anchor(top) + 8px);
  left: 12px;
  right: 12px;
  margin: 0;
  align-self: safe end;
  justify-self: safe end;
}
@position-try --dsh-mps-opposite {
  top: calc(anchor(bottom) + 8px);
  bottom: 12px;
  align-self: start;
}
@position-try --dsh-mps-wide-opposite {
  top: calc(anchor(bottom) + 8px);
  bottom: 12px;
  left: 12px;
  right: 12px;
  align-self: start;
  justify-self: safe end;
}
@position-try --dsh-mps-tall {
  position-area: none;
  top: max(12px, var(--dsh-frame-overlay-top, 12px));
  bottom: 12px;
  left: anchor(left);
  right: 12px;
  margin: 0;
  align-self: safe start;
  justify-self: start;
}
@position-try --dsh-mps-viewport {
  position-area: none;
  inset: max(12px, var(--dsh-frame-overlay-top, 12px)) 12px 12px;
  margin: 0;
  align-self: safe start;
  justify-self: safe end;
}
`
