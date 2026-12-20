/** Agent Hub 管理页：适配器状态、原生会话导入与已归档 Checkout 管理。 */

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import type {
  PropsLocale,
  PropsRuntime,
  TranslateNS,
} from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import { Button, SegmentedTabs, StateDot, Tag } from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  importHubSession,
  listHubSessions,
  refreshHubAdapters,
  setHubCheckoutArchived,
  type HubAdapterView,
  type HubCheckoutView,
  type HubSessionSummary,
} from './api.ts'
import {
  CheckoutPicker,
  checkoutSelectionPayload,
  EMPTY_CHECKOUT_SELECTION,
  type CheckoutSelection,
} from './CheckoutPicker.tsx'
import { checkoutDisplayTitle, useHubData } from './hub-data.ts'
import { PANEL_STYLES, SESSION_MARK_STYLES } from './styles.ts'
import { errorText } from '../shared/error-text.ts'

export type AgentHubPageProps = PropsRuntime<'main'> & PropsLocale<'agentHub'>

/** 左侧栏入口图标。 */
export function AgentHubIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" aria-hidden="true">
      <circle cx="12" cy="12" r="3" stroke="currentColor" strokeWidth="1.6" />
      <circle cx="5" cy="5" r="2" stroke="currentColor" strokeWidth="1.4" />
      <circle cx="19" cy="5" r="2" stroke="currentColor" strokeWidth="1.4" />
      <circle cx="5" cy="19" r="2" stroke="currentColor" strokeWidth="1.4" />
      <circle cx="19" cy="19" r="2" stroke="currentColor" strokeWidth="1.4" />
      <path d="M7 7l3 3m4 0l3-3M7 17l3-3m4 0l3 3" stroke="currentColor" strokeWidth="1.2" />
    </svg>
  )
}

interface NativeSessionImportProps {
  readonly adapter: HubAdapterView
  readonly checkouts: readonly HubCheckoutView[]
  readonly sessionState: SessionListState
  readonly t: TranslateNS<'agentHub'>
}

/** 单个 adapter 的原生会话拉取与导入控件。 */
function NativeSessionImport(props: NativeSessionImportProps): ReactNode {
  const { adapter, checkouts, sessionState, t } = props
  const [open, setOpen] = useState(false)
  const [sessions, setSessions] = useState<readonly HubSessionSummary[] | undefined>(undefined)
  const [selected, setSelected] = useState<number | undefined>(undefined)
  const [selection, setSelection] = useState<CheckoutSelection>(EMPTY_CHECKOUT_SELECTION)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const target = checkoutSelectionPayload(selection, checkouts)

  const blockedReason = !adapter.status.available
    ? t('unavailable') + ': ' + adapter.status.diagnostic
    : !adapter.capabilities.listSessions
      ? t('listSessionsUnsupported')
      : undefined

  const loadSessions = async (): Promise<void> => {
    setBusy(true)
    setError(undefined)
    try {
      const list = await listHubSessions(adapter.id)
      setSessions(list)
      setSelected(undefined)
    } catch (caught: unknown) {
      setError(t('listSessionsFailed') + ': ' + errorText(caught))
    } finally {
      setBusy(false)
    }
  }

  const importSelected = async (): Promise<void> => {
    if (sessions === undefined || selected === undefined || target === undefined) return
    const summary = sessions[selected]
    if (summary === undefined) return
    setBusy(true)
    setError(undefined)
    try {
      await importHubSession({
        adapterId: adapter.id,
        persistence: summary.persistence,
        ...(target === null ? {} : { target }),
        ...(summary.title === undefined ? {} : { title: summary.title }),
      })
      setSessions(undefined)
      setSelected(undefined)
      setSelection(EMPTY_CHECKOUT_SELECTION)
      setOpen(false)
    } catch (caught: unknown) {
      setError(t('importFailed') + ': ' + errorText(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="ahb-pageRow">
      <div className="ahb-pageRowLine">
        <span className="ahb-pageRowMain">
          <span className="ahb-pageRowTitle">
            {adapter.displayName === undefined ? adapter.id : adapter.displayName}
          </span>
          <span className="ahb-pageRowMeta">{t('nativeSessions')}</span>
        </span>
        <span className="ahb-pageRowActions">
          <Button
            variant="outline"
            size="sm"
            disabled={busy || blockedReason !== undefined}
            onClick={() => {
              if (!open && sessions === undefined) void loadSessions()
              setOpen((value) => !value)
            }}
          >
            {blockedReason ?? t('loadNativeSessions')}
          </Button>
        </span>
      </div>
      {!open ? null : (
        <div className="ahb-pageRowBody">
          {error === undefined ? null : (
            <p className="ahb-error" role="alert">
              {error}
            </p>
          )}
          {sessions === undefined ? null : sessions.length === 0 ? (
            <p className="ahb-muted">{t('noNativeSessions')}</p>
          ) : (
            <div className="ahb-importList">
              {sessions.map((summary, index) => (
                <label className="ahb-importItem" key={adapter.id + ':' + String(index)}>
                  <input
                    type="radio"
                    name={'agent-hub-import-' + adapter.id}
                    value={String(index)}
                    checked={selected === index}
                    disabled={busy}
                    onChange={() => {
                      setSelected(index)
                    }}
                  />
                  <span className="ahb-importMeta">
                    <span>{summary.title === undefined ? t('untitled') : summary.title}</span>
                    <span className="ahb-muted ahb-wrap">{summary.cwd}</span>
                  </span>
                </label>
              ))}
              <CheckoutPicker
                checkouts={checkouts}
                sessions={sessionState}
                selection={selection}
                disabled={busy}
                t={t}
                onChange={setSelection}
              />
              <div>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={
                    busy || blockedReason !== undefined || selected === undefined || target === null
                  }
                  onClick={() => {
                    void importSelected()
                  }}
                >
                  {busy ? t('importing') : t('importSession')}
                </Button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

interface CheckoutRowProps {
  readonly checkout: HubCheckoutView
  readonly title: string
  readonly busy: boolean
  readonly t: TranslateNS<'agentHub'>
  readonly onToggleArchive: () => void
}

function CheckoutRow({ checkout, title, busy, t, onToggleArchive }: CheckoutRowProps): ReactNode {
  return (
    <div className="ahb-pageRow">
      <div className="ahb-pageRowLine">
        <span className="ahb-pageRowMain">
          <span className="ahb-pageRowTitle">
            {title}
            {checkout.archived ? <Tag>{t('archived')}</Tag> : null}
          </span>
          <span className="ahb-pageRowMeta ahb-wrap">{checkout.path}</span>
        </span>
        {checkout.archived ? (
          <span className="ahb-pageRowActions">
            <Button variant="outline" size="sm" disabled={busy} onClick={onToggleArchive}>
              {t('unarchive')}
            </Button>
          </span>
        ) : null}
      </div>
      <div className="ahb-pageRowBody">
        <span className="ahb-pageRowTags">
          <Tag>{checkout.kind}</Tag>
        </span>
      </div>
    </div>
  )
}

export function AgentHubPage(props: AgentHubPageProps): ReactNode {
  const { t, useSessions, useWorkspaces, useSessionStatus } = props
  const sessions = useSessions((state) => state)
  const workspaces = useWorkspaces((state) => state)
  const sessionStatuses = useSessionStatus((state) => state)
  const data = useHubData(sessions, workspaces, sessionStatuses)
  const [actionError, setActionError] = useState<string | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [showArchived, setShowArchived] = useState(false)
  const autoRefreshed = useRef(false)

  const refreshAdapters = useCallback(async (): Promise<void> => {
    setRefreshing(true)
    setActionError(undefined)
    try {
      await refreshHubAdapters()
    } catch (caught: unknown) {
      setActionError(t('actionFailed') + ': ' + errorText(caught))
    } finally {
      setRefreshing(false)
    }
  }, [t])

  useEffect(() => {
    if (autoRefreshed.current) return
    autoRefreshed.current = true
    void refreshAdapters()
  }, [refreshAdapters])

  const act = useCallback(
    async (operation: () => Promise<unknown>) => {
      setBusy(true)
      setActionError(undefined)
      try {
        await operation()
      } catch (caught: unknown) {
        setActionError(t('actionFailed') + ': ' + errorText(caught))
      } finally {
        setBusy(false)
      }
    },
    [t],
  )

  if (data.hub === undefined) {
    return (
      <div className="ahb-page">
        <style>{SESSION_MARK_STYLES + PANEL_STYLES}</style>
        <div className="ahb-pageScroll">
          <div className="ahb-pageContent">
            <p className="ahb-muted">
              {data.error === undefined ? t('loading') : t('loadFailed') + ': ' + data.error}
            </p>
          </div>
        </div>
      </div>
    )
  }
  const state = data.hub
  const error = data.error ?? actionError
  const visibleCheckouts = state.checkouts.filter((checkout) => checkout.archived === showArchived)
  return (
    <div className="ahb-page">
      <style>{SESSION_MARK_STYLES + PANEL_STYLES}</style>
      <div className="ahb-pageScroll">
        <div className="ahb-pageContent">
          <div className="ahb-pageHeading">
            <h1>{t('title')}</h1>
          </div>
          {error === undefined ? null : (
            <p className="ahb-error" role="alert">
              {error}
            </p>
          )}
          <section className="ahb-pageSection">
            <div className="ahb-sectionHead">
              <h2 className="ahb-sectionTitle">{t('adapters')}</h2>
              <span className="ahb-pageRowActions">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={refreshing || busy}
                  onClick={() => {
                    void refreshAdapters()
                  }}
                >
                  {refreshing ? t('loading') : t('refresh')}
                </Button>
              </span>
            </div>
            {state.adapters.length === 0 ? (
              <p className="ahb-muted">{t('noAdapters')}</p>
            ) : (
              <div className="ahb-pageRows">
                {state.adapters.map((adapter) => {
                  const warnings = adapter.status.warnings
                  const info = adapter.status.info
                  return (
                    <div className="ahb-pageGroup" key={adapter.id}>
                      <div className="ahb-pageRow">
                        <div className="ahb-pageRowLine">
                          <span className="ahb-pageRowMain">
                            <span className="ahb-pageRowTitle">
                              <StateDot state={adapter.status.available ? 'done' : 'error'} />
                              {adapter.displayName === undefined ? adapter.id : adapter.displayName}
                            </span>
                            <span className="ahb-pageRowMeta ahb-wrap">
                              {adapter.status.available
                                ? t('available')
                                : t('unavailable') + ': ' + adapter.status.diagnostic}
                            </span>
                          </span>
                        </div>
                        {warnings.length === 0 ? null : (
                          <div className="ahb-pageRowBody">
                            {warnings.map((warning, index) => (
                              <span
                                className="ahb-warning"
                                key={adapter.id + ':warning:' + String(index)}
                              >
                                {t('warning')}: {warning}
                              </span>
                            ))}
                          </div>
                        )}
                        {info.length === 0 ? null : (
                          <div className="ahb-pageRowBody ahb-adapterInfoList">
                            {info.map((item, index) => (
                              <div
                                className="ahb-adapterInfo"
                                key={adapter.id + ':info:' + String(index)}
                              >
                                <span className="ahb-adapterInfoLabel">{item.label}</span>
                                <span className="ahb-adapterInfoValue">{item.value}</span>
                                {item.description === null ? null : (
                                  <span className="ahb-adapterInfoDescription">
                                    {item.description}
                                  </span>
                                )}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                      <NativeSessionImport
                        adapter={adapter}
                        checkouts={state.checkouts}
                        sessionState={sessions}
                        t={t}
                      />
                    </div>
                  )
                })}
              </div>
            )}
          </section>
          <section className="ahb-pageSection">
            <div className="ahb-sectionHead">
              <SegmentedTabs
                items={[
                  {
                    value: 'active',
                    label: t('checkouts'),
                    id: 'agent-hub-checkouts-tab',
                    panelId: 'agent-hub-checkouts-panel',
                  },
                  {
                    value: 'archived',
                    label: t('archivedCheckouts'),
                    id: 'agent-hub-archived-checkouts-tab',
                    panelId: 'agent-hub-checkouts-panel',
                  },
                ]}
                value={showArchived ? 'archived' : 'active'}
                onChange={(next) => {
                  setShowArchived(next === 'archived')
                }}
                label={t('checkoutFilter')}
                size="sm"
              />
            </div>
            {visibleCheckouts.length === 0 ? (
              <p
                id="agent-hub-checkouts-panel"
                role="tabpanel"
                aria-labelledby={
                  showArchived ? 'agent-hub-archived-checkouts-tab' : 'agent-hub-checkouts-tab'
                }
                className="ahb-muted"
              >
                {showArchived ? t('noArchivedCheckouts') : t('noCheckouts')}
              </p>
            ) : (
              <div
                id="agent-hub-checkouts-panel"
                role="tabpanel"
                aria-labelledby={
                  showArchived ? 'agent-hub-archived-checkouts-tab' : 'agent-hub-checkouts-tab'
                }
                className="ahb-pageRows"
              >
                {visibleCheckouts.map((checkout) => (
                  <CheckoutRow
                    key={checkout.id}
                    checkout={checkout}
                    title={checkoutDisplayTitle(checkout, sessions)}
                    busy={busy}
                    t={t}
                    onToggleArchive={() => {
                      void act(async () => {
                        await setHubCheckoutArchived(checkout.id, false)
                      })
                    }}
                  />
                ))}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  )
}
