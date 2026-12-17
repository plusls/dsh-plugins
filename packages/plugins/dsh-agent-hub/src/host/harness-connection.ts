/** 单个 harness 会话的打开、事件泵、串行投递与释放。 */

import type {
  HarnessActivity,
  HarnessAdapter,
  HarnessAttachments,
  HarnessCapabilities,
  HarnessConfigChanges,
  HarnessEvent,
  HarnessInput,
  HarnessInputMode,
  HarnessInteractions,
  HarnessLaunchOrigin,
  HarnessPersistenceStore,
  HarnessSession,
  HarnessSessionInfo,
  HarnessToolServer,
} from '../shared/contract.ts'
import {
  validateActivities,
  validateEvent,
  validateLaunchConfig,
  validateSession,
  validateSessionInfo,
  type RegisteredAdapterInfo,
} from './models.ts'
import type { ConfigRecord } from './records.ts'

export interface HarnessRuntimeFailure {
  readonly message: string
  readonly code?: string
}

/** Connection 通过这组窄回调把 harness 行为交回 HubAgent，自身不保存 turn/step 状态。 */
export interface HarnessConnectionHost {
  readonly adapter: HarnessAdapter
  readonly adapterInfo: RegisteredAdapterInfo
  readonly agentId: string
  readonly sessionId: string
  readonly origin: HarnessLaunchOrigin
  readonly tools: HarnessToolServer
  readonly attachments: HarnessAttachments
  readonly persistence: HarnessPersistenceStore
  readonly interactions: HarnessInteractions
  readonly signal: AbortSignal
  warn: (message: string) => void
  isDisposed: () => boolean
  readConfig: () => ConfigRecord
  readCwd: () => string | undefined
  acceptSessionInfo: (info: HarnessSessionInfo) => void
  launchConsumed: () => void
  handleEvent: (event: HarnessEvent) => Promise<void>
  /** 返回 true 表示失败已落到当前 turn；否则由 Connection 记录 runtimeFailure 并释放会话。 */
  handleEventValidationFailure: (failure: HarnessRuntimeFailure) => boolean
  handleDeliveryFailure: (message: string) => void
  handleSessionEnded: () => void
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export class HarnessConnection {
  private harness: HarnessSession | undefined
  private opening: Promise<HarnessSession> | undefined
  private pump: Promise<void> | undefined
  private opened = false
  private disposal: { readonly session: HarnessSession; readonly promise: Promise<void> } | undefined
  private runtimeFailure: HarnessRuntimeFailure | undefined
  private deliveryTail: Promise<void> = Promise.resolve()

  constructor(private readonly host: HarnessConnectionHost) {}

  get capabilities(): HarnessCapabilities {
    return this.host.adapterInfo.capabilities
  }

  requireCapability(
    name: Exclude<keyof HarnessCapabilities, 'inputs'>,
    operation: string,
  ): void {
    if (!this.capabilities[name]) throw new Error(`harness adapter does not support ${operation}`)
  }

  current(): HarnessSession | undefined {
    return this.harness
  }

  setRuntimeFailure(failure: HarnessRuntimeFailure): void {
    this.runtimeFailure = failure
  }

  /** 释放当前会话但不等待事件泵；用于 fatal 事件交给事件泵流程收尾。 */
  disposeCurrent(): void {
    const harness = this.harness
    if (harness !== undefined) void this.disposeSession(harness)
  }

  async ensure(
    systemPrompt: string,
    launchSelection?: { readonly model?: string; readonly reasoningEffort?: string },
  ): Promise<HarnessSession> {
    if (this.runtimeFailure !== undefined) {
      throw new Error(`harness runtime failed: ${this.runtimeFailure.message}`)
    }
    if (this.harness !== undefined) return this.harness
    if (this.opening !== undefined) return await this.opening
    const origin: HarnessLaunchOrigin = this.opened ? { kind: 'resume' } : this.host.origin
    if (origin.kind === 'resume') this.requireCapability('resume', 'resuming a native session')
    if (origin.kind === 'import') this.requireCapability('resume', 'importing a native session')
    if (origin.kind === 'fork') this.requireCapability('fork', 'forking from a native session')
    if (origin.kind === 'revert') this.requireCapability('revertConversation', 'conversation revert')
    const recordsConfig = this.host.readConfig()
    validateLaunchConfig(recordsConfig)
    const opening = (async (): Promise<HarnessSession> => {
      const harness = await this.host.adapter.openSession({
        sessionId: this.host.sessionId,
        cwd: this.host.readCwd() ?? process.cwd(),
        ...launchSelection?.model === undefined ? {} : { model: launchSelection.model },
        ...launchSelection?.reasoningEffort === undefined ? {} : { reasoningEffort: launchSelection.reasoningEffort },
        config: {
          ...recordsConfig.mode === undefined ? {} : { mode: recordsConfig.mode },
          ...Object.keys(recordsConfig.providerOptions).length === 0 ? {} : { providerOptions: recordsConfig.providerOptions },
        },
        origin,
        systemPrompt,
        tools: this.host.tools,
        persistence: this.host.persistence,
        interactions: this.host.interactions,
        attachments: this.host.attachments,
        signal: this.host.signal,
      })
      try {
        if (this.host.isDisposed()) throw new Error(`agent ${this.host.agentId} disposed while opening harness`)
        validateSession(harness, this.capabilities)
        const info = validateSessionInfo(await harness.describe())
        this.harness = harness
        this.host.acceptSessionInfo(info)
        this.host.launchConsumed()
        this.opened = true
        this.pump = this.consume(harness)
        return harness
      } catch (error: unknown) {
        if (this.harness === harness) this.harness = undefined
        await this.disposeSession(harness)
        await this.pump?.catch(() => undefined)
        throw error
      }
    })()
    this.opening = opening
    try {
      return await opening
    } finally {
      if (this.opening === opening) this.opening = undefined
    }
  }

  private requireHarness(): HarnessSession {
    if (this.harness === undefined) throw new Error('harness session is not open')
    return this.harness
  }

  async describe(): Promise<HarnessSessionInfo> {
    return validateSessionInfo(await this.requireHarness().describe())
  }

  async setModel(model: string, reasoningEffort?: string): Promise<HarnessSessionInfo> {
    const harness = this.requireHarness()
    if (harness.setModel === undefined) throw new Error('adapter session has no setModel method')
    return validateSessionInfo(await harness.setModel(model, reasoningEffort))
  }

  async configure(changes: HarnessConfigChanges): Promise<HarnessSessionInfo> {
    const harness = this.requireHarness()
    if (harness.configure === undefined) throw new Error('adapter session has no configure method')
    return validateSessionInfo(await harness.configure(changes))
  }

  private async consume(harness: HarnessSession): Promise<void> {
    try {
      for await (const raw of harness.events()) {
        if (this.host.isDisposed()) break
        let event: HarnessEvent
        try {
          event = validateEvent(raw)
        } catch (error: unknown) {
          const failure: HarnessRuntimeFailure = { message: errorText(error), code: 'HUB_EVENT_ERROR' }
          if (!this.host.handleEventValidationFailure(failure)) {
            this.runtimeFailure = failure
            this.disposeCurrent()
          }
          continue
        }
        await this.host.handleEvent(event)
      }
    } catch (error: unknown) {
      if (!this.host.isDisposed()) {
        this.host.warn(`agent ${this.host.agentId}: harness event stream failed: ${errorText(error)}`)
      }
    } finally {
      if (this.harness === harness) this.harness = undefined
      await this.disposeSession(harness)
      this.host.handleSessionEnded()
    }
  }

  /** 等当前输入投递结束，再请求 adapter 中断当前原生 turn；turn-end 仍由事件流确认。 */
  async interruptTurn(): Promise<void> {
    await this.deliveryTail
    const harness = this.harness
    if (harness === undefined) return
    await harness.interrupt()
  }

  async activity(): Promise<readonly HarnessActivity[]> {
    const harness = this.harness
    return harness === undefined ? [] : validateActivities(await harness.activity())
  }

  /** 归档停止：停止原生后台工作，等待 agent 空闲后再释放该会话。 */
  async stopActivityAndDispose(waitIdle: () => Promise<void>): Promise<void> {
    const harness = this.harness
    if (harness === undefined) return
    await harness.stopActivity()
    await waitIdle()
    await this.disposeSession(harness)
    await this.pump?.catch(() => undefined)
  }

  async dispose(): Promise<void> {
    const harness = this.harness
    if (harness !== undefined) await this.disposeSession(harness)
    await this.pump?.catch(() => undefined)
  }

  /** 串行发送 harness 输入；fatal 投递失败时交给 host 结束当前 turn。 */
  deliver(input: HarnessInput, mode: HarnessInputMode, turnId: string, fatal = false): void {
    const harness = this.harness
    if (harness === undefined) return
    this.deliveryTail = this.deliveryTail.then(async () => {
      if (this.host.isDisposed()) return
      await harness.send(input, mode, { turnId })
    }).catch((error: unknown) => {
      const message = errorText(error)
      this.host.warn(`agent ${this.host.agentId}: harness input delivery failed: ${message}`)
      if (!fatal) return
      this.host.handleDeliveryFailure(message)
    })
  }

  /** 把 steering 刷新排进同一条投递队列，避免与已排队的输入交错。 */
  scheduleSteeringFlush(flush: () => void): void {
    this.deliveryTail = this.deliveryTail.then(() => {
      flush()
    }).catch((error: unknown) => {
      this.host.warn(`agent ${this.host.agentId}: mid-turn delivery failed: ${errorText(error)}`)
    })
  }

  private async disposeSession(harness: HarnessSession): Promise<void> {
    if (this.disposal?.session === harness) return this.disposal.promise
    const promise = Promise.resolve().then(() => harness.dispose()).then(() => undefined, (error: unknown) => {
      this.host.warn(`agent ${this.host.agentId}: harness dispose failed: ${errorText(error)}`)
    })
    this.disposal = { session: harness, promise }
    return promise
  }
}
