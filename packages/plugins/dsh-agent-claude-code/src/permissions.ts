/** Claude Code canUseTool 权限回调到 Hub 交互的桥接。 */

import type { CanUseTool, PermissionResult, PermissionUpdate } from '@anthropic-ai/claude-agent-sdk'
import type {
  HarnessInteractionResponse,
  HarnessLaunch,
  HarnessPermissionRequest,
  HarnessQuestion,
} from '@plusls/dsh-agent-hub'
import { asRecord } from './record.ts'
import { messageOfError } from './translate.ts'

type CanUseToolOptions = Parameters<CanUseTool>[2]

export interface CanUseToolHooks {
  readonly onPlanApproved: () => Promise<void>
}

interface ClaudeQuestionOption {
  readonly label: string
  readonly description?: string
}

interface ClaudeQuestion {
  readonly question: string
  readonly header?: string
  readonly options?: readonly ClaudeQuestionOption[]
  readonly multiSelect?: boolean
}

function nonEmpty(value: string | null | undefined): string | undefined {
  return value !== undefined && value !== null && value.trim().length > 0 ? value : undefined
}

function readString(record: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = record[key]
  return typeof value === 'string' ? value : undefined
}

function readNonEmptyString(
  record: Readonly<Record<string, unknown>>,
  key: string,
): string | undefined {
  return nonEmpty(readString(record, key))
}

function denied(message: string): PermissionResult {
  const text = message.trim().length === 0 ? 'Permission denied' : message
  return { behavior: 'deny', message: text }
}

function truncateJson(value: unknown): string | undefined {
  const serialized = JSON.stringify(value)
  if (serialized === undefined || serialized === '{}') return undefined
  return serialized.length <= 2000 ? serialized : serialized.slice(0, 1997) + '...'
}

function parseOptions(raw: unknown): ClaudeQuestionOption[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const options: ClaudeQuestionOption[] = []
  for (const entry of raw) {
    const record = asRecord(entry)
    if (record === undefined) return undefined
    const label = readNonEmptyString(record, 'label')
    if (label === undefined) return undefined
    const description = readNonEmptyString(record, 'description')
    options.push({
      label,
      ...(description === undefined ? {} : { description }),
    })
  }
  return options
}

function parseQuestions(input: Record<string, unknown>): ClaudeQuestion[] | undefined {
  const raw = input['questions']
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const questions: ClaudeQuestion[] = []
  for (const entry of raw) {
    const record = asRecord(entry)
    if (record === undefined) return undefined
    const question = readNonEmptyString(record, 'question')
    if (question === undefined) return undefined
    const header = readNonEmptyString(record, 'header')
    const multiSelect = record['multiSelect']
    if (multiSelect !== undefined && typeof multiSelect !== 'boolean') return undefined
    let options: ClaudeQuestionOption[] | undefined
    if (record['options'] !== undefined) {
      options = parseOptions(record['options'])
      if (options === undefined) return undefined
    }
    questions.push({
      question,
      ...(header === undefined ? {} : { header }),
      ...(options === undefined ? {} : { options }),
      ...(multiSelect === true ? { multiSelect: true } : {}),
    })
  }
  return questions
}

function answerText(answer: {
  readonly selected: readonly string[]
  readonly custom?: string | undefined
}): string | undefined {
  const parts = [...answer.selected]
  const custom = nonEmpty(answer.custom)
  if (custom !== undefined) parts.push(custom)
  const text = parts
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .join(', ')
  return text.length === 0 ? undefined : text
}

function permissionRequest(
  toolName: string,
  input: Record<string, unknown>,
  options: CanUseToolOptions,
  suggestions: readonly PermissionUpdate[] | undefined,
): HarnessPermissionRequest {
  const title = nonEmpty(options.title) ?? nonEmpty(options.displayName) ?? toolName
  const descriptionParts: string[] = []
  const description = nonEmpty(options.description)
  if (description !== undefined) descriptionParts.push(description)
  const reason = nonEmpty(options.decisionReason)
  if (reason !== undefined) descriptionParts.push(reason)
  const blockedPath = nonEmpty(options.blockedPath)
  if (blockedPath !== undefined) descriptionParts.push('blocked path: ' + blockedPath)
  const args = truncateJson(input)
  if (args !== undefined) descriptionParts.push(args)
  return {
    kind: 'permission',
    title,
    ...(descriptionParts.length === 0 ? {} : { description: descriptionParts.join('\n') }),
    actions: [
      { id: 'allow', label: 'Allow', behavior: 'allow', variant: 'primary' },
      ...(suggestions === undefined
        ? []
        : [
            {
              id: 'allow-always',
              label: alwaysAllowLabel(suggestions),
              behavior: 'allow' as const,
              variant: 'secondary' as const,
            },
          ]),
      { id: 'deny', label: 'Deny', behavior: 'deny', variant: 'danger' },
    ],
  }
}

const ALWAYS_ALLOW_ACTION_ID = 'allow-always'

function alwaysAllowLabel(suggestions: readonly PermissionUpdate[]): string {
  const destination = suggestions[0]?.destination
  if (
    destination === undefined ||
    !suggestions.every((suggestion) => suggestion.destination === destination)
  ) {
    return 'Always allow'
  }
  switch (destination) {
    case 'session':
      return 'Always allow this session'
    case 'projectSettings':
      return 'Always allow in this project'
    case 'localSettings':
      return 'Always allow in local settings'
    case 'userSettings':
      return 'Always allow for user'
    case 'cliArg':
      return 'Always allow'
    default:
      return 'Always allow'
  }
}

async function handlePermission(
  launch: HarnessLaunch,
  request: HarnessPermissionRequest,
  input: Record<string, unknown>,
  suggestions: readonly PermissionUpdate[] | undefined,
  signal: AbortSignal,
): Promise<PermissionResult> {
  const response: HarnessInteractionResponse = await launch.interactions.request(request, signal)
  if (response.kind !== 'permission') return denied('Unexpected permission response')
  switch (response.decision) {
    case 'allowed-once': {
      const updated = asRecord(response.updatedInput)
      const result: PermissionResult = {
        behavior: 'allow',
        updatedInput: updated === undefined ? input : { ...input, ...updated },
        decisionClassification:
          response.actionId === ALWAYS_ALLOW_ACTION_ID ? 'user_permanent' : 'user_temporary',
      }
      if (response.actionId === ALWAYS_ALLOW_ACTION_ID && suggestions !== undefined) {
        result.updatedPermissions = [...suggestions]
      }
      return result
    }
    case 'rejected':
      return denied(nonEmpty(response.reason) ?? 'Permission denied')
    case 'cancelled':
      return denied('Permission request cancelled')
    case 'unavailable':
      return denied('Permission review unavailable')
    default:
      return denied('Unknown permission decision')
  }
}

async function handleQuestions(
  launch: HarnessLaunch,
  input: Record<string, unknown>,
  questions: readonly ClaudeQuestion[],
  signal: AbortSignal,
): Promise<PermissionResult> {
  const keyed = questions.map((question, index) => ({ id: 'q' + String(index + 1), question }))
  const hubQuestions: HarnessQuestion[] = keyed.map(({ id, question }) => ({
    id,
    question: question.question,
    ...(question.header === undefined ? {} : { header: question.header }),
    ...(question.options === undefined
      ? {}
      : {
          options: question.options.map((option) => ({
            label: option.label,
            ...(option.description === undefined ? {} : { description: option.description }),
          })),
        }),
    ...(question.multiSelect === true ? { multiSelect: true } : {}),
  }))
  const response: HarnessInteractionResponse = await launch.interactions.request(
    {
      kind: 'questions',
      questions: hubQuestions,
    },
    signal,
  )
  if (response.kind !== 'questions') return denied('Unexpected question response')
  const answers: Record<string, string> = {}
  for (const { id, question } of keyed) {
    const answer = response.answers.find((entry) => entry.id === id)
    const value = answer === undefined ? undefined : answerText(answer)
    if (value === undefined)
      return denied('No answer provided for question ' + JSON.stringify(question.question))
    answers[question.question] = value
  }
  return { behavior: 'allow', updatedInput: { ...input, answers } }
}

async function handlePlan(
  launch: HarnessLaunch,
  hooks: CanUseToolHooks,
  input: Record<string, unknown>,
  plan: string,
  signal: AbortSignal,
): Promise<PermissionResult> {
  const response: HarnessInteractionResponse = await launch.interactions.request(
    { kind: 'plan', plan },
    signal,
  )
  if (response.kind !== 'plan') return denied('Unexpected plan response')
  if (!response.approved) {
    return denied(nonEmpty(response.feedback) ?? 'Plan rejected')
  }
  await hooks.onPlanApproved()
  return { behavior: 'allow', updatedInput: input }
}

/** 创建绑定到单个 live 会话的 canUseTool 回调。 */
export function createCanUseTool(launch: HarnessLaunch, hooks: CanUseToolHooks): CanUseTool {
  return async (toolName, input, options) => {
    if (options.signal.aborted) return denied('Permission request cancelled')
    try {
      if (toolName === 'AskUserQuestion') {
        const questions = parseQuestions(input)
        if (questions === undefined) return denied('Invalid AskUserQuestion input')
        return await handleQuestions(launch, input, questions, options.signal)
      }
      if (toolName === 'ExitPlanMode') {
        const rawPlan = input['plan']
        const plan = nonEmpty(typeof rawPlan === 'string' ? rawPlan : undefined)
        if (plan !== undefined) return await handlePlan(launch, hooks, input, plan, options.signal)
      }
      // SDK 把“始终允许”这类持久规则建议放在 suggestions；suppressAlwaysAllowRule 为 true 时不得提供该选项。
      const suggestions =
        options.suppressAlwaysAllowRule === true ||
        options.suggestions === undefined ||
        options.suggestions.length === 0
          ? undefined
          : options.suggestions
      return await handlePermission(
        launch,
        permissionRequest(toolName, input, options, suggestions),
        input,
        suggestions,
        options.signal,
      )
    } catch (error: unknown) {
      if (options.signal.aborted) return denied('Permission request cancelled')
      return denied(messageOfError(error))
    }
  }
}
