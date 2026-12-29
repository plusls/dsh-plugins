import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import {
  baseUrlSettingSchema,
  newApiRootOf,
  PAT_REQUEST_PATH,
  type PatStatusView,
} from '../shared.ts'
import type { ConfigLocaleKey } from './config-locales.ts'
import type { ConfigForm } from './config-form.ts'
import { errorMessageOf, parsePatSaveResponse, parsePatStatus } from './parse.ts'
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
  | { readonly status: 'loading'; readonly baseUrl: string }
  | { readonly status: 'ready'; readonly baseUrl: string; readonly pat: PatStatusView }
  | { readonly status: 'error'; readonly baseUrl: string; readonly message: string }

const MUTED = 'var(--dsw-alias-label-secondary, rgba(127,127,127,0.9))'
const DANGER = 'var(--dsw-alias-state-error-primary, #b91c1c)'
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

function normalizedBase(value: string): string {
  const trimmed = value.trim()
  if (trimmed === '') return ''
  return newApiRootOf(trimmed) ?? trimmed
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function responseJson(response: Response): Promise<unknown> {
  try {
    const payload: unknown = await response.json()
    return payload
  } catch {
    return undefined
  }
}

/**
 * 插件页配置区：填写站点地址与访问令牌，保存时由 Host 校验令牌并一次写入凭证与配置。
 */
export function ConfigPage({ view, form, t }: ConfigPageProps) {
  const read = useCallback(() => form.getSnapshot(), [form])
  const subscribe = useCallback((listener: () => void) => form.subscribe(listener), [form])
  const snapshot = useSyncExternalStore(subscribe, read)
  const stored = snapshot.value ?? { baseUrl: '' }
  const [baseUrl, setBaseUrl] = useState(stored.baseUrl)
  const [dirty, setDirty] = useState(false)
  const [token, setToken] = useState('')
  const [pat, setPat] = useState<PatState>({ status: 'loading', baseUrl: '' })
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<
    { kind: 'saved' } | { kind: 'error'; detail: string } | undefined
  >(undefined)
  const pendingBaseRef = useRef<string | null>(null)

  const parsedBase = baseUrlSettingSchema.safeParse(baseUrl.trim())
  const trimmedBase = parsedBase.success ? parsedBase.data : ''
  const invalidBase = baseUrl.trim() !== '' && !parsedBase.success
  const baseKey = trimmedBase === '' ? '' : normalizedBase(trimmedBase)

  // Host 的 revision 变化（例如冲突恢复回读）不能覆盖用户还没保存的站点地址；
  // 保存后等待配置镜像追上保存结果，避免刚设置的新地址被旧快照改回去。
  useEffect(() => {
    if (dirty) return
    if (pendingBaseRef.current !== null && stored.baseUrl !== pendingBaseRef.current) return
    pendingBaseRef.current = null
    setBaseUrl(stored.baseUrl)
  }, [snapshot.revision, stored.baseUrl, dirty])

  useEffect(() => {
    if (baseKey === '') return undefined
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

  const save = async (): Promise<void> => {
    if (snapshot.status !== 'ready' || !snapshot.writable) return
    const parsed = baseUrlSettingSchema.safeParse(baseUrl.trim())
    if (!parsed.success || parsed.data === '') return
    const nextBase = normalizedBase(parsed.data)
    const trimmedToken = token.trim()
    const currentPat = pat.status === 'ready' && pat.baseUrl === nextBase ? pat.pat : undefined
    if (currentPat !== undefined && !currentPat.writable) return
    if (trimmedToken === '' && (currentPat === undefined || !currentPat.configured)) return
    setBusy(true)
    setMessage(undefined)
    try {
      const body: { baseUrl: string; token?: string } = { baseUrl: nextBase }
      if (trimmedToken !== '') body.token = trimmedToken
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
  const patReadOnly = pat.baseUrl === baseKey && patCurrent !== undefined && !patCurrent.writable
  const patReady = patCurrent !== undefined && patCurrent.configured
  const needPat = token.trim() === '' && !patReady
  const saveDisabled = disabled || trimmedBase === '' || invalidBase || patReadOnly || needPat
  let patText: string
  if (baseKey === '') patText = t('patNotSaved')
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
            setBaseUrl(event.target.value)
            setDirty(true)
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
        {needPat ? <span style={muted()}>{t('needPat')}</span> : null}
        {message?.kind === 'saved' ? <span style={muted()}>{t('saved')}</span> : null}
        {message?.kind === 'error' ? (
          <span style={{ ...muted(), color: DANGER }}>
            {t('failed')}：{message.detail}
          </span>
        ) : null}
      </div>
    </section>
  )
}
