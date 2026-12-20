/** 界面样式，按 DSH 的设计变量书写。插件装配时注入一次，组件只挂类名。 */
export const STYLES = `
/* 侧边栏底部读数 */
.ht-footer {
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  max-width: 100%;
  padding: 2px 8px;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  font: inherit;
  font-size: 12px;
  line-height: 18px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  cursor: pointer;
}
.ht-footer[data-wide='true'] { width: 100%; justify-content: flex-start; }
.ht-footer[data-wide='false'] { padding: 2px; justify-content: center; max-width: 100%; }
/* 折叠轨道只有 56px 宽，去掉图标与输入项后单个数值才放得下 */
.ht-footer[data-wide='false'] .ht-footerItem:not([data-kind='read']),
.ht-footer[data-wide='false'] .ht-footerDot,
.ht-footer[data-wide='false'] .ht-footerLabel,
.ht-footer[data-wide='false'] .ht-footerItem svg { display: none; }
.ht-footer[data-wide='false'] .ht-footerValue { font-size: 11px; line-height: 16px; }
.ht-footer:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary); }
.ht-footer:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
}
.ht-footerItem { display: inline-flex; align-items: center; gap: 4px; min-width: 0; }
.ht-footerItem svg { width: 12px; height: 12px; flex: none; }
.ht-footerValue { color: var(--dsw-alias-label-secondary); }
.ht-footerLabel { color: var(--dsw-alias-label-tertiary); }
.ht-footer:hover .ht-footerValue,
.ht-footer:hover .ht-footerLabel { color: var(--dsw-alias-label-primary); }
.ht-footerDot {
  width: 3px; height: 3px; border-radius: 999px;
  background: var(--dsw-alias-border-l3); flex: none;
}
.ht-footer[data-connected='false'] .ht-footerItem svg { color: var(--dsw-alias-state-warn-label); }

/* 面板：层级与留白沿用 DSH Modal 的约定 */
.ht-root {
  position: fixed; inset: 0; z-index: 1000;
  display: flex; align-items: center; justify-content: center;
  padding: max(24px, var(--dsh-frame-overlay-top, 24px)) 24px;
}
.ht-mask {
  position: absolute;
  inset: var(--dsh-frame-chrome-top, 0px) 0 0;
  background: var(--dsw-alias-bg-mask-1);
  backdrop-filter: var(--dsw-mask-blur);
}
.ht-dialog {
  box-sizing: border-box;
  position: relative;
  z-index: 1;
  display: flex; flex-direction: column;
  width: min(440px, 100%);
  max-height: 100%;
  border: none;
  border-radius: var(--dsw-radius-panel);
  background: var(--dsw-alias-bg-layer-2);
  box-shadow: var(--dsw-elevation-prominent);
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  line-height: 18px;
  overflow: hidden;
}
.ht-dialog:focus { outline: none; }
.ht-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 16px 16px 10px; }
.ht-title { display: inline-flex; align-items: center; gap: 7px; color: var(--dsw-alias-label-primary); font-size: 13px; line-height: 20px; font-weight: 500; }
.ht-title svg { width: 14px; height: 14px; color: var(--dsw-alias-label-tertiary); }
.ht-tabs { display: inline-flex; gap: 2px; padding: 2px; border-radius: 999px; background: var(--dsw-alias-interactive-bg-hover); }
.ht-tab {
  appearance: none; border: none; border-radius: 999px;
  padding: 2px 10px;
  font: inherit; font-size: 11px; line-height: 16px;
  color: var(--dsw-alias-label-secondary); background: transparent; cursor: pointer;
}
.ht-tab[data-active='true'] { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
.ht-tab:hover { color: var(--dsw-alias-label-primary); }
.ht-tab:focus-visible, .ht-range:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 1px; }
.ht-rule { border-top: 0.5px solid var(--dsw-alias-border-l2); margin: 0 16px; flex: none; }
.ht-body {
  flex: 1; min-height: 0; overflow-y: auto;
  padding: 12px 16px 8px;
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
}
.ht-banner {
  margin-bottom: 10px; padding: 7px 10px;
  border-radius: var(--dsw-radius-md);
  border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary) 30%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 8%, transparent);
  color: var(--dsw-alias-state-warn-label);
}
.ht-hero { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
.ht-heroCell { display: flex; flex-direction: column; gap: 2px; padding: 10px 12px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-card-fill); }
.ht-heroLabel { display: inline-flex; align-items: center; gap: 4px; color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 16px; }
.ht-heroLabel svg { width: 11px; height: 11px; }
.ht-heroValue { color: var(--dsw-alias-label-primary); font-size: 22px; line-height: 28px; font-weight: 500; font-variant-numeric: tabular-nums; }
.ht-heroSub { color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 15px; font-variant-numeric: tabular-nums; }
.ht-section { margin-top: 14px; }
.ht-sectionTitle { margin-bottom: 6px; color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 16px; letter-spacing: 0.03em; }
.ht-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; }
.ht-cell { display: flex; flex-direction: column; gap: 1px; padding: 7px 9px; border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-card-fill); min-width: 0; }
.ht-cellLabel { color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 15px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ht-cellValue { color: var(--dsw-alias-label-primary); font-size: 13px; line-height: 19px; font-weight: 500; font-variant-numeric: tabular-nums; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ht-empty { padding: 10px 0; color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 16px; }
.ht-list { list-style: none; margin: 0; padding: 0; }
.ht-listRow { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 12px; padding: 7px 0; }
.ht-listRow + .ht-listRow { border-top: 0.5px solid var(--dsw-alias-border-l1); }
.ht-listMain { min-width: 0; }
.ht-listName { display: block; color: var(--dsw-alias-label-primary); font-size: 12px; line-height: 18px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ht-listMeta { display: block; color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 15px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ht-listSide { display: flex; flex-direction: column; align-items: flex-end; gap: 4px; flex: none; }
.ht-listValue { color: var(--dsw-alias-label-primary); font-size: 12px; line-height: 18px; font-weight: 500; font-variant-numeric: tabular-nums; }
.ht-meter { display: block; width: 64px; height: 4px; border-radius: 999px; background: var(--dsw-alias-border-l2); overflow: hidden; }
.ht-meter > span { display: block; height: 100%; border-radius: inherit; background: var(--dsw-alias-chart-messages); }
.ht-dialogFoot { flex: none; padding: 9px 16px 12px; border-top: 0.5px solid var(--dsw-alias-border-l1); color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 16px; }

/* 图表 */
.ht-chart + .ht-chart { margin-top: 16px; }
.ht-zoomRow { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; margin: 0 0 10px; }
.ht-zoomButton { appearance: none; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm); padding: 1px 8px; font: inherit; font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-secondary); background: transparent; cursor: pointer; }
.ht-zoomButton:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.ht-zoomButton:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 1px; }
.ht-zoomSpan { min-width: 44px; text-align: center; color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 16px; font-variant-numeric: tabular-nums; }
.ht-zoomHint { flex: 1; min-width: 0; text-align: right; color: var(--dsw-alias-label-secondary); font-size: 10px; line-height: 14px; }
.ht-chartHead { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; margin-bottom: 8px; }
.ht-chartTitleBlock { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.ht-chartTitle { color: var(--dsw-alias-label-primary); font-size: 12px; line-height: 18px; font-weight: 500; }
.ht-chartHint { color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 16px; font-variant-numeric: tabular-nums; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ht-ranges { display: inline-flex; gap: 1px; padding: 1px; border-radius: 999px; background: var(--dsw-alias-interactive-bg-hover); flex: none; }
.ht-range { appearance: none; border: none; border-radius: 999px; padding: 1px 7px; font: inherit; font-size: 10px; line-height: 15px; color: var(--dsw-alias-label-secondary); background: transparent; cursor: pointer; }
.ht-range[aria-pressed='true'] { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
.ht-range:hover { color: var(--dsw-alias-label-primary); }
.ht-chartFrame { position: relative; }
.ht-chartFrame svg { display: block; width: 100%; height: auto; }
.ht-chartFrame svg:focus { outline: none; }
.ht-chartFrame svg:focus-visible, .ht-bars:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
  border-radius: var(--dsw-radius-sm);
}
.ht-chartAxis { display: flex; justify-content: space-between; margin-top: 3px; color: var(--dsw-alias-label-secondary); font-size: 10px; line-height: 14px; font-variant-numeric: tabular-nums; }
.ht-bars { display: flex; align-items: flex-end; gap: 6px; height: 64px; padding-top: 2px; }
.ht-bars[data-dense='true'] { gap: 2px; }
.ht-barCell { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: flex-end; height: 100%; min-width: 0; cursor: default; }
.ht-barStack { display: flex; flex-direction: column-reverse; width: 100%; max-width: 28px; border-radius: 3px 3px 0 0; overflow: hidden; }
.ht-barSeg { display: block; width: 100%; }
.ht-barCell:hover .ht-barStack { opacity: 0.85; }
.ht-barLabels { display: flex; gap: 6px; margin-top: 3px; }
.ht-barLabels[data-dense='true'] { gap: 2px; }
.ht-barLabels span { flex: 1; text-align: center; min-width: 0; overflow: hidden; color: var(--dsw-alias-label-secondary); font-size: 10px; line-height: 14px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.ht-barLabels[data-dense='true'] span { font-size: 9px; overflow: visible; }
.ht-barLabels[data-dense='true'] span[data-edge='start'] { text-align: left; }
.ht-barLabels[data-dense='true'] span[data-edge='end'] { text-align: right; }
.ht-barLabels span[data-today='true'] { color: var(--dsw-alias-label-primary); font-weight: 500; }
.ht-legend { display: flex; flex-wrap: wrap; gap: 10px; margin: -2px 0 6px; color: var(--dsw-alias-label-secondary); font-size: 10px; line-height: 14px; }
.ht-legendItem { display: inline-flex; align-items: center; gap: 4px; }
.ht-legendDot { width: 6px; height: 6px; border-radius: 2px; flex: none; }
.ht-chartEmpty { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; color: var(--dsw-alias-label-secondary); font-size: 11px; pointer-events: none; }
`
