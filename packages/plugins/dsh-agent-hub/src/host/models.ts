/** adapter 边界语义校验：共享 schema 负责结构，这里只校验方法、能力与跨字段语义。 */

import type {
  HarnessAdapter,
  HarnessAdapterInfo,
  HarnessCapabilities,
  HarnessConfigChanges,
  HarnessConfigState,
  HarnessEvent,
  HarnessInput,
  HarnessListSessionsRequest,
  HarnessMessage,
  HarnessMessageSource,
  HarnessPersistence,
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
  catalogRequestSchema,
  catalogSnapshotSchema,
  configChangesSchema,
  inputSchema,
  launchConfigSchema,
  listSessionsRequestSchema,
  messageSourceSchema,
  persistenceSchema,
  sessionInfoSchema,
  sessionSummariesSchema,
  statusSchema,
  type CatalogSnapshot,
  type HarnessActivity,
  type HarnessCatalog,
  type HarnessCatalogInfo,
  type HarnessCatalogRequest,
} from '../shared/schema/adapter.ts'
import { harnessEventSchema } from '../shared/schema/events.ts'

export interface RegisteredAdapterInfo extends Omit<HarnessAdapterInfo, 'capabilities'> {
  readonly capabilities: HarnessCapabilities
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
  const capabilities = negotiateCapabilities(rawInfo.capabilities)
  const info: RegisteredAdapterInfo = { ...rawInfo, capabilities }
  requireAdapterMethod(adapter, capabilities.describeCatalog, 'describeCatalog')
  requireAdapterMethod(adapter, capabilities.listSessions, 'listSessions')
  requireAdapterMethod(adapter, capabilities.history, 'readHistory')
  requireAdapterMethod(adapter, capabilities.archive, 'archive')
  requireAdapterMethod(adapter, capabilities.archive, 'unarchive')
  return { adapter, info, status }
}


export function selectModel(
  catalog: HarnessCatalog,
  model: string | undefined,
  reasoningEffort: string | undefined,
): { model: string; reasoningEffort?: string } {
  if (catalog.models.length === 0) {
    if (model === undefined) throw new Error('harness session advertises no models')
    return { model, ...reasoningEffort === undefined ? {} : { reasoningEffort } }
  }
  const chosen = model === undefined ? catalog.models[0] : catalog.models.find(candidate => candidate.id === model)
  if (chosen === undefined) {
    const available = catalog.models.map(candidate => JSON.stringify(candidate.id)).join(', ')
    throw new Error('unknown harness model ' + JSON.stringify(model) + '; available: ' + (available.length === 0 ? 'none' : available))
  }
  if (reasoningEffort !== undefined && !(chosen.reasoningEfforts ?? []).some(effort => effort.id === reasoningEffort)) {
    const available = (chosen.reasoningEfforts ?? []).map(effort => JSON.stringify(effort.id)).join(', ')
    throw new Error('model ' + JSON.stringify(chosen.id) + ' does not advertise reasoning effort ' + JSON.stringify(reasoningEffort)
      + '; available: ' + (available.length === 0 ? 'none' : available))
  }
  return { model: chosen.id, ...reasoningEffort === undefined ? {} : { reasoningEffort } }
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
  if (state.mode !== undefined && !catalog.modes.some(mode => mode.id === state.mode)) {
    throw new TypeError(subject + ': unknown harness mode ' + JSON.stringify(state.mode))
  }
  validateProviderOptions(state.providerOptions, catalog.controls, subject + '.providerOptions')
}

export function validateLaunchConfig(value: unknown): import('../shared/contract.ts').HarnessLaunchConfig {
  return parseSchema(launchConfigSchema, value, 'launch config')
}

export function validateConfigChanges(catalog: HarnessCatalog, changes: unknown): HarnessConfigChanges {
  const parsed = parseSchema(configChangesSchema, changes, 'config changes')
  if (typeof parsed.mode === 'string' && !catalog.modes.some(mode => mode.id === parsed.mode)) {
    const available = catalog.modes.map(mode => JSON.stringify(mode.id)).join(', ')
    throw new Error('unknown harness mode ' + JSON.stringify(parsed.mode) + '; available: ' + (available.length === 0 ? 'none' : available))
  }
  if (parsed.providerOptions !== undefined) {
    validateProviderOptions(parsed.providerOptions, catalog.controls, 'providerOptions')
  }
  return parsed
}

export function validateInput(input: HarnessInput, capabilities: HarnessCapabilities): void {
  const parsed = parseSchema(inputSchema, input, 'harness input')
  if (parsed.type === 'command') {
    if (!capabilities.commands) throw new Error('adapter does not support commands')
    validateContentBlocks(parsed.attachments, capabilities, 'command attachments')
    return
  }
  for (const message of parsed.messages) {
    validateContentBlocks(message.content, capabilities, 'message')
  }
  if (parsed.outputSchema !== undefined && !capabilities.outputSchema) {
    throw new Error('adapter does not support structured output')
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

export function validateCatalogRequest(value: unknown): HarnessCatalogRequest {
  return parseSchema(catalogRequestSchema, value, 'harness catalog request')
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

export function validatePersistence(value: unknown): HarnessPersistence {
  return parseSchema(persistenceSchema, value, 'harness persistence')
}

export function validateListSessionsRequest(value: unknown): HarnessListSessionsRequest {
  return parseSchema(listSessionsRequestSchema, value, 'list sessions request')
}

export function validateSessionSummaries(value: unknown): readonly HarnessSessionSummary[] {
  return parseSchema(sessionSummariesSchema, value, 'adapter session summaries')
}
