import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import type { ConfigForm } from './context.ts'
import type { ModelFormLocaleKey } from './locales.ts'
import { effortOptions, modelOptions, routeAvailable, type CatalogGroup } from './model-options.ts'

/** Host 端保存的三项配置。 */
export interface StoredConfig {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort: string
}

/** 当前可路由的模型目录；unsupported 表示该 DSH 版本没有目录端点。 */
export interface CatalogSnapshot {
  readonly status: 'loading' | 'ready' | 'error' | 'unsupported'
  readonly groups: readonly CatalogGroup[]
}

/** 表单通过 inject 拿到的业务面，避免组件直接依赖 Cordis 上下文。 */
export interface ModelFormFace {
  readonly form: ConfigForm<StoredConfig>
  readonly catalog: {
    getSnapshot: () => CatalogSnapshot
    subscribe: (listener: () => void) => () => void
    reload: () => void
  }
  readonly t: (key: keyof ModelFormLocaleKey) => string
}

/** 插件详情页渲染本组件时只使用 page 视图；summary 供卡片一行摘要。 */
export interface ModelFormProps {
  readonly view: 'summary' | 'page'
}

const EMPTY: StoredConfig = { provider: '', model: '', reasoningEffort: '' }
// 只用 design-platform.css 里真实存在的 alias token，fallback 仅作兜底。
const WARN = 'var(--dsw-alias-state-warn-label, #b45309)'
const DANGER = 'var(--dsw-alias-state-error-primary, #b91c1c)'
const MUTED = 'var(--dsw-alias-label-secondary, rgba(127,127,127,0.9))'

function stack(): Record<string, string> {
  return { display: 'flex', flexDirection: 'column', gap: '12px' }
}

function field(): Record<string, string> {
  return { display: 'flex', flexDirection: 'column', gap: '4px' }
}

function select(): Record<string, string> {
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

/**
 * 在插件详情页里选择审查模型：provider、model 与可选的推理强度一次保存。
 * 保存期间所有控件一起禁用，避免等待中的草稿被保存响应按新 revision 覆盖。
 * @param props - 页面视图与注入的业务面。
 */
export function ModelForm(props: ModelFormProps & ModelFormFace) {
  const { form, catalog, t, view } = props
  const subscribeForm = useCallback((listener: () => void) => form.subscribe(listener), [form])
  const readForm = useCallback(() => form.getSnapshot(), [form])
  const subscribeCatalog = useCallback(
    (listener: () => void) => catalog.subscribe(listener),
    [catalog],
  )
  const readCatalog = useCallback(() => catalog.getSnapshot(), [catalog])
  const snapshot = useSyncExternalStore(subscribeForm, readForm)
  const catalogSnapshot = useSyncExternalStore(subscribeCatalog, readCatalog)

  const stored = snapshot.value ?? EMPTY
  const [provider, setProvider] = useState(stored.provider)
  const [model, setModel] = useState(stored.model)
  const [effort, setEffort] = useState(stored.reasoningEffort)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<'saved' | 'failed' | undefined>(undefined)

  // Host 接受一次写入后按新的 revision 回到草稿，避免继续显示已经过期的值。
  useEffect(() => {
    setProvider(stored.provider)
    setModel(stored.model)
    setEffort(stored.reasoningEffort)
  }, [snapshot.revision, stored.provider, stored.model, stored.reasoningEffort])

  if (view === 'summary') return <>{t('title')}</>
  if (snapshot.status === 'unavailable') return <p style={muted()}>{t('unavailable')}</p>
  if (snapshot.status === 'loading') return <p style={muted()}>{t('loading')}</p>

  const groups = catalogSnapshot.groups
  const choices = modelOptions(groups)
  const efforts = effortOptions(groups, provider, model)
  const catalogReady = catalogSnapshot.status === 'ready'
  // 目录还没读到就判断路由是否存在只会误报，只有 ready 时才比较。
  const available = !catalogReady || routeAvailable(groups, provider, model)
  const incomplete = (provider === '') !== (model === '')

  const clear = (): void => {
    setProvider('')
    setModel('')
    setEffort('')
    setMessage(undefined)
  }

  const save = async (): Promise<void> => {
    setBusy(true)
    setMessage(undefined)
    try {
      const accepted = await form.mutate(
        [
          { op: 'set', path: ['provider'], value: provider },
          { op: 'set', path: ['model'], value: model },
          { op: 'set', path: ['reasoningEffort'], value: effort },
        ],
        snapshot.revision,
      )
      setMessage(accepted ? 'saved' : 'failed')
    } catch {
      setMessage('failed')
    } finally {
      setBusy(false)
    }
  }

  return (
    <section aria-label={t('title')} style={stack()}>
      <div>
        <h3 style={{ fontSize: '14px', margin: '0 0 6px' }}>{t('title')}</h3>
        <p style={muted()}>{t('introduction')}</p>
      </div>
      {catalogSnapshot.status === 'loading' ? <p style={muted()}>{t('loading')}</p> : null}
      {catalogSnapshot.status === 'error' ? (
        <p style={muted()}>
          {t('unavailableCatalog')}
          <button
            type="button"
            style={{ marginInlineStart: '8px' }}
            onClick={() => {
              catalog.reload()
            }}
          >
            {t('retry')}
          </button>
        </p>
      ) : null}
      {catalogSnapshot.status === 'unsupported' ? (
        <p style={muted()}>{t('unsupportedCatalog')}</p>
      ) : null}
      <label style={field()}>
        <span>{t('provider')}</span>
        <select
          style={select()}
          value={provider}
          disabled={busy}
          onChange={(event) => {
            setProvider(event.target.value)
            setModel('')
            setEffort('')
          }}
        >
          <option value="">{t('choose')}</option>
          {groups.map((group) => (
            <option key={group.id} value={group.id}>
              {group.name}
            </option>
          ))}
        </select>
      </label>
      <label style={field()}>
        <span>{t('model')}</span>
        <select
          style={select()}
          value={model}
          disabled={busy || provider === ''}
          onChange={(event) => {
            setModel(event.target.value)
            setEffort('')
          }}
        >
          <option value="">{t('choose')}</option>
          {choices
            .filter((choice) => choice.provider === provider)
            .map((choice) => (
              <option key={choice.model} value={choice.model}>
                {choice.label}
              </option>
            ))}
        </select>
      </label>
      {efforts.length === 0 ? null : (
        <label style={field()}>
          <span>{t('effort')}</span>
          <select
            style={select()}
            value={effort}
            disabled={busy}
            onChange={(event) => {
              setEffort(event.target.value)
            }}
          >
            <option value="">{t('effortDefault')}</option>
            {efforts.map((option) => (
              <option key={option.id} value={option.id}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
      )}
      <p style={muted()}>{t('hint')}</p>
      {incomplete ? <p style={{ ...muted(), color: WARN }}>{t('incomplete')}</p> : null}
      {available ? null : <p style={{ ...muted(), color: WARN }}>{t('routeGone')}</p>}
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
        <button
          type="button"
          disabled={busy || incomplete}
          onClick={() => {
            void save()
          }}
          style={{ padding: '6px 12px', borderRadius: '6px', cursor: busy ? 'default' : 'pointer' }}
        >
          {busy ? t('saving') : t('save')}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={clear}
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
