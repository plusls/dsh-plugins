import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import {
  baseUrlSettingSchema,
  newApiRootOf,
  PAT_CHECK_REQUEST_PATH,
  PAT_REQUEST_PATH,
  type PatCheckResult,
  type PatStatusView,
} from '../shared.ts'
import type { ConfigLocaleKey } from './config-locales.ts'
import type { ConfigForm } from './config-form.ts'
import {
  errorMessageOf,
  parsePatCheckResult,
  parsePatSaveResponse,
  parsePatStatus,
} from './parse.ts'
import { store } from './store.ts'

export interface StoredConfig {
  readonly baseUrl: string
}

export interface ConfigFace {
  readonly form: ConfigForm<StoredConfig>
  readonly t: (key: ConfigLocaleKey, params?: Record<string, unknown>) => string
}

interface ConfigPageProps extends ConfigFace {
  readonly view: 'summary' | 'page'
}

type PatState =
  | { readonly status: 'loading'; readonly baseUrl: string | null }
  | { readonly status: 'ready'; readonly baseUrl: string; readonly pat: PatStatusView }
  | { readonly status: 'error'; readonly baseUrl: string; readonly message: string }

type CheckState =
  | { readonly status: 'idle' }
  | { readonly status: 'checking' }
  | { readonly status: 'done'; readonly baseUrl: string; readonly result: PatCheckResult }
  | { readonly status: 'error'; readonly baseUrl: string; readonly message: string }

const MUTED = 'var(--dsw-alias-label-secondary, rgba(127,127,127,0.9))'
const DANGER = 'var(--dsw-alias-state-error-primary, #b91c1c)'
const WARN = 'var(--dsw-alias-state-warn-label, #b45309)'
const SUCCESS = 'var(--dsw-alias-state-success-primary, #15803d)'
const PAT_STATUS_DEBOUNCE_MS = 250

function stack(): Record<string, string> {
  return { display: 'flex', flexDirection: 'column', gap: '12px' }
}

function field(): Record<string, string> {
  return { display: 'flex', flexDirection: 'column', gap: '4px' }
}

function control(): Record<string, string> {
  return {
    padding: '6px 8px',
    borderRadius: '6px',
    border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35))',
    background: 'var(--dsw-alias-bg-layer-3, transparent)',
    color: 'inherit',
    fontSize: '13px',
  }
}

function muted(): Record<string, string> {
  return { color: MUTED, fontSize: '12px', margin: '0' }
}

/** 把输入归一成站点根地址；未填写或格式不合法时返回 null，表示没有可用的站点。 */
function baseKeyOf(value: string): string | null {
  const parsed = baseUrlSettingSchema.safeParse(value.trim())
  if (!parsed.success || parsed.data === '') return null
  return newApiRootOf(parsed.data)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function permissionLabel(scope: string, t: ConfigFace['t']): string {
  if (scope === 'profile:read') return t('permissionProfileRead')
  if (scope === 'usage:read') return t('permissionUsageRead')
  if (scope === 'channel:read') return t('permissionChannelRead')
  return scope
}

async function responseJson(response: Response): Promise<unknown> {
  try {
    const payload: unknown = await response.json()
    return payload
  } catch {
    return undefined
  }
}

function PermissionResult({
  result,
  t,
}: {
  readonly result: PatCheckResult
} & Pick<ConfigFace, 't'>) {
  return (
    <div role="status" style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
      {result.map((item) => {
        const tone = item.result.ok ? SUCCESS : item.required ? DANGER : WARN
        return (
          <div key={item.scope} style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'baseline',
                gap: '12px',
              }}
            >
              <span style={muted()}>{permissionLabel(item.scope, t)}</span>
              <span style={{ ...muted(), color: tone }}>
                {item.result.ok ? t('permissionPassed') : t('permissionFailed')}
              </span>
            </div>
            {item.result.ok ? null : <p style={{ ...muted(), color: tone }}>{item.result.error}</p>}
          </div>
        )
      })}
    </div>
  )
}

/**
 * 插件页配置区：填写站点地址与访问令牌，保存时由 Host 校验权限并一次写入凭证与配置。
 */
export function ConfigPage({ view, form, t }: ConfigPageProps) {
  const read = useCallback(() => form.getSnapshot(), [form])
  const subscribe = useCallback((listener: () => void) => form.subscribe(listener), [form])
  const snapshot = useSyncExternalStore(subscribe, read)
  const stored = snapshot.value ?? { baseUrl: '' }
  const [baseUrl, setBaseUrl] = useState(stored.baseUrl)
  const [dirty, setDirty] = useState(false)
  const [token, setToken] = useState('')
  const [pat, setPat] = useState<PatState>({ status: 'loading', baseUrl: null })
  const [checkState, setCheckState] = useState<CheckState>({ status: 'idle' })
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<
    { kind: 'saved' } | { kind: 'error'; detail: string } | undefined
  >(undefined)
  const pendingBaseRef = useRef<string | null>(null)
  const checkSeq = useRef(0)

  const baseKey = baseKeyOf(baseUrl)
  const invalidBase = baseUrl.trim() !== '' && baseKey === null
  // 令牌草稿只属于当前站点地址；地址变化或配置回读换站时清空，避免发往其他站点。
  const typedToken = token.trim()

  const resetCheck = (): void => {
    checkSeq.current += 1
    setCheckState({ status: 'idle' })
  }

  // Host 的 revision 变化（例如冲突恢复回读）不能覆盖用户还没保存的站点地址；
  // 保存后等待配置镜像追上保存结果，避免刚设置的新地址被旧快照改回去。
  useEffect(() => {
    if (dirty) return
    if (pendingBaseRef.current !== null && stored.baseUrl !== pendingBaseRef.current) return
    pendingBaseRef.current = null
    setBaseUrl(stored.baseUrl)
    if (typedToken !== '' && baseKeyOf(stored.baseUrl) !== baseKey) {
      setToken('')
      resetCheck()
    }
  }, [snapshot.revision, stored.baseUrl, dirty])

  useEffect(() => {
    if (baseKey === null) return undefined
    let cancelled = false
    setPat({ status: 'loading', baseUrl: baseKey })
    const timer = globalThis.setTimeout(() => {
      void (async () => {
        try {
          const response = await fetch(
            PAT_REQUEST_PATH + '?baseUrl=' + encodeURIComponent(baseKey),
            {
              headers: { accept: 'application/json' },
              cache: 'no-store',
            },
          )
          const payload = await responseJson(response)
          if (!response.ok) {
            throw new Error(errorMessageOf(payload) ?? 'HTTP ' + String(response.status))
          }
          if (!cancelled) {
            setPat({ status: 'ready', baseUrl: baseKey, pat: parsePatStatus(payload) })
          }
        } catch (error) {
          if (!cancelled) setPat({ status: 'error', baseUrl: baseKey, message: messageOf(error) })
        }
      })()
    }, PAT_STATUS_DEBOUNCE_MS)
    return () => {
      cancelled = true
      globalThis.clearTimeout(timer)
    }
  }, [baseKey])

  const runCheck = async (): Promise<void> => {
    if (baseKey === null) return
    const currentPat = pat.status === 'ready' && pat.baseUrl === baseKey ? pat.pat : undefined
    if (typedToken === '' && (currentPat === undefined || !currentPat.configured)) return
    const seq = ++checkSeq.current
    setCheckState({ status: 'checking' })
    try {
      const body: { baseUrl: string; token?: string } = { baseUrl: baseKey }
      if (typedToken !== '') body.token = typedToken
      const response = await fetch(PAT_CHECK_REQUEST_PATH, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify(body),
        cache: 'no-store',
      })
      const payload = await responseJson(response)
      if (!response.ok) {
        throw new Error(errorMessageOf(payload) ?? 'HTTP ' + String(response.status))
      }
      const result = parsePatCheckResult(payload)
      if (seq === checkSeq.current) setCheckState({ status: 'done', baseUrl: baseKey, result })
    } catch (error) {
      if (seq === checkSeq.current) {
        setCheckState({ status: 'error', baseUrl: baseKey, message: messageOf(error) })
      }
    }
  }

  const save = async (): Promise<void> => {
    if (snapshot.status !== 'ready' || !snapshot.writable || baseKey === null) return
    const currentPat = pat.status === 'ready' && pat.baseUrl === baseKey ? pat.pat : undefined
    if (currentPat !== undefined && !currentPat.writable) return
    if (typedToken === '' && (currentPat === undefined || !currentPat.configured)) return
    resetCheck()
    setBusy(true)
    setMessage(undefined)
    try {
      const body: { baseUrl: string; token?: string } = { baseUrl: baseKey }
      if (typedToken !== '') body.token = typedToken
      const response = await fetch(PAT_REQUEST_PATH, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify(body),
        cache: 'no-store',
      })
      const payload = await responseJson(response)
      if (!response.ok) {
        throw new Error(errorMessageOf(payload) ?? 'HTTP ' + String(response.status))
      }
      const saved = parsePatSaveResponse(payload)
      pendingBaseRef.current = saved.baseUrl
      setPat({ status: 'ready', baseUrl: saved.baseUrl, pat: saved.pat })
      setToken('')
      setBaseUrl(saved.baseUrl)
      setDirty(false)
      setMessage({ kind: 'saved' })
      checkSeq.current += 1
      setCheckState({ status: 'done', baseUrl: saved.baseUrl, result: saved.permissions })
      store.reset()
      store.refresh(true)
    } catch (error) {
      setMessage({ kind: 'error', detail: messageOf(error) })
    } finally {
      setBusy(false)
    }
  }

  if (view === 'summary') return <span>{t('summaryTitle')}</span>
  if (snapshot.status === 'unavailable') return <p style={muted()}>{t('unavailable')}</p>
  if (snapshot.status === 'loading') return <p style={muted()}>{t('loadingConfig')}</p>
  const disabled = busy || !snapshot.writable
  const patCurrent = pat.status === 'ready' && pat.baseUrl === baseKey ? pat.pat : undefined
  const patReadOnly = patCurrent !== undefined && !patCurrent.writable
  const patReady = patCurrent !== undefined && patCurrent.configured
  const needPat = typedToken === '' && !patReady
  const saveDisabled = disabled || baseKey === null || patReadOnly || needPat
  const checking = checkState.status === 'checking'
  const checkDisabled = disabled || baseKey === null || checking || (typedToken === '' && !patReady)
  let patText: string
  if (baseKey === null) patText = t('patNotSaved')
  else if (pat.baseUrl !== baseKey || pat.status === 'loading') patText = t('patChecking')
  else if (pat.status === 'error') patText = t('patLoadFailed') + '：' + pat.message
  else if (pat.pat.configured) {
    patText =
      pat.pat.masked === null ? t('patSaved') : t('patSavedMasked', { masked: pat.pat.masked })
  } else patText = t('patNotSaved')

  return (
    <section aria-label={t('title')} style={stack()}>
      <div>
        <h3 style={{ fontSize: '14px', margin: '0 0 6px' }}>{t('title')}</h3>
        <p style={muted()}>{t('intro')}</p>
      </div>
      <label style={field()}>
        <span>{t('baseUrl')}</span>
        <input
          style={control()}
          value={baseUrl}
          disabled={disabled}
          placeholder={t('basePlaceholder')}
          onChange={(event) => {
            const nextValue = event.target.value
            setBaseUrl(nextValue)
            setDirty(true)
            resetCheck()
            setMessage(undefined)
            if (baseKey !== null && typedToken !== '' && baseKeyOf(nextValue) !== baseKey) {
              setToken('')
            }
          }}
        />
        {invalidBase ? <p style={{ ...muted(), color: DANGER }}>{t('invalidBase')}</p> : null}
      </label>
      <label style={field()}>
        <span>{t('pat')}</span>
        <input
          style={control()}
          type="password"
          autoComplete="off"
          value={token}
          disabled={disabled || patReadOnly}
          placeholder={t('patPlaceholder')}
          onChange={(event) => {
            setToken(event.target.value)
            resetCheck()
            setMessage(undefined)
          }}
        />
        <p style={muted()}>{patText}</p>
        {patReadOnly ? <p style={{ ...muted(), color: DANGER }}>{t('patReadOnly')}</p> : null}
      </label>
      <p style={muted()}>{t('patHint')}</p>
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
        <button
          type="button"
          className="nps-configButton"
          disabled={saveDisabled}
          onClick={() => {
            void save()
          }}
        >
          {busy ? t('saving') : t('save')}
        </button>
        <button
          type="button"
          className="nps-configButton nps-configButtonSecondary"
          disabled={checkDisabled}
          onClick={() => {
            void runCheck()
          }}
        >
          {checking ? t('checkingPermissions') : t('checkPermissions')}
        </button>
        {needPat ? <span style={muted()}>{t('needPat')}</span> : null}
        {message?.kind === 'saved' ? <span style={muted()}>{t('saved')}</span> : null}
        {message?.kind === 'error' ? (
          <span style={{ ...muted(), color: DANGER }}>
            {t('failed')}：{message.detail}
          </span>
        ) : null}
      </div>
      {checkState.status === 'done' && checkState.baseUrl === baseKey ? (
        <PermissionResult result={checkState.result} t={t} />
      ) : null}
      {checkState.status === 'error' && checkState.baseUrl === baseKey ? (
        <p style={{ ...muted(), color: DANGER }}>
          {t('checkFailedPermissions')}：{checkState.message}
        </p>
      ) : null}
    </section>
  )
}
