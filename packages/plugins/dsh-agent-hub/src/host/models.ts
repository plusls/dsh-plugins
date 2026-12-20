/** adapter 边界语义校验：共享 schema 负责结构，这里只校验方法、能力与跨字段语义。 */

import type {
  HarnessAdapter,
  HarnessAdapterInfo,
  HarnessCapabilities,
  HarnessConfigChanges,
  HarnessConfigState,
  HarnessEvent,
  HarnessInput,
  HarnessMessage,
  HarnessMessageSource,
  HarnessProviderOptions,
  HarnessSessionInfo,
  HarnessSessionSummary,
  HarnessStatus,
} from '../shared/contract.ts'
import { ADAPTER_ID_PATTERN, negotiateCapabilities } from '../shared/contract.ts'
import { isRecord, parseSchema } from '../shared/schema/common.ts'
import {
  activitiesSchema,
  providerOptionProblems,
  adapterInfoSchema,
  catalogInfoSchema,
  catalogSnapshotSchema,
  messageSourceSchema,
  sessionInfoSchema,
  sessionSummariesSchema,
  statusSchema,
  type CatalogSnapshot,
  type HarnessActivity,
  type HarnessCatalog,
  type HarnessCatalogInfo,
} from '../shared/schema/adapter.ts'
import { harnessEventSchema } from '../shared/schema/events.ts'

export interface RegisteredAdapterInfo extends Omit<HarnessAdapterInfo, 'capabilities'> {
  readonly capabilities: HarnessCapabilities & { readonly describeCatalog: true }
}

export interface RegisteredAdapter {
  readonly adapter: HarnessAdapter
  readonly info: RegisteredAdapterInfo
  readonly status: HarnessStatus
}


export function validateStatus(value: unknown): HarnessStatus {
  return parseSchema(statusSchema, value, 'adapter status')
}

export function validateAdapterInfo(value: unknown): HarnessAdapterInfo {
  return parseSchema(adapterInfoSchema, value, 'adapter info')
}

function requireAdapterMethod(adapter: HarnessAdapter, capability: boolean, name: string): void {
  if (!capability) return
  const method = Reflect.get(adapter, name)
  if (typeof method !== 'function') {
    throw new TypeError('adapter capability requires method ' + name + '()')
  }
}

export async function validateAdapter(adapter: HarnessAdapter): Promise<RegisteredAdapter> {
  if (typeof adapter !== 'object' || adapter === null) throw new TypeError('adapter must be an object')
  for (const method of ['status', 'describe', 'openSession'] as const) {
    const value = Reflect.get(adapter, method)
    if (typeof value !== 'function') throw new TypeError('adapter.' + method + ' must be a function')
  }
  const rawInfo = validateAdapterInfo(await adapter.describe())
  if (typeof adapter.type !== 'string' || !ADAPTER_ID_PATTERN.test(adapter.type)) {
    throw new TypeError('invalid harness adapter type: ' + JSON.stringify(adapter.type))
  }
  if (!ADAPTER_ID_PATTERN.test(adapter.id)) {
    throw new TypeError('invalid harness adapter id: ' + JSON.stringify(adapter.id))
  }
  const status = validateStatus(await adapter.status())
  const capabilities: RegisteredAdapterInfo['capabilities'] = {
    ...negotiateCapabilities(rawInfo.capabilities),
    describeCatalog: true,
  }
  const info: RegisteredAdapterInfo = { ...rawInfo, capabilities }
  requireAdapterMethod(adapter, true, 'describeCatalog')
  requireAdapterMethod(adapter, capabilities.listSessions, 'listSessions')
  requireAdapterMethod(adapter, capabilities.history, 'readHistory')
  requireAdapterMethod(adapter, capabilities.archive, 'archive')
  requireAdapterMethod(adapter, capabilities.archive, 'unarchive')
  return { adapter, info, status }
}


export function selectModel(
  catalog: HarnessCatalog,
  model: string | undefined,
  reasoningEffort: string | null | undefined,
): { model: string; reasoningEffort?: string } {
  if (catalog.models.length === 0) {
    if (model === undefined) throw new Error('harness session advertises no models')
    return { model, ...reasoningEffort === undefined || reasoningEffort === null ? {} : { reasoningEffort } }
  }
  const chosen = model === undefined ? catalog.models[0] : catalog.models.find(candidate => candidate.id === model)
  if (chosen === undefined) {
    const available = catalog.models.map(candidate => JSON.stringify(candidate.id)).join(', ')
    throw new Error('unknown harness model ' + JSON.stringify(model) + '; available: ' + (available.length === 0 ? 'none' : available))
  }
  if (reasoningEffort !== undefined && reasoningEffort !== null
    && !(chosen.reasoningEfforts ?? []).some(effort => effort.id === reasoningEffort)) {
    const available = (chosen.reasoningEfforts ?? []).map(effort => JSON.stringify(effort.id)).join(', ')
    throw new Error('model ' + JSON.stringify(chosen.id) + ' does not advertise reasoning effort ' + JSON.stringify(reasoningEffort)
      + '; available: ' + (available.length === 0 ? 'none' : available))
  }
  return { model: chosen.id, ...reasoningEffort === undefined || reasoningEffort === null ? {} : { reasoningEffort } }
}

function validateProviderOptions(
  options: HarnessProviderOptions,
  controls: readonly import('../shared/contract.ts').HarnessConfigControl[],
  name: string,
): void {
  const problem = providerOptionProblems(options, controls)[0]
  if (problem === undefined) return
  if (problem.kind === 'unknown') {
    const available = controls.map(control => JSON.stringify(control.key)).join(', ')
    throw new TypeError(name + ' has unknown key ' + JSON.stringify(problem.key)
      + '; available: ' + (available.length === 0 ? 'none' : available))
  }
  if (problem.kind === 'type') throw new TypeError(name + '.' + problem.key + ' must be a boolean')
  const control = controls.find(candidate => candidate.key === problem.key)
  const choices = control?.type === 'select' ? control.choices.map(choice => JSON.stringify(choice.value)).join(', ') : ''
  throw new TypeError(name + '.' + problem.key + ' is not an advertised choice'
    + (choices.length === 0 ? '' : '; available: ' + choices))
}

/** 校验一份目录加配置是否自洽；配置只能引用目录里的模型、模式与控件。 */
export function validateConfigAgainstCatalog(
  state: HarnessConfigState,
  catalog: HarnessCatalog,
  subject = 'session config',
): void {
  if (catalog.models.length > 0) {
    try {
      selectModel(catalog, state.model, state.reasoningEffort)
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      throw new TypeError(subject + ': ' + message, { cause: error })
    }
  }
  if (state.mode !== null && !catalog.modes.some(mode => mode.id === state.mode)) {
    throw new TypeError(subject + ': unknown harness mode ' + JSON.stringify(state.mode))
  }
  validateProviderOptions(state.providerOptions, catalog.controls, subject + '.providerOptions')
}

export function validateConfigChanges(catalog: HarnessCatalog, changes: HarnessConfigChanges): HarnessConfigChanges {
  if (typeof changes.mode === 'string' && !catalog.modes.some(mode => mode.id === changes.mode)) {
    const available = catalog.modes.map(mode => JSON.stringify(mode.id)).join(', ')
    throw new Error('unknown harness mode ' + JSON.stringify(changes.mode) + '; available: ' + (available.length === 0 ? 'none' : available))
  }
  if (changes.providerOptions !== undefined) {
    validateProviderOptions(changes.providerOptions, catalog.controls, 'providerOptions')
  }
  return changes
}

export function validateInput(input: HarnessInput, capabilities: HarnessCapabilities): void {
  if (input.type === 'command') {
    if (!capabilities.commands) throw new Error('adapter does not support commands')
    validateContentBlocks(input.attachments, capabilities, 'command attachments')
    return
  }
  for (const message of input.messages) {
    validateContentBlocks(message.content, capabilities, 'message')
  }
}

/** 把 DSH UserMessage 的来源解析为契约中的 JSON source，保留 kind 与生产者字段。 */
export function harnessMessageSource(source: unknown): HarnessMessageSource {
  return parseSchema(messageSourceSchema, source, 'message source')
}

export function harnessMessage(message: {
  readonly content: readonly import('@deepseek-ai/dsh-llm').ContentBlock[]
  readonly source: unknown
}): HarnessMessage {
  return { content: message.content, source: harnessMessageSource(message.source) }
}

function validateContentBlocks(
  blocks: readonly import('@deepseek-ai/dsh-llm').ContentBlock[],
  capabilities: HarnessCapabilities,
  name: string,
): void {
  for (const block of blocks) {
    switch (block.type) {
      case 'text':
        if (!capabilities.inputs.includes('text')) throw new Error('adapter does not accept text input')
        break
      case 'image':
      case 'file':
        if (!capabilities.inputs.includes(block.type)) throw new Error('adapter does not accept ' + block.type + ' input')
        break
      default:
        throw new TypeError(name + ' has unsupported block type ' + block.type)
    }
  }
}

export function validateSession(session: unknown, capabilities: HarnessCapabilities): void {
  if (!isRecord(session)) throw new TypeError('adapter openSession() did not return a session object')
  for (const method of ['describe', 'send', 'interrupt', 'activity', 'stopActivity', 'events', 'dispose'] as const) {
    if (typeof Reflect.get(session, method) !== 'function') {
      throw new TypeError('session.' + method + ' must be a function')
    }
  }
  const requireMethod = (name: string, required: boolean): void => {
    if (required && typeof Reflect.get(session, name) !== 'function') {
      throw new TypeError('session capability requires method ' + name + '()')
    }
  }
  requireMethod('setModel', capabilities.modelSwitch)
  requireMethod('configure', capabilities.configure)
  requireMethod('listCommands', capabilities.commands)
  requireMethod('listSkills', capabilities.skills)
}

export function validateSessionInfo(value: unknown): HarnessSessionInfo {
  const parsed = parseSchema(sessionInfoSchema, value, 'harness session info')
  validateConfigAgainstCatalog(parsed.config, parsed.catalog, 'session config')
  return parsed
}

export function validateActivities(value: unknown): readonly HarnessActivity[] {
  return parseSchema(activitiesSchema, value, 'harness activity')
}

export function validateCatalogSnapshot(value: unknown): CatalogSnapshot {
  return parseSchema(catalogSnapshotSchema, value, 'harness catalog')
}

export function validateCatalogInfo(value: unknown, capabilities: HarnessCapabilities): HarnessCatalogInfo {
  const parsed = parseSchema(catalogInfoSchema, value, 'harness catalog info')
  validateConfigAgainstCatalog(parsed.config, parsed.catalog, 'harness catalog info config')
  validateCatalogSnapshot({ commands: parsed.commands, skills: parsed.skills })
  if (!capabilities.commands && parsed.commands.length > 0) {
    throw new TypeError('harness catalog info returned commands without command capability')
  }
  if (!capabilities.skills && parsed.skills.length > 0) {
    throw new TypeError('harness catalog info returned skills without skill capability')
  }
  return parsed
}

export function validateEvent(value: unknown): HarnessEvent {
  return parseSchema(harnessEventSchema, value, 'harness event')
}

export function validateSessionSummaries(value: unknown): readonly HarnessSessionSummary[] {
  return parseSchema(sessionSummariesSchema, value, 'adapter session summaries')
}
