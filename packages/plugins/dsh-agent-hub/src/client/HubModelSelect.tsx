/** Hub Session 的 composer 模型与推理强度选择器；只在该 Session 为 Hub 时替换原生模型槽。 */

import { useState, type ReactNode } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { InputControlOwnerProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { HarnessModel } from '../shared/contract.ts'
import { selectHubModel } from './api.ts'
import { ComposerMenu, type ComposerMenuSection, type ComposerSelectOption } from './ComposerSelect.tsx'
import { COMPOSER_STYLES } from './styles.ts'
import { useHubSessionState } from './useHubSession.ts'

export type HubModelSelectProps =
  & PropsRuntime<'conversation.input.model'>
  & InputControlOwnerProps
  & PropsLocale<'agentHub'>

interface ModelSelectionRequest {
  readonly model: string
  readonly reasoningEffort?: string
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 切模型时优先使用目标模型的默认推理强度；未声明默认时交给 adapter 决定。 */
function modelSelectionFor(target: HarnessModel | undefined, model: string): ModelSelectionRequest {
  if (target?.defaultReasoningEffort === undefined) return { model }
  return { model, reasoningEffort: target.defaultReasoningEffort }
}

export function HubModelSelect(props: HubModelSelectProps): ReactNode {
  const { sessionId, t, locked } = props
  const { session, setSession, error, setError, loading } = useHubSessionState(sessionId)
  const [busy, setBusy] = useState(false)

  const change = async (selection: ModelSelectionRequest): Promise<void> => {
    setBusy(true)
    try {
      const next = await selectHubModel(sessionId, selection)
      setSession(next)
    } catch (caught: unknown) {
      setError(errorText(caught))
    } finally {
      setBusy(false)
    }
  }

  if (loading && session === undefined) {
    return <span className='ahb-composerMuted'><style>{COMPOSER_STYLES}</style>{t('modelLoading')}</span>
  }
  if (session === undefined) {
    return (
      <span className='ahb-composerMuted' title={error === undefined ? undefined : t('modelLoadFailed') + ': ' + error}>
        <style>{COMPOSER_STYLES}</style>{t('modelLoadFailed')}
      </span>
    )
  }
  const catalog = session.catalog
  const models = catalog?.models ?? []
  const current = models.find(model => model.id === session.selection.model)
  const currentLabel = current?.name ?? session.selection.model
  if (catalog === undefined || models.length === 0) {
    return (
      <span className='ahb-composerMuted' title={t('modelReadOnly')}>
        <style>{COMPOSER_STYLES}</style>{currentLabel}
      </span>
    )
  }
  const currentId = session.selection.model
  const efforts = current?.reasoningEfforts ?? []
  const defaultEffort = current?.defaultReasoningEffort
  const selectedEffort = session.selection.reasoningEffort
  const effectiveEffort = selectedEffort ?? defaultEffort
  const effortLabel = efforts.length === 0
    ? undefined
    : effectiveEffort === undefined
      ? t('reasoningDefault')
      : efforts.find(effort => effort.id === effectiveEffort)?.name ?? effectiveEffort
  const disabled = busy || locked
  const modelOptions: ComposerSelectOption[] = [
    ...current === undefined ? [{ value: currentId, label: currentId }] : [],
    ...models.map(model => ({
      value: model.id,
      label: model.name ?? model.id,
      ...model.description === undefined ? {} : { title: model.description },
    })),
  ]
  const effortOptions: ComposerSelectOption[] = [
    ...defaultEffort === undefined ? [{ value: '', label: t('reasoningDefault') }] : [],
    ...efforts.map(effort => ({
      value: effort.id,
      label: effort.name ?? effort.id,
      ...effort.description === undefined ? {} : { title: effort.description },
    })),
    ...selectedEffort !== undefined && !efforts.some(effort => effort.id === selectedEffort)
      ? [{ value: selectedEffort, label: selectedEffort, disabled: true }]
      : [],
  ]
  const effortValue = defaultEffort === undefined ? selectedEffort ?? '' : effectiveEffort ?? ''
  const modelSection: ComposerMenuSection = {
    id: 'model',
    label: t('model'),
    value: currentId,
    options: modelOptions,
    onSelect: (next) => {
      void change(modelSelectionFor(models.find(model => model.id === next), next))
    },
  }
  const effortSection: ComposerMenuSection | undefined = efforts.length === 0
    ? undefined
    : {
      id: 'effort',
      label: t('reasoningEffort'),
      value: effortValue,
      options: effortOptions,
      onSelect: (next) => {
        void change(next === ''
          ? { model: currentId }
          : { model: currentId, reasoningEffort: next })
      },
    }
  const sections: ComposerMenuSection[] = effortSection === undefined
    ? [modelSection]
    : [modelSection, effortSection]
  const ariaLabel = effortLabel === undefined
    ? t('model') + ': ' + currentLabel
    : t('model') + ': ' + currentLabel + ', ' + t('reasoningEffort') + ': ' + effortLabel
  return (
    <ComposerMenu
      ariaLabel={ariaLabel}
      title={error === undefined ? t('model') : t('modelLoadFailed') + ': ' + error}
      disabled={disabled}
      trigger={<>
        <span className='ahb-composerSelectLabel'>{currentLabel}</span>
        {effortLabel === undefined ? null : <span className='ahb-composerEffort'>{effortLabel}</span>}
      </>}
      sections={sections}
    />
  )
}
