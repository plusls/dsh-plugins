/** Hub Session 的 composer 模型与推理强度选择器；只在该 Session 为 Hub 时替换原生模型槽。 */

import { useState, type ReactNode } from 'react'
import {
  IconCheckOutlineRegular,
  IconChevronDownOutlineRegular,
  Menu,
  type MenuEntry,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { InputControlOwnerProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { HarnessModel } from '../shared/contract.ts'
import { selectHubModel } from './api.ts'
import { COMPOSER_STYLES } from './styles.ts'
import { draftOfSession, useHubStateSnapshot } from './hub-data.ts'
import { configureDraftSession } from './draft-session.ts'
import { useDraftCatalog } from './useDraftCatalog.ts'
import { useHubSessionState } from './useHubSession.ts'
import { errorText } from '../shared/error-text.ts'

export type HubModelSelectProps = PropsRuntime<'conversation.input.model'> &
  InputControlOwnerProps &
  PropsLocale<'agentHub'>

interface ModelSelectionRequest {
  readonly model: string
  readonly reasoningEffort?: string
}

/** 切模型时使用目标模型的默认推理强度；模型没有推理档位时不传。 */
function modelSelectionFor(target: HarnessModel, model: string): ModelSelectionRequest {
  return target.defaultReasoningEffort === null
    ? { model }
    : { model, reasoningEffort: target.defaultReasoningEffort }
}

function menuRowLabel(title: string, value: string): ReactNode {
  return (
    <span className="ahb-menuRow">
      <span>{title}</span>
      <span className="ahb-menuRowValue">{value}</span>
    </span>
  )
}

function menuOptionLabel(
  label: string,
  description: string | undefined,
  selected: boolean,
): ReactNode {
  return (
    <span className="ahb-menuOption" title={description}>
      <span className="ahb-menuOptionLabel">{label}</span>
      {selected ? <IconCheckOutlineRegular size={14} className="ahb-menuOptionCheck" /> : null}
    </span>
  )
}

export function HubModelSelect(props: HubModelSelectProps): ReactNode {
  const { sessionId, t, locked } = props
  const hubState = useHubStateSnapshot()
  const draft = draftOfSession(hubState, sessionId)
  const draftAdapter = draft?.runtime.kind === 'adapter' ? draft : undefined
  const { session, error, setError, loading } = useHubSessionState(
    sessionId,
    draftAdapter === undefined,
  )
  const draftCatalog = useDraftCatalog(sessionId, draftAdapter)
  const [busy, setBusy] = useState(false)
  const [open, setOpen] = useState(false)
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
    return (
      <span className="ahb-composerMuted">
        <style>{COMPOSER_STYLES}</style>
        {t('modelLoading')}
      </span>
    )
  }
  if (draftLoading) {
    return (
      <span className="ahb-composerMuted">
        <style>{COMPOSER_STYLES}</style>
        {t('modelLoading')}
      </span>
    )
  }
  if (draftAdapter === undefined && session === undefined) {
    return (
      <span
        className="ahb-composerMuted"
        title={error === undefined ? undefined : t('modelLoadFailed') + ': ' + error}
      >
        <style>{COMPOSER_STYLES}</style>
        {t('modelLoadFailed')}
      </span>
    )
  }
  if (draftAdapter !== undefined && draftCatalogError !== undefined && draftInfo === undefined) {
    return (
      <span className="ahb-composerMuted" title={t('modelLoadFailed') + ': ' + draftCatalogError}>
        <style>{COMPOSER_STYLES}</style>
        {t('modelLoadFailed')}
      </span>
    )
  }
  const catalog = draftAdapter !== undefined ? (draftInfo?.catalog ?? null) : session!.catalog
  const models = catalog?.models ?? []
  const currentId =
    draftAdapter !== undefined ? (draftAdapter.config?.model ?? '') : session!.selection.model
  const current = models.find((model) => model.id === currentId)
  const currentLabel = current?.name ?? (currentId.length === 0 ? t('modelLoading') : currentId)
  if (catalog === null || models.length === 0) {
    return (
      <span className="ahb-composerMuted" title={t('modelReadOnly')}>
        <style>{COMPOSER_STYLES}</style>
        {currentLabel}
      </span>
    )
  }
  const efforts = current?.reasoningEfforts ?? []
  const effectiveEffort =
    draftAdapter !== undefined
      ? (draftAdapter.config?.reasoningEffort ?? current?.defaultReasoningEffort ?? null)
      : (session!.selection.reasoningEffort ?? current?.defaultReasoningEffort ?? null)
  const effortLabel =
    efforts.length === 0 || effectiveEffort === null
      ? undefined
      : (efforts.find((effort) => effort.id === effectiveEffort)?.name ?? effectiveEffort)
  const disabled = busy || locked
  const modelItems: readonly MenuEntry[] = models.map((model) => ({
    id: 'model:' + model.id,
    label: menuOptionLabel(model.name ?? model.id, model.description, model.id === currentId),
  }))
  const effortItems: readonly MenuEntry[] = efforts.map((effort) => ({
    id: 'effort:' + effort.id,
    label: menuOptionLabel(
      effort.name ?? effort.id,
      effort.description,
      effort.id === effectiveEffort,
    ),
  }))
  const rootItems: readonly MenuEntry[] = [
    { id: 'pane:model', label: menuRowLabel(t('model'), currentLabel), submenu: modelItems },
    ...(efforts.length === 0
      ? []
      : [
          {
            id: 'pane:effort',
            label: menuRowLabel(t('reasoningEffort'), effortLabel ?? ''),
            submenu: effortItems,
          },
        ]),
  ]
  const handleSelect = (id: string): void => {
    setOpen(false)
    if (id.startsWith('model:')) {
      const nextId = id.slice('model:'.length)
      if (nextId === currentId) return
      const target = models.find((model) => model.id === nextId)
      if (target === undefined) return
      void change(modelSelectionFor(target, nextId))
      return
    }
    if (id.startsWith('effort:')) {
      const nextId = id.slice('effort:'.length)
      if (nextId === effectiveEffort) return
      void change({ model: currentId, reasoningEffort: nextId })
    }
  }
  const ariaLabel =
    effortLabel === undefined
      ? t('model') + ': ' + currentLabel
      : t('model') + ': ' + currentLabel + ', ' + t('reasoningEffort') + ': ' + effortLabel
  const trigger = (
    <button
      type="button"
      className="ahb-composerSelectTrigger"
      disabled={disabled}
      aria-label={ariaLabel}
      title={displayError === undefined ? t('model') : t('modelLoadFailed') + ': ' + displayError}
      aria-haspopup="menu"
      aria-expanded={open}
      onClick={() => {
        setOpen((value) => !value)
      }}
    >
      <span className="ahb-composerSelectLabel">{currentLabel}</span>
      {effortLabel === undefined ? null : <span className="ahb-composerEffort">{effortLabel}</span>}
      <span className="ahb-composerChevron" data-open={open || undefined} aria-hidden="true">
        <IconChevronDownOutlineRegular size={12} />
      </span>
    </button>
  )
  return (
    <>
      <style>{COMPOSER_STYLES}</style>
      <Menu
        open={open && !disabled}
        onClose={() => {
          setOpen(false)
        }}
        items={rootItems}
        onSelect={handleSelect}
        submenuBackLabel={t('menuBack')}
        portal
        side="top"
        minWidthFromAnchor
        className="ahb-composerSelect"
        anchor={trigger}
      />
      {draftAdapter === undefined || draftErrorState === undefined ? null : (
        <span className="ahb-composerError" role="alert" title={draftErrorState}>
          {draftErrorState}
        </span>
      )}
    </>
  )
}
