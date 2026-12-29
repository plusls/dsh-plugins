/** 统计栏 pill 与弹层样式，沿用 DSH 的设计变量。 */

export const STYLES = `
.nps-anchor {
  display: inline-flex;
  min-width: 0;
  font-size: calc(var(--dsh-content-font-size-secondary, 13px) - 1px);
  line-height: calc(20px + var(--dsh-content-font-delta-secondary, 0px));
}
.nps-pill {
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
.nps-pill svg { width: 14px; height: 14px; flex: none; }
.nps-pill[aria-expanded='true'] {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-secondary);
}
@media (hover: hover) {
  .nps-pill:hover {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-secondary);
  }
}
.nps-pill:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
}
.nps-pillLabel {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
.nps-pillIcon { display: inline-flex; flex: none; }
.nps-pillIcon[data-tone='warning'] { color: var(--dsw-alias-state-warn-label); }
.nps-pillIcon[data-tone='danger'] { color: var(--dsw-alias-state-error-primary); }
.nps-configButton {
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 36px;
  padding: 0 14px;
  border: none;
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-button-primary-fill);
  color: var(--dsw-alias-label-primary-foreground);
  font: inherit;
  font-size: 14px;
  line-height: 22px;
  cursor: pointer;
}
@media (hover: hover) {
  .nps-configButton:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover); }
}
.nps-configButton:disabled { cursor: not-allowed; opacity: 0.4; }
.nps-configButton:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 1px; }
.nps-configButtonSecondary {
  background: transparent;
  color: var(--dsw-alias-label-primary);
  box-shadow: inset 0 0 0 var(--dsh-hairline-width, 0.5px) var(--dsh-button-outline-color, var(--dsw-alias-border-l3));
}
@media (hover: hover) {
  .nps-configButtonSecondary:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
}
.nps-dialog {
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
  position-try-fallbacks: --dsh-nps-window, --dsh-nps-opposite, --dsh-nps-wide-opposite, --dsh-nps-tall, --dsh-nps-viewport;
  align-self: end;
  justify-self: start;
  height: fit-content;
  min-height: 0;
  margin: 0;
}
.nps-dialogHeader {
  flex: none;
  display: flex;
  align-items: center;
  padding: 16px 16px 8px;
  color: var(--dsw-alias-label-primary);
  font-weight: 500;
}
.nps-dialogTitle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.nps-dialogTitle svg { width: 14px; height: 14px; flex: none; }
.nps-dialogRule {
  flex: none;
  margin: 0 16px 10px;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
}
.nps-dialogBody {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 0 16px 4px;
}
.nps-state { margin: 4px 0 12px; color: var(--dsw-alias-label-tertiary); }
.nps-alert {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 0 0 12px;
  padding: 10px 12px;
  border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 28%, transparent);
  border-radius: var(--dsw-radius-md);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, transparent);
}
.nps-alertTitle { color: var(--dsw-alias-state-error-primary); font-weight: 500; }
.nps-alertDetail { color: var(--dsw-alias-label-secondary); white-space: pre-wrap; overflow-wrap: anywhere; }
.nps-section { padding-bottom: 6px; }
.nps-section + .nps-section { border-top: 0.5px solid var(--dsw-alias-border-l2); padding-top: 10px; }
.nps-sectionHead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin: 4px 0 6px;
}
.nps-sectionTitle { color: var(--dsw-alias-label-primary); font-weight: 500; }
.nps-card { padding: 8px 0; }
.nps-cardHead {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
}
.nps-cardName {
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
}
.nps-cardMeta {
  min-width: 0;
  color: var(--dsw-alias-label-tertiary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.nps-quotaCard { padding: 8px 0; }
.nps-quotaCard + .nps-quotaCard { border-top: 0.5px solid var(--dsw-alias-border-l2); }
.nps-quotaCardError { margin-top: 4px; color: var(--dsw-alias-state-error-primary); overflow-wrap: anywhere; }
.nps-quotaEmpty { margin-top: 4px; color: var(--dsw-alias-label-tertiary); }
.nps-quotaWindow { margin-top: 8px; }
.nps-quotaWindowHead {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
}
.nps-quotaWindowName { color: var(--dsw-alias-label-secondary); }
.nps-quotaWindowValue {
  color: var(--dsw-alias-label-primary);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.nps-quotaWindowValue[data-tone='warning'] { color: var(--dsw-alias-state-warn-label); }
.nps-quotaWindowValue[data-tone='danger'] { color: var(--dsw-alias-state-error-primary); }
.nps-quotaMeter {
  display: block;
  height: 4px;
  margin: 5px 0 4px;
  border-radius: 999px;
  background: var(--dsw-alias-border-l2);
  overflow: hidden;
}
.nps-quotaMeter > span {
  display: block;
  height: 100%;
  border-radius: inherit;
  background: var(--dsw-alias-state-success-primary);
}
.nps-quotaMeter[data-tone='warning'] > span { background: var(--dsw-alias-state-warn-primary); }
.nps-quotaMeter[data-tone='danger'] > span { background: var(--dsw-alias-state-error-primary); }
.nps-quotaWindowMeta {
  display: flex;
  flex-wrap: wrap;
  gap: 2px 10px;
  color: var(--dsw-alias-label-tertiary);
  font-size: 11px;
  line-height: 16px;
  font-variant-numeric: tabular-nums;
}
.nps-balanceGrid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 6px;
  margin-top: 6px;
}
.nps-balanceItem {
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding: 7px 8px;
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-card-fill);
  min-width: 0;
}
.nps-balanceLabel { color: var(--dsw-alias-label-tertiary); font-size: 11px; line-height: 16px; }
.nps-balanceValue {
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.nps-ranges { display: inline-flex; gap: 2px; padding: 2px; border-radius: 999px; background: var(--dsw-alias-interactive-bg-hover); }
.nps-range {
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
.nps-range[data-active='true'] { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
.nps-range:hover { color: var(--dsw-alias-label-primary); }
.nps-range:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 1px; }
.nps-todayLabel { color: var(--dsw-alias-label-tertiary); font-size: 11px; line-height: 16px; }
.nps-todayGrid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 6px;
  margin: 4px 0 4px;
}
.nps-todayCell {
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding: 7px 8px;
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-card-fill);
  min-width: 0;
}
.nps-todayValue {
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  overflow: hidden;
  text-overflow: ellipsis;
}
.nps-todayDetail { color: var(--dsw-alias-label-tertiary); font-size: 11px; line-height: 16px; font-variant-numeric: tabular-nums; }
.nps-chart { position: relative; margin-top: 10px; }
.nps-charts { display: flex; flex-direction: column; gap: 14px; margin-top: 10px; }
.nps-chartBlock { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.nps-chartHead { display: flex; justify-content: space-between; align-items: baseline; gap: 10px; }
.nps-chartName { color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 16px; overflow-wrap: anywhere; }
.nps-chartTotal { color: var(--dsw-alias-label-tertiary); font-size: 11px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.nps-charts .nps-chart { margin-top: 0; }
.nps-chartScroller { overflow-x: auto; overflow-y: hidden; padding-bottom: 2px; scrollbar-width: thin; scrollbar-color: var(--dsh-scrollbar-thumb, var(--dsw-alias-scrollbar-bg-l2)) transparent; }
.nps-bars { display: flex; align-items: flex-end; gap: 3px; min-width: 100%; padding: 0 1px; box-sizing: border-box; }
.nps-barCol { flex: 1 0 44px; display: flex; flex-direction: column; align-items: center; gap: 3px; min-width: 44px; padding: 2px 2px; border-radius: var(--dsw-radius-sm); cursor: pointer; outline: none; box-sizing: border-box; }
@media (hover: hover) {
  .nps-barCol:hover { background: color-mix(in srgb, var(--dsw-alias-label-secondary) 8%, transparent); }
}
.nps-barCol[data-active='true'] { background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, transparent); }
.nps-barCol:focus-visible { outline: 2px solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: -3px; }
.nps-barValue { color: var(--dsw-alias-label-tertiary); font-size: 10px; line-height: 14px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.nps-barCol[data-active='true'] .nps-barValue { color: var(--dsw-alias-label-primary); font-weight: 500; }
.nps-barDate { color: var(--dsw-alias-label-tertiary); font-size: 10px; line-height: 14px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.nps-barCol[data-active='true'] .nps-barDate { color: var(--dsw-alias-label-secondary); }
.nps-bar { width: 100%; height: 72px; display: flex; flex-direction: column; justify-content: flex-end; gap: 1px; border-radius: 3px 3px 2px 2px; }
.nps-chartCompact .nps-bar { height: 44px; }
.nps-bar[data-empty='true'] { background: transparent; border-bottom: 2px solid var(--dsw-alias-border-l2); border-radius: 0; }
.nps-barOther, .nps-barCacheRead, .nps-barCacheWrite { display: block; min-height: 1px; border-radius: 2px; }
.nps-barOther { background: var(--dsw-alias-state-business-primary); }
.nps-barCacheRead { background: var(--dsw-alias-state-business-primary); opacity: 0.4; }
.nps-barCacheWrite { background: var(--dsw-alias-state-warn-primary); opacity: 0.85; }
.nps-barCol[data-active='true'] .nps-bar span { filter: brightness(1.12); }
.nps-chartEmpty { position: absolute; inset: 14px 0 40px; display: flex; align-items: center; justify-content: center; color: var(--dsw-alias-label-tertiary); pointer-events: none; }
.nps-chartReadout { display: flex; flex-wrap: wrap; gap: 2px 10px; margin-top: 6px; color: var(--dsw-alias-label-tertiary); font-size: 11px; line-height: 16px; font-variant-numeric: tabular-nums; }
.nps-chartReadoutMain { color: var(--dsw-alias-label-primary); font-weight: 500; }
.nps-periodTotals {
  display: flex;
  justify-content: space-between;
  gap: 10px;
  margin-top: 8px;
  color: var(--dsw-alias-label-tertiary);
  font-variant-numeric: tabular-nums;
}
.nps-modelsToggle {
  display: block;
  margin: 10px auto 0;
  appearance: none;
  border: none;
  border-radius: var(--dsw-radius-sm);
  padding: 3px 8px;
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  font: inherit;
  cursor: pointer;
}
@media (hover: hover) {
  .nps-modelsToggle:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary); }
}
.nps-modelsToggle:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 1px; }
.nps-legend { display: flex; flex-wrap: wrap; gap: 4px 12px; margin-top: 4px; color: var(--dsw-alias-label-tertiary); font-size: 11px; }
.nps-legend > span { display: inline-flex; align-items: center; gap: 4px; }
.nps-swatch { display: inline-block; width: 7px; height: 7px; border-radius: 2px; }
.nps-swatchOther { background: var(--dsw-alias-state-business-primary); }
.nps-swatchCacheRead { background: var(--dsw-alias-state-business-primary); opacity: 0.4; }
.nps-swatchCacheWrite { background: var(--dsw-alias-state-warn-primary); opacity: 0.85; }
.nps-dialogFooter {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 16px 12px;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
  color: var(--dsw-alias-label-tertiary);
}
.nps-refresh {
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
  .nps-refresh:hover:not([aria-disabled='true']) { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary); }
}
.nps-refresh[aria-disabled='true'] { cursor: progress; opacity: 0.6; }
.nps-refresh:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 1px; }
.nps-refreshIcon[data-busy='true'] { animation: nps-spin 900ms linear infinite; }
@keyframes nps-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .nps-refreshIcon[data-busy='true'] { animation: none; } }
@position-try --dsh-nps-window {
  position-area: none;
  top: max(12px, var(--dsh-frame-overlay-top, 12px));
  bottom: calc(anchor(top) + 8px);
  left: 12px;
  right: 12px;
  margin: 0;
  align-self: safe end;
  justify-self: safe end;
}
@position-try --dsh-nps-opposite {
  top: calc(anchor(bottom) + 8px);
  bottom: 12px;
  align-self: start;
}
@position-try --dsh-nps-wide-opposite {
  top: calc(anchor(bottom) + 8px);
  bottom: 12px;
  left: 12px;
  right: 12px;
  align-self: start;
  justify-self: safe end;
}
@position-try --dsh-nps-tall {
  position-area: none;
  top: max(12px, var(--dsh-frame-overlay-top, 12px));
  bottom: 12px;
  left: anchor(left);
  right: 12px;
  margin: 0;
  align-self: safe start;
  justify-self: start;
}
@position-try --dsh-nps-viewport {
  position-area: none;
  inset: max(12px, var(--dsh-frame-overlay-top, 12px)) 12px 12px;
  margin: 0;
  align-self: safe start;
  justify-self: safe end;
}
`
