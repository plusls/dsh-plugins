/** Hub Session 的 composer 模型与推理强度选择器；只在该 Session 为 Hub 时替换原生模型槽。 */

import { useState, type ReactNode } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { InputControlOwnerProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { HarnessModel } from '../shared/contract.ts'
import { selectHubModel } from './api.ts'
import {
  ComposerMenu,
  type ComposerMenuSection,
  type ComposerSelectOption,
} from './ComposerSelect.tsx'
import { COMPOSER_STYLES } from './styles.ts'
import { draftOfSession, useHubStateSnapshot } from './hub-data.ts'
import { configureDraftSession } from './draft-session.ts'
import { useDraftCatalog } from './useDraftCatalog.ts'
import { useHubSessionState } from './useHubSession.ts'
import { errorText } from '../shared/error-text.ts'

export type HubModelSelectProps =
  & PropsRuntime<'conversation.input.model'>
  & InputControlOwnerProps
  & PropsLocale<'agentHub'>

interface ModelSelectionRequest {
  readonly model: string
  readonly reasoningEffort?: string
}

/** 切模型时优先使用目标模型的默认推理强度；未声明默认时交给 adapter 决定。 */
function modelSelectionFor(target: HarnessModel | undefined, model: string): ModelSelectionRequest {
  if (target?.defaultReasoningEffort === undefined) return { model }
  return { model, reasoningEffort: target.defaultReasoningEffort }
}

export function HubModelSelect(props: HubModelSelectProps): ReactNode {
  const { sessionId, t, locked } = props
  const hubState = useHubStateSnapshot()
  const draft = draftOfSession(hubState, sessionId)
  const draftAdapter = draft?.runtime.kind === 'adapter' ? draft : undefined
  const { session, error, setError, loading } = useHubSessionState(sessionId, draftAdapter === undefined)
  const draftCatalog = useDraftCatalog(sessionId, draftAdapter)
  const [busy, setBusy] = useState(false)
  const [draftErrorState, setDraftErrorState] = useState<string | undefined>(undefined)

  const change = async (selection: ModelSelectionRequest): Promise<void> => {
    setBusy(true)
    if (draftAdapter !== undefined) setDraftErrorState(undefined)
    try {
      if (draftAdapter !== undefined) await configureDraftSession(sessionId, selection)
      else await selectHubModel(sessionId, selection)
    } catch (caught: unknown) {
      if (draftAdapter !== undefined) setDraftErrorState(errorText(caught))
      else setError(errorText(caught))
    } finally {
      setBusy(false)
    }
  }

  const draftLoading = draftAdapter !== undefined && draftCatalog.loading
  const draftCatalogError = draftAdapter !== undefined ? draftCatalog.error : undefined
  const draftInfo = draftAdapter !== undefined ? draftCatalog.info : undefined
  const displayError = draftAdapter !== undefined ? draftErrorState : error
  if (draftAdapter === undefined && loading && session === undefined) {
    return <span className='ahb-composerMuted'><style>{COMPOSER_STYLES}</style>{t('modelLoading')}</span>
  }
  if (draftLoading) {
    return <span className='ahb-composerMuted'><style>{COMPOSER_STYLES}</style>{t('modelLoading')}</span>
  }
  if (draftAdapter === undefined && session === undefined) {
    return (
      <span className='ahb-composerMuted' title={error === undefined ? undefined : t('modelLoadFailed') + ': ' + error}>
        <style>{COMPOSER_STYLES}</style>{t('modelLoadFailed')}
      </span>
    )
  }
  if (draftAdapter !== undefined && draftCatalogError !== undefined && draftInfo === undefined) {
    return (
      <span className='ahb-composerMuted' title={t('modelLoadFailed') + ': ' + draftCatalogError}>
        <style>{COMPOSER_STYLES}</style>{t('modelLoadFailed')}
      </span>
    )
  }
  const catalog = draftAdapter !== undefined ? draftInfo?.catalog ?? null : session!.catalog
  const models = catalog?.models ?? []
  const currentId = draftAdapter !== undefined
    ? draftAdapter.config?.model ?? ''
    : session!.selection.model
  const current = models.find(model => model.id === currentId)
  const currentLabel = current?.name ?? (currentId.length === 0 ? (t('modelLoading')) : currentId)
  if (catalog === null || models.length === 0) {
    return (
      <span className='ahb-composerMuted' title={t('modelReadOnly')}>
        <style>{COMPOSER_STYLES}</style>{currentLabel}
      </span>
    )
  }
  const efforts = current?.reasoningEfforts ?? []
  const defaultEffort = current?.defaultReasoningEffort
  const selectedEffort = draftAdapter !== undefined ? draftAdapter.config?.reasoningEffort ?? null : session!.selection.reasoningEffort
  const effectiveEffort = selectedEffort ?? defaultEffort
  const effortLabel = efforts.length === 0
    ? undefined
    : effectiveEffort === undefined
      ? t('reasoningDefault')
      : efforts.find(effort => effort.id === effectiveEffort)?.name ?? effectiveEffort
  const disabled = busy || locked
  const modelOptions: readonly ComposerSelectOption<string | null>[] = [
    ...current === undefined ? [{ value: currentId, label: currentId }] : [],
    ...models.map(model => ({
      value: model.id,
      label: model.name ?? model.id,
      ...model.description === undefined ? {} : { title: model.description },
    })),
  ]
  const effortOptions: readonly ComposerSelectOption<string | null>[] = [
    // value 为 null 表示使用模型默认推理强度。
    ...defaultEffort === undefined ? [{ value: null, label: t('reasoningDefault') }] : [],
    ...efforts.map(effort => ({
      value: effort.id,
      label: effort.name ?? effort.id,
      ...effort.description === undefined ? {} : { title: effort.description },
    })),
    ...selectedEffort !== null && !efforts.some(effort => effort.id === selectedEffort)
      ? [{ value: selectedEffort, label: selectedEffort, disabled: true }]
      : [],
  ]
  /** null 表示使用模型默认推理强度。 */
  const effortValue: string | null = effectiveEffort ?? null
  const modelSection: ComposerMenuSection<string | null> = {
    id: 'model',
    label: t('model'),
    value: currentId,
    options: modelOptions,
    onSelect: (next) => {
      if (next === null) return
      void change(modelSelectionFor(models.find(model => model.id === next), next))
    },
  }
  const effortSection: ComposerMenuSection<string | null> | undefined = efforts.length === 0
    ? undefined
    : {
      id: 'effort',
      label: t('reasoningEffort'),
      value: effortValue,
      options: effortOptions,
      onSelect: (next) => {
        void change(next === null
          ? { model: currentId }
          : { model: currentId, reasoningEffort: next })
      },
    }
  const sections: readonly ComposerMenuSection<string | null>[] = effortSection === undefined
    ? [modelSection]
    : [modelSection, effortSection]
  const ariaLabel = effortLabel === undefined
    ? t('model') + ': ' + currentLabel
    : t('model') + ': ' + currentLabel + ', ' + t('reasoningEffort') + ': ' + effortLabel
  return (
    <>
      <ComposerMenu<string | null>
        ariaLabel={ariaLabel}
        title={displayError === undefined ? t('model') : t('modelLoadFailed') + ': ' + displayError}
        disabled={disabled}
        trigger={<>
          <span className='ahb-composerSelectLabel'>{currentLabel}</span>
          {effortLabel === undefined ? null : <span className='ahb-composerEffort'>{effortLabel}</span>}
        </>}
        sections={sections}
      />
      {draftAdapter === undefined || draftErrorState === undefined
        ? null
        : <span className='ahb-composerError' role='alert' title={draftErrorState}>{draftErrorState}</span>}
    </>
  )
}
