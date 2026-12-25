/** 图表卡片、菜单和全屏查看层的样式，沿用 DSH 设计变量。 */

export const STYLES = `
.dmp-figure {
  position: relative;
  margin: 8px 0;
  padding: 4px 0;
}
.dmp-diagram {
  display: flex;
  justify-content: center;
}
.dmp-diagram svg {
  display: block;
  max-width: 100%;
  height: auto;
}
.dmp-toolbar {
  position: absolute;
  top: 0;
  right: 0;
  z-index: 2;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border-radius: 999px;
  background: var(--dsw-menu-surface-fill, var(--dsw-alias-bg-layer-2, rgba(127, 127, 127, 0.08)));
  backdrop-filter: var(--dsw-menu-backdrop-filter, none);
  box-shadow: var(--dsw-elevation-prominent, 0 2px 8px rgba(0, 0, 0, 0.12));
  opacity: 0;
  transition: opacity 0.12s ease;
}
.dmp-figure:hover .dmp-toolbar,
.dmp-figure:focus-within .dmp-toolbar {
  opacity: 1;
}
@media (hover: none), (pointer: coarse) {
  .dmp-toolbar { opacity: 1; }
}
.dmp-toolButton {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: none;
  border-radius: 999px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
}
.dmp-toolButton:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dmp-toolButton:focus-visible,
.dmp-menuItem:focus-visible,
.dmp-linkButton:focus-visible,
.dmp-viewerButton:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
}
.dmp-menuAnchor { position: relative; display: inline-flex; }
.dmp-menu {
  position: absolute;
  top: calc(100% + 4px);
  right: 0;
  z-index: 20;
  display: flex;
  flex-direction: column;
  min-width: 168px;
  padding: 4px;
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.2));
  border-radius: var(--dsw-radius-lg, 12px);
  background: var(--dsw-menu-surface-fill, var(--dsw-alias-bg-layer-2, #ffffff));
  backdrop-filter: var(--dsw-menu-backdrop-filter, none);
  box-shadow: var(--dsw-elevation-prominent, 0 8px 24px rgba(0, 0, 0, 0.16));
}
.dmp-menuItem {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  height: 34px;
  padding: 0 10px;
  border: none;
  border-radius: var(--dsw-radius-md, 8px);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 13px;
  line-height: 20px;
  text-align: left;
  white-space: nowrap;
  cursor: pointer;
}
.dmp-menuItem:hover {
  background: var(--dsw-alias-interactive-bg-hover);
}
.dmp-menuItem svg { flex: none; color: var(--dsw-alias-label-secondary); }
.dmp-status {
  position: absolute;
  top: 36px;
  right: 4px;
  z-index: 3;
  padding: 4px 8px;
  border-radius: 8px;
  background: var(--dsw-menu-surface-fill, var(--dsw-alias-bg-layer-2, #ffffff));
  box-shadow: var(--dsw-elevation-prominent, 0 4px 12px rgba(0, 0, 0, 0.14));
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  line-height: 18px;
}
.dmp-status[data-tone='error'] { color: var(--dsw-alias-state-error-primary); }
.dmp-source { margin: 8px 0; }
.dmp-sourceBar {
  display: flex;
  justify-content: flex-end;
  margin-bottom: 4px;
}
.dmp-linkButton {
  border: none;
  border-radius: 6px;
  padding: 2px 8px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 12px;
  line-height: 18px;
  cursor: pointer;
}
.dmp-linkButton:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dmp-viewer {
  position: fixed;
  inset: 0;
  z-index: 1100;
  overflow: hidden;
}
.dmp-viewerStage {
  position: absolute;
  inset: 0;
  overflow: hidden;
  touch-action: none;
  cursor: grab;
  user-select: none;
  -webkit-user-select: none;
}
.dmp-viewerStage[data-panning='true'] { cursor: grabbing; }
.dmp-viewerStage svg text {
  cursor: text;
  user-select: text;
  -webkit-user-select: text;
  pointer-events: auto;
}
.dmp-viewerStage[data-panning='true'] svg text { cursor: grabbing; }
.dmp-viewerCanvas {
  position: absolute;
  left: 0;
  top: 0;
  transform-origin: 0 0;
}
.dmp-viewerCanvas svg {
  display: block;
  width: 100%;
  height: 100%;
  max-width: none !important;
}
.dmp-viewerBar {
  position: absolute;
  top: 12px;
  right: 12px;
  z-index: 2;
  display: flex;
  align-items: center;
  gap: 6px;
}
.dmp-viewerButton {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 32px;
  height: 32px;
  padding: 0 10px;
  border: none;
  border-radius: 999px;
  font: inherit;
  font-size: 12px;
  line-height: 18px;
  cursor: pointer;
}
.dmp-viewer[data-theme='light'] .dmp-viewerButton {
  background: rgba(0, 0, 0, 0.06);
  color: #0d0d0d;
}
.dmp-viewer[data-theme='light'] .dmp-viewerButton:hover { background: rgba(0, 0, 0, 0.12); }
.dmp-viewer[data-theme='dark'] .dmp-viewerButton {
  background: rgba(255, 255, 255, 0.1);
  color: #ededed;
}
.dmp-viewer[data-theme='dark'] .dmp-viewerButton:hover { background: rgba(255, 255, 255, 0.18); }
`
