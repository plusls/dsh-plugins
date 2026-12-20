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

function textOfRecord(value: unknown): string {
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

function hasDecision(available: unknown, name: string): boolean {
  if (!Array.isArray(available)) return true
  return available.some(entry => typeof entry === 'string'
    ? entry === name
    : isRecord(entry) && Object.hasOwn(entry, name))
}

function permissionActions(
  available: unknown,
  extraAllows: readonly { readonly id: string; readonly label: string }[] = [],
): HarnessPermissionAction[] {
  const actions: HarnessPermissionAction[] = [
    { id: 'allow', label: 'Allow', behavior: 'allow', variant: 'primary' },
  ]
  if (hasDecision(available, 'acceptForSession')) {
    actions.push({ id: 'allow-session', label: 'Allow for session', behavior: 'allow', variant: 'secondary' })
  }
  for (const extra of extraAllows) {
    actions.push({ id: extra.id, label: extra.label, behavior: 'allow', variant: 'secondary' })
  }
  actions.push({ id: 'deny', label: 'Deny', behavior: 'deny', variant: 'danger' })
  return actions
}

interface QuestionBlock {
  readonly id: string
  readonly question: string
  readonly header?: string
  readonly options?: readonly { readonly label: string; readonly description?: string }[]
}

function parseQuestions(raw: unknown): QuestionBlock[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const questions: QuestionBlock[] = []
  for (const entry of raw) {
    const record = asRecord(entry)
    if (record === undefined) return undefined
    const id = nonEmpty(record['id'])
    const question = nonEmpty(record['question'])
    if (id === undefined || question === undefined) return undefined
    const header = nonEmpty(record['header'])
    const rawOptions = record['options']
    let options: { label: string; description?: string }[] | undefined
    if (Array.isArray(rawOptions)) {
      options = []
      for (const option of rawOptions) {
        const optionRecord = asRecord(option)
        const label = optionRecord === undefined ? undefined : nonEmpty(optionRecord['label'])
        if (label === undefined) return undefined
        const description = nonEmpty(optionRecord?.['description'])
        options.push({ label, ...(description === undefined ? {} : { description }) })
      }
    }
    questions.push({
      id,
      question,
      ...(header === undefined ? {} : { header }),
      ...(options === undefined ? {} : { options }),
    })
  }
  return questions
}

function answerParts(answer: { readonly selected: readonly string[]; readonly custom?: string | undefined }): string[] {
  const parts: string[] = []
  for (const selected of answer.selected) {
    if (selected.trim().length > 0) parts.push(selected)
  }
  if (answer.custom !== undefined && answer.custom.trim().length > 0) parts.push(answer.custom)
  return parts
}

async function requestPermission(
  launch: HarnessLaunch,
  request: HarnessPermissionRequest,
  signal: AbortSignal,
): Promise<HarnessInteractionResponse> {
  return await launch.interactions.request(request, signal)
}

function permissionDecision(response: HarnessInteractionResponse): 'allow-session' | 'allow' | 'deny' | 'cancel' {
  if (response.kind !== 'permission') return 'deny'
  switch (response.decision) {
    case 'allowed-once':
      return response.actionId === 'allow-session' ? 'allow-session' : 'allow'
    case 'rejected':
      return 'deny'
    case 'cancelled':
    case 'unavailable':
      return 'cancel'
    default:
      return 'deny'
  }
}

async function handleCommandApproval(launch: HarnessLaunch, params: Readonly<Record<string, unknown>>, signal: AbortSignal): Promise<unknown> {
  const command = nonEmpty(params['command'])
  const cwd = nonEmpty(params['cwd'])
  const reason = nonEmpty(params['reason'])
  const available = params['availableDecisions']
  const proposedExec = asRecord(params['proposedExecpolicyAmendment'])
  const proposedNetwork = Array.isArray(params['proposedNetworkPolicyAmendments']) ? params['proposedNetworkPolicyAmendments'] : []
  const extra: { id: string; label: string }[] = []
  if (proposedExec !== undefined && hasDecision(available, 'acceptWithExecpolicyAmendment')) {
    extra.push({ id: 'allow-execpolicy', label: 'Allow and remember rule' })
  }
  if (proposedNetwork.length > 0 && hasDecision(available, 'applyNetworkPolicyAmendment')) {
    extra.push({ id: 'allow-network', label: 'Allow network for session' })
  }
  const descriptionParts: string[] = []
  if (command !== undefined) descriptionParts.push('command: ' + command)
  if (cwd !== undefined) descriptionParts.push('cwd: ' + cwd)
  if (reason !== undefined) descriptionParts.push('reason: ' + reason)
  const args = truncate(textOfRecord(params['commandActions']))
  if (args !== undefined) descriptionParts.push(args)
  const request: HarnessPermissionRequest = {
    kind: 'permission',
    title: 'Allow command execution',
    ...(descriptionParts.length === 0 ? {} : { description: descriptionParts.join('\n') }),
    input: {
      command: command ?? null,
      cwd: cwd ?? null,
      reason: reason ?? null,
      kind: typeof params['kind'] === 'string' ? params['kind'] : null,
    },
    actions: permissionActions(available, extra),
  }
  const response = await requestPermission(launch, request, signal)
  const decision = permissionDecision(response)
  if (decision === 'cancel') return { decision: 'cancel' }
  if (decision === 'deny') return { decision: 'decline' }
  if (decision === 'allow-session') return { decision: 'acceptForSession' }
  if (response.kind === 'permission' && response.decision === 'allowed-once') {
    if (response.actionId === 'allow-execpolicy' && proposedExec !== undefined) {
      return { decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: proposedExec } } }
    }
    if (response.actionId === 'allow-network' && proposedNetwork.length > 0) {
      return { decision: { applyNetworkPolicyAmendment: { network_policy_amendment: proposedNetwork[0] } } }
    }
  }
  return { decision: 'accept' }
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
    actions: permissionActions(undefined),
  }
  const response = await requestPermission(launch, request, signal)
  const decision = permissionDecision(response)
  if (decision === 'cancel') return { decision: 'cancel' }
  if (decision === 'deny') return { decision: 'decline' }
  return { decision: decision === 'allow-session' ? 'acceptForSession' : 'accept' }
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
  const description = textOfRecord(params['permissions'])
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
    actions: [
      { id: 'allow', label: 'Allow', behavior: 'allow', variant: 'primary' },
      { id: 'allow-session', label: 'Allow for session', behavior: 'allow', variant: 'secondary' },
      { id: 'deny', label: 'Deny', behavior: 'deny', variant: 'danger' },
    ],
  }
  const response = await requestPermission(launch, request, signal)
  const decision = permissionDecision(response)
  if (decision === 'deny' || decision === 'cancel') throw new Error('Additional permissions were denied')
  return {
    permissions: grantedProfile(params['permissions']),
    scope: decision === 'allow-session' ? 'session' : 'turn',
  }
}

async function handleUserInput(launch: HarnessLaunch, params: Readonly<Record<string, unknown>>, signal: AbortSignal): Promise<unknown> {
  const questions = parseQuestions(params['questions'])
  if (questions === undefined) return { answers: {} }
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
  try {
    const response = await launch.interactions.request({ kind: 'questions', questions: hubQuestions }, signal)
    if (response.kind !== 'questions') return { answers: {} }
    const answers: Record<string, { answers: string[] }> = {}
    for (const question of questions) {
      const answer = response.answers.find(entry => entry.id === question.id)
      answers[question.id] = { answers: answer === undefined ? [] : answerParts(answer) }
    }
    return { answers }
  } catch {
    return { answers: {} }
  }
}

function formFields(schema: unknown): HarnessFormField[] | undefined {
  const record = asRecord(schema)
  if (record === undefined) return undefined
  const properties = asRecord(record['properties'])
  if (properties === undefined) return undefined
  const required = new Set(Array.isArray(record['required']) ? record['required'].filter((name): name is string => typeof name === 'string') : [])
  const fields: HarnessFormField[] = []
  for (const [name, raw] of Object.entries(properties)) {
    const prop = asRecord(raw)
    if (prop === undefined) continue
    const label = nonEmpty(prop['title']) ?? nonEmpty(prop['description']) ?? name
    const description = nonEmpty(prop['description'])
    const type = prop['type']
    const rawEnum = Array.isArray(prop['enum']) ? prop['enum'].filter((item): item is string => typeof item === 'string') : []
    const options = rawEnum.length > 0
      ? rawEnum.map(optionLabel => ({ label: optionLabel }))
      : type === 'boolean'
        ? [{ label: 'true' }, { label: 'false' }]
        : undefined
    fields.push({
      name,
      label,
      ...(description === undefined ? {} : { description }),
      ...(required.has(name) ? { required: true } : {}),
      ...(options === undefined ? {} : { options }),
      ...(type === 'array' ? { multiple: true } : {}),
    })
  }
  return fields.length === 0 ? undefined : fields
}

function formContent(schema: unknown, values: Readonly<Record<string, string | readonly string[]>>): Record<string, unknown> {
  const record = asRecord(schema)
  const properties = record === undefined ? undefined : asRecord(record['properties'])
  if (properties === undefined) return {}
  const content: Record<string, unknown> = {}
  for (const [name, rawProp] of Object.entries(properties)) {
    const value = values[name]
    if (value === undefined) continue
    const prop = asRecord(rawProp)
    const type = prop === undefined ? undefined : prop['type']
    if (Array.isArray(value)) {
      content[name] = [...value]
      continue
    }
    if (type === 'boolean') content[name] = value === 'true'
    else if (type === 'number' || type === 'integer') {
      const parsed = Number(value)
      content[name] = Number.isFinite(parsed) ? parsed : value
    } else {
      content[name] = value
    }
  }
  return content
}

async function handleElicitation(launch: HarnessLaunch, params: Readonly<Record<string, unknown>>, signal: AbortSignal): Promise<unknown> {
  const serverName = nonEmpty(params['serverName']) ?? 'mcp'
  const mode = params['mode']
  const message = nonEmpty(params['message'])
  const meta = asRecord(params['_meta'])
  if (mode === 'form' && meta !== undefined && meta['codex_approval_kind'] === 'mcp_tool_call') {
    const toolName = nonEmpty(meta['tool_name']) ?? 'tool'
    const toolParams = truncate(textOfRecord(meta['tool_params']))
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
    const response = await requestPermission(launch, request, signal)
    const decision = permissionDecision(response)
    if (decision === 'allow') return { action: 'accept', content: null, _meta: null }
    if (decision === 'cancel') return { action: 'cancel', content: null, _meta: null }
    return { action: 'decline', content: null, _meta: null }
  }
  if (mode === 'form') {
    const schema = params['requestedSchema']
    const fields = formFields(schema)
    if (fields === undefined) return { action: 'decline', content: null, _meta: null }
    const response: HarnessInteractionResponse = await launch.interactions.request({
      kind: 'form',
      title: message ?? serverName + ' request',
      fields,
    }, signal)
    if (response.kind !== 'form') return { action: 'decline', content: null, _meta: null }
    return { action: 'accept', content: formContent(schema, response.values), _meta: null }
  }
  // url、openai/userVerification、openaiForm 等模式未接入 Hub 交互，明确拒绝而不是静默放行。
  return { action: 'decline', content: null, _meta: null }
}

async function handleLegacyExecApproval(launch: HarnessLaunch, params: Readonly<Record<string, unknown>>, signal: AbortSignal): Promise<unknown> {
  const command = Array.isArray(params['command']) ? params['command'].filter((part): part is string => typeof part === 'string').join(' ') : ''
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
    actions: permissionActions(undefined),
  }
  const response = await requestPermission(launch, request, signal)
  const decision = permissionDecision(response)
  if (decision === 'allow-session') return { decision: 'approved_for_session' }
  if (decision === 'allow') return { decision: 'approved' }
  if (decision === 'cancel') return { decision: 'abort' }
  return { decision: { denied: { rejection: 'Denied' } } }
}

async function handleLegacyPatchApproval(launch: HarnessLaunch, params: Readonly<Record<string, unknown>>, signal: AbortSignal): Promise<unknown> {
  const reason = nonEmpty(params['reason'])
  const grantRoot = nonEmpty(params['grantRoot'])
  const changes = textOfRecord(params['fileChanges'])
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
    actions: permissionActions(undefined),
  }
  const response = await requestPermission(launch, request, signal)
  const decision = permissionDecision(response)
  if (decision === 'allow-session') return { decision: 'approved_for_session' }
  if (decision === 'allow') return { decision: 'approved' }
  if (decision === 'cancel') return { decision: 'abort' }
  return { decision: { denied: { rejection: 'Denied' } } }
}

/** 处理 Codex app-server 发来的全部服务端请求；未知请求明确报错。 */
export async function handleCodexServerRequest(
  launch: HarnessLaunch,
  method: string,
  rawParams: unknown,
  signal: AbortSignal,
): Promise<unknown> {
  const params = asRecord(rawParams) ?? {}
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
        return await handleUserInput(launch, params, combined)
      case 'mcpServer/elicitation/request':
        return await handleElicitation(launch, params, combined)
      case 'execCommandApproval':
        return await handleLegacyExecApproval(launch, params, combined)
      case 'applyPatchApproval':
        return await handleLegacyPatchApproval(launch, params, combined)
      case 'currentTime/read':
        return { currentTimeAt: Math.floor(Date.now() / 1000) }
      default:
        throw new TypeError('unsupported Codex server request: ' + method)
    }
  } catch (error: unknown) {
    if (signal.aborted || launch.signal.aborted) throw new Error('Codex interaction cancelled: ' + messageOfError(error), { cause: error })
    throw error
  }
}