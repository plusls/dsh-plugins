/** Hub 外部 harness 的工具调用声明登记与认领等待表。 */

import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { HarnessToolCall } from '../shared/contract.ts'
import type { ToolClaim, ToolTurn } from './tool-host.ts'

export interface ToolCallState {
  readonly name: string
  started: boolean
  completed: boolean
}

/** 认领工具调用所需的活动 turn 字段。 */
export interface ToolClaimTurn extends ToolTurn {
  readonly closed: boolean
  readonly stepOpen: boolean
  readonly toolCalls: Map<string, ToolCallState>
}

/** Agent 级等待表里的一项：请求已到达，等待带着相同 callId 的 assistant 工具声明。 */
interface PendingToolClaim {
  readonly callId: string
  readonly name: string
  resolve: (claim: ToolClaim) => void
  reject: (error: Error) => void
}

/** 工具请求等待 assistant 声明、step 就绪或用户取消的上限，避免 adapter 不取消时永久挂起。 */
export const TOOL_CLAIM_TIMEOUT_MS = 60_000

function toolAbortError(signal: AbortSignal, message: string): Error {
  return signal.reason instanceof Error ? signal.reason : new Error(message)
}

function claimFor(turn: ToolClaimTurn, record: ToolCallState): ToolClaim {
  return {
    turn: turn.turn,
    step: turn.step,
    toolStep: turn.toolStep,
    signal: turn.signal,
    complete: () => {
      record.completed = true
    },
  }
}

export class HubToolClaims {
  private readonly knownToolCallIds = new Set<string>()
  private readonly pendingToolClaims = new Map<string, Set<PendingToolClaim>>()

  constructor(
    private readonly lifetimeSignal: AbortSignal,
    initialEvents: readonly SessionEvent[],
  ) {
    for (const event of initialEvents) {
      if (event.type === 'assistant/message') {
        for (const block of event.data.message.content) {
          if (block.type === 'tool-call') this.knownToolCallIds.add(block.id)
        }
      } else if (event.type === 'tool/call') {
        this.knownToolCallIds.add(event.data.callId)
      }
    }
  }

  /** 在提交新的 assistant 消息前校验其中的工具调用 id 未在当前或历史中出现。 */
  assertNewCallIds(ids: readonly string[]): void {
    const seen = new Set<string>()
    for (const id of ids) {
      if (seen.has(id) || this.knownToolCallIds.has(id)) {
        throw new Error('duplicate DSH tool call id ' + JSON.stringify(id))
      }
      seen.add(id)
    }
  }

  /** 登记 assistant 声明，并把等待中的原生工具请求匹配到该声明。 */
  register(turn: ToolClaimTurn, block: { readonly id: string; readonly name: string }): void {
    this.knownToolCallIds.add(block.id)
    const record: ToolCallState = { name: block.name, started: false, completed: false }
    turn.toolCalls.set(block.id, record)
    const pendingClaims = this.pendingToolClaims.get(block.id)
    if (pendingClaims === undefined) return
    for (const pending of pendingClaims) {
      if (pending.name !== block.name) {
        pending.reject(new Error('harness tool call name mismatch for ' + block.id))
        continue
      }
      if (record.started) {
        pending.reject(new Error('duplicate execution of DSH tool call ' + block.id))
        continue
      }
      record.started = true
      pending.resolve(claimFor(turn, record))
    }
  }

  /**
   * 工具请求按 callId 等待对应的 assistant 工具声明。请求可能在任何 turn/step 时序到达：
   * 当前活动 step 已有声明时立即认领；历史已出现过但不在活动 step 的声明立即失败；
   * 尚未出现的声明进入 Agent 级等待表，跨 turn 等待直到声明登记、取消、退出或超时。
   */
  claim(request: HarnessToolCall, turn: ToolClaimTurn | undefined): Promise<ToolClaim> {
    if (turn !== undefined && !turn.closed && turn.stepOpen) {
      const record = turn.toolCalls.get(request.callId)
      if (record !== undefined) {
        if (record.name !== request.name) {
          return Promise.reject(new Error('harness tool call name mismatch for ' + request.callId))
        }
        if (record.started) {
          return Promise.reject(new Error('duplicate execution of DSH tool call ' + request.callId))
        }
        record.started = true
        return Promise.resolve(claimFor(turn, record))
      }
    }
    if (this.knownToolCallIds.has(request.callId)) {
      return Promise.reject(
        new Error('harness tool call belongs to a closed turn or step: ' + request.callId),
      )
    }
    return this.waitForClaim(request)
  }

  private waitForClaim(request: HarnessToolCall): Promise<ToolClaim> {
    const { callId, name, signal } = request
    return new Promise<ToolClaim>((resolve, reject) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const cleanup = (): void => {
        if (timer !== undefined) clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        this.lifetimeSignal.removeEventListener('abort', onDispose)
        const bucket = this.pendingToolClaims.get(callId)
        if (bucket === undefined) return
        bucket.delete(pending)
        if (bucket.size === 0) this.pendingToolClaims.delete(callId)
      }
      const pending: PendingToolClaim = {
        callId,
        name,
        resolve: (claim) => {
          if (settled) return
          settled = true
          cleanup()
          resolve(claim)
        },
        reject: (error) => {
          if (settled) return
          settled = true
          cleanup()
          reject(error)
        },
      }
      const onAbort = (): void => {
        pending.reject(toolAbortError(signal, 'harness tool call aborted: ' + callId))
      }
      const onDispose = (): void => {
        pending.reject(new Error('harness tool call aborted: agent disposed'))
      }
      timer = setTimeout(() => {
        pending.reject(
          new Error('harness tool call timed out waiting for assistant declaration: ' + callId),
        )
      }, TOOL_CLAIM_TIMEOUT_MS)
      timer.unref()
      if (signal.aborted) {
        onAbort()
        return
      }
      if (this.lifetimeSignal.aborted) {
        onDispose()
        return
      }
      const bucket = this.pendingToolClaims.get(callId) ?? new Set<PendingToolClaim>()
      bucket.add(pending)
      this.pendingToolClaims.set(callId, bucket)
      signal.addEventListener('abort', onAbort, { once: true })
      this.lifetimeSignal.addEventListener('abort', onDispose, { once: true })
    })
  }
}
