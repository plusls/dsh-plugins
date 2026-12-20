/** 把已经校验的 harness 命令与 skill 目录注册为 agent-scoped DSH commands。 */

import type { Context } from '@deepseek-ai/cordis'
import type { CommandDefinition, CommandResult } from '@deepseek-ai/dsh-commands'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { CatalogSnapshot } from '../shared/schema/adapter.ts'

export type { CatalogSnapshot }

export interface CatalogCallbacks {
  read: () => Promise<CatalogSnapshot>
  execute: (
    request: { name: string; arguments: string; attachments: readonly ContentBlock[] },
    signal: AbortSignal,
  ) => Promise<CommandResult>
}

export class HarnessCatalog {
  private disposers: (() => void)[] = []
  private closed = false
  private ownedNames = new Set<string>()

  constructor(
    private readonly ctx: Context,
    private readonly callbacks: CatalogCallbacks,
  ) {}

  async refresh(): Promise<void> {
    if (this.closed) return
    const snapshot = await this.callbacks.read()
    if (this.closed) return
    const definitions: CommandDefinition[] = [
      ...snapshot.commands.map((command) =>
        this.definition(
          command.name,
          command.description,
          command.inputHint === undefined && command.acceptsAttachments !== true
            ? undefined
            : {
                hint: command.inputHint ?? 'attachments',
                ...(command.acceptsAttachments === true ? { attachments: true } : {}),
              },
        ),
      ),
      ...snapshot.skills.map((skill) => this.definition(skill.name, skill.description, undefined)),
    ]
    const previous = this.disposers
    this.disposers = []
    this.ownedNames.clear()
    for (const dispose of previous) dispose()
    try {
      this.disposers = definitions.map((definition) => this.ctx.commands.register(definition))
    } catch (error: unknown) {
      for (const dispose of this.disposers) dispose()
      this.disposers = []
      throw error
    }
    this.ownedNames = new Set([
      ...snapshot.commands.map((command) => command.name),
      ...snapshot.skills.map((skill) => skill.name),
    ])
  }

  dispose(): void {
    this.closed = true
    this.ownedNames.clear()
    for (const dispose of this.disposers) dispose()
    this.disposers = []
  }

  /** 当前目录中的命令或 skill 是否由 adapter 声明。 */
  owns(name: string): boolean {
    return this.ownedNames.has(name)
  }

  private definition(
    name: string,
    description: string,
    input: CommandDefinition['input'],
  ): CommandDefinition {
    const definition: CommandDefinition = {
      name,
      description,
      ...(input === undefined || Object.keys(input).length === 0 ? {} : { input }),
      handler: async (invocation) =>
        await this.callbacks.execute(
          {
            name,
            arguments: invocation.rawInput.trimStart(),
            attachments: invocation.attachments,
          },
          invocation.signal,
        ),
    }
    return definition
  }
}
