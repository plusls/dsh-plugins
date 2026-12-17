/** adapter 注册表：唯一持有已注册 adapter、验证后的描述与实时可用状态。 */

import type { Context } from '@deepseek-ai/cordis'
import type { HarnessAdapter, HarnessCapabilities } from '../shared/contract.ts'
import { harnessProviderId } from '../shared/contract.ts'
import { HubLlmAdapter } from './model-catalog.ts'
import { validateAdapter, validateStatus, type RegisteredAdapterInfo } from './models.ts'

export interface AdapterEntry {
  readonly adapter: HarnessAdapter
  readonly info: RegisteredAdapterInfo
  status: import('../shared/contract.ts').HarnessStatus
  readonly disposeLlm: () => void
}

export interface AdapterView {
  readonly id: string
  readonly displayName?: string | undefined
  readonly status: import('../shared/contract.ts').HarnessStatus
  readonly capabilities: HarnessCapabilities
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export class AdapterRegistry {
  private readonly entries = new Map<string, AdapterEntry>()

  constructor(private readonly ctx: Context) {}

  async register(adapter: HarnessAdapter): Promise<() => void> {
    if (this.entries.has(adapter.id)) {
      throw new Error('harness adapter ' + JSON.stringify(adapter.id) + ' is already registered')
    }
    const validated = await validateAdapter(adapter)
    if (validated.info.displayName !== undefined && validated.info.displayName.length === 0) {
      throw new Error('harness adapter display name must not be empty')
    }
    const providerId = harnessProviderId(adapter.id)
    const disposeLlm = this.ctx.llm.registerAdapter([providerId], new HubLlmAdapter(providerId, validated.info))
    const entry: AdapterEntry = {
      adapter,
      info: validated.info,
      status: validated.status,
      disposeLlm,
    }
    this.entries.set(adapter.id, entry)
    this.ctx.emit('agent-hub/adapters-changed')
    let released = false
    return () => {
      if (released) return
      released = true
      if (this.entries.get(adapter.id) === entry) {
        entry.disposeLlm()
        this.entries.delete(adapter.id)
        this.ctx.emit('agent-hub/adapters-changed')
      }
    }
  }

  list(): readonly HarnessAdapter[] {
    return [...this.entries.values()].map(entry => entry.adapter)
  }

  info(id: string): RegisteredAdapterInfo | undefined {
    return this.entries.get(id)?.info
  }

  entry(id: string): AdapterEntry | undefined {
    return this.entries.get(id)
  }

  require(id: string): AdapterEntry {
    const entry = this.entries.get(id)
    if (entry === undefined) {
      throw new Error('unknown harness adapter ' + JSON.stringify(id) + '; install or enable the adapter plugin first')
    }
    return entry
  }

  async refreshStatus(entry: AdapterEntry): Promise<import('../shared/contract.ts').HarnessStatus> {
    const status = validateStatus(await entry.adapter.status())
    entry.status = status
    return status
  }

  async status(id: string): Promise<import('../shared/contract.ts').HarnessStatus> {
    return await this.refreshStatus(this.require(id))
  }

  async assertAvailable(entry: AdapterEntry): Promise<void> {
    const status = await this.refreshStatus(entry)
    if (!status.available) {
      throw new Error('harness adapter ' + JSON.stringify(entry.adapter.id) + ' is unavailable: ' + status.diagnostic)
    }
  }

  async views(): Promise<AdapterView[]> {
    return await Promise.all([...this.entries.values()].map(async entry => {
      let status: import('../shared/contract.ts').HarnessStatus
      try {
        status = await this.refreshStatus(entry)
      } catch (error: unknown) {
        status = { available: false, diagnostic: errorText(error) }
        entry.status = status
      }
      return {
        id: entry.adapter.id,
        ...entry.info.displayName === undefined ? {} : { displayName: entry.info.displayName },
        status,
        capabilities: entry.info.capabilities,
      }
    }))
  }
}
