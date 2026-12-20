/** adapter 交互请求到 DSH userQuestions 与 approval 审计的映射。 */

import { randomUUID } from 'node:crypto'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions'
import { ApprovalRequestId, type ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import type {
  HarnessInteractionRequest,
  HarnessInteractionResponse,
  HarnessPermissionResponse,
} from '../shared/contract.ts'
import { parseSchema } from '../shared/schema/common.ts'
import { interactionRequestSchema } from '../shared/schema/interactions.ts'

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error('interaction aborted', { cause: signal.reason })
}

function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortReason(signal))
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(abortReason(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    operation.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error instanceof Error ? error : new Error(String(error)))
      },
    )
  })
}

function uiOptions(
  options: readonly { label: string; description?: string | undefined }[],
): { label: string; description?: string }[] {
  return options.map((option) => ({
    label: option.label,
    ...(option.description === undefined ? {} : { description: option.description }),
  }))
}

type PermissionRequest = Extract<HarnessInteractionRequest, { kind: 'permission' }>

function reasonOf(custom: string | undefined): string | null {
  return custom === undefined || custom.length === 0 ? null : custom
}

export class HubInteractions {
  constructor(
    private readonly agent: Agent,
    private readonly ctx: Context,
    private readonly turnSignal: () => AbortSignal | undefined,
    private readonly lifetimeSignal: AbortSignal,
  ) {}

  async request(
    request: HarnessInteractionRequest,
    signal: AbortSignal,
  ): Promise<HarnessInteractionResponse> {
    const parsed = parseSchema(interactionRequestSchema, request, 'harness interaction request')
    const turnSignal = this.turnSignal()
    const combined = AbortSignal.any(
      turnSignal === undefined
        ? [signal, this.lifetimeSignal]
        : [signal, turnSignal, this.lifetimeSignal],
    )
    switch (parsed.kind) {
      case 'questions': {
        const questions: AskUserQuestionItem[] = parsed.questions.map((question) => ({
          id: question.id,
          question: question.question,
          ...(question.detail === undefined ? {} : { detail: question.detail }),
          ...(question.header === undefined ? {} : { header: question.header }),
          ...(question.options === undefined ? {} : { options: uiOptions(question.options) }),
          ...(question.multiSelect === true ? { multiSelect: true } : {}),
        }))
        const answer = await abortable(
          this.ctx.userQuestions.ask({ questions, agent: this.agent, signal: combined }),
          combined,
        )
        return {
          kind: 'questions',
          answers: answer.answers.map((item) => ({
            id: item.id,
            selected: item.selected,
            ...(item.custom === undefined ? {} : { custom: item.custom }),
          })),
        }
      }
      case 'plan': {
        const answer = await abortable(
          this.ctx.userQuestions.ask({
            agent: this.agent,
            signal: combined,
            questions: [
              {
                id: 'plan',
                question: 'Approve this plan?',
                detail: parsed.plan,
                options: [{ label: 'Approve' }, { label: 'Decline' }],
                intent: { kind: 'plan-review', approve: 'Approve' },
              },
            ],
          }),
          combined,
        )
        const item = answer.answers.find((entry) => entry.id === 'plan')
        const approved = item?.selected.includes('Approve') === true
        return approved
          ? { kind: 'plan', approved: true }
          : { kind: 'plan', approved: false, feedback: reasonOf(item?.custom) }
      }
      case 'form': {
        if (combined.aborted) throw abortReason(combined)
        const answer = await abortable(
          this.ctx.userQuestions.ask({
            agent: this.agent,
            signal: combined,
            questions: parsed.fields.map((field) => ({
              id: field.name,
              question: field.label,
              ...(field.description === undefined ? {} : { detail: field.description }),
              ...(field.options === undefined ? {} : { options: uiOptions(field.options) }),
              ...(field.multiple === true ? { multiSelect: true } : {}),
            })),
          }),
          combined,
        )
        const values: Record<string, string | string[]> = {}
        for (const field of parsed.fields) {
          const item = answer.answers.find((entry) => entry.id === field.name)
          const value =
            field.multiple === true
              ? [
                  ...(item?.selected ?? []),
                  ...(item?.custom === undefined || item.custom.length === 0 ? [] : [item.custom]),
                ]
              : (item?.custom ?? item?.selected[0] ?? '')
          if (field.required === true && value.length === 0) {
            throw new Error('form field ' + JSON.stringify(field.name) + ' is required')
          }
          values[field.name] = value
        }
        return { kind: 'form', values }
      }
      case 'permission':
        return await this.permission(parsed, combined)
      default:
        throw new Error('unknown harness interaction kind')
    }
  }

  private async permission(
    request: PermissionRequest,
    signal: AbortSignal,
  ): Promise<HarnessPermissionResponse> {
    const id = brandString<ApprovalRequestId>(randomUUID())
    const session = this.agent.session
    session.append('approval/asked', {
      id,
      toolName: 'harness:' + request.title,
      ...(request.description === undefined ? {} : { reason: request.description }),
    })
    let decided = false
    const decide = (
      outcome: ApprovalOutcome,
      response: HarnessPermissionResponse,
    ): HarnessPermissionResponse => {
      if (!decided) {
        decided = true
        session.append('approval/decided', { id, outcome })
      }
      return response
    }
    try {
      if (signal.aborted) return decide('cancelled', { kind: 'permission', decision: 'cancelled' })
      const allow = request.actions.filter((action) => action.behavior === 'allow')
      const deny = request.actions.filter((action) => action.behavior === 'deny')
      const intent =
        request.actions.length === 2 && allow.length === 1 && deny.length === 1
          ? { kind: 'approval' as const, approve: allow[0]!.label, reject: deny[0]!.label }
          : undefined
      let answer
      try {
        answer = await abortable(
          this.ctx.userQuestions.ask({
            agent: this.agent,
            signal,
            questions: [
              {
                id: 'permission',
                question: request.title,
                detail: request.description ?? request.title,
                options: request.actions.map((action) => ({ label: action.label })),
                ...(intent === undefined ? {} : { intent }),
              },
            ],
          }),
          signal,
        )
      } catch {
        if (signal.aborted)
          return decide('cancelled', { kind: 'permission', decision: 'cancelled' })
        return decide('unavailable', { kind: 'permission', decision: 'unavailable' })
      }
      if (signal.aborted) return decide('cancelled', { kind: 'permission', decision: 'cancelled' })
      const item = answer.answers.find((entry) => entry.id === 'permission')
      const selectedLabel = item?.selected[0]
      const action =
        selectedLabel === undefined
          ? undefined
          : request.actions.find((candidate) => candidate.label === selectedLabel)
      const reason = reasonOf(item?.custom)
      if (action === undefined) {
        return decide('rejected', {
          kind: 'permission',
          decision: 'rejected',
          actionId: null,
          reason,
        })
      }
      if (action.behavior === 'allow') {
        return decide('allowed-once', {
          kind: 'permission',
          decision: 'allowed-once',
          actionId: action.id,
          updatedInput: action.input ?? null,
        })
      }
      return decide('rejected', {
        kind: 'permission',
        decision: 'rejected',
        actionId: action.id,
        reason,
      })
    } catch (error: unknown) {
      if (!decided) session.append('approval/decided', { id, outcome: 'unavailable' })
      throw error
    }
  }
}
