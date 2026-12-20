/** 把当前 DSH tool step 暴露给 adapter 的原生工具执行器。 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ContentBlock, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-session'
import type { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import type {
  HarnessToolCall,
  HarnessToolDefinition,
  HarnessToolResult,
} from '../shared/contract.ts'
import { errorText } from '../shared/error-text.ts'

/** 读取当前活动 step 所需字段；ToolHost 不接触 turn 的 phase/closed 状态。 */
export interface ToolTurn {
  readonly turn: number
  readonly step: number
  readonly toolStep: ToolStep
  readonly signal: AbortSignal
}

/** 已认领到某个 assistant 声明的工具调用快照；complete 标记该声明执行结束。 */
export interface ToolClaim extends ToolTurn {
  complete: () => void
}

export interface ToolHostInit {
  readonly ctx: Context
  readonly agent: Agent
  readonly lifetimeSignal: AbortSignal
  currentTurn: () => ToolTurn | undefined
  claimToolCall: (request: HarnessToolCall) => Promise<ToolClaim>
  injectContext: (message: UserMessage) => void
}

export type ToolHostDescriptor = HarnessToolDefinition
export type ToolHostOutcome = HarnessToolResult

const CHECKOUT_MUTATING_TOOLS = new Set(['enter_worktree', 'exit_worktree'])

export class HubToolHost {
  private fallbackToolStep: ToolStep | undefined

  constructor(private readonly host: ToolHostInit) {}

  setFallbackStep(step: ToolStep): void {
    this.fallbackToolStep = step
  }

  async listTools(): Promise<readonly ToolHostDescriptor[]> {
    const turn = this.host.currentTurn()
    const step = turn === undefined ? this.fallbackToolStep : turn.toolStep
    if (step === undefined) throw new Error('no active harness tool step')
    return step.declarations
      .filter((definition) => !CHECKOUT_MUTATING_TOOLS.has(definition.name))
      .map((definition) => ({
        name: definition.name,
        description: definition.description,
        parameters: definition.parameters,
      }))
  }

  async executeTool(request: HarnessToolCall): Promise<ToolHostOutcome> {
    if (CHECKOUT_MUTATING_TOOLS.has(request.name)) {
      throw new Error(
        'Hub Agents have a fixed checkout; start an Agent in the target checkout instead',
      )
    }
    const claim = await this.host.claimToolCall(request)
    const signal = AbortSignal.any([request.signal, claim.signal, this.host.lifetimeSignal])
    try {
      signal.throwIfAborted()
      const callId = brandString<ToolCallId>(request.callId)
      const result = await this.host.ctx.agents.withInitiator(this.host.agent, () =>
        this.host.ctx.tools.execute({
          calls: [
            { type: 'tool-call', id: callId, name: request.name, arguments: request.arguments },
          ],
          signal,
          agent: this.host.agent,
          toolStep: claim.toolStep,
          log: { turn: claim.turn, step: claim.step },
        }),
      )
      const first = result.results[0]
      const content: readonly ContentBlock[] =
        first === undefined
          ? [{ type: 'text', text: 'Error: tool call did not settle' }]
          : first.result.content
      for (const context of result.additionalContexts) {
        this.host.injectContext(context)
      }
      return { content, isError: first === undefined ? true : first.result.isError }
    } catch (error: unknown) {
      return { content: [{ type: 'text', text: `Error: ${errorText(error)}` }], isError: true }
    } finally {
      claim.complete()
    }
  }
}
