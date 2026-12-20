/** Codex app-server 服务端请求到 Hub 交互的桥接；参数由 protocol.ts 的 zod schema 在入口解析。 */

import type {
  HarnessFormField,
  HarnessInteractionResponse,
  HarnessLaunch,
  HarnessPermissionAction,
  HarnessPermissionRequest,
  HarnessQuestion,
} from '@plusls/dsh-agent-hub'
import {
  commandExecutionApprovalParamsSchema,
  fileChangeApprovalParamsSchema,
  legacyExecApprovalParamsSchema,
  legacyPatchApprovalParamsSchema,
  mcpServerElicitationParamsSchema,
  permissionsApprovalParamsSchema,
  userInputRequestParamsSchema,
  type CommandExecutionApprovalParams,
  type FileChangeApprovalParams,
  type LegacyExecApprovalParams,
  type LegacyPatchApprovalParams,
  type McpFormFieldSchema,
  type McpFormSchema,
  type McpServerElicitationParams,
  type NetworkPolicyAmendment,
  type PermissionsApprovalParams,
  type UserInputRequestParams,
} from './protocol.ts'
import type { JsonValue } from './protocol.ts'
import { jsonObject, jsonText } from './json.ts'
import { messageOfError } from './translate.ts'

function truncate(text: string, limit = 2000): string | undefined {
  if (text.length === 0 || text === '{}') return undefined
  return text.length <= limit ? text : text.slice(0, limit - 3) + '...'
}

function uniqueLabel(base: string, used: Set<string>): string {
  let label = base
  let suffix = 2
  while (used.has(label)) {
    label = base + ' (' + String(suffix) + ')'
    suffix += 1
  }
  used.add(label)
  return label
}

type PermissionOutcome =
  | { readonly kind: 'action'; readonly actionId: string }
  | { readonly kind: 'deny' }
  | { readonly kind: 'cancel' }

function assertNever(value: never): never {
  throw new TypeError('unexpected Codex value ' + JSON.stringify(value))
}

function permissionOutcome(response: HarnessInteractionResponse): PermissionOutcome {
  if (response.kind !== 'permission') {
    throw new TypeError('Codex expected a permission response, got ' + response.kind)
  }
  switch (response.decision) {
    case 'allowed-once':
      return { kind: 'action', actionId: response.actionId }
    case 'rejected':
      return { kind: 'deny' }
    case 'cancelled':
    case 'unavailable':
      return { kind: 'cancel' }
    default:
      return assertNever(response)
  }
}

type SimpleDecision = 'accept' | 'acceptForSession' | 'decline' | 'cancel'

function simpleApprovalDecision(response: HarnessInteractionResponse): SimpleDecision {
  const outcome = permissionOutcome(response)
  switch (outcome.kind) {
    case 'cancel':
      return 'cancel'
    case 'deny':
      return 'decline'
    case 'action':
      switch (outcome.actionId) {
        case 'allow':
          return 'accept'
        case 'allow-session':
          return 'acceptForSession'
        default:
          throw new TypeError('unknown Codex approval action ' + JSON.stringify(outcome.actionId))
      }
    default:
      return assertNever(outcome)
  }
}

function simpleApprovalActions(): HarnessPermissionAction[] {
  return [
    { id: 'allow', label: 'Allow', behavior: 'allow', variant: 'primary' },
    { id: 'allow-session', label: 'Allow for session', behavior: 'allow', variant: 'secondary' },
    { id: 'deny', label: 'Deny', behavior: 'deny', variant: 'danger' },
  ]
}

interface CommandApprovalPlan {
  readonly actions: HarnessPermissionAction[]
  readonly choices: ReadonlyMap<string, CommandExecutionApprovalChoice>
}

type CommandExecutionApprovalChoice =
  | { readonly kind: 'base'; readonly decision: 'accept' | 'acceptForSession' | 'decline' | 'cancel' }
  | { readonly kind: 'execpolicy'; readonly amendment: readonly string[] }
  | { readonly kind: 'network'; readonly amendment: NetworkPolicyAmendment }

function commandApprovalPlan(params: CommandExecutionApprovalParams): CommandApprovalPlan {
  const available = params.availableDecisions
  const unrestricted = available.kind === 'unrestricted'
  const decisions = available.kind === 'restricted' ? available.decisions : []
  const hasBase = (name: 'accept' | 'acceptForSession' | 'decline' | 'cancel'): boolean =>
    unrestricted || decisions.some(decision => typeof decision === 'string' && decision === name)
  const execAmendments: string[][] = []
  const networkAmendments: NetworkPolicyAmendment[] = []
  if (unrestricted) {
    if (params.proposedExecpolicyAmendment !== null) execAmendments.push(params.proposedExecpolicyAmendment)
    if (params.proposedNetworkPolicyAmendments !== null) {
      for (const amendment of params.proposedNetworkPolicyAmendments) networkAmendments.push(amendment)
    }
  } else {
    for (const decision of decisions) {
      if (typeof decision === 'string') continue
      if ('acceptWithExecpolicyAmendment' in decision) {
        execAmendments.push(decision.acceptWithExecpolicyAmendment.execpolicy_amendment)
      } else {
        networkAmendments.push(decision.applyNetworkPolicyAmendment.network_policy_amendment)
      }
    }
  }

  const usedLabels = new Set<string>()
  const actions: HarnessPermissionAction[] = []
  const choices = new Map<string, CommandExecutionApprovalChoice>()
  const addAction = (action: HarnessPermissionAction, choice: CommandExecutionApprovalChoice): void => {
    actions.push(action)
    choices.set(action.id, choice)
  }
  if (hasBase('accept')) {
    addAction({ id: 'allow', label: uniqueLabel('Allow', usedLabels), behavior: 'allow', variant: 'primary' }, { kind: 'base', decision: 'accept' })
  }
  if (hasBase('acceptForSession')) {
    addAction({ id: 'allow-session', label: uniqueLabel('Allow for session', usedLabels), behavior: 'allow', variant: 'secondary' }, { kind: 'base', decision: 'acceptForSession' })
  }
  for (const [index, amendment] of execAmendments.entries()) {
    addAction({
      id: 'allow-execpolicy-' + String(index),
      label: uniqueLabel('Allow and remember rule: ' + amendment.join(' '), usedLabels),
      behavior: 'allow',
      variant: 'secondary',
    }, { kind: 'execpolicy', amendment })
  }
  for (const [index, amendment] of networkAmendments.entries()) {
    if (amendment.action !== 'allow') continue
    addAction({
      id: 'allow-network-' + String(index),
      label: uniqueLabel('Allow network access to ' + amendment.host, usedLabels),
      behavior: 'allow',
      variant: 'secondary',
    }, { kind: 'network', amendment })
  }
  addAction({ id: 'deny', label: uniqueLabel('Deny', usedLabels), behavior: 'deny', variant: 'danger' }, { kind: 'base', decision: 'decline' })
  return { actions, choices }
}

async function handleCommandApproval(
  launch: HarnessLaunch,
  params: CommandExecutionApprovalParams,
  signal: AbortSignal,
): Promise<unknown> {
  const plan = commandApprovalPlan(params)
  const descriptionParts: string[] = []
  if (params.command !== null) descriptionParts.push('command: ' + params.command)
  if (params.cwd !== null) descriptionParts.push('cwd: ' + params.cwd)
  if (params.reason !== null && params.reason.length > 0) descriptionParts.push('reason: ' + params.reason)
  if (params.networkApprovalContext !== null) {
    descriptionParts.push('network: ' + params.networkApprovalContext.protocol + '://' + params.networkApprovalContext.host)
  }
  if (params.additionalPermissions !== null) {
    descriptionParts.push('additional permissions: ' + jsonText(params.additionalPermissions))
  }
  if (params.commandActions !== null) {
    const commandActions = truncate(jsonText(params.commandActions))
    if (commandActions !== undefined) descriptionParts.push(commandActions)
  }
  const request: HarnessPermissionRequest = {
    kind: 'permission',
    title: 'Allow command execution',
    ...(descriptionParts.length === 0 ? {} : { description: descriptionParts.join('\n') }),
    input: {
      command: params.command,
      cwd: params.cwd,
      reason: params.reason,
      kind: params.kind,
      networkApprovalContext: params.networkApprovalContext,
      additionalPermissions: params.additionalPermissions,
    },
    actions: plan.actions,
  }
  const response = await launch.interactions.request(request, signal)
  const outcome = permissionOutcome(response)
  if (outcome.kind === 'cancel') return { decision: 'cancel' }
  if (outcome.kind === 'deny') return { decision: 'decline' }
  const choice = plan.choices.get(outcome.actionId)
  if (choice === undefined) {
    throw new TypeError('unknown Codex command approval action ' + JSON.stringify(outcome.actionId))
  }
  switch (choice.kind) {
    case 'base':
      return { decision: choice.decision }
    case 'execpolicy':
      return { decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: choice.amendment } } }
    case 'network':
      return { decision: { applyNetworkPolicyAmendment: { network_policy_amendment: choice.amendment } } }
    default:
      return assertNever(choice)
  }
}

async function handleFileChangeApproval(
  launch: HarnessLaunch,
  params: FileChangeApprovalParams,
  signal: AbortSignal,
): Promise<unknown> {
  const descriptionParts: string[] = []
  if (params.reason !== null && params.reason.length > 0) descriptionParts.push('reason: ' + params.reason)
  if (params.grantRoot !== null) descriptionParts.push('grant root: ' + params.grantRoot)
  const request: HarnessPermissionRequest = {
    kind: 'permission',
    title: 'Allow file changes',
    ...(descriptionParts.length === 0 ? {} : { description: descriptionParts.join('\n') }),
    input: { reason: params.reason, grantRoot: params.grantRoot },
    actions: simpleApprovalActions(),
  }
  const response = await launch.interactions.request(request, signal)
  return { decision: simpleApprovalDecision(response) }
}

async function handlePermissionsApproval(
  launch: HarnessLaunch,
  params: PermissionsApprovalParams,
  signal: AbortSignal,
): Promise<unknown> {
  const descriptionParts: string[] = []
  if (params.reason !== null && params.reason.trim().length > 0) descriptionParts.push(params.reason)
  descriptionParts.push(jsonText(params.permissions))
  const request: HarnessPermissionRequest = {
    kind: 'permission',
    title: 'Allow additional permissions',
    description: descriptionParts.join('\n'),
    input: {
      permissions: params.permissions,
      reason: params.reason,
      cwd: params.cwd,
    },
    actions: simpleApprovalActions(),
  }
  const response = await launch.interactions.request(request, signal)
  const outcome = permissionOutcome(response)
  if (outcome.kind !== 'action') throw new Error('Additional permissions were denied')
  if (outcome.actionId !== 'allow' && outcome.actionId !== 'allow-session') {
    throw new TypeError('unknown Codex permission approval action ' + JSON.stringify(outcome.actionId))
  }
  const granted: Record<string, JsonValue> = {}
  if (params.permissions.network !== null) granted['network'] = params.permissions.network
  if (params.permissions.fileSystem !== null) granted['fileSystem'] = params.permissions.fileSystem
  return {
    permissions: granted,
    scope: outcome.actionId === 'allow-session' ? 'session' : 'turn',
  }
}

function answerParts(answer: { readonly selected: readonly string[]; readonly custom?: string | undefined }): string[] {
  const parts: string[] = []
  for (const selected of answer.selected) {
    if (selected.trim().length > 0) parts.push(selected)
  }
  if (answer.custom !== undefined && answer.custom.trim().length > 0) parts.push(answer.custom)
  return parts
}

async function handleUserInput(
  launch: HarnessLaunch,
  params: UserInputRequestParams,
  signal: AbortSignal,
): Promise<unknown> {
  if (params.questions.some(question => question.isSecret)) {
    throw new Error('Codex secret user input is not supported by Hub questions')
  }
  const hubQuestions: HarnessQuestion[] = params.questions.map(question => ({
    id: question.id,
    question: question.question,
    ...(question.header === null ? {} : { header: question.header }),
    ...(question.options === null
      ? {}
      : {
        options: question.options.map(option => ({
          label: option.label,
          ...(option.description === null ? {} : { description: option.description }),
        })),
      }),
  }))
  const response = await launch.interactions.request({ kind: 'questions', questions: hubQuestions }, signal)
  if (response.kind !== 'questions') throw new TypeError('Codex expected a questions response, got ' + response.kind)
  const answers: Record<string, { answers: string[] }> = {}
  for (const question of params.questions) {
    const answer = response.answers.find(entry => entry.id === question.id)
    answers[question.id] = { answers: answer === undefined ? [] : answerParts(answer) }
  }
  return { answers }
}

interface FormOption {
  readonly label: string
  readonly value: string
}

interface FormFieldBase {
  readonly field: HarnessFormField
  readonly required: boolean
}

type FormFieldSpec =
  | (FormFieldBase & { readonly kind: 'string' | 'number' | 'integer' | 'boolean' })
  | (FormFieldBase & { readonly kind: 'single-enum'; readonly options: readonly FormOption[] })
  | (FormFieldBase & { readonly kind: 'multi-enum'; readonly options: readonly FormOption[] })

function fieldSpec(name: string, schema: McpFormFieldSchema, required: boolean): FormFieldSpec {
  const label = schema.title ?? schema.description ?? name
  const description = schema.description === null ? {} : { description: schema.description }
  const base: HarnessFormField = {
    name,
    label,
    ...description,
    ...(required ? { required: true } : {}),
  }
  switch (schema.kind) {
    case 'string':
    case 'number':
    case 'integer':
    case 'boolean':
      return { kind: schema.kind, required, field: base }
    case 'single-enum':
      return {
        kind: 'single-enum',
        required,
        field: { ...base, options: schema.options.map(option => ({ label: option.label })) },
        options: schema.options,
      }
    case 'multi-enum':
      return {
        kind: 'multi-enum',
        required,
        field: { ...base, options: schema.options.map(option => ({ label: option.label })), multiple: true },
        options: schema.options,
      }
    default:
      return assertNever(schema)
  }
}

function formFieldToJson(schema: McpFormFieldSchema): JsonValue {
  const title = schema.title === null ? {} : { title: schema.title }
  const description = schema.description === null ? {} : { description: schema.description }
  switch (schema.kind) {
    case 'string':
      return { type: 'string', ...title, ...description }
    case 'number':
    case 'integer':
      return { type: schema.kind, ...title, ...description }
    case 'boolean':
      return { type: 'boolean', ...title, ...description }
    case 'single-enum':
      return {
        type: 'string',
        ...title,
        ...description,
        oneOf: schema.options.map(option => ({ const: option.value, title: option.label })),
      }
    case 'multi-enum':
      return {
        type: 'array',
        ...title,
        ...description,
        items: { anyOf: schema.options.map(option => ({ const: option.value, title: option.label })) },
      }
    default:
      return assertNever(schema)
  }
}

function formSchemaToJson(schema: McpFormSchema): JsonValue {
  const properties: Record<string, JsonValue> = {}
  for (const [name, spec] of Object.entries(schema.properties)) {
    properties[name] = formFieldToJson(spec)
  }
  return {
    type: 'object',
    properties,
    ...(schema.required.length === 0 ? {} : { required: [...schema.required] }),
  }
}

function formFieldSpecs(schema: McpFormSchema): FormFieldSpec[] {
  const required = new Set(schema.required)
  return Object.entries(schema.properties).map(([name, property]) => fieldSpec(name, property, required.has(name)))
}

function mapOptionValue(spec: Extract<FormFieldSpec, { readonly kind: 'single-enum' | 'multi-enum' }>, input: string): string {
  const option = spec.options.find(candidate => candidate.label === input || candidate.value === input)
  if (option === undefined) {
    throw new TypeError('Codex form field ' + JSON.stringify(spec.field.name) + ' has invalid option ' + JSON.stringify(input))
  }
  return option.value
}

function requiredFieldError(spec: FormFieldSpec): TypeError {
  return new TypeError('Codex form is missing required field ' + JSON.stringify(spec.field.name))
}

function formContent(specs: readonly FormFieldSpec[], values: Readonly<Record<string, string | string[]>>): Record<string, JsonValue> {
  const content: Record<string, JsonValue> = {}
  for (const spec of specs) {
    const rawValue = values[spec.field.name]
    if (rawValue === undefined) {
      if (spec.required) throw requiredFieldError(spec)
      continue
    }
    if (spec.kind === 'multi-enum') {
      if (!Array.isArray(rawValue)) {
        throw new TypeError('Codex form field ' + JSON.stringify(spec.field.name) + ' must be an array')
      }
      const valuesArray: readonly string[] = rawValue
      const mapped = valuesArray.map(value => mapOptionValue(spec, value))
      if (mapped.length === 0) {
        if (spec.required) throw requiredFieldError(spec)
        continue
      }
      content[spec.field.name] = mapped
      continue
    }
    if (typeof rawValue !== 'string') {
      throw new TypeError('Codex form field ' + JSON.stringify(spec.field.name) + ' must be a string')
    }
    const value: string = rawValue
    if (value.length === 0) {
      if (spec.required) throw requiredFieldError(spec)
      continue
    }
    switch (spec.kind) {
      case 'string':
        content[spec.field.name] = value
        break
      case 'single-enum':
        content[spec.field.name] = mapOptionValue(spec, value)
        break
      case 'boolean':
        if (value === 'true') content[spec.field.name] = true
        else if (value === 'false') content[spec.field.name] = false
        else throw new TypeError('Codex form field ' + JSON.stringify(spec.field.name) + ' must be true or false')
        break
      case 'number': {
        const parsed = Number(value.trim())
        if (value.trim().length === 0 || !Number.isFinite(parsed)) {
          throw new TypeError('Codex form field ' + JSON.stringify(spec.field.name) + ' must be a finite number')
        }
        content[spec.field.name] = parsed
        break
      }
      case 'integer': {
        const parsed = Number(value.trim())
        if (value.trim().length === 0 || !Number.isInteger(parsed)) {
          throw new TypeError('Codex form field ' + JSON.stringify(spec.field.name) + ' must be an integer')
        }
        content[spec.field.name] = parsed
        break
      }
      default:
        return assertNever(spec)
    }
  }
  return content
}

async function handleElicitation(
  launch: HarnessLaunch,
  params: McpServerElicitationParams,
  signal: AbortSignal,
): Promise<unknown> {
  switch (params.mode) {
    case 'form': {
      const message = params.message.length > 0 ? params.message : params.serverName + ' request'
      if (params.meta.kind === 'mcp-tool-call') {
        const meta = params.meta.meta
        const toolParams = truncate(jsonText(meta.tool_params))
        const descriptionParts = [
          'MCP server: ' + params.serverName,
          'tool: ' + meta.tool_name,
          ...(toolParams === undefined ? [] : [toolParams]),
        ]
        const request: HarnessPermissionRequest = {
          kind: 'permission',
          title: message,
          description: descriptionParts.join('\n'),
          input: {
            server: params.serverName,
            tool: meta.tool_name,
            parameters: meta.tool_params,
          },
          actions: [
            { id: 'allow', label: 'Allow', behavior: 'allow', variant: 'primary' },
            { id: 'deny', label: 'Deny', behavior: 'deny', variant: 'danger' },
          ],
        }
        const response = await launch.interactions.request(request, signal)
        const outcome = permissionOutcome(response)
        if (outcome.kind === 'action') {
          if (outcome.actionId !== 'allow') {
            throw new TypeError('unknown Codex MCP approval action ' + JSON.stringify(outcome.actionId))
          }
          return { action: 'accept', content: {}, _meta: null }
        }
        if (outcome.kind === 'cancel') return { action: 'cancel', content: null, _meta: null }
        return { action: 'decline', content: null, _meta: null }
      }
      const specs = formFieldSpecs(params.requestedSchema)
      if (specs.length === 0) {
        const request: HarnessPermissionRequest = {
          kind: 'permission',
          title: message,
          description: 'MCP server: ' + params.serverName,
          input: jsonObject({ server: params.serverName, requestedSchema: formSchemaToJson(params.requestedSchema) }),
          actions: [
            { id: 'allow', label: 'Allow', behavior: 'allow', variant: 'primary' },
            { id: 'deny', label: 'Deny', behavior: 'deny', variant: 'danger' },
          ],
        }
        const response = await launch.interactions.request(request, signal)
        const outcome = permissionOutcome(response)
        if (outcome.kind === 'action') {
          if (outcome.actionId !== 'allow') {
            throw new TypeError('unknown Codex elicitation action ' + JSON.stringify(outcome.actionId))
          }
          return { action: 'accept', content: {}, _meta: null }
        }
        if (outcome.kind === 'cancel') return { action: 'cancel', content: null, _meta: null }
        return { action: 'decline', content: null, _meta: null }
      }
      const response: HarnessInteractionResponse = await launch.interactions.request({
        kind: 'form',
        title: message,
        fields: specs.map(spec => spec.field),
      }, signal)
      if (response.kind !== 'form') throw new TypeError('Codex expected a form response, got ' + response.kind)
      return { action: 'accept', content: formContent(specs, response.values), _meta: null }
    }
    case 'url':
    case 'openai/form':
    case 'openaiForm':
    case 'openai/userVerification':
      // 协议允许客户端 decline 未支持的 elicitation 模式；这里显式拒绝而非静默放行。
      return { action: 'decline', content: null, _meta: null }
    default:
      return assertNever(params)
  }
}

async function handleLegacyExecApproval(
  launch: HarnessLaunch,
  params: LegacyExecApprovalParams,
  signal: AbortSignal,
): Promise<unknown> {
  const command = params.command.join(' ')
  const descriptionParts: string[] = []
  if (command.length > 0) descriptionParts.push('command: ' + command)
  descriptionParts.push('cwd: ' + params.cwd)
  if (params.reason !== null && params.reason.length > 0) descriptionParts.push('reason: ' + params.reason)
  const request: HarnessPermissionRequest = {
    kind: 'permission',
    title: 'Allow command execution',
    description: descriptionParts.join('\n'),
    input: { command: command.length === 0 ? null : command, cwd: params.cwd, reason: params.reason },
    actions: simpleApprovalActions(),
  }
  const response = await launch.interactions.request(request, signal)
  const decision = simpleApprovalDecision(response)
  switch (decision) {
    case 'acceptForSession': return { decision: 'approved_for_session' }
    case 'accept': return { decision: 'approved' }
    case 'cancel': return { decision: 'abort' }
    case 'decline': return { decision: { denied: { rejection: 'Denied' } } }
    default: return assertNever(decision)
  }
}

async function handleLegacyPatchApproval(
  launch: HarnessLaunch,
  params: LegacyPatchApprovalParams,
  signal: AbortSignal,
): Promise<unknown> {
  const descriptionParts: string[] = []
  if (params.reason !== null && params.reason.length > 0) descriptionParts.push('reason: ' + params.reason)
  if (params.grantRoot !== null) descriptionParts.push('grant root: ' + params.grantRoot)
  const changes = truncate(jsonText(params.fileChanges))
  if (changes !== undefined) descriptionParts.push(changes)
  const request: HarnessPermissionRequest = {
    kind: 'permission',
    title: 'Allow file changes',
    ...(descriptionParts.length === 0 ? {} : { description: descriptionParts.join('\n') }),
    input: { reason: params.reason, grantRoot: params.grantRoot },
    actions: simpleApprovalActions(),
  }
  const response = await launch.interactions.request(request, signal)
  const decision = simpleApprovalDecision(response)
  switch (decision) {
    case 'acceptForSession': return { decision: 'approved_for_session' }
    case 'accept': return { decision: 'approved' }
    case 'cancel': return { decision: 'abort' }
    case 'decline': return { decision: { denied: { rejection: 'Denied' } } }
    default: return assertNever(decision)
  }
}

/** 处理 Codex app-server 发来的全部服务端请求；参数先按协议 schema 解析，未知请求明确报错。 */
export async function handleCodexServerRequest(
  launch: HarnessLaunch,
  method: string,
  rawParams: unknown,
  signal: AbortSignal,
  now: () => number = Date.now,
): Promise<unknown> {
  const combined = AbortSignal.any([launch.signal, signal])
  try {
    switch (method) {
      case 'item/commandExecution/requestApproval':
        return await handleCommandApproval(launch, commandExecutionApprovalParamsSchema.parse(rawParams), combined)
      case 'item/fileChange/requestApproval':
        return await handleFileChangeApproval(launch, fileChangeApprovalParamsSchema.parse(rawParams), combined)
      case 'item/permissions/requestApproval':
        return await handlePermissionsApproval(launch, permissionsApprovalParamsSchema.parse(rawParams), combined)
      case 'item/tool/requestUserInput':
      case 'tool/requestUserInput':
        return await handleUserInput(launch, userInputRequestParamsSchema.parse(rawParams), combined)
      case 'mcpServer/elicitation/request':
        return await handleElicitation(launch, mcpServerElicitationParamsSchema.parse(rawParams), combined)
      case 'execCommandApproval':
        return await handleLegacyExecApproval(launch, legacyExecApprovalParamsSchema.parse(rawParams), combined)
      case 'applyPatchApproval':
        return await handleLegacyPatchApproval(launch, legacyPatchApprovalParamsSchema.parse(rawParams), combined)
      case 'currentTime/read':
        return { currentTimeAt: Math.floor(now() / 1000) }
      default:
        throw new TypeError('unsupported Codex server request: ' + method)
    }
  } catch (error: unknown) {
    if (signal.aborted || launch.signal.aborted) {
      throw new Error('Codex interaction cancelled: ' + messageOfError(error), { cause: error })
    }
    throw error
  }
}
