import { useCallback, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { HiddenNotice, HiddenPluginsStore } from './controller.ts'
import type { LocalizedText } from './context.ts'
import { errorText, noticeText, readOnlyText, type HiddenTranslate } from './presentation.ts'
import { canToggle, type HiddenBundle } from './view.ts'

/** 标签页通过 inject 拿到的业务面，组件不直接依赖 Cordis 上下文。 */
export interface HiddenPluginsFace {
  readonly store: HiddenPluginsStore
  readonly ensure: () => void
  readonly retry: () => void
  readonly setEnabled: (name: string, enabled: boolean) => void
  readonly t: HiddenTranslate
  readonly resolveText: (text: LocalizedText) => string
}

/** 没有可用包图标时的默认图案，与包图标同一主题。 */
function EyeMark(): ReactNode {
  return (
    <svg className="dhp-mark" viewBox="0 0 36 36" width="32" height="32" aria-hidden="true">
      <path
        d="M4.5 18s5.2-8.5 13.5-8.5S31.5 18 31.5 18 26.3 26.5 18 26.5 4.5 18 4.5 18Z"
        fill="none"
        stroke="#3B82C4"
        strokeWidth="2.2"
        strokeLinejoin="round"
      />
      <circle cx="18" cy="18" r="4.2" fill="none" stroke="#3B82C4" strokeWidth="2.2" />
      <circle cx="18" cy="18" r="1.9" fill="#2F9E6B" />
      <path d="M7.5 28.5 28.5 7.5" stroke="#2F9E6B" strokeWidth="2.2" strokeLinecap="round" />
    </svg>
  )
}

/** 列表读取失败时的警示图案。 */
function WarningMark(): ReactNode {
  return (
    <svg
      className="dhp-failureIcon"
      viewBox="0 0 24 24"
      width="16"
      height="16"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M12 3 22 20H2L12 3Z"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinejoin="round"
      />
      <path d="M12 9v5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      <circle cx="12" cy="17" r="1" fill="currentColor" />
    </svg>
  )
}

/** 组合包图标；坏图退回默认图案。 */
function BundleArtwork({ src }: { readonly src: string | undefined }): ReactNode {
  const [failed, setFailed] = useState<string | undefined>(undefined)
  if (src === undefined || src === failed) return <EyeMark />
  return (
    <img
      className="dhp-image"
      src={src}
      alt=""
      width={32}
      height={32}
      onError={() => {
        setFailed(src)
      }}
    />
  )
}

/** 最近一次切换结果的提示条。 */
function NoticeLine({
  notice,
  t,
}: {
  readonly notice: HiddenNotice
  readonly t: HiddenPluginsFace['t']
}): ReactNode {
  const role = notice.kind === 'failed' ? 'alert' : 'status'
  return (
    <p className="dhp-banner" data-tone={notice.kind} role={role}>
      {noticeText(notice, t)}
    </p>
  )
}

/** 一个隐藏组合包：图标、说明、包名和开关。 */
function BundleRow({
  bundle,
  busy,
  listReady,
  t,
  resolveText,
  onToggle,
}: {
  readonly bundle: HiddenBundle
  readonly busy: boolean
  readonly listReady: boolean
  readonly t: HiddenPluginsFace['t']
  readonly resolveText: HiddenPluginsFace['resolveText']
  readonly onToggle: (name: string, enabled: boolean) => void
}): ReactNode {
  const title = bundle.meta?.title === undefined ? bundle.name : resolveText(bundle.meta.title)
  const rawDescription = bundle.meta?.description
  const description =
    rawDescription === undefined ? bundle.description : resolveText(rawDescription)
  const reason =
    bundle.readOnlyReason === undefined
      ? !bundle.enabled && bundle.error !== undefined
        ? errorText(bundle.error, t)
        : undefined
      : readOnlyText(bundle.readOnlyReason, t)
  const disabled = !canToggle(bundle, busy, listReady)
  const toggle = useCallback(() => {
    onToggle(bundle.name, !bundle.enabled)
  }, [bundle.enabled, bundle.name, onToggle])
  const [expanded, setExpanded] = useState(false)
  return (
    <li className="dhp-row" data-hidden-plugin={bundle.name}>
      <span className="dhp-icon" aria-hidden="true">
        <BundleArtwork src={bundle.meta?.icon} />
      </span>
      <div className="dhp-main">
        <div className="dhp-titleRow">
          <span className="dhp-title">{title}</span>
          {bundle.version === undefined ? null : (
            <span className="dhp-version">{'v' + bundle.version}</span>
          )}
        </div>
        {description === undefined || description === '' ? null : (
          <>
            <span className="dhp-desc" data-expanded={expanded}>
              {description}
            </span>
            <button
              type="button"
              className="dhp-descToggle"
              aria-expanded={expanded}
              onClick={() => {
                setExpanded((current) => !current)
              }}
            >
              {t(expanded ? 'collapseDescription' : 'expandDescription')}
            </button>
          </>
        )}
        <code className="dhp-name">{bundle.name}</code>
        {reason === undefined ? null : (
          <span className="dhp-reason" role="status">
            {reason}
          </span>
        )}
        {bundle.meta?.error === undefined ? null : (
          <span className="dhp-reason" role="status">
            {t('metadataError', { error: bundle.meta.error })}
          </span>
        )}
      </div>
      <span className="dhp-end">
        <span className="dhp-progress" role="status">
          {busy ? (
            <>
              <span className="dhp-spinner" aria-hidden="true" />
              <span className="dhp-sr">{t('applying', { name: title })}</span>
            </>
          ) : null}
        </span>
        <button
          type="button"
          role="switch"
          aria-checked={bundle.enabled}
          aria-label={t('toggle', { name: title })}
          {...(reason === undefined ? {} : { title: reason })}
          disabled={disabled}
          className="dhp-switch"
          onClick={toggle}
        >
          <span className="dhp-thumb" />
        </button>
      </span>
    </li>
  )
}

/**
 * 插件页的“隐藏插件”标签页：列出默认隐藏和 HIDDEN_BUNDLES 中的可选组合包，并切换 Host 允许操作的层选择。
 * @param props - 清单状态、动作、文案与本地化文本解析器。
 */
export function HiddenTab(props: HiddenPluginsFace): ReactNode {
  const { store, ensure, retry, setEnabled, t, resolveText } = props
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  useEffect(() => {
    ensure()
  }, [ensure])
  const toggle = useCallback(
    (name: string, enabled: boolean) => {
      setEnabled(name, enabled)
    },
    [setEnabled],
  )
  const firstLoad = state.status === 'idle' || state.status === 'loading'
  return (
    <section className="dhp-root" data-hidden-plugins>
      <style>{STYLES}</style>
      <h3 className="dhp-heading">{t('heading')}</h3>
      <p className="dhp-intro">{t('intro')}</p>
      {state.notice === null ? null : <NoticeLine notice={state.notice} t={t} />}
      {firstLoad ? (
        <p className="dhp-status" role="status">
          {t('loading')}
        </p>
      ) : null}
      {state.status === 'error' ? (
        <div className="dhp-failure">
          <WarningMark />
          <div className="dhp-failureHead">
            <p className="dhp-failureText" role="alert">
              {state.loadError === undefined || state.loadError === ''
                ? t('loadFailed')
                : t('loadFailedReason', { reason: state.loadError })}
            </p>
            <button type="button" className="dhp-button" onClick={retry}>
              {t('retry')}
            </button>
          </div>
        </div>
      ) : null}
      {state.status === 'ready' && state.bundles.length === 0 ? (
        <p className="dhp-status">{t('empty')}</p>
      ) : null}
      {state.bundles.length === 0 ? null : (
        <ul className="dhp-list" aria-busy={state.status === 'loading'}>
          {state.bundles.map((bundle) => (
            <BundleRow
              key={bundle.name}
              bundle={bundle}
              busy={state.busy.includes(bundle.name)}
              listReady={state.status === 'ready'}
              t={t}
              resolveText={resolveText}
              onToggle={toggle}
            />
          ))}
        </ul>
      )}
    </section>
  )
}

const STYLES = `
.dhp-root {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
  color: var(--dsw-alias-label-primary);
}
.dhp-heading {
  margin: 0;
  font-size: 14px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-label-secondary);
}
.dhp-intro {
  margin: 0;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-secondary);
}
.dhp-status {
  margin: 0;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-tertiary);
}
.dhp-banner {
  margin: 0;
  padding: 8px 10px;
  border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary) 35%, transparent);
  border-radius: var(--dsw-radius-md);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 8%, transparent);
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
  line-height: 18px;
}
.dhp-banner[data-tone='failed'] {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 30%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 7%, transparent);
  color: var(--dsw-alias-state-error-primary);
}
.dhp-failure {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  box-sizing: border-box;
  padding: 12px 14px;
  border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 18%, transparent);
  border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-interactive-bg-hover-danger);
}
.dhp-failureIcon {
  flex: none;
  margin-block: 6px;
  color: var(--dsw-alias-state-error-primary);
}
.dhp-failureHead {
  display: flex;
  flex: 1;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: 4px 12px;
  min-width: 0;
}
.dhp-failureText {
  flex: 1 1 240px;
  min-width: 0;
  margin: 0;
  padding-block: 4px;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-primary);
}
.dhp-button {
  box-sizing: border-box;
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  height: 28px;
  padding: 0 10px;
  border: 0.5px solid transparent;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  box-shadow: inset 0 0 0 var(--dsh-hairline-width, 0.5px) var(--dsh-button-outline-color, var(--dsw-alias-border-l3));
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 12px;
  line-height: 18px;
  white-space: nowrap;
  cursor: pointer;
}
@media (hover: hover) {
  .dhp-button:hover { background: var(--dsw-alias-interactive-bg-hover); }
}
.dhp-button:focus-visible, .dhp-switch:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
}
.dhp-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.dhp-row {
  display: flex;
  align-items: center;
  gap: 14px;
  margin: 0 -8px;
  padding: 8px;
  border-radius: var(--dsw-radius-xl);
}
.dhp-icon {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 48px;
  height: 48px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-lg);
  color: var(--dsw-alias-label-secondary);
}
.dhp-image, .dhp-mark { display: block; width: 32px; height: 32px; object-fit: contain; }
.dhp-main {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.dhp-titleRow {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.dhp-title {
  font-size: 14px;
  line-height: 20px;
  font-weight: 500;
  overflow-wrap: anywhere;
}
.dhp-version {
  color: var(--dsw-alias-label-tertiary);
  font-size: 11px;
  line-height: 16px;
  font-variant-numeric: tabular-nums;
}
.dhp-desc {
  display: -webkit-box;
  overflow: hidden;
  font-size: 13px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
  overflow-wrap: anywhere;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 1;
}
.dhp-desc[data-expanded='true'] {
  display: block;
  overflow: visible;
  -webkit-line-clamp: unset;
}
.dhp-descToggle {
  align-self: flex-start;
  padding: 0;
  border: 0;
  background: none;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 11px;
  line-height: 16px;
  cursor: pointer;
}
@media (hover: hover) {
  .dhp-descToggle:hover { color: var(--dsw-alias-label-primary); text-decoration: underline; }
}
.dhp-descToggle:focus-visible {
  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
}
.dhp-name {
  color: var(--dsw-alias-label-caption);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11px;
  line-height: 16px;
  overflow-wrap: anywhere;
}
.dhp-reason {
  color: var(--dsw-alias-state-error-primary);
  font-size: 12px;
  line-height: 18px;
  overflow-wrap: anywhere;
}
.dhp-end {
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: 8px;
}
.dhp-progress {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
}
.dhp-spinner {
  box-sizing: border-box;
  width: 12px;
  height: 12px;
  border: 2px solid var(--dsw-alias-border-l3);
  border-top-color: var(--dsw-alias-label-secondary);
  border-radius: 50%;
  animation: dhp-spin 800ms linear infinite;
}
@keyframes dhp-spin { to { transform: rotate(360deg); } }
.dhp-sr {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}
.dhp-switch {
  box-sizing: border-box;
  position: relative;
  flex: 0 0 auto;
  width: 36px;
  height: 20px;
  padding: 2px;
  border: 0;
  border-radius: 999px;
  corner-shape: round;
  background: var(--dsw-alias-border-l3);
  cursor: pointer;
}
.dhp-switch[aria-checked='true'] { background: var(--dsw-alias-brand-primary); }
.dhp-switch:disabled { cursor: default; opacity: 0.5; }
.dhp-thumb {
  display: block;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  corner-shape: round;
  background: var(--dsw-alias-label-primary-foreground);
  transition: transform 120ms ease;
}
.dhp-switch[aria-checked='false'] .dhp-thumb { background: var(--dsw-alias-switch-thumb); }
.dhp-switch[aria-checked='true'] .dhp-thumb { transform: translateX(16px); }
@media (prefers-reduced-motion: reduce) {
  .dhp-spinner { animation: none; }
  .dhp-thumb { transition: none; }
}
`
