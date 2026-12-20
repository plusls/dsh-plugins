/** Codex app-server 服务端请求（权限审批、用户提问、MCP elicitation）到 Hub 交互的桥接。 */

import type {
  HarnessFormField,
  HarnessInteractionResponse,
  HarnessLaunch,
  HarnessPermissionAction,
  HarnessPermissionRequest,
  HarnessQuestion,
} from '@plusls/dsh-agent-hub'
import { asRecord, isRecord } from './record.ts'
import { messageOfError } from './translate.ts'

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

function textOfValue(value: unknown): string {
  if (value === undefined) return ''
  try {
    const serialized = JSON.stringify(value)
    return serialized === undefined ? '' : serialized
  } catch {
    return ''
  }
}

type PermissionInput = Exclude<HarnessPermissionRequest['input'], undefined>

function sanitizeInput(value: unknown): PermissionInput | undefined {
  if (value === null) return null
  if (typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (Array.isArray(value)) return value.map(item => sanitizeInput(item) ?? null)
  if (typeof value === 'object') {
    const result: Record<string, PermissionInput> = {}
    for (const [key, item] of Object.entries(value)) {
      const sanitized = sanitizeInput(item)
      if (sanitized !== undefined) result[key] = sanitized
    }
    return result
  }
  return undefined
}

function jsonValueOf(value: unknown): PermissionInput {
  return sanitizeInput(value) ?? null
}

function truncate(text: string, limit = 2000): string | undefined {
  if (text.length === 0 || text === '{}') return undefined
  return text.length <= limit ? text : text.slice(0, limit - 3) + '...'
}

function stringArrayOf(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
    throw new TypeError('Codex ' + field + ' must be an array of strings')
  }
  return [...value]
}

interface NetworkAmendment {
  readonly host: string
  readonly action: 'allow' | 'deny'
}

function networkAmendmentOf(value: unknown, field: string): NetworkAmendment {
  const record = asRecord(value)
  if (record === undefined) throw new TypeError('Codex ' + field + ' must be an object')
  const host = nonEmpty(record['host'])
  if (host === undefined) throw new TypeError('Codex ' + field + '.host must be a non-empty string')
  const action = record['action']
  if (action !== 'allow' && action !== 'deny') {
    throw new TypeError('Codex ' + field + '.action must be allow or deny')
  }
  return { host, action }
}

function availableDecisionsOf(value: unknown): readonly unknown[] | undefined {
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value)) throw new TypeError('Codex availableDecisions must be an array or null')
  return value
}

function hasDecision(available: readonly unknown[] | undefined, name: string): boolean {
  if (available === undefined) return true
  return available.some(entry => typeof entry === 'string'
    ? entry === name
    : isRecord(entry) && Object.hasOwn(entry, name))
}

const COMMAND_DECISION_NAMES = new Set(['accept', 'acceptForSession', 'decline', 'cancel'])

function commandDecisionOptions(available: readonly unknown[] | undefined): {
  readonly execAmendments: string[][]
  readonly networkAmendments: NetworkAmendment[]
} {
  const execAmendments: string[][] = []
  const networkAmendments: NetworkAmendment[] = []
  for (const entry of available ?? []) {
    if (typeof entry === 'string') {
      if (!COMMAND_DECISION_NAMES.has(entry)) {
        throw new TypeError('unknown Codex command approval decision ' + JSON.stringify(entry))
      }
      continue
    }
    const record = asRecord(entry)
    if (record === undefined) throw new TypeError('Codex command approval decision must be a string or object')
    const keys = Object.keys(record)
    if (keys.length !== 1) throw new TypeError('Codex command approval decision object must have one key')
    if (keys[0] === 'acceptWithExecpolicyAmendment') {
      const inner = asRecord(record['acceptWithExecpolicyAmendment'])
      if (inner === undefined) throw new TypeError('acceptWithExecpolicyAmendment must be an object')
      execAmendments.push(stringArrayOf(inner['execpolicy_amendment'], 'execpolicy_amendment'))
    } else if (keys[0] === 'applyNetworkPolicyAmendment') {
      const inner = asRecord(record['applyNetworkPolicyAmendment'])
      if (inner === undefined) throw new TypeError('applyNetworkPolicyAmendment must be an object')
      networkAmendments.push(networkAmendmentOf(inner['network_policy_amendment'], 'network_policy_amendment'))
    } else {
      throw new TypeError('unknown Codex command approval decision ' + JSON.stringify(keys[0]))
    }
  }
  return { execAmendments, networkAmendments }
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

interface CommandApprovalActionMap {
  readonly actions: HarnessPermissionAction[]
  readonly execAmendments: ReadonlyMap<string, string[]>
  readonly networkAmendments: ReadonlyMap<string, NetworkAmendment>
}

function commandApprovalActions(
  available: readonly unknown[] | undefined,
  proposedExec: string[] | undefined,
  proposedNetwork: readonly NetworkAmendment[],
): CommandApprovalActionMap {
  const parsed = commandDecisionOptions(available)
  const execAmendments = [...parsed.execAmendments]
  if (execAmendments.length === 0 && proposedExec !== undefined
    && hasDecision(available, 'acceptWithExecpolicyAmendment')) {
    execAmendments.push(proposedExec)
  }
  const networkAmendments = [...parsed.networkAmendments]
  if (networkAmendments.length === 0 && proposedNetwork.length > 0
    && hasDecision(available, 'applyNetworkPolicyAmendment')) {
    networkAmendments.push(...proposedNetwork)
  }
  const usedLabels = new Set<string>()
  const actions: HarnessPermissionAction[] = [
    { id: 'allow', label: uniqueLabel('Allow', usedLabels), behavior: 'allow', variant: 'primary' },
  ]
  if (hasDecision(available, 'acceptForSession')) {
    actions.push({ id: 'allow-session', label: uniqueLabel('Allow for session', usedLabels), behavior: 'allow', variant: 'secondary' })
  }
  const execActions = new Map<string, string[]>()
  for (const [index, amendment] of execAmendments.entries()) {
    const id = 'allow-execpolicy-' + String(index)
    const label = uniqueLabel('Allow and remember rule: ' + amendment.join(' '), usedLabels)
    actions.push({ id, label, behavior: 'allow', variant: 'secondary' })
    execActions.set(id, amendment)
  }
  const networkActions = new Map<string, NetworkAmendment>()
  for (const [index, amendment] of networkAmendments.entries()) {
    if (amendment.action !== 'allow') continue
    const id = 'allow-network-' + String(index)
    const label = uniqueLabel('Allow network access to ' + amendment.host, usedLabels)
    actions.push({ id, label, behavior: 'allow', variant: 'secondary' })
    networkActions.set(id, amendment)
  }
  actions.push({ id: 'deny', label: uniqueLabel('Deny', usedLabels), behavior: 'deny', variant: 'danger' })
  return { actions, execAmendments: execActions, networkAmendments: networkActions }
}

function simpleApprovalActions(): HarnessPermissionAction[] {
  return [
    { id: 'allow', label: 'Allow', behavior: 'allow', variant: 'primary' },
    { id: 'allow-session', label: 'Allow for session', behavior: 'allow', variant: 'secondary' },
    { id: 'deny', label: 'Deny', behavior: 'deny', variant: 'danger' },
  ]
}

interface QuestionBlock {
  readonly id: string
  readonly question: string
  readonly header?: string
  readonly isSecret: boolean
  readonly options?: readonly { readonly label: string; readonly description?: string }[]
}

function parseQuestions(raw: unknown): QuestionBlock[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new TypeError('Codex requestUserInput has no questions')
  const questions: QuestionBlock[] = []
  for (const entry of raw) {
    const record = asRecord(entry)
    if (record === undefined) throw new TypeError('Codex question must be an object')
    const id = nonEmptyStringField(record, 'id')
    const question = nonEmptyStringField(record, 'question')
    const headerValue = record['header']
    if (headerValue !== undefined && typeof headerValue !== 'string') {
      throw new TypeError('Codex question header must be a string')
    }
    if (typeof record['isSecret'] !== 'boolean') {
      throw new TypeError('Codex question isSecret must be a boolean')
    }
    if (typeof record['isOther'] !== 'boolean') {
      throw new TypeError('Codex question isOther must be a boolean')
    }
    const rawOptions = record['options']
    let options: { label: string; description?: string }[] | undefined
    if (rawOptions !== null && rawOptions !== undefined) {
      if (!Array.isArray(rawOptions)) throw new TypeError('Codex question options must be an array or null')
      options = []
      for (const option of rawOptions) {
        const optionRecord = asRecord(option)
        if (optionRecord === undefined) throw new TypeError('Codex question option must be an object')
        const label = nonEmptyStringField(optionRecord, 'label')
        const description = optionRecord['description']
        if (description !== undefined && typeof description !== 'string') {
          throw new TypeError('Codex question option description must be a string')
        }
        options.push({
          label,
          ...(description === undefined || description.length === 0 ? {} : { description }),
        })
      }
    }
    const header = headerValue === undefined || headerValue.length === 0 ? undefined : headerValue
    questions.push({
      id,
      question,
      ...(header === undefined ? {} : { header }),
      isSecret: record['isSecret'],
      ...(options === undefined ? {} : { options }),
    })
  }
  return questions
}

function nonEmptyStringField(record: Readonly<Record<string, unknown>>, field: string): string {
  const value = nonEmpty(record[field])
  if (value === undefined) throw new TypeError('Codex field ' + field + ' must be a non-empty string')
  return value
}

function answerParts(answer: { readonly selected: readonly string[]; readonly custom?: string | undefined }): string[] {
  const parts: string[] = []
  for (const selected of answer.selected) {
    if (selected.trim().length > 0) parts.push(selected)
  }
  if (answer.custom !== undefined && answer.custom.trim().length > 0) parts.push(answer.custom)
  return parts
}

type PermissionOutcome =
  | { readonly kind: 'action'; readonly actionId: string }
  | { readonly kind: 'deny' }
  | { readonly kind: 'cancel' }

function permissionOutcome(response: HarnessInteractionResponse): PermissionOutcome {
  if (response.kind !== 'permission') throw new TypeError('Codex expected a permission response, got ' + response.kind)
  switch (response.decision) {
    case 'allowed-once':
      return { kind: 'action', actionId: response.actionId }
    case 'rejected':
      return { kind: 'deny' }
    case 'cancelled':
    case 'unavailable':
      return { kind: 'cancel' }
    default:
      throw new TypeError('unknown permission decision')
  }
}

function simpleApprovalDecision(response: HarnessInteractionResponse): string {
  const outcome = permissionOutcome(response)
  if (outcome.kind === 'cancel') return 'cancel'
  if (outcome.kind === 'deny') return 'decline'
  if (outcome.actionId === 'allow') return 'accept'
  if (outcome.actionId === 'allow-session') return 'acceptForSession'
  throw new TypeError('unknown Codex approval action ' + JSON.stringify(outcome.actionId))
}

async function handleCommandApproval(launch: HarnessLaunch, params: Readonly<Record<string, unknown>>, signal: AbortSignal): Promise<unknown> {
  const command = nonEmpty(params['command'])
  const cwd = nonEmpty(params['cwd'])
  const reason = nonEmpty(params['reason'])
  const available = availableDecisionsOf(params['availableDecisions'])
  const rawProposedExec = params['proposedExecpolicyAmendment']
  const proposedExec = rawProposedExec === undefined || rawProposedExec === null
    ? undefined
    : stringArrayOf(rawProposedExec, 'proposedExecpolicyAmendment')
  const rawProposedNetwork = params['proposedNetworkPolicyAmendments']
  let proposedNetwork: NetworkAmendment[] = []
  if (rawProposedNetwork !== undefined && rawProposedNetwork !== null) {
    if (!Array.isArray(rawProposedNetwork)) throw new TypeError('Codex proposedNetworkPolicyAmendments must be an array')
    proposedNetwork = rawProposedNetwork.map(entry => networkAmendmentOf(entry, 'proposedNetworkPolicyAmendments'))
  }
  const networkContextRaw = params['networkApprovalContext']
  let networkContext: Readonly<Record<string, unknown>> | undefined
  if (networkContextRaw !== undefined && networkContextRaw !== null) {
    const record = asRecord(networkContextRaw)
    if (record === undefined) throw new TypeError('Codex networkApprovalContext must be an object')
    nonEmptyStringField(record, 'host')
    nonEmptyStringField(record, 'protocol')
    networkContext = record
  }
  const additionalPermissionsRaw = params['additionalPermissions']
  let additionalPermissions: Readonly<Record<string, unknown>> | undefined
  if (additionalPermissionsRaw !== undefined && additionalPermissionsRaw !== null) {
    additionalPermissions = asRecord(additionalPermissionsRaw)
    if (additionalPermissions === undefined) throw new TypeError('Codex additionalPermissions must be an object')
  }
  const actionMap = commandApprovalActions(available, proposedExec, proposedNetwork)
  const descriptionParts: string[] = []
  if (command !== undefined) descriptionParts.push('command: ' + command)
  if (cwd !== undefined) descriptionParts.push('cwd: ' + cwd)
  if (reason !== undefined) descriptionParts.push('reason: ' + reason)
  if (networkContext !== undefined) {
    descriptionParts.push('network: ' + String(networkContext['protocol']) + '://' + String(networkContext['host']))
  }
  const additional = truncate(textOfValue(additionalPermissions))
  if (additional !== undefined) descriptionParts.push('additional permissions: ' + additional)
  const args = truncate(textOfValue(params['commandActions']))
  if (args !== undefined) descriptionParts.push(args)
  const request: HarnessPermissionRequest = {
    kind: 'permission',
    title: 'Allow command execution',
    ...(descriptionParts.length === 0 ? {} : { description: descriptionParts.join('\n') }),
    input: jsonValueOf({
      command: command ?? null,
      cwd: cwd ?? null,
      reason: reason ?? null,
      kind: typeof params['kind'] === 'string' ? params['kind'] : null,
      networkApprovalContext: networkContext ?? null,
      additionalPermissions: additionalPermissions ?? null,
    }),
    actions: actionMap.actions,
  }
  const response = await launch.interactions.request(request, signal)
  const outcome = permissionOutcome(response)
  if (outcome.kind === 'cancel') return { decision: 'cancel' }
  if (outcome.kind === 'deny') return { decision: 'decline' }
  if (outcome.actionId === 'allow') return { decision: 'accept' }
  if (outcome.actionId === 'allow-session') return { decision: 'acceptForSession' }
  const execAmendment = actionMap.execAmendments.get(outcome.actionId)
  if (execAmendment !== undefined) {
    return { decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: execAmendment } } }
  }
  const networkAmendment = actionMap.networkAmendments.get(outcome.actionId)
  if (networkAmendment !== undefined) {
    return { decision: { applyNetworkPolicyAmendment: { network_policy_amendment: networkAmendment } } }
  }
  throw new TypeError('unknown Codex command approval action ' + JSON.stringify(outcome.actionId))
}

async function handleFileChangeApproval(launch: HarnessLaunch, params: Readonly<Record<string, unknown>>, signal: AbortSignal): Promise<unknown> {
  const reason = nonEmpty(params['reason'])
  const grantRoot = nonEmpty(params['grantRoot'])
  const descriptionParts: string[] = []
  if (reason !== undefined) descriptionParts.push('reason: ' + reason)
  if (grantRoot !== undefined) descriptionParts.push('grant root: ' + grantRoot)
  const request: HarnessPermissionRequest = {
    kind: 'permission',
    title: 'Allow file changes',
    ...(descriptionParts.length === 0 ? {} : { description: descriptionParts.join('\n') }),
    input: { reason: reason ?? null, grantRoot: grantRoot ?? null },
    actions: simpleApprovalActions(),
  }
  const response = await launch.interactions.request(request, signal)
  return { decision: simpleApprovalDecision(response) }
}

function grantedProfile(permissions: unknown): Record<string, unknown> {
  const record = asRecord(permissions)
  if (record === undefined) return {}
  const result: Record<string, unknown> = {}
  if (record['network'] !== null && record['network'] !== undefined) result['network'] = record['network']
  if (record['fileSystem'] !== null && record['fileSystem'] !== undefined) result['fileSystem'] = record['fileSystem']
  return result
}

async function handlePermissionsApproval(launch: HarnessLaunch, params: Readonly<Record<string, unknown>>, signal: AbortSignal): Promise<unknown> {
  const reason = nonEmpty(params['reason'])
  const description = textOfValue(params['permissions'])
  const request: HarnessPermissionRequest = {
    kind: 'permission',
    title: 'Allow additional permissions',
    ...(reason === undefined && description.length === 0 ? {} : {
      description: [reason, description].filter((part): part is string => part !== undefined && part.length > 0).join('\n'),
    }),
    input: jsonValueOf({
      permissions: params['permissions'] ?? null,
      reason: reason ?? null,
      cwd: typeof params['cwd'] === 'string' ? params['cwd'] : null,
    }),
    actions: simpleApprovalActions(),
  }
  const response = await launch.interactions.request(request, signal)
  const outcome = permissionOutcome(response)
  if (outcome.kind !== 'action') throw new Error('Additional permissions were denied')
  if (outcome.actionId !== 'allow' && outcome.actionId !== 'allow-session') {
    throw new TypeError('unknown Codex permission approval action ' + JSON.stringify(outcome.actionId))
  }
  return {
    permissions: grantedProfile(params['permissions']),
    scope: outcome.actionId === 'allow-session' ? 'session' : 'turn',
  }
}

async function handleUserInput(launch: HarnessLaunch, params: Readonly<Record<string, unknown>>, signal: AbortSignal): Promise<unknown> {
  const questions = parseQuestions(params['questions'])
  if (questions.some(question => question.isSecret)) {
    throw new Error('Codex secret user input is not supported by Hub questions')
  }
  const hubQuestions: HarnessQuestion[] = questions.map(question => ({
    id: question.id,
    question: question.question,
    ...(question.header === undefined ? {} : { header: question.header }),
    ...(question.options === undefined
      ? {}
      : {
        options: question.options.map(option => ({
          label: option.label,
          ...(option.description === undefined ? {} : { description: option.description }),
        })),
      }),
  }))
  const response = await launch.interactions.request({ kind: 'questions', questions: hubQuestions }, signal)
  if (response.kind !== 'questions') throw new TypeError('Codex expected a questions response, got ' + response.kind)
  const answers: Record<string, { answers: string[] }> = {}
  for (const question of questions) {
    const answer = response.answers.find(entry => entry.id === question.id)
    answers[question.id] = { answers: answer === undefined ? [] : answerParts(answer) }
  }
  return { answers }
}

interface FormOption {
  readonly label: string
  readonly value: string
}

type FormFieldKind = 'string' | 'number' | 'integer' | 'boolean' | 'enum' | 'multi-enum'

interface FormFieldSpec {
  readonly field: HarnessFormField
  readonly kind: FormFieldKind
  readonly required: boolean
  readonly options?: readonly FormOption[]
}

function parseConstOptions(raw: unknown): FormOption[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const options: FormOption[] = []
  const usedLabels = new Set<string>()
  for (const entry of raw) {
    const record = asRecord(entry)
    if (record === undefined) return undefined
    const value = record['const']
    const title = record['title']
    if (typeof value !== 'string' || typeof title !== 'string' || title.length === 0) return undefined
    options.push({ label: uniqueLabel(title, usedLabels), value })
  }
  return options
}

function parseStringEnum(raw: unknown, rawNames: unknown): FormOption[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0 || raw.some(item => typeof item !== 'string')) return undefined
  let names: readonly string[] | undefined
  if (rawNames !== undefined) {
    if (!Array.isArray(rawNames) || rawNames.some(item => typeof item !== 'string')) return undefined
    names = rawNames
  }
  const options: FormOption[] = []
  const usedLabels = new Set<string>()
  for (const [index, value] of raw.entries()) {
    const name = names?.[index]
    const label = name === undefined || name.length === 0 ? value : name
    options.push({ label: uniqueLabel(label, usedLabels), value })
  }
  return options
}

function parseFormSchema(schema: unknown): FormFieldSpec[] | undefined {
  const record = asRecord(schema)
  if (record === undefined || record['type'] !== 'object') return undefined
  const properties = asRecord(record['properties'])
  if (properties === undefined) return undefined
  let requiredNames: Set<string>
  if (record['required'] === undefined) requiredNames = new Set()
  else {
    if (!Array.isArray(record['required']) || record['required'].some(name => typeof name !== 'string')) return undefined
    requiredNames = new Set(record['required'])
  }
  const specs: FormFieldSpec[] = []
  for (const [name, raw] of Object.entries(properties)) {
    const prop = asRecord(raw)
    if (prop === undefined) return undefined
    const title = prop['title']
    const description = prop['description']
    if (title !== undefined && typeof title !== 'string') return undefined
    if (description !== undefined && typeof description !== 'string') return undefined
    let kind: FormFieldKind
    let options: FormOption[] | undefined
    if (prop['type'] === 'array') {
      const items = asRecord(prop['items'])
      if (items === undefined) return undefined
      if (items['type'] !== undefined && items['type'] !== 'string') return undefined
      options = parseConstOptions(items['anyOf']) ?? parseStringEnum(items['enum'], undefined)
      if (options === undefined) return undefined
      kind = 'multi-enum'
    } else if (prop['oneOf'] !== undefined) {
      options = parseConstOptions(prop['oneOf'])
      if (options === undefined) return undefined
      kind = 'enum'
    } else if (prop['enum'] !== undefined) {
      options = parseStringEnum(prop['enum'], prop['enumNames'])
      if (options === undefined) return undefined
      kind = 'enum'
    } else {
      switch (prop['type']) {
        case 'string': kind = 'string'; break
        case 'number': kind = 'number'; break
        case 'integer': kind = 'integer'; break
        case 'boolean':
          kind = 'boolean'
          options = [{ label: 'true', value: 'true' }, { label: 'false', value: 'false' }]
          break
        default:
          return undefined
      }
    }
    const label = nonEmpty(title) ?? nonEmpty(description) ?? name
    const field: HarnessFormField = {
      name,
      label,
      ...(nonEmpty(description) === undefined ? {} : { description: nonEmpty(description) }),
      ...(requiredNames.has(name) ? { required: true } : {}),
      ...(options === undefined ? {} : { options: options.map(option => ({ label: option.label })) }),
      ...(kind === 'multi-enum' ? { multiple: true } : {}),
    }
    specs.push({
      field,
      kind,
      required: requiredNames.has(name),
      ...(options === undefined ? {} : { options }),
    })
  }
  return specs
}

function mapOptionValue(spec: FormFieldSpec, input: string): string {
  if (spec.options === undefined) return input
  const option = spec.options.find(candidate => candidate.label === input || candidate.value === input)
  if (option === undefined) {
    throw new TypeError('Codex form field ' + JSON.stringify(spec.field.name) + ' has invalid option ' + JSON.stringify(input))
  }
  return option.value
}

function formContent(specs: readonly FormFieldSpec[], values: Readonly<Record<string, string | readonly string[]>>): Record<string, unknown> {
  const content: Record<string, unknown> = {}
  for (const spec of specs) {
    const rawValue = values[spec.field.name]
    if (rawValue === undefined) {
      if (spec.required) throw new TypeError('Codex form is missing required field ' + JSON.stringify(spec.field.name))
      continue
    }
    if (spec.kind === 'multi-enum') {
      if (!Array.isArray(rawValue)) {
        throw new TypeError('Codex form field ' + JSON.stringify(spec.field.name) + ' must be an array')
      }
      const mapped = rawValue.map(value => mapOptionValue(spec, value))
      if (mapped.length === 0) {
        if (spec.required) throw new TypeError('Codex form is missing required field ' + JSON.stringify(spec.field.name))
        continue
      }
      content[spec.field.name] = mapped
      continue
    }
    if (typeof rawValue !== 'string') {
      throw new TypeError('Codex form field ' + JSON.stringify(spec.field.name) + ' must be a string')
    }
    const value = rawValue
    if (value.length === 0) {
      if (spec.required) throw new TypeError('Codex form is missing required field ' + JSON.stringify(spec.field.name))
      continue
    }
    switch (spec.kind) {
      case 'string':
        content[spec.field.name] = value
        break
      case 'enum':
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
      default: {
        const exhaustive: never = spec.kind
        throw new TypeError('unknown form field kind ' + String(exhaustive))
      }
    }
  }
  return content
}

async function handleElicitation(launch: HarnessLaunch, params: Readonly<Record<string, unknown>>, signal: AbortSignal): Promise<unknown> {
  const serverName = nonEmpty(params['serverName'])
  if (serverName === undefined) throw new TypeError('Codex elicitation serverName must be a non-empty string')
  const mode = params['mode']
  const messageRaw = params['message']
  if (messageRaw !== undefined && typeof messageRaw !== 'string') {
    throw new TypeError('Codex elicitation message must be a string')
  }
  const message = nonEmpty(messageRaw)
  const meta = asRecord(params['_meta'])
  if (mode === 'form' && meta !== undefined && meta['codex_approval_kind'] === 'mcp_tool_call') {
    const toolName = nonEmpty(meta['tool_name'])
    if (toolName === undefined) throw new TypeError('Codex MCP approval is missing tool_name')
    const toolParams = truncate(textOfValue(meta['tool_params']))
    const descriptionParts = [
      'MCP server: ' + serverName,
      'tool: ' + toolName,
      ...(toolParams === undefined ? [] : [toolParams]),
    ]
    const request: HarnessPermissionRequest = {
      kind: 'permission',
      title: message ?? 'Allow ' + serverName + ' MCP tool ' + toolName,
      description: descriptionParts.join('\n'),
      input: jsonValueOf({ server: serverName, tool: toolName, parameters: meta['tool_params'] ?? null }),
      actions: [
        { id: 'allow', label: 'Allow', behavior: 'allow', variant: 'primary' },
        { id: 'deny', label: 'Deny', behavior: 'deny', variant: 'danger' },
      ],
    }
    const response = await launch.interactions.request(request, signal)
    const outcome = permissionOutcome(response)
    if (outcome.kind === 'action') {
      if (outcome.actionId !== 'allow') throw new TypeError('unknown Codex MCP approval action ' + JSON.stringify(outcome.actionId))
      return { action: 'accept', content: {}, _meta: null }
    }
    if (outcome.kind === 'cancel') return { action: 'cancel', content: null, _meta: null }
    return { action: 'decline', content: null, _meta: null }
  }
  if (mode === 'form') {
    const specs = parseFormSchema(params['requestedSchema'])
    if (specs === undefined) return { action: 'decline', content: null, _meta: null }
    if (specs.length === 0) {
      const request: HarnessPermissionRequest = {
        kind: 'permission',
        title: message ?? serverName + ' request',
        description: 'MCP server: ' + serverName,
        input: jsonValueOf({ server: serverName, requestedSchema: params['requestedSchema'] ?? null }),
        actions: [
          { id: 'allow', label: 'Allow', behavior: 'allow', variant: 'primary' },
          { id: 'deny', label: 'Deny', behavior: 'deny', variant: 'danger' },
        ],
      }
      const response = await launch.interactions.request(request, signal)
      const outcome = permissionOutcome(response)
      if (outcome.kind === 'action') {
        if (outcome.actionId !== 'allow') throw new TypeError('unknown Codex elicitation action ' + JSON.stringify(outcome.actionId))
        return { action: 'accept', content: {}, _meta: null }
      }
      if (outcome.kind === 'cancel') return { action: 'cancel', content: null, _meta: null }
      return { action: 'decline', content: null, _meta: null }
    }
    const response: HarnessInteractionResponse = await launch.interactions.request({
      kind: 'form',
      title: message ?? serverName + ' request',
      fields: specs.map(spec => spec.field),
    }, signal)
    if (response.kind !== 'form') throw new TypeError('Codex expected a form response, got ' + response.kind)
    return { action: 'accept', content: formContent(specs, response.values), _meta: null }
  }
  // url、openai/userVerification、openaiForm 等模式未接入 Hub 交互，明确拒绝而不是静默放行。
  return { action: 'decline', content: null, _meta: null }
}

async function handleLegacyExecApproval(launch: HarnessLaunch, params: Readonly<Record<string, unknown>>, signal: AbortSignal): Promise<unknown> {
  const rawCommand = params['command']
  if (!Array.isArray(rawCommand) || rawCommand.some(part => typeof part !== 'string')) {
    throw new TypeError('Codex legacy command approval command must be an array of strings')
  }
  const command = rawCommand.join(' ')
  const cwd = nonEmpty(params['cwd'])
  const reason = nonEmpty(params['reason'])
  const descriptionParts: string[] = []
  if (command.length > 0) descriptionParts.push('command: ' + command)
  if (cwd !== undefined) descriptionParts.push('cwd: ' + cwd)
  if (reason !== undefined) descriptionParts.push('reason: ' + reason)
  const request: HarnessPermissionRequest = {
    kind: 'permission',
    title: 'Allow command execution',
    ...(descriptionParts.length === 0 ? {} : { description: descriptionParts.join('\n') }),
    input: { command: command.length === 0 ? null : command, cwd: cwd ?? null, reason: reason ?? null },
    actions: simpleApprovalActions(),
  }
  const response = await launch.interactions.request(request, signal)
  const decision = simpleApprovalDecision(response)
  if (decision === 'acceptForSession') return { decision: 'approved_for_session' }
  if (decision === 'accept') return { decision: 'approved' }
  if (decision === 'cancel') return { decision: 'abort' }
  return { decision: { denied: { rejection: 'Denied' } } }
}

async function handleLegacyPatchApproval(launch: HarnessLaunch, params: Readonly<Record<string, unknown>>, signal: AbortSignal): Promise<unknown> {
  const reason = nonEmpty(params['reason'])
  const grantRoot = nonEmpty(params['grantRoot'])
  const changes = textOfValue(params['fileChanges'])
  const descriptionParts: string[] = []
  if (reason !== undefined) descriptionParts.push('reason: ' + reason)
  if (grantRoot !== undefined) descriptionParts.push('grant root: ' + grantRoot)
  const truncated = truncate(changes)
  if (truncated !== undefined) descriptionParts.push(truncated)
  const request: HarnessPermissionRequest = {
    kind: 'permission',
    title: 'Allow file changes',
    ...(descriptionParts.length === 0 ? {} : { description: descriptionParts.join('\n') }),
    input: { reason: reason ?? null, grantRoot: grantRoot ?? null },
    actions: simpleApprovalActions(),
  }
  const response = await launch.interactions.request(request, signal)
  const decision = simpleApprovalDecision(response)
  if (decision === 'acceptForSession') return { decision: 'approved_for_session' }
  if (decision === 'accept') return { decision: 'approved' }
  if (decision === 'cancel') return { decision: 'abort' }
  return { decision: { denied: { rejection: 'Denied' } } }
}

/** 处理 Codex app-server 发来的全部服务端请求；未知请求明确报错。 */
export async function handleCodexServerRequest(
  launch: HarnessLaunch,
  method: string,
  rawParams: unknown,
  signal: AbortSignal,
  now: () => number = Date.now,
): Promise<unknown> {
  const params = asRecord(rawParams)
  if (params === undefined) throw new TypeError('Codex server request params must be an object')
  const combined = AbortSignal.any([launch.signal, signal])
  try {
    switch (method) {
      case 'item/commandExecution/requestApproval':
        return await handleCommandApproval(launch, params, combined)
      case 'item/fileChange/requestApproval':
        return await handleFileChangeApproval(launch, params, combined)
      case 'item/permissions/requestApproval':
        return await handlePermissionsApproval(launch, params, combined)
      case 'item/tool/requestUserInput':
      case 'tool/requestUserInput':
        return await handleUserInput(launch, params, combined)
      case 'mcpServer/elicitation/request':
        return await handleElicitation(launch, params, combined)
      case 'execCommandApproval':
        return await handleLegacyExecApproval(launch, params, combined)
      case 'applyPatchApproval':
        return await handleLegacyPatchApproval(launch, params, combined)
      case 'currentTime/read':
        return { currentTimeAt: Math.floor(now() / 1000) }
      default:
        throw new TypeError('unsupported Codex server request: ' + method)
    }
  } catch (error: unknown) {
    if (signal.aborted || launch.signal.aborted) throw new Error('Codex interaction cancelled: ' + messageOfError(error), { cause: error })
    throw error
  }
}