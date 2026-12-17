/** Claude Code 设置页：显式管理注册到 Hub 的 adapter 实例。 */

import { useCallback, useState, useSyncExternalStore } from 'react'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { EFFORT_LEVELS, MODE_DEFINITIONS, isEffortLevel, isModeId } from '../catalog.ts'
import { isInstanceId, supportsNativeSessionDiscovery } from '../instance-id.ts'
import type { InstanceConfig } from '../instances.ts'
import { EMPTY_DRAFT, buildInstanceOptions, draftFromInstance, type InstanceDraft } from './draft.ts'
import { SETTINGS_STYLES } from './styles.ts'

export interface ClaudeCodeConfigValue {
  readonly instances: Readonly<Record<string, InstanceConfig>>
}

export interface ClaudeCodeSettingsFace {
  readonly form: ConfigForm<ClaudeCodeConfigValue>
}

export type ClaudeCodeSettingsProps =
  & PropsRuntime<'settings.section'>
  & PropsLocale<'claudeCodeSettings'>
  & InjectFace<ClaudeCodeSettingsFace>

type Editor =
  | { readonly kind: 'none' }
  | { readonly kind: 'create'; readonly id: string; readonly draft: InstanceDraft; readonly revision: number | undefined }
  | { readonly kind: 'edit'; readonly id: string; readonly draft: InstanceDraft; readonly originalDisplayName: string; readonly originalNativeDiscovery: boolean; readonly revision: number | undefined }

type SettingsOps = Parameters<ConfigForm<ClaudeCodeConfigValue>['mutate']>[0]

function summaryValue(value: string | null | undefined, fallback: string): string {
  return value ?? fallback
}

/** 设置页主体：列出实例并提供新增、编辑、删除表单。 */
export function ClaudeCodeSettings(props: ClaudeCodeSettingsProps) {
  const { form, t } = props
  const subscribe = useCallback((listener: () => void) => form.subscribe(listener), [form])
  const getSnapshot = useCallback(() => form.getSnapshot(), [form])
  const snapshot = useSyncExternalStore(subscribe, getSnapshot)
  const [editor, setEditor] = useState<Editor>({ kind: 'none' })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [confirmDelete, setConfirmDelete] = useState<{ readonly id: string; readonly revision: number | undefined } | null>(null)
  const [confirmRestart, setConfirmRestart] = useState(false)

  if (snapshot.status === 'loading') {
    return (
      <div className='cc-settings'>
        <style>{SETTINGS_STYLES}</style>
        <p className='cc-settings-muted'>{t('loading')}</p>
      </div>
    )
  }
  if (snapshot.status === 'unavailable') {
    return (
      <div className='cc-settings'>
        <style>{SETTINGS_STYLES}</style>
        <p className='cc-settings-muted'>{t('unavailable')}</p>
      </div>
    )
  }
  const value = snapshot.value
  if (value === undefined) {
    return (
      <div className='cc-settings'>
        <style>{SETTINGS_STYLES}</style>
        <p className='cc-settings-muted'>{t('loading')}</p>
      </div>
    )
  }
  const instances = value.instances
  const writable = snapshot.writable
  const builtEditor = editor.kind === 'none' ? null : buildInstanceOptions(editor.draft)
  const restartPending = editor.kind === 'edit'
    && builtEditor !== null
    && builtEditor.ok
    && (builtEditor.value.displayName !== editor.originalDisplayName
      || supportsNativeSessionDiscovery(builtEditor.value) !== editor.originalNativeDiscovery)

  const mutate = async (ops: SettingsOps, revision: number | undefined, onAccepted: () => void): Promise<void> => {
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
    const hasDefault = Object.hasOwn(instances, 'claude-code')
    setError(null)
    setConfirmDelete(null)
    setConfirmRestart(false)
    setEditor({
      kind: 'create',
      id: hasDefault ? '' : 'claude-code',
      draft: { ...EMPTY_DRAFT, displayName: hasDefault ? '' : 'Claude Code' },
      revision: snapshot.revision,
    })
  }

  const startEdit = (id: string, options: InstanceConfig): void => {
    setError(null)
    setConfirmDelete(null)
    setConfirmRestart(false)
    setEditor({
      kind: 'edit',
      id,
      draft: draftFromInstance(options),
      originalDisplayName: options.displayName,
      originalNativeDiscovery: supportsNativeSessionDiscovery(options),
      revision: snapshot.revision,
    })
  }

  const patchDraft = (patch: Partial<InstanceDraft>): void => {
    setConfirmRestart(false)
    setEditor(current => current.kind === 'none' ? current : { ...current, draft: { ...current.draft, ...patch } })
  }

  const setId = (id: string): void => {
    setEditor(current => current.kind === 'create' ? { ...current, id } : current)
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
    await mutate([{
      op: 'set',
      path: ['instances', id],
      value: {
        displayName: next.displayName,
        executable: next.executable,
        configDir: next.configDir,
        env: { ...next.env },
        defaultModel: next.defaultModel,
        defaultMode: next.defaultMode,
        defaultReasoningEffort: next.defaultReasoningEffort,
      },
    }], editor.revision, () => {
      setEditor({ kind: 'none' })
      setError(null)
    })
  }

  const removeInstance = async (id: string, revision: number | undefined): Promise<void> => {
    await mutate([{ op: 'unset', path: ['instances', id] }], revision, () => {
      setConfirmDelete(null)
      setEditor(current => current.kind === 'edit' && current.id === id ? { kind: 'none' } : current)
    })
  }

  return (
    <div className='cc-settings'>
      <style>{SETTINGS_STYLES}</style>
      <div className='cc-settings-head'>
        <div>
          <h3 className='cc-settings-title'>{t('title')}</h3>
          <p className='cc-settings-desc'>{t('description')}</p>
        </div>
        {editor.kind === 'none'
          ? (
            <button type='button' className='cc-settings-button cc-settings-buttonPrimary'
              disabled={!writable || busy} onClick={startCreate}>
              {t('addInstance')}
            </button>
          )
          : null}
      </div>
      {writable ? null : <p className='cc-settings-muted'>{t('readOnly')}</p>}
      {error === null ? null : <p className='cc-settings-error' role='alert'>{error}</p>}
      {Object.entries(instances).length === 0
        ? (
          <div className='cc-settings-empty'>
            <div>{t('empty')}</div>
            <div>{t('emptyHint')}</div>
          </div>
        )
        : (
          <div className='cc-settings-rows'>
            {Object.entries(instances).map(([id, options]) => (
              <div className='cc-settings-row' key={id}>
                <div className='cc-settings-rowHead'>
                  <span className='cc-settings-rowTitle'>{options.displayName}</span>
                  <code className='cc-settings-rowId'>{id}</code>
                  <span className='cc-settings-rowActions'>
                    <button type='button' className='cc-settings-button' disabled={!writable || busy}
                      onClick={() => { startEdit(id, options) }}>{t('edit')}</button>
                    <button type='button' className='cc-settings-button cc-settings-buttonDanger' disabled={!writable || busy}
                      onClick={() => { setConfirmDelete({ id, revision: snapshot.revision }) }}>{t('delete')}</button>
                  </span>
                </div>
                <dl className='cc-settings-summary'>
                  <dt>{t('executable')}</dt>
                  <dd>{summaryValue(options.executable, t('autoDiscovery'))}</dd>
                  <dt>{t('configDir')}</dt>
                  <dd>{summaryValue(options.configDir, t('defaultConfigDir'))}</dd>
                  <dt>{t('defaultModel')}</dt>
                  <dd>{summaryValue(options.defaultModel, t('catalogDefaultModel'))}</dd>
                  <dt>{t('defaultMode')}</dt>
                  <dd>{options.defaultMode ?? 'default'}</dd>
                </dl>
                {confirmDelete?.id === id
                  ? (
                    <div className='cc-settings-warning'>
                      <div>{t('deleteWarning')}</div>
                      <div className='cc-settings-actions'>
                        <button type='button' className='cc-settings-button' disabled={busy}
                          onClick={() => { setConfirmDelete(null) }}>{t('cancel')}</button>
                        <button type='button' className='cc-settings-button cc-settings-buttonDanger' disabled={busy}
                          onClick={() => { void removeInstance(confirmDelete.id, confirmDelete.revision) }}>{t('confirmDelete')}</button>
                      </div>
                    </div>
                  )
                  : null}
              </div>
            ))}
          </div>
        )}
      {editor.kind === 'none'
        ? null
        : (
          <form className='cc-settings-editor' onSubmit={(event) => { event.preventDefault(); void saveEditor() }}>
            <div className='cc-settings-editorHead'>
              <h4 className='cc-settings-title'>{editor.kind === 'edit' ? t('editInstanceTitle') : t('addInstanceTitle')}</h4>
              <button type='button' className='cc-settings-button' disabled={busy}
                onClick={() => { setEditor({ kind: 'none' }); setError(null) }}>{t('cancel')}</button>
            </div>
            {editor.kind === 'create'
              ? (
                <label className='cc-settings-field'>
                  <span className='cc-settings-label'>{t('id')}</span>
                  <input className='cc-settings-input' value={editor.id} disabled={!writable || busy}
                    placeholder='claude-code' onChange={(event) => { setId(event.target.value) }} />
                  <span className='cc-settings-hint'>{t('idHint')}</span>
                </label>
              )
              : (
                <div className='cc-settings-field'>
                  <span className='cc-settings-label'>{t('id')}</span>
                  <code className='cc-settings-rowId'>{editor.id}</code>
                  <span className='cc-settings-hint'>{t('idHint')}</span>
                </div>
              )}
            <label className='cc-settings-field'>
              <span className='cc-settings-label'>{t('displayName')}</span>
              <input className='cc-settings-input' value={editor.draft.displayName} disabled={!writable || busy}
                onChange={(event) => { patchDraft({ displayName: event.target.value }) }} />
            </label>
            {restartPending
              ? <div className='cc-settings-warning'>{t('restartWarning')}</div>
              : null}
            <label className='cc-settings-field'>
              <span className='cc-settings-label'>{t('executable')}</span>
              <input className='cc-settings-input' value={editor.draft.executable} disabled={!writable || busy}
                placeholder={t('autoDiscovery')}
                onChange={(event) => { patchDraft({ executable: event.target.value }) }} />
              <span className='cc-settings-hint'>{t('executableHint')}</span>
            </label>
            <label className='cc-settings-field'>
              <span className='cc-settings-label'>{t('configDir')}</span>
              <input className='cc-settings-input' value={editor.draft.configDir} disabled={!writable || busy}
                placeholder={t('defaultConfigDir')}
                onChange={(event) => { patchDraft({ configDir: event.target.value }) }} />
              <span className='cc-settings-hint'>{t('configDirHint')}</span>
            </label>
            <label className='cc-settings-field'>
              <span className='cc-settings-label'>{t('defaultModel')}</span>
              <input className='cc-settings-input' value={editor.draft.defaultModel} disabled={!writable || busy}
                placeholder={t('catalogDefaultModel')}
                onChange={(event) => { patchDraft({ defaultModel: event.target.value }) }} />
              <span className='cc-settings-hint'>{t('defaultModelHint')}</span>
            </label>
            <label className='cc-settings-field'>
              <span className='cc-settings-label'>{t('defaultMode')}</span>
              <select className='cc-settings-select' value={editor.draft.defaultMode} disabled={!writable || busy}
                onChange={(event) => {
                  const next = event.target.value
                  if (isModeId(next)) patchDraft({ defaultMode: next })
                }}>
                {MODE_DEFINITIONS.map(mode => <option key={mode.id} value={mode.id}>{mode.name}</option>)}
              </select>
            </label>
            <label className='cc-settings-field'>
              <span className='cc-settings-label'>{t('defaultReasoningEffort')}</span>
              <select className='cc-settings-select' value={editor.draft.defaultReasoningEffort} disabled={!writable || busy}
                onChange={(event) => {
                  const next = event.target.value
                  if (next === '' || isEffortLevel(next)) patchDraft({ defaultReasoningEffort: next })
                }}>
                <option value=''>{t('followModelDefault')}</option>
                {EFFORT_LEVELS.map(level => <option key={level} value={level}>{level}</option>)}
              </select>
              <span className='cc-settings-hint'>{t('defaultReasoningEffortHint')}</span>
            </label>
            <label className='cc-settings-field'>
              <span className='cc-settings-label'>{t('env')}</span>
              <textarea className='cc-settings-textarea' value={editor.draft.envText} disabled={!writable || busy}
                placeholder='{"ANTHROPIC_BASE_URL":"http://..."}'
                onChange={(event) => { patchDraft({ envText: event.target.value }) }} />
              <span className='cc-settings-hint'>{t('envHint')}</span>
            </label>
            <div className='cc-settings-actions'>
              <button type='submit' className='cc-settings-button cc-settings-buttonPrimary'
                disabled={!writable || busy}>
                {restartPending && confirmRestart
                  ? t('confirmSave')
                  : t('save')}
              </button>
            </div>
          </form>
        )}
    </div>
  )
}
