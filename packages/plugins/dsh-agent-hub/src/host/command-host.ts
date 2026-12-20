/** harness catalog 命令注册、待投递命令与命令结果判定。 */

import type { Context } from '@deepseek-ai/cordis'
import type { AgentCancelCause } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type ContentBlock } from '@deepseek-ai/dsh-llm'
import type { TurnEndReason, UserMessage } from '@deepseek-ai/dsh-session'
import { HarnessCatalog, type CatalogSnapshot } from './catalogs.ts'
import type { HarnessCapabilities, HarnessInput, HarnessSession } from '../shared/contract.ts'
import { harnessMessage, validateCatalogSnapshot } from './models.ts'
import { errorText } from '../shared/error-text.ts'

type CommandInput = Extract<HarnessInput, { type: 'command' }>

export interface CommandHostInit {
  readonly ctx: Context
  readonly agentId: string
  readonly capabilities: HarnessCapabilities
  currentSession: () => HarnessSession | undefined
  followup: (message: UserMessage) => void
  cancel: (cause: AgentCancelCause) => void
  whenIdle: () => Promise<void>
  lastTurnReason: () => TurnEndReason | undefined
}

export class HubCommandHost {
  private readonly catalog: HarnessCatalog
  private readonly pendingCommands = new Map<string, CommandInput>()

  constructor(private readonly host: CommandHostInit) {
    this.catalog = new HarnessCatalog(host.ctx, {
      read: async () => await this.readCatalog(),
      execute: async (request, signal) => await this.executeCatalogCommand(request, signal),
    })
  }

  /** 取出本 turn 输入的 harness 命令；用完即从待投递表移除。 */
  takeInput(messages: readonly UserMessage[]): HarnessInput {
    const command =
      messages.length === 1 ? this.pendingCommands.get(String(messages[0]!.id)) : undefined
    if (messages.some((message) => this.pendingCommands.has(String(message.id)))) {
      if (messages.length !== 1 || command === undefined)
        throw new Error('a harness command turn cannot combine other input')
    }
    for (const message of messages) this.pendingCommands.delete(String(message.id))
    if (command !== undefined) return command
    return {
      type: 'message',
      messages: messages.map(harnessMessage),
    }
  }

  async refresh(): Promise<void> {
    await this.catalog.refresh()
  }

  /** 该 adapter 是否声明了指定名称的命令或 skill。 */
  ownsCommand(name: string): boolean {
    return this.catalog.owns(name)
  }

  dispose(): void {
    this.catalog.dispose()
  }

  private async readCatalog(): Promise<CatalogSnapshot> {
    const harness = this.host.currentSession()
    if (harness === undefined) throw new Error('harness session is not open')
    const capabilities = this.host.capabilities
    if (capabilities.commands && harness.listCommands === undefined) {
      throw new Error('adapter declared command support but does not implement listCommands')
    }
    if (capabilities.skills && harness.listSkills === undefined) {
      throw new Error('adapter declared skill support but does not implement listSkills')
    }
    return validateCatalogSnapshot({
      commands: capabilities.commands ? await harness.listCommands!() : [],
      skills: capabilities.skills ? await harness.listSkills!() : [],
    })
  }

  private async executeCatalogCommand(
    request: { name: string; arguments: string; attachments: readonly ContentBlock[] },
    signal: AbortSignal,
  ): Promise<{ kind: 'success' } | { kind: 'error'; text: string }> {
    if (!this.host.capabilities.commands && !this.host.capabilities.skills) {
      return { kind: 'error', text: 'adapter does not support commands' }
    }
    if (signal.aborted) return { kind: 'error', text: 'command was cancelled' }
    const line =
      request.arguments.length === 0 ? `/${request.name}` : `/${request.name} ${request.arguments}`
    const source = {
      kind: 'agent-hub-command',
      name: request.name,
      arguments: request.arguments,
    } as const
    const message = createUserMessage({
      content: [{ type: 'text', text: line }, ...request.attachments],
      source,
    })
    this.pendingCommands.set(String(message.id), {
      type: 'command',
      name: request.name,
      arguments: request.arguments,
      attachments: request.attachments,
      source,
    })
    const onAbort = (): void => {
      try {
        this.host.cancel({ kind: 'hook', reason: 'command cancelled' })
      } catch (error: unknown) {
        this.warn(`cancelling command failed: ${errorText(error)}`)
      }
    }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      this.host.followup(message)
      await this.host.whenIdle()
      const reason = this.host.lastTurnReason()
      if (reason?.kind === 'completed') return { kind: 'success' }
      if (reason?.kind === 'error') return { kind: 'error', text: reason.error.message }
      return {
        kind: 'error',
        text:
          reason === undefined ? 'command did not start a turn' : `command ended: ${reason.kind}`,
      }
    } catch (error: unknown) {
      return { kind: 'error', text: errorText(error) }
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }

  private warn(message: string): void {
    this.host.ctx.logger.warn(`agent ${this.host.agentId}: ${message}`)
  }
}
