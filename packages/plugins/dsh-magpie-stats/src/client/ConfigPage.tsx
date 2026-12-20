import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import {
  isBaseUrlSetting,
  isCredentialRefName,
  magpieRootOf,
  PROVIDERS_REQUEST_PATH,
  type ProviderImportCandidate,
} from '../shared.ts'
import type { ConfigLocaleKey } from './config-locales.ts'
import type { ConfigForm } from './config-form.ts'
import { parseProvidersResponse } from './providers.ts'
import { store } from './store.ts'

export interface StoredConfig {
  readonly baseUrl: string
  readonly apiKeyRef: string
}

export interface ConfigFace {
  readonly form: ConfigForm<StoredConfig>
  readonly t: (key: ConfigLocaleKey) => string
}

interface ConfigPageProps extends ConfigFace {
  readonly view: 'summary' | 'page'
}

const EMPTY: StoredConfig = { baseUrl: '', apiKeyRef: '' }
const MUTED = 'var(--dsw-alias-label-secondary, rgba(127,127,127,0.9))'
const DANGER = 'var(--dsw-alias-state-error-primary, #b91c1c)'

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

function candidateLabel(candidate: ProviderImportCandidate): string {
  return candidate.provider + ' · ' + candidate.baseUrl + ' · ' + candidate.keyRef
}

function normalizedBase(value: string): string {
  const trimmed = value.trim()
  if (trimmed === '') return ''
  return magpieRootOf(trimmed) ?? trimmed
}

/**
 * 插件页配置区：手动填写网关地址与凭证引用，或从 DSH 模型 provider 配置导入。
 */
export function ConfigPage({ view, form, t }: ConfigPageProps) {
  const read = useCallback(() => form.getSnapshot(), [form])
  const subscribe = useCallback((listener: () => void) => form.subscribe(listener), [form])
  const snapshot = useSyncExternalStore(subscribe, read)
  const stored = snapshot.value ?? EMPTY
  const [baseUrl, setBaseUrl] = useState(stored.baseUrl)
  const [keyRef, setKeyRef] = useState(stored.apiKeyRef)
  const [dirty, setDirty] = useState({ baseUrl: false, apiKeyRef: false })
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<'saved' | 'failed' | undefined>(undefined)
  const [candidates, setCandidates] = useState<{
    status: 'loading' | 'ready' | 'error'
    items: readonly ProviderImportCandidate[]
    error?: string
  }>({ status: 'loading', items: [] })
  const [selected, setSelected] = useState('')

  // Host 的 revision 变化（例如冲突恢复回读）不能覆盖用户还没保存的草稿。
  useEffect(() => {
    if (!dirty.baseUrl) setBaseUrl(stored.baseUrl)
    if (!dirty.apiKeyRef) setKeyRef(stored.apiKeyRef)
  }, [snapshot.revision, stored.baseUrl, stored.apiKeyRef, dirty.baseUrl, dirty.apiKeyRef])

  const loadCandidates = useCallback(async () => {
    setSelected('')
    setCandidates({ status: 'loading', items: [] })
    try {
      const response = await fetch(PROVIDERS_REQUEST_PATH, {
        headers: { accept: 'application/json' },
        cache: 'no-store',
      })
      const payload: unknown = await response.json()
      if (!response.ok) {
        const detail =
          typeof payload === 'object' &&
          payload !== null &&
          'error' in payload &&
          typeof payload.error === 'string'
            ? payload.error
            : 'HTTP ' + String(response.status)
        throw new Error(detail)
      }
      setCandidates({ status: 'ready', items: parseProvidersResponse(payload) })
    } catch (error) {
      setCandidates({
        status: 'error',
        items: [],
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }, [])

  useEffect(() => {
    void loadCandidates()
  }, [loadCandidates])

  const save = async (nextBaseUrl: string, nextKeyRef: string): Promise<void> => {
    if (snapshot.status !== 'ready' || !snapshot.writable) return
    const trimmedBase = nextBaseUrl.trim()
    const trimmedRef = nextKeyRef.trim()
    if (!isBaseUrlSetting(trimmedBase) || (trimmedRef !== '' && !isCredentialRefName(trimmedRef)))
      return
    setBusy(true)
    setMessage(undefined)
    const nextBase = normalizedBase(trimmedBase)
    try {
      const accepted = await form.mutate(
        [
          { op: 'set', path: ['baseUrl'], value: nextBase },
          { op: 'set', path: ['apiKeyRef'], value: trimmedRef },
        ],
        snapshot.revision,
      )
      if (accepted) {
        setBaseUrl(nextBase)
        setKeyRef(trimmedRef)
        setDirty({ baseUrl: false, apiKeyRef: false })
        setMessage('saved')
        store.refresh(true)
      } else {
        setMessage('failed')
      }
    } catch {
      setMessage('failed')
    } finally {
      setBusy(false)
    }
  }

  const importCandidate = (): void => {
    if (selected === '') return
    const candidate = candidates.items[Number(selected)]
    if (candidate === undefined) return
    setBaseUrl(candidate.baseUrl)
    setKeyRef(candidate.keyRef)
    setDirty({ baseUrl: true, apiKeyRef: true })
    void save(candidate.baseUrl, candidate.keyRef)
  }

  if (view === 'summary') return <span>{t('summaryTitle')}</span>
  if (snapshot.status === 'unavailable') return <p style={muted()}>{t('unavailable')}</p>
  if (snapshot.status === 'loading') return <p style={muted()}>{t('loadingConfig')}</p>
  const disabled = busy || !snapshot.writable
  const trimmedBase = baseUrl.trim()
  const trimmedRef = keyRef.trim()
  const invalidBase = trimmedBase !== '' && !isBaseUrlSetting(trimmedBase)
  const invalidRef = trimmedRef !== '' && !isCredentialRefName(trimmedRef)
  const incomplete = trimmedBase === '' || trimmedRef === ''
  const invalid = invalidBase || invalidRef
  const saveDisabled = disabled || incomplete || invalid

  return (
    <section aria-label={t('title')} style={stack()}>
      <div>
        <h3 style={{ fontSize: '14px', margin: '0 0 6px' }}>{t('title')}</h3>
        <p style={muted()}>{t('intro')}</p>
      </div>
      <div
        style={{
          ...stack(),
          gap: '8px',
          padding: '10px',
          borderRadius: '8px',
          border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.25))',
        }}
      >
        <strong style={{ fontSize: '13px' }}>{t('importTitle')}</strong>
        {candidates.status === 'loading' ? <p style={muted()}>{t('loadingProviders')}</p> : null}
        {candidates.status === 'error' ? (
          <p style={{ ...muted(), color: DANGER }}>
            {t('loadFailed')}：{candidates.error}
            <button
              type="button"
              style={{ marginInlineStart: '8px' }}
              onClick={() => {
                void loadCandidates()
              }}
            >
              {t('retry')}
            </button>
          </p>
        ) : null}
        {candidates.status === 'ready' && candidates.items.length === 0 ? (
          <p style={muted()}>{t('noProviders')}</p>
        ) : null}
        {candidates.status === 'ready' && candidates.items.length > 0 ? (
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
            <select
              style={{ ...control(), minWidth: '220px', flex: '1' }}
              value={selected}
              disabled={disabled}
              onChange={(event) => {
                setSelected(event.target.value)
              }}
            >
              <option value="">{t('chooseProvider')}</option>
              {candidates.items.map((candidate, index) => (
                <option key={String(index)} value={String(index)}>
                  {candidateLabel(candidate)}
                </option>
              ))}
            </select>
            <button
              type="button"
              disabled={disabled || selected === ''}
              onClick={importCandidate}
              style={{
                padding: '6px 12px',
                borderRadius: '6px',
                cursor: disabled || selected === '' ? 'default' : 'pointer',
              }}
            >
              {t('importAndSave')}
            </button>
            <button
              type="button"
              disabled={disabled}
              onClick={() => {
                void loadCandidates()
              }}
              style={{ padding: '6px 12px', borderRadius: '6px' }}
            >
              {t('refreshList')}
            </button>
          </div>
        ) : null}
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
            setDirty((current) => ({ ...current, baseUrl: true }))
          }}
        />
        {invalidBase ? <p style={{ ...muted(), color: DANGER }}>{t('invalidBase')}</p> : null}
      </label>
      <label style={field()}>
        <span>{t('apiKeyRef')}</span>
        <input
          style={control()}
          value={keyRef}
          disabled={disabled}
          placeholder={t('keyPlaceholder')}
          onChange={(event) => {
            setKeyRef(event.target.value)
            setDirty((current) => ({ ...current, apiKeyRef: true }))
          }}
        />
        {invalidRef ? <p style={{ ...muted(), color: DANGER }}>{t('invalidKey')}</p> : null}
      </label>
      <p style={muted()}>{t('hint')}</p>
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
        <button
          type="button"
          disabled={saveDisabled}
          onClick={() => {
            void save(baseUrl, keyRef)
          }}
          style={{
            padding: '6px 12px',
            borderRadius: '6px',
            cursor: saveDisabled ? 'default' : 'pointer',
          }}
        >
          {busy ? t('saving') : t('save')}
        </button>
        <button
          type="button"
          disabled={disabled}
          onClick={() => {
            setBaseUrl('')
            setKeyRef('')
            setDirty({ baseUrl: true, apiKeyRef: true })
            void save('', '')
          }}
          style={{ padding: '6px 12px', borderRadius: '6px' }}
        >
          {t('clear')}
        </button>
        {message === 'saved' ? <span style={muted()}>{t('saved')}</span> : null}
        {message === 'failed' ? (
          <span style={{ ...muted(), color: DANGER }}>{t('failed')}</span>
        ) : null}
      </div>
    </section>
  )
}
