/** adapter 边界语义校验：共享 schema 负责结构，这里只校验方法、能力与跨字段语义。 */

import { assertObjectJsonSchema, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import type {
  HarnessAdapter,
  HarnessAdapterInfo,
  HarnessCapabilities,
  HarnessConfigChanges,
  HarnessConfigState,
  HarnessLaunchConfig,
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
  type ProviderOptionsSchema,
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
  if (typeof adapter !== 'object' || adapter === null)
    throw new TypeError('adapter must be an object')
  for (const method of ['status', 'describe', 'openSession'] as const) {
    const value = Reflect.get(adapter, method)
    if (typeof value !== 'function')
      throw new TypeError('adapter.' + method + ' must be a function')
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
  model: string,
  reasoningEffort: string | null | undefined,
): { model: string; reasoningEffort?: string } {
  if (catalog.models.length === 0) {
    if (reasoningEffort !== undefined && reasoningEffort !== null) {
      throw new Error('model ' + JSON.stringify(model) + ' does not advertise reasoning efforts')
    }
    return { model }
  }
  const chosen = catalog.models.find((candidate) => candidate.id === model)
  if (chosen === undefined) {
    const available = catalog.models.map((candidate) => JSON.stringify(candidate.id)).join(', ')
    throw new Error(
      'unknown harness model ' +
        JSON.stringify(model) +
        '; available: ' +
        (available.length === 0 ? 'none' : available),
    )
  }
  const efforts = chosen.reasoningEfforts
  if (efforts.length === 0) {
    if (reasoningEffort !== undefined && reasoningEffort !== null) {
      throw new Error(
        'model ' + JSON.stringify(chosen.id) + ' does not advertise reasoning efforts',
      )
    }
    return { model: chosen.id }
  }
  if (reasoningEffort === undefined || reasoningEffort === null) {
    const available = efforts.map((effort) => JSON.stringify(effort.id)).join(', ')
    throw new Error(
      'model ' +
        JSON.stringify(chosen.id) +
        ' requires a reasoning effort; available: ' +
        available,
    )
  }
  if (!efforts.some((effort) => effort.id === reasoningEffort)) {
    const available = efforts.map((effort) => JSON.stringify(effort.id)).join(', ')
    throw new Error(
      'model ' +
        JSON.stringify(chosen.id) +
        ' does not advertise reasoning effort ' +
        JSON.stringify(reasoningEffort) +
        '; available: ' +
        available,
    )
  }
  return { model: chosen.id, reasoningEffort }
}

/** 把只指定模型或完全未指定的调用方选择解析成完整选择；模型有档位时使用该模型声明的默认档位。 */
export function resolveModelSelection(
  catalog: HarnessCatalog,
  model: string,
  reasoningEffort: string | undefined,
): { model: string; reasoningEffort?: string } {
  if (catalog.models.length === 0) {
    if (reasoningEffort !== undefined) {
      throw new Error('model ' + JSON.stringify(model) + ' does not advertise reasoning efforts')
    }
    return { model }
  }
  const chosen = catalog.models.find((candidate) => candidate.id === model)
  if (chosen === undefined) {
    const available = catalog.models.map((candidate) => JSON.stringify(candidate.id)).join(', ')
    throw new Error(
      'unknown harness model ' +
        JSON.stringify(model) +
        '; available: ' +
        (available.length === 0 ? 'none' : available),
    )
  }
  const efforts = chosen.reasoningEfforts
  if (efforts.length === 0) {
    if (reasoningEffort !== undefined) {
      throw new Error(
        'model ' + JSON.stringify(chosen.id) + ' does not advertise reasoning efforts',
      )
    }
    return { model: chosen.id }
  }
  if (reasoningEffort === undefined) {
    if (chosen.defaultReasoningEffort === null) {
      throw new Error('model ' + JSON.stringify(chosen.id) + ' has no default reasoning effort')
    }
    return { model: chosen.id, reasoningEffort: chosen.defaultReasoningEffort }
  }
  if (!efforts.some((effort) => effort.id === reasoningEffort)) {
    const available = efforts.map((effort) => JSON.stringify(effort.id)).join(', ')
    throw new Error(
      'model ' +
        JSON.stringify(chosen.id) +
        ' does not advertise reasoning effort ' +
        JSON.stringify(reasoningEffort) +
        '; available: ' +
        available,
    )
  }
  return { model: chosen.id, reasoningEffort }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 校验 adapter 返回的 providerOptions 结构 schema，并拒绝不在 JSON Schema 子集内的写法。 */
export function validateProviderOptionsSchema(
  schema: ProviderOptionsSchema,
  subject = 'providerOptionsSchema',
): ProviderOptionsSchema {
  try {
    assertObjectJsonSchema(schema)
  } catch (error: unknown) {
    throw new TypeError(subject + ': ' + errorMessage(error), { cause: error })
  }
  return schema
}

function validateProviderOptions(
  options: HarnessProviderOptions,
  schema: ProviderOptionsSchema,
  name: string,
): void {
  const violations = validateJsonSchemaValue(schema, options, name)
  if (violations.length > 0) throw new TypeError(violations.join('; '))
}

/** 校验一份目录加配置是否自洽；配置只能引用目录里的模型、模式与 providerOptions schema。 */
export function validateConfigAgainstCatalog(
  state: HarnessConfigState,
  catalog: HarnessCatalog,
  subject = 'session config',
  capabilities: HarnessCapabilities,
): void {
  validateProviderOptionsSchema(catalog.providerOptionsSchema, subject + '.providerOptionsSchema')
  try {
    selectModel(catalog, state.model, state.reasoningEffort)
  } catch (error: unknown) {
    const message = errorMessage(error)
    throw new TypeError(subject + ': ' + message, { cause: error })
  }
  if (capabilities.modes) {
    if (catalog.modes.length === 0) {
      throw new TypeError(subject + ': adapter advertises modes but catalog has no modes')
    }
    if (state.mode === undefined) throw new TypeError(subject + ': missing harness mode')
    if (!catalog.modes.some((mode) => mode.id === state.mode)) {
      throw new TypeError(subject + ': unknown harness mode ' + JSON.stringify(state.mode))
    }
  } else {
    if (catalog.modes.length > 0) {
      throw new TypeError(subject + ': catalog advertises modes without modes capability')
    }
    if (state.mode !== undefined)
      throw new TypeError(subject + ': harness mode requires modes capability')
  }
  validateProviderOptions(
    state.providerOptions,
    catalog.providerOptionsSchema,
    subject + '.providerOptions',
  )
}

export function validateLaunchConfigAgainstCatalog(
  config: HarnessLaunchConfig | undefined,
  catalog: HarnessCatalog,
  subject = 'launch config',
): void {
  validateProviderOptionsSchema(catalog.providerOptionsSchema, subject + '.providerOptionsSchema')
  if (config === undefined) return
  if (config.mode !== null && !catalog.modes.some((mode) => mode.id === config.mode)) {
    const available = catalog.modes.map((mode) => JSON.stringify(mode.id)).join(', ')
    throw new Error(
      'unknown harness mode ' +
        JSON.stringify(config.mode) +
        '; available: ' +
        (available.length === 0 ? 'none' : available),
    )
  }
  if (config.providerOptions !== undefined) {
    validateProviderOptions(
      config.providerOptions,
      catalog.providerOptionsSchema,
      subject + '.providerOptions',
    )
  }
}

export interface LaunchCatalogAdapter {
  readonly adapter: HarnessAdapter
  readonly info: RegisteredAdapterInfo
}

/**
 * 在创建会话前按 adapter 的目录校验初始 launch config。
 * 只有没有显式启动配置可校验时返回 undefined，由首次 session.describe() 后的统一校验兜底。
 */
export async function validateAdapterLaunchConfigBeforeOpen(
  entry: LaunchCatalogAdapter,
  cwd: string,
  config: HarnessLaunchConfig | undefined,
  model: string | undefined,
  reasoningEffort: string | undefined,
  signal: AbortSignal | undefined,
): Promise<HarnessCatalogInfo | undefined> {
  if (config === undefined || (config.mode === null && config.providerOptions === undefined))
    return undefined
  const info = validateCatalogInfo(
    await entry.adapter.describeCatalog(
      {
        cwd,
        ...(model === undefined ? {} : { model }),
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
        config,
      },
      signal ?? new AbortController().signal,
    ),
    entry.info.capabilities,
  )
  validateLaunchConfigAgainstCatalog(config, info.catalog, 'launch config')
  return info
}

export function validateConfigChanges(
  catalog: HarnessCatalog,
  changes: HarnessConfigChanges,
  capabilities: HarnessCapabilities,
): HarnessConfigChanges {
  validateProviderOptionsSchema(catalog.providerOptionsSchema, 'providerOptionsSchema')
  if (changes.mode !== undefined) {
    if (!capabilities.modes) throw new Error('harness adapter does not support modes')
    if (changes.mode !== null && !catalog.modes.some((mode) => mode.id === changes.mode)) {
      const available = catalog.modes.map((mode) => JSON.stringify(mode.id)).join(', ')
      throw new Error(
        'unknown harness mode ' +
          JSON.stringify(changes.mode) +
          '; available: ' +
          (available.length === 0 ? 'none' : available),
      )
    }
  }
  if (changes.providerOptions !== undefined) {
    validateProviderOptions(
      changes.providerOptions,
      catalog.providerOptionsSchema,
      'providerOptions',
    )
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
        if (!capabilities.inputs.includes('text'))
          throw new Error('adapter does not accept text input')
        break
      case 'image':
      case 'file':
        if (!capabilities.inputs.includes(block.type))
          throw new Error('adapter does not accept ' + block.type + ' input')
        break
      default:
        throw new TypeError(name + ' has unsupported block type ' + block.type)
    }
  }
}

export function validateSession(session: unknown, capabilities: HarnessCapabilities): void {
  if (!isRecord(session))
    throw new TypeError('adapter openSession() did not return a session object')
  for (const method of [
    'describe',
    'send',
    'interrupt',
    'activity',
    'stopActivity',
    'events',
    'dispose',
  ] as const) {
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

export function validateSessionInfo(
  value: unknown,
  capabilities: HarnessCapabilities,
): HarnessSessionInfo {
  const parsed = parseSchema(sessionInfoSchema, value, 'harness session info')
  validateConfigAgainstCatalog(parsed.config, parsed.catalog, 'session config', capabilities)
  return parsed
}

export function validateActivities(value: unknown): readonly HarnessActivity[] {
  return parseSchema(activitiesSchema, value, 'harness activity')
}

export function validateCatalogSnapshot(value: unknown): CatalogSnapshot {
  return parseSchema(catalogSnapshotSchema, value, 'harness catalog')
}

export function validateCatalogInfo(
  value: unknown,
  capabilities: HarnessCapabilities,
): HarnessCatalogInfo {
  const parsed = parseSchema(catalogInfoSchema, value, 'harness catalog info')
  validateConfigAgainstCatalog(
    parsed.config,
    parsed.catalog,
    'harness catalog info config',
    capabilities,
  )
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
