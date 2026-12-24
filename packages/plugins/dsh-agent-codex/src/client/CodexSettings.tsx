/** Codex 设置页：显式管理注册到 Hub 的 adapter 实例。 */

import { useCallback, useRef, useState, useSyncExternalStore } from 'react'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { EFFORT_LEVELS, MODE_DEFINITIONS, isModeId } from '../catalog.ts'
import {
  CATALOG_REQUEST_PATH,
  catalogQueryErrorSchema,
  parseCatalogQueryResult,
  type CodexCatalogQueryModel,
  type CodexCatalogQueryResult,
} from '../catalog-route.ts'
import { isInstanceId } from '../instance-id.ts'
import type { InstanceConfig } from '../instances.ts'
import {
  EMPTY_DRAFT,
  buildInstanceOptions,
  buildInstanceQuery,
  draftFromInstance,
  type InstanceDraft,
} from './draft.ts'
import { SETTINGS_STYLES } from './styles.ts'

export interface CodexConfigValue {
  readonly instances: Readonly<Record<string, InstanceConfig>>
}

export interface CodexSettingsFace {
  readonly form: ConfigForm<CodexConfigValue>
}

export type CodexSettingsProps = PropsRuntime<'settings.section'> &
  PropsLocale<'codexSettings'> &
  InjectFace<CodexSettingsFace>

type Editor =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'create'
      readonly id: string
      readonly draft: InstanceDraft
      readonly revision: number | undefined
    }
  | {
      readonly kind: 'edit'
      readonly id: string
      readonly draft: InstanceDraft
      readonly originalDisplayName: string
      readonly revision: number | undefined
    }

type SettingsOps = Parameters<ConfigForm<CodexConfigValue>['mutate']>[0]

type CatalogState =
  | { readonly kind: 'idle' }
  | {
      readonly kind: 'loading'
      readonly models: readonly CodexCatalogQueryModel[]
      readonly defaultModel: string | null
    }
  | {
      readonly kind: 'ready'
      readonly models: readonly CodexCatalogQueryModel[]
      readonly defaultModel: string | null
    }
  | { readonly kind: 'error'; readonly message: string }

const EMPTY_CATALOG: CatalogState = { kind: 'idle' }

function summaryValue(value: string | null | undefined, fallback: string): string {
  return value ?? fallback
}

function summaryEfforts(options: InstanceConfig, noneLabel: string): string {
  const entries = Object.entries(options.defaultReasoningEfforts)
  return entries.length === 0
    ? noneLabel
    : entries.map(([model, effort]) => model + ': ' + effort).join(', ')
}

function catalogModelsOf(catalog: CatalogState): readonly CodexCatalogQueryModel[] {
  return catalog.kind === 'loading' || catalog.kind === 'ready' ? catalog.models : []
}

function catalogDefaultModelOf(catalog: CatalogState): string | null {
  return catalog.kind === 'loading' || catalog.kind === 'ready' ? catalog.defaultModel : null
}

/** 设置页主体：列出实例并提供新增、编辑、删除表单。 */
export function CodexSettings(props: CodexSettingsProps) {
  const { form, t } = props
  const subscribe = useCallback((listener: () => void) => form.subscribe(listener), [form])
  const getSnapshot = useCallback(() => form.getSnapshot(), [form])
  const snapshot = useSyncExternalStore(subscribe, getSnapshot)
  const [editor, setEditor] = useState<Editor>({ kind: 'none' })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [confirmDelete, setConfirmDelete] = useState<{
    readonly id: string
    readonly revision: number | undefined
  } | null>(null)
  const [confirmRestart, setConfirmRestart] = useState(false)
  const [catalog, setCatalog] = useState<CatalogState>(EMPTY_CATALOG)
  const [overrideModel, setOverrideModel] = useState('')
  const [overrideEffort, setOverrideEffort] = useState('')
  const queryGeneration = useRef(0)

  const loadCatalog = useCallback(
    async (draft: InstanceDraft): Promise<void> => {
      const query = buildInstanceQuery(draft)
      const generation = ++queryGeneration.current
      if (!query.ok) {
        setCatalog({ kind: 'error', message: t(query.error) })
        return
      }
      setCatalog((current) => ({
        kind: 'loading',
        models: catalogModelsOf(current),
        defaultModel: catalogDefaultModelOf(current),
      }))
      try {
        const response = await fetch(CATALOG_REQUEST_PATH, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(query.value),
          cache: 'no-store',
        })
        let payload: unknown
        try {
          payload = await response.json()
        } catch (cause: unknown) {
          throw new Error(t('catalogParseFailed'), { cause })
        }
        if (!response.ok) {
          const errorPayload = catalogQueryErrorSchema.safeParse(payload)
          throw new Error(
            errorPayload.success ? errorPayload.data.error : 'HTTP ' + String(response.status),
          )
        }
        let parsed: CodexCatalogQueryResult
        try {
          parsed = parseCatalogQueryResult(payload)
        } catch (cause: unknown) {
          throw new Error(t('catalogParseFailed'), { cause })
        }
        if (generation !== queryGeneration.current) return
        setCatalog({ kind: 'ready', models: parsed.models, defaultModel: parsed.defaultModel })
      } catch (cause: unknown) {
        if (generation !== queryGeneration.current) return
        setCatalog({
          kind: 'error',
          message: cause instanceof Error ? cause.message : String(cause),
        })
      }
    },
    [t],
  )

  if (snapshot.status === 'loading') {
    return (
      <div className="codex-settings">
        <style>{SETTINGS_STYLES}</style>
        <p className="codex-settings-muted">{t('loading')}</p>
      </div>
    )
  }
  if (snapshot.status === 'unavailable') {
    return (
      <div className="codex-settings">
        <style>{SETTINGS_STYLES}</style>
        <p className="codex-settings-muted">{t('unavailable')}</p>
      </div>
    )
  }
  const value = snapshot.value
  if (value === undefined) {
    return (
      <div className="codex-settings">
        <style>{SETTINGS_STYLES}</style>
        <p className="codex-settings-muted">{t('loading')}</p>
      </div>
    )
  }
  const instances = value.instances
  const writable = snapshot.writable
  const catalogModels = catalogModelsOf(catalog)
  const catalogStatus = catalog.kind
  const catalogForValidation = catalog.kind === 'ready' ? catalog.models : null
  const builtEditor =
    editor.kind === 'none' ? null : buildInstanceOptions(editor.draft, catalogForValidation)
  const restartPending =
    editor.kind === 'edit' &&
    builtEditor !== null &&
    builtEditor.ok &&
    builtEditor.value.displayName !== editor.originalDisplayName

  const mutate = async (
    ops: SettingsOps,
    revision: number | undefined,
    onAccepted: () => void,
  ): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      const accepted = await form.mutate(ops, revision)
      if (!accepted) {
        setError(t('saveFailed'))
        return
      }
      onAccepted()
    } catch (cause: unknown) {
      const detail = cause instanceof Error && cause.message.length > 0 ? ': ' + cause.message : ''
      setError(t('saveFailed') + detail)
    } finally {
      setBusy(false)
    }
  }

  const startCreate = (): void => {
    const hasDefault = Object.hasOwn(instances, 'codex')
    setError(null)
    setConfirmDelete(null)
    setConfirmRestart(false)
    setOverrideModel('')
    setOverrideEffort('')
    const draft: InstanceDraft = { ...EMPTY_DRAFT, displayName: hasDefault ? '' : 'Codex' }
    setEditor({
      kind: 'create',
      id: hasDefault ? '' : 'codex',
      draft,
      revision: snapshot.revision,
    })
    setCatalog(EMPTY_CATALOG)
    void loadCatalog(draft)
  }

  const startEdit = (id: string, options: InstanceConfig): void => {
    setError(null)
    setConfirmDelete(null)
    setConfirmRestart(false)
    setOverrideModel('')
    setOverrideEffort('')
    const draft = draftFromInstance(options)
    setEditor({
      kind: 'edit',
      id,
      draft,
      originalDisplayName: options.displayName,
      revision: snapshot.revision,
    })
    setCatalog(EMPTY_CATALOG)
    void loadCatalog(draft)
  }

  const patchDraft = (patch: Partial<InstanceDraft>): void => {
    setConfirmRestart(false)
    if ('executable' in patch || 'configDir' in patch || 'envText' in patch) {
      queryGeneration.current += 1
      setCatalog(EMPTY_CATALOG)
    }
    setEditor((current) =>
      current.kind === 'none' ? current : { ...current, draft: { ...current.draft, ...patch } },
    )
  }

  const setId = (id: string): void => {
    setEditor((current) => (current.kind === 'create' ? { ...current, id } : current))
  }

  const setDefaultEffort = (effort: string): void => {
    setEditor((current) => {
      if (current.kind === 'none') return current
      const modelId = current.draft.defaultModel.trim()
      const next = { ...current.draft.defaultReasoningEfforts }
      if (modelId.length > 0) {
        if (effort.length === 0) delete next[modelId]
        else next[modelId] = effort
      }
      return { ...current, draft: { ...current.draft, defaultReasoningEfforts: next } }
    })
  }

  const setOverride = (modelId: string, effort: string): void => {
    setEditor((current) => {
      if (current.kind === 'none') return current
      const next = { ...current.draft.defaultReasoningEfforts }
      if (effort.length === 0) delete next[modelId]
      else next[modelId] = effort
      return { ...current, draft: { ...current.draft, defaultReasoningEfforts: next } }
    })
  }

  const addOverride = (): void => {
    if (overrideModel.length === 0 || overrideEffort.length === 0) return
    setOverride(overrideModel, overrideEffort)
    setOverrideModel('')
    setOverrideEffort('')
  }

  const saveEditor = async (): Promise<void> => {
    if (editor.kind === 'none') return
    const id = editor.kind === 'create' ? editor.id.trim() : editor.id
    if (editor.kind === 'create') {
      if (!isInstanceId(id)) {
        setError(t('idInvalid'))
        return
      }
      if (Object.hasOwn(instances, id)) {
        setError(t('idDuplicate'))
        return
      }
    }
    if (builtEditor === null) return
    if (!builtEditor.ok) {
      setError(t(builtEditor.error))
      return
    }
    const next = builtEditor.value
    if (restartPending && !confirmRestart) {
      setConfirmRestart(true)
      return
    }
    await mutate(
      [
        {
          op: 'set',
          path: ['instances', id],
          value: {
            displayName: next.displayName,
            executable: next.executable,
            configDir: next.configDir,
            env: { ...next.env },
            defaultModel: next.defaultModel,
            defaultMode: next.defaultMode,
            defaultReasoningEfforts: { ...next.defaultReasoningEfforts },
            disableNativeSubagents: next.disableNativeSubagents,
          },
        },
      ],
      editor.revision,
      () => {
        setEditor({ kind: 'none' })
        setError(null)
      },
    )
  }

  const removeInstance = async (id: string, revision: number | undefined): Promise<void> => {
    await mutate([{ op: 'unset', path: ['instances', id] }], revision, () => {
      setConfirmDelete(null)
      setEditor((current) =>
        current.kind === 'edit' && current.id === id ? { kind: 'none' } : current,
      )
    })
  }

  const defaultModelValue = editor.kind === 'none' ? '' : editor.draft.defaultModel.trim()
  const knownDefault = catalogModels.find((model) => model.id === defaultModelValue)
  const defaultEfforts: readonly string[] =
    knownDefault === undefined ? EFFORT_LEVELS : knownDefault.reasoningEfforts
  const defaultEffortValue =
    editor.kind === 'none' ? '' : (editor.draft.defaultReasoningEfforts[defaultModelValue] ?? '')
  const overrideEntries =
    editor.kind === 'none'
      ? []
      : Object.entries(editor.draft.defaultReasoningEfforts).filter(
          ([modelId]) => modelId !== defaultModelValue,
        )
  const candidateModels =
    editor.kind === 'none'
      ? []
      : catalogModels.filter(
          (model) =>
            model.id !== defaultModelValue &&
            model.reasoningEfforts.length > 0 &&
            editor.draft.defaultReasoningEfforts[model.id] === undefined,
        )
  const selectedOverrideModel = catalogModels.find((model) => model.id === overrideModel)
  const overrideEffortOptions: readonly string[] =
    selectedOverrideModel?.reasoningEfforts ?? EFFORT_LEVELS

  return (
    <div className="codex-settings">
      <style>{SETTINGS_STYLES}</style>
      <div className="codex-settings-head">
        <div>
          <h3 className="codex-settings-title">{t('title')}</h3>
          <p className="codex-settings-desc">{t('description')}</p>
        </div>
        {editor.kind === 'none' ? (
          <button
            type="button"
            className="codex-settings-button codex-settings-buttonPrimary"
            disabled={!writable || busy}
            onClick={startCreate}
          >
            {t('addInstance')}
          </button>
        ) : null}
      </div>
      {writable ? null : <p className="codex-settings-muted">{t('readOnly')}</p>}
      {error === null ? null : (
        <p className="codex-settings-error" role="alert">
          {error}
        </p>
      )}
      {Object.entries(instances).length === 0 ? (
        <div className="codex-settings-empty">
          <div>{t('empty')}</div>
          <div>{t('emptyHint')}</div>
        </div>
      ) : (
        <div className="codex-settings-rows">
          {Object.entries(instances).map(([id, options]) => (
            <div className="codex-settings-row" key={id}>
              <div className="codex-settings-rowHead">
                <span className="codex-settings-rowTitle">{options.displayName}</span>
                <code className="codex-settings-rowId">{id}</code>
                <span className="codex-settings-rowActions">
                  <button
                    type="button"
                    className="codex-settings-button"
                    disabled={!writable || busy}
                    onClick={() => {
                      startEdit(id, options)
                    }}
                  >
                    {t('edit')}
                  </button>
                  <button
                    type="button"
                    className="codex-settings-button codex-settings-buttonDanger"
                    disabled={!writable || busy}
                    onClick={() => {
                      setConfirmDelete({ id, revision: snapshot.revision })
                    }}
                  >
                    {t('delete')}
                  </button>
                </span>
              </div>
              <dl className="codex-settings-summary">
                <dt>{t('executable')}</dt>
                <dd>{summaryValue(options.executable, t('autoDiscovery'))}</dd>
                <dt>{t('configDir')}</dt>
                <dd>{summaryValue(options.configDir, t('defaultConfigDir'))}</dd>
                <dt>{t('defaultModel')}</dt>
                <dd>
                  {options.defaultModel == null ? t('defaultModelNotSet') : options.defaultModel}
                </dd>
                <dt>{t('defaultMode')}</dt>
                <dd>{options.defaultMode}</dd>
                <dt>{t('nativeSubagents')}</dt>
                <dd>
                  {options.disableNativeSubagents
                    ? t('nativeSubagentsDisabled')
                    : t('nativeSubagentsCodexDefault')}
                </dd>
                <dt>{t('effortOverrides')}</dt>
                <dd>{summaryEfforts(options, t('none'))}</dd>
              </dl>
              {confirmDelete?.id === id ? (
                <div className="codex-settings-warning">
                  <div>{t('deleteWarning')}</div>
                  <div className="codex-settings-actions">
                    <button
                      type="button"
                      className="codex-settings-button"
                      disabled={busy}
                      onClick={() => {
                        setConfirmDelete(null)
                      }}
                    >
                      {t('cancel')}
                    </button>
                    <button
                      type="button"
                      className="codex-settings-button codex-settings-buttonDanger"
                      disabled={busy}
                      onClick={() => {
                        void removeInstance(confirmDelete.id, confirmDelete.revision)
                      }}
                    >
                      {t('confirmDelete')}
                    </button>
                  </div>
                </div>
              ) : null}
            </div>
          ))}
        </div>
      )}
      {editor.kind === 'none' ? null : (
        <form
          className="codex-settings-editor"
          onSubmit={(event) => {
            event.preventDefault()
            void saveEditor()
          }}
        >
          <div className="codex-settings-editorHead">
            <h4 className="codex-settings-title">
              {editor.kind === 'edit' ? t('editInstanceTitle') : t('addInstanceTitle')}
            </h4>
            <button
              type="button"
              className="codex-settings-button"
              disabled={busy}
              onClick={() => {
                setEditor({ kind: 'none' })
                setError(null)
              }}
            >
              {t('cancel')}
            </button>
          </div>
          {editor.kind === 'create' ? (
            <label className="codex-settings-field">
              <span className="codex-settings-label">{t('id')}</span>
              <input
                className="codex-settings-input"
                value={editor.id}
                disabled={!writable || busy}
                placeholder="codex"
                onChange={(event) => {
                  setId(event.target.value)
                }}
              />
              <span className="codex-settings-hint">{t('idHint')}</span>
            </label>
          ) : (
            <div className="codex-settings-field">
              <span className="codex-settings-label">{t('id')}</span>
              <code className="codex-settings-rowId">{editor.id}</code>
              <span className="codex-settings-hint">{t('idHint')}</span>
            </div>
          )}
          <label className="codex-settings-field">
            <span className="codex-settings-label">{t('displayName')}</span>
            <input
              className="codex-settings-input"
              value={editor.draft.displayName}
              disabled={!writable || busy}
              onChange={(event) => {
                patchDraft({ displayName: event.target.value })
              }}
            />
          </label>
          {restartPending ? (
            <div className="codex-settings-warning">{t('restartWarning')}</div>
          ) : null}
          <label className="codex-settings-field">
            <span className="codex-settings-label">{t('executable')}</span>
            <input
              className="codex-settings-input"
              value={editor.draft.executable}
              disabled={!writable || busy}
              placeholder={t('autoDiscovery')}
              onChange={(event) => {
                patchDraft({ executable: event.target.value })
              }}
            />
            <span className="codex-settings-hint">{t('executableHint')}</span>
          </label>
          <label className="codex-settings-field">
            <span className="codex-settings-label">{t('configDir')}</span>
            <input
              className="codex-settings-input"
              value={editor.draft.configDir}
              disabled={!writable || busy}
              placeholder={t('defaultConfigDir')}
              onChange={(event) => {
                patchDraft({ configDir: event.target.value })
              }}
            />
            <span className="codex-settings-hint">{t('configDirHint')}</span>
          </label>
          <div className="codex-settings-field">
            <span className="codex-settings-label">{t('defaultModel')}</span>
            <div className="codex-settings-inline">
              <input
                className="codex-settings-input"
                list="codex-settings-model-options"
                value={editor.draft.defaultModel}
                disabled={!writable || busy}
                placeholder={t('selectModel')}
                onChange={(event) => {
                  patchDraft({ defaultModel: event.target.value })
                }}
              />
              <datalist id="codex-settings-model-options">
                {catalogModels.map((model) => (
                  <option key={model.id} value={model.id} />
                ))}
              </datalist>
              <button
                type="button"
                className="codex-settings-button"
                disabled={!writable || busy || catalogStatus === 'loading'}
                onClick={() => {
                  void loadCatalog(editor.draft)
                }}
              >
                {catalogStatus === 'loading' ? t('queryingModels') : t('queryModels')}
              </button>
            </div>
            <span className="codex-settings-hint">{t('defaultModelHint')}</span>
            {catalogStatus === 'ready' ? (
              <span className="codex-settings-muted">{t('catalogReady')}</span>
            ) : null}
            {catalog.kind === 'error' ? (
              <span className="codex-settings-error">
                {t('catalogFailed')}
                {catalog.message}
              </span>
            ) : null}
          </div>
          {defaultModelValue.length > 0 && defaultEfforts.length > 0 ? (
            <label className="codex-settings-field">
              <span className="codex-settings-label">{t('defaultReasoningEffort')}</span>
              <select
                className="codex-settings-select"
                value={defaultEffortValue}
                disabled={!writable || busy}
                onChange={(event) => {
                  setDefaultEffort(event.target.value)
                }}
              >
                <option value="">{t('selectEffort')}</option>
                {defaultEfforts.map((level) => (
                  <option key={level} value={level}>
                    {level}
                  </option>
                ))}
              </select>
              <span className="codex-settings-hint">
                {knownDefault === undefined
                  ? t('customModelEffortHint')
                  : t('defaultReasoningEffortHint')}
              </span>
            </label>
          ) : null}
          <div className="codex-settings-field">
            <span className="codex-settings-label">{t('effortOverrides')}</span>
            <span className="codex-settings-hint">{t('effortOverridesHint')}</span>
            {overrideEntries.map(([modelId, effort]) => {
              const known = catalogModels.find((model) => model.id === modelId)
              const efforts: readonly string[] =
                known === undefined ? EFFORT_LEVELS : known.reasoningEfforts
              const options = efforts.includes(effort) ? efforts : [...efforts, effort]
              return (
                <div className="codex-settings-override" key={modelId}>
                  <span className="codex-settings-overrideLabel">{modelId}</span>
                  <select
                    className="codex-settings-select"
                    value={effort}
                    disabled={!writable || busy}
                    onChange={(event) => {
                      setOverride(modelId, event.target.value)
                    }}
                  >
                    {options.map((level) => (
                      <option key={level} value={level}>
                        {level}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="codex-settings-button codex-settings-buttonDanger"
                    disabled={!writable || busy}
                    onClick={() => {
                      setOverride(modelId, '')
                    }}
                  >
                    {t('removeOverride')}
                  </button>
                </div>
              )
            })}
            {candidateModels.length > 0 ? (
              <div className="codex-settings-inline">
                <select
                  className="codex-settings-select"
                  value={overrideModel}
                  disabled={!writable || busy}
                  onChange={(event) => {
                    const next = event.target.value
                    setOverrideModel(next)
                    const model = catalogModels.find((candidate) => candidate.id === next)
                    setOverrideEffort(model?.reasoningEfforts[0] ?? '')
                  }}
                >
                  <option value="">{t('selectModel')}</option>
                  {candidateModels.map((model) => (
                    <option key={model.id} value={model.id}>
                      {model.name}
                    </option>
                  ))}
                </select>
                <select
                  className="codex-settings-select"
                  value={overrideEffort}
                  disabled={!writable || busy || overrideModel.length === 0}
                  onChange={(event) => {
                    setOverrideEffort(event.target.value)
                  }}
                >
                  <option value="">{t('selectEffort')}</option>
                  {overrideEffortOptions.map((level) => (
                    <option key={level} value={level}>
                      {level}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="codex-settings-button"
                  disabled={
                    !writable || busy || overrideModel.length === 0 || overrideEffort.length === 0
                  }
                  onClick={addOverride}
                >
                  {t('addOverride')}
                </button>
              </div>
            ) : null}
          </div>
          <label className="codex-settings-field">
            <span className="codex-settings-label">{t('defaultMode')}</span>
            <select
              className="codex-settings-select"
              value={editor.draft.defaultMode}
              disabled={!writable || busy}
              onChange={(event) => {
                const next = event.target.value
                if (isModeId(next)) patchDraft({ defaultMode: next })
              }}
            >
              {MODE_DEFINITIONS.map((mode) => (
                <option key={mode.id} value={mode.id}>
                  {mode.name}
                </option>
              ))}
            </select>
          </label>
          <div className="codex-settings-field">
            <label className="codex-settings-checkbox">
              <input
                type="checkbox"
                checked={editor.draft.disableNativeSubagents}
                disabled={!writable || busy}
                onChange={(event) => {
                  patchDraft({ disableNativeSubagents: event.target.checked })
                }}
              />
              <span className="codex-settings-label">{t('disableNativeSubagents')}</span>
            </label>
            <span className="codex-settings-hint">{t('disableNativeSubagentsHint')}</span>
          </div>
          <label className="codex-settings-field">
            <span className="codex-settings-label">{t('env')}</span>
            <textarea
              className="codex-settings-textarea"
              value={editor.draft.envText}
              disabled={!writable || busy}
              placeholder='{"CODEX_HOME":"/path/to/.codex"}'
              onChange={(event) => {
                patchDraft({ envText: event.target.value })
              }}
            />
            <span className="codex-settings-hint">{t('envHint')}</span>
          </label>
          <div className="codex-settings-actions">
            <button
              type="submit"
              className="codex-settings-button codex-settings-buttonPrimary"
              disabled={!writable || busy}
            >
              {restartPending && confirmRestart ? t('confirmSave') : t('save')}
            </button>
          </div>
        </form>
      )}
    </div>
  )
}
