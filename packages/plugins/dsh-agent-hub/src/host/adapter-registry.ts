/** adapter 注册表：唯一持有已注册 adapter、验证后的描述与实时可用状态。 */

import type { Context } from '@deepseek-ai/cordis'
import type { HarnessAdapter, HarnessCapabilities, HarnessStatus } from '../shared/contract.ts'
import { harnessProviderId } from '../shared/contract.ts'
import { HubLlmAdapter } from './model-catalog.ts'
import { validateAdapter, validateStatus, type RegisteredAdapterInfo } from './models.ts'
import { errorText } from '../shared/error-text.ts'

export interface AdapterEntry {
  readonly adapter: HarnessAdapter
  readonly info: RegisteredAdapterInfo
  status: HarnessStatus
  readonly disposeLlm: () => void
}

export interface AdapterView {
  readonly id: string
  readonly type: string
  readonly displayName?: string | undefined
  readonly status: HarnessStatus
  readonly capabilities: HarnessCapabilities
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
    const disposeLlm = this.ctx.llm.registerAdapter(
      [providerId],
      new HubLlmAdapter(providerId, validated.info),
    )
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
    return [...this.entries.values()].map((entry) => entry.adapter)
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
      throw new Error(
        'unknown harness adapter ' +
          JSON.stringify(id) +
          '; install or enable the adapter plugin first',
      )
    }
    return entry
  }

  async refreshStatus(entry: AdapterEntry): Promise<HarnessStatus> {
    const status = validateStatus(await entry.adapter.status())
    entry.status = status
    return status
  }

  async status(id: string): Promise<HarnessStatus> {
    return await this.refreshStatus(this.require(id))
  }

  async assertAvailable(entry: AdapterEntry): Promise<void> {
    const status = await this.refreshStatus(entry)
    if (!status.available) {
      throw new Error(
        'harness adapter ' +
          JSON.stringify(entry.adapter.id) +
          ' is unavailable: ' +
          status.diagnostic,
      )
    }
  }

  private viewOf(entry: AdapterEntry): AdapterView {
    return {
      id: entry.adapter.id,
      type: entry.adapter.type,
      ...(entry.info.displayName === undefined ? {} : { displayName: entry.info.displayName }),
      status: entry.status,
      capabilities: entry.info.capabilities,
    }
  }

  /** 只读内存缓存状态；高频状态拉取不触发 adapter.status() 探测。 */
  cachedViews(): AdapterView[] {
    return [...this.entries.values()].map((entry) => this.viewOf(entry))
  }

  /** 主动并发探测所有 adapter 状态；缓存变化时通知前端刷新。 */
  async refreshViews(): Promise<AdapterView[]> {
    let changed = false
    const views = await Promise.all(
      [...this.entries.values()].map(async (entry) => {
        const previous = JSON.stringify(entry.status)
        try {
          await this.refreshStatus(entry)
        } catch (error: unknown) {
          entry.status = { available: false, diagnostic: errorText(error), warnings: [], info: [] }
        }
        if (JSON.stringify(entry.status) !== previous) changed = true
        return this.viewOf(entry)
      }),
    )
    if (changed) this.ctx.emit('agent-hub/adapters-changed')
    return views
  }
}
