/** HubAgent 的 turn 状态机：收件箱驱动、prompt 组装、harness 事件与 turn 收尾。 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import {
  assembleContextFor,
  type Agent,
  type AgentCancelCause,
  type AgentEventDispatch,
  type AgentStatus,
  type CancelOptions,
  type InboxTarget,
  type ModelSelection,
  type PreStepDecision,
} from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import {
  ToolCallRecovery,
  type Session,
  type SessionEvent,
  type TurnEndReason,
  type UserMessage,
} from '@deepseek-ai/dsh-session'
import {
  renderContextSections,
  renderContextSnapshot,
  renderPrompt,
  type PromptAssembly,
} from '@deepseek-ai/dsh-system-prompt'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import type { HarnessConnection, HarnessRuntimeFailure } from './harness-connection.ts'
import type { HubInbox } from './inbox.ts'
import type { HubModel } from './model.ts'
import { harnessMessage, validateInput } from './models.ts'
import { hasOpenForgeWorktreeRequest } from './records.ts'
import type { HubRecords } from './records.ts'
import type { HubToolClaims } from './tool-claims.ts'
import type { HubTurnStream } from './turn-stream.ts'
import type { ToolClaim, ToolTurn } from './tool-host.ts'
import type {
  HarnessEvent,
  HarnessInput,
  HarnessInputMode,
  HarnessMessage,
  HarnessSessionInfo,
  HarnessToolCall,
} from '../shared/contract.ts'
import { errorText } from '../shared/error-text.ts'
import type { JsonValue } from '../shared/schema/common.ts'

interface PhaseIdle {
  readonly kind: 'idle'
}
interface PhaseMaintenance {
  readonly kind: 'maintenance'
  readonly abort: AbortController
  wakeRequested: boolean
}
interface PhaseRunning {
  readonly kind: 'running'
  readonly abort: AbortController
  wakeRequested: boolean
}
type Phase = PhaseIdle | PhaseMaintenance | PhaseRunning

interface ActiveTurn {
  readonly turn: number
  readonly turnId: string
  step: number
  selection: ModelSelection
  toolStep: ToolStep
  readonly turnAbort: AbortController
  readonly signal: AbortSignal
  stepOpen: boolean
  assistantCommitted: boolean
  closed: boolean
  cancellationPending: boolean
  inputDelivered: boolean
  readonly toolCalls: Map<string, { readonly name: string; started: boolean; completed: boolean }>
  readonly resolve: (reason: TurnEndReason) => void
  readonly completion: Promise<TurnEndReason>
}

interface PreparedStep {
  readonly selection: ModelSelection
  readonly toolStep: ToolStep
  readonly assembly: PromptAssembly
}

interface PromptPlan {
  readonly prompt: string
  readonly context?: RuntimeContextUpdate
}

interface RuntimeContextUpdate {
  readonly text: string
  readonly message: HarnessMessage
}

function abortCause(cause: unknown): AgentCancelCause {
  if (typeof cause === 'object' && cause !== null && 'kind' in cause) {
    const kind = cause.kind
    if (kind === 'user' || kind === 'parent' || kind === 'disposed') return { kind }
    if (kind === 'hook' && 'reason' in cause) {
      return { kind: 'hook', reason: String((cause as { reason: unknown }).reason) }
    }
  }
  return { kind: 'user' }
}

export interface HubTurnDriverHost {
  readonly ctx: Context
  readonly agent: Agent
  readonly session: Session
  readonly dispatch: AgentEventDispatch
  readonly inbox: HubInbox
  readonly connection: HarnessConnection
  readonly turnStream: HubTurnStream
  readonly records: HubRecords
  readonly model: HubModel
  readonly toolClaims: HubToolClaims
  readonly initialEvents: readonly SessionEvent[]
  readonly providerId: string
  readonly adapterId: string
  isDisposed: () => boolean
  validateSelectedRoute: (selection: {
    provider?: string
    model: string
    reasoningEffort?: string | undefined
  }) => void
  applySessionSelection: (selection: ModelSelection, operation: string) => Promise<void>
  acceptSessionInfo: (info: HarnessSessionInfo) => Promise<void>
  emitAgentsChanged: () => void
  recordAssistantRevertPoint: (messageId: string, restoreToken: JsonValue) => void
  recordUserRevertPoint: (messageId: string) => void
  applyHarnessWorkingDirectory: (cwd: string) => Promise<void>
  currentWorkingDirectory: () => string
  /** 草稿会话在首轮绑定前按目标提交成员。 */
  ensureDraftSession: () => Promise<void>
  /** 确认已绑定，并在目录变化时准备重连；返回是否重置了外部连接。 */
  prepareFirstTurnHarness: (signal: AbortSignal) => Promise<boolean>
  takeCommandInput: (messages: readonly UserMessage[]) => HarnessInput
  refreshCommands: () => Promise<void>
}

export class HubTurnDriver {
  private phase: Phase = { kind: 'idle' }
  private activityDone: Promise<void> = Promise.resolve()
  private statusValue: AgentStatus = 'idle'
  private currentTurn: ActiveTurn | undefined
  private lastTurn: number
  private deliveredTurn: boolean
  private readonly targetModes = new Map<string, HarnessInputMode>()
  private deliveredContext: string | undefined
  private lastContextText: string | undefined
  private lastTurnReasonValue: TurnEndReason | undefined
  private stepRecovery: ToolCallRecovery | undefined
  private stopStepRecovery: (() => void) | undefined

  constructor(private readonly host: HubTurnDriverHost) {
    this.lastTurn = host.initialEvents.reduce(
      (last, event) => (event.type === 'turn/start' ? Math.max(last, event.data.turn) : last),
      0,
    )
    this.deliveredTurn = host.initialEvents.some((event) => event.type === 'turn/start')
  }

  get status(): AgentStatus {
    return this.statusValue
  }

  get lastTurnReason(): TurnEndReason | undefined {
    return this.lastTurnReasonValue
  }

  activeSignal(): AbortSignal | undefined {
    return this.currentTurn?.signal
  }

  send(message: UserMessage, target: InboxTarget, wakeup: boolean): void {
    if (this.host.isDisposed()) return
    const phase = this.phase
    const wakingAfterAbort = wakeup && phase.kind === 'running' && phase.abort.signal.aborted
    const resolvedTarget = wakingAfterAbort ? 'next-turn' : target
    if (resolvedTarget === 'next-step') {
      this.targetModes.set(String(message.id), wakeup ? 'steer' : 'inject')
    }
    this.host.inbox.splice(resolvedTarget, Number.POSITIVE_INFINITY, 0, [message])
    if (!wakeup) return
    if (this.phase.kind !== 'idle') {
      if (this.phase.kind === 'running') this.phase.wakeRequested = true
      else this.phase.wakeRequested = true
      if (resolvedTarget === 'next-step' && this.phase.kind === 'running')
        this.scheduleSteeringDelivery()
      return
    }
    this.wake()
  }

  cancel(cause: AgentCancelCause, options: CancelOptions = {}): void {
    const phase = this.phase
    try {
      if (!options.keepInbox) this.host.inbox.clear()
    } finally {
      if (phase.kind !== 'idle') {
        if (!options.keepInbox && phase.kind === 'running') phase.wakeRequested = false
        phase.abort.abort(cause)
      }
    }
  }

  async whenIdle(): Promise<void> {
    let current: Promise<void>
    do {
      await (current = this.activityDone)
    } while (current !== this.activityDone)
  }

  runMaintenance<T>(job: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.phase.kind !== 'idle')
      throw new Error(`agent ${String(this.host.agent.id)} already has active work`)
    const abort = new AbortController()
    this.setPhase({ kind: 'maintenance', abort, wakeRequested: false })
    const done = Promise.withResolvers<void>()
    this.activityDone = done.promise
    return (async () => {
      try {
        return await job(abort.signal)
      } finally {
        const wakeRequested = this.phase.kind === 'maintenance' ? this.phase.wakeRequested : false
        this.setPhase({ kind: 'idle' })
        done.resolve()
        if (!this.host.isDisposed() && wakeRequested && this.host.inbox.hasPending) this.wake()
      }
    })()
  }

  toolTurn(): ToolTurn | undefined {
    const turn = this.currentTurn
    if (turn === undefined || turn.closed || !turn.stepOpen) return undefined
    return { turn: turn.turn, step: turn.step, toolStep: turn.toolStep, signal: turn.signal }
  }

  claimToolCall(request: HarnessToolCall): Promise<ToolClaim> {
    return this.host.toolClaims.claim(request, this.currentTurn)
  }

  injectContextMessage(message: UserMessage): void {
    this.appendUserMessage(message)
    const turn = this.currentTurn
    if (turn === undefined || turn.closed) return
    const input: HarnessInput = {
      type: 'message',
      messages: [harnessMessage(message)],
    }
    this.host.connection.deliver(input, 'inject', turn.turnId)
  }

  handleEventValidationFailure(failure: HarnessRuntimeFailure): boolean {
    const turn = this.currentTurn
    if (turn === undefined || turn.closed) return false
    this.closeActiveTurn(turn, {
      kind: 'error',
      error: { message: failure.message, code: failure.code ?? 'HUB_EVENT_ERROR' },
    })
    return true
  }

  handleDeliveryFailure(turnId: string, message: string): void {
    const turn = this.currentTurn
    if (turn === undefined || turn.closed || turn.turnId !== turnId) {
      this.host.ctx.logger.warn(
        `agent ${String(this.host.agent.id)}: ignoring late delivery failure for turn ${turnId}: ${message}`,
      )
      return
    }
    this.closeActiveTurn(turn, { kind: 'error', error: { message, code: 'HUB_DELIVERY_ERROR' } })
  }

  handleSessionEnded(): void {
    const turn = this.currentTurn
    if (turn === undefined || turn.closed) return
    this.closeActiveTurn(turn, {
      kind: 'error',
      error: { message: 'harness session ended', code: 'HUB_HARNESS_ENDED' },
    })
  }

  private setPhase(next: Phase): void {
    const previous = this.statusValue
    this.phase = next
    const status: AgentStatus = next.kind === 'running' ? 'running' : 'idle'
    if (status === previous) return
    this.statusValue = status
    this.host.dispatch.emit('agent/status', { status })
    this.host.emitAgentsChanged()
  }

  private wake(): void {
    if (this.host.isDisposed()) return
    if (this.phase.kind !== 'idle') {
      this.phase.wakeRequested = true
      return
    }
    if (!this.host.inbox.hasPending) return
    const abort = new AbortController()
    this.setPhase({ kind: 'running', abort, wakeRequested: false })
    const done = Promise.withResolvers<void>()
    this.activityDone = done.promise
    const run = async (): Promise<void> => {
      try {
        while (!this.host.isDisposed() && !abort.signal.aborted) {
          if (!this.host.inbox.hasPending) break
          const reason = await this.runTurn(abort.signal)
          if (abort.signal.aborted) break
          if (reason !== undefined && reason.kind !== 'completed' && reason.kind !== 'max-tokens')
            break
        }
      } catch (error: unknown) {
        if (!abort.signal.aborted) {
          this.host.ctx.logger.warn(
            `agent ${String(this.host.agent.id)}: driver failed: ${errorText(error)}`,
          )
        }
      } finally {
        const active = this.currentTurn
        if (active !== undefined && !active.closed) {
          this.closeActiveTurn(active, {
            kind: 'error',
            error: { message: 'agent driver stopped', code: 'HUB_DRIVER_STOPPED' },
          })
        }
        const wasRunning = this.phase.kind === 'running' ? this.phase : undefined
        this.currentTurn = undefined
        this.setPhase({ kind: 'idle' })
        done.resolve()
        if (
          !this.host.isDisposed() &&
          wasRunning?.wakeRequested === true &&
          this.host.inbox.hasPending
        )
          this.wake()
      }
    }
    void this.host.ctx.agents.withInitiator(this.host.agent, run)
  }

  private async runTurn(signal: AbortSignal): Promise<TurnEndReason | undefined> {
    if (signal.aborted || this.host.isDisposed()) return undefined
    const session = this.host.session
    const openForgeBefore = hasOpenForgeWorktreeRequest(session.snapshotEvents())
    if (!openForgeBefore) {
      // 无未决 Forge 时先提交草稿会话与成员，再分配回合号和写 turn/start；
      // 失败时保留消息与草稿状态，不写没有 turn/start 对应的 turn/end。
      try {
        await this.host.ensureDraftSession()
      } catch (error: unknown) {
        const reason: TurnEndReason = {
          kind: 'error',
          error: { message: errorText(error), code: 'HUB_TURN_ERROR' },
        }
        this.lastTurnReasonValue = reason
        this.host.ctx.logger.warn(
          `agent ${String(this.host.agent.id)}: failed to bind pending checkout: ${errorText(error)}`,
        )
        this.host.dispatch.emit('agent/error', {
          turn: this.lastTurn + 1,
          step: 1,
          error: reason.error,
        })
        return reason
      }
    }
    const turn = ++this.lastTurn
    let stepOpen = false
    let activeTurn: ActiveTurn | undefined
    let turnClosed = false
    let bareReason: TurnEndReason | undefined
    let claimsHeld = false
    const closeBare = (reason: TurnEndReason): void => {
      bareReason = reason
      if (turnClosed) return
      turnClosed = true
      try {
        if (stepOpen) {
          this.closeStepRecovery()
          session.append('step/end', { turn, step: 1 })
          stepOpen = false
        }
        session.append('turn/end', { turn, reason })
        this.lastTurnReasonValue = reason
        this.host.inbox.noteTurnEnd(reason.kind)
      } catch (error: unknown) {
        this.host.ctx.logger.error(
          `agent ${String(this.host.agent.id)}: failed to close turn ${turn}`,
          error,
        )
      }
      if (reason.kind === 'error')
        this.host.dispatch.emit('agent/error', { turn, step: 1, error: reason.error })
    }
    try {
      session.append('turn/start', { turn })
      const claimed = this.host.inbox.claimForTurn(turn)
      if (claimed.length === 0) {
        closeBare({ kind: 'completed' })
        return bareReason
      }
      claimsHeld = true
      signal.throwIfAborted()
      let prepared = await this.prepareStep(signal)
      const preparedDirectory = this.host.currentWorkingDirectory()
      let decision: PreStepDecision
      try {
        decision = await this.host.dispatch.waterfall(
          'agent/pre-step',
          {
            messages: [...claimed],
            turn,
            step: 1,
            signal,
            modelSelection: prepared.selection,
          },
          () => Promise.resolve({ kind: 'enter', messages: [...claimed] }),
        )
      } catch (error: unknown) {
        if (claimsHeld) {
          this.host.inbox.returnClaims()
          claimsHeld = false
        }
        throw error
      }
      if (decision.kind === 'reject') {
        if (claimsHeld) {
          this.host.inbox.returnClaims()
          claimsHeld = false
        }
        closeBare({ kind: 'blocked' })
        return bareReason
      }
      const accepted = decision.messages
      if (accepted.length === 0) {
        if (claimsHeld) {
          this.host.inbox.returnClaims()
          claimsHeld = false
        }
        closeBare({ kind: 'completed' })
        return bareReason
      }
      // 未决 Forge 请求只有在 pre-step 之后确认工作树与目录已就绪时才允许绑定并投递。
      if (hasOpenForgeWorktreeRequest(session.snapshotEvents())) {
        if (claimsHeld) {
          this.host.inbox.returnClaims()
          claimsHeld = false
        }
        closeBare({ kind: 'blocked' })
        return bareReason
      }
      try {
        await this.host.ensureDraftSession()
        if (this.host.currentWorkingDirectory() !== preparedDirectory) {
          prepared = await this.prepareStep(signal)
        }
      } catch (error: unknown) {
        // 已认领但尚未进入 step：先把消息归还队列，再由外层写 turn/end 并结束本轮。
        if (claimsHeld) {
          this.host.inbox.returnClaims()
          claimsHeld = false
        }
        throw error
      }
      signal.throwIfAborted()
      session.append('step/start', { turn, step: 1 })
      stepOpen = true
      this.openStepRecovery()
      this.host.inbox.noteStepStarted()
      claimsHeld = false
      const completion = Promise.withResolvers<TurnEndReason>()
      const turnAbort = new AbortController()
      const active: ActiveTurn = {
        turn,
        turnId: randomUUID(),
        step: 1,
        selection: prepared.selection,
        toolStep: prepared.toolStep,
        turnAbort,
        signal: AbortSignal.any([signal, turnAbort.signal]),
        stepOpen: true,
        assistantCommitted: false,
        closed: false,
        cancellationPending: false,
        inputDelivered: false,
        toolCalls: new Map(),
        resolve: completion.resolve,
        completion: completion.promise,
      }
      activeTurn = active
      turnClosed = true
      this.currentTurn = active
      const onAbort = (): void => {
        if (!active.inputDelivered) {
          this.closeActiveTurn(active, { kind: 'aborted', reason: abortCause(signal.reason) })
          return
        }
        void this.cancelActiveTurn(active)
      }
      signal.addEventListener('abort', onAbort, { once: true })
      try {
        if (signal.aborted) {
          onAbort()
          return await active.completion
        }
        const plan = this.admitStep(active, prepared.assembly, accepted)
        this.noteRoute(prepared.selection)
        const input = this.host.takeCommandInput(accepted)
        validateInput(input, this.host.connection.capabilities)
        const reconnected = !this.deliveredTurn
          ? await this.host.prepareFirstTurnHarness(signal)
          : false
        await this.host.connection.ensure(plan.prompt, prepared.selection)
        if (reconnected) await this.host.refreshCommands()
        this.host.validateSelectedRoute(prepared.selection)
        await this.host.applySessionSelection(prepared.selection, 'switching the model')
        this.dispatchRuntimeUpdates(plan)
        signal.throwIfAborted()
        active.inputDelivered = true
        this.deliveredTurn = true
        this.host.connection.deliver(input, 'followup', active.turnId, true)
        this.flushQueuedSteering()
        return await active.completion
      } finally {
        signal.removeEventListener('abort', onAbort)
      }
    } catch (error: unknown) {
      if (claimsHeld && activeTurn === undefined) {
        this.host.inbox.returnClaims()
        claimsHeld = false
      }
      const reason: TurnEndReason = signal.aborted
        ? { kind: 'aborted', reason: abortCause(signal.reason) }
        : { kind: 'error', error: { message: errorText(error), code: 'HUB_TURN_ERROR' } }
      if (activeTurn !== undefined) {
        if (
          reason.kind === 'aborted' &&
          activeTurn.inputDelivered &&
          this.host.connection.current() !== undefined
        ) {
          await this.cancelActiveTurn(activeTurn)
          return await activeTurn.completion
        }
        this.closeActiveTurn(activeTurn, reason)
        await activeTurn.completion
      } else if (!turnClosed) {
        closeBare(reason)
      }
      return activeTurn !== undefined ? await activeTurn.completion : bareReason
    } finally {
      if (this.currentTurn === activeTurn) this.currentTurn = undefined
    }
  }

  private async prepareStep(signal: AbortSignal): Promise<PreparedStep> {
    signal.throwIfAborted()
    const current = this.host.model.current()
    if (current === undefined)
      throw new Error(`agent ${String(this.host.agent.id)} has no model selection`)
    const selection: ModelSelection = {
      provider: current.provider,
      model: current.model,
      ...(current.reasoningEffort === undefined
        ? {}
        : { reasoningEffort: current.reasoningEffort }),
    }
    this.host.validateSelectedRoute(selection)
    if (this.host.connection.current() !== undefined) {
      await this.host.applySessionSelection(selection, 'switching the model')
    }
    this.host.validateSelectedRoute(selection)
    const toolStep = ToolStep.capture(this.host.ctx.tools, this.host.agent)
    const assembly = await this.host.ctx.systemPrompt.assemble({
      ...assembleContextFor(this.host.agent, signal),
      modelSelection: selection,
      toolStep,
    })
    signal.throwIfAborted()
    return { selection, toolStep, assembly }
  }

  private admitStep(
    turn: ActiveTurn,
    assembly: PromptAssembly,
    messages: readonly UserMessage[],
  ): PromptPlan {
    for (const update of assembly.systemUpdates(false)) {
      this.host.session.append(
        'system/message',
        { turn: turn.turn, step: turn.step, message: update.message },
        update.intent,
      )
    }
    for (const message of messages) {
      this.appendUserMessage(message, turn.step === 1)
    }
    return this.logContext(assembly)
  }

  private logContext(assembly: PromptAssembly): PromptPlan {
    const prompt = renderPrompt(assembly)
    const sections = renderContextSections(assembly)
    const snapshot = sections.length === 0 ? '' : renderContextSnapshot(assembly)
    if (snapshot.length > 0 && snapshot !== this.lastContextText) {
      this.lastContextText = snapshot
      const source = { kind: 'agent-hub-context', form: 'snapshot', sections } as const
      const message = createUserMessage({
        content: [{ type: 'text', text: snapshot }],
        source,
      })
      this.host.session.append('user/message', message, { surfaceOp: 'append' })
    }
    const context: RuntimeContextUpdate | undefined =
      snapshot.length === 0
        ? undefined
        : {
            text: snapshot,
            message: {
              content: [{ type: 'text', text: snapshot }],
              source: { kind: 'agent-hub-context', form: 'snapshot', sections },
            },
          }
    return {
      prompt,
      ...(context === undefined ? {} : { context }),
    }
  }

  private noteRoute(selection: ModelSelection): void {
    const context = { provider: this.host.providerId, model: selection.model }
    const previous = this.host.session.requestContext()
    if (previous?.provider === context.provider && previous.model === context.model) return
    this.host.session.append('request/context', context)
  }

  private dispatchRuntimeUpdates(plan: PromptPlan): void {
    const harness = this.host.connection.current()
    if (harness === undefined || this.host.isDisposed()) return
    const context = plan.context
    if (context === undefined || context.text === this.deliveredContext) return
    this.deliveredContext = context.text
    const turn = this.currentTurn
    if (turn === undefined || turn.closed) return
    this.host.connection.deliver(
      { type: 'message', messages: [context.message] },
      'inject',
      turn.turnId,
    )
  }

  async handleHarnessEvent(event: HarnessEvent): Promise<void> {
    const turn = this.currentTurn
    if (event.type === 'config') {
      try {
        await this.host.acceptSessionInfo({ config: event.config, catalog: event.catalog })
        this.host.emitAgentsChanged()
      } catch (error: unknown) {
        const failure: HarnessRuntimeFailure = {
          message: errorText(error),
          code: 'HUB_CONFIG_INVALID',
        }
        this.host.connection.setRuntimeFailure(failure)
        this.closeFatal(turn, failure)
      }
      return
    }
    if (event.type === 'fatal') {
      const failure: HarnessRuntimeFailure = {
        message: event.error.message,
        code: event.error.code,
      }
      this.host.connection.setRuntimeFailure(failure)
      this.closeFatal(turn, failure)
      return
    }
    if (event.type === 'catalog') {
      try {
        await this.host.refreshCommands()
      } catch (error: unknown) {
        if (turn === undefined || turn.closed) {
          this.host.ctx.logger.warn(
            `agent ${String(this.host.agent.id)}: catalog refresh failed: ${errorText(error)}`,
          )
        } else {
          this.closeActiveTurn(turn, {
            kind: 'error',
            error: { message: errorText(error), code: 'HUB_CATALOG_ERROR' },
          })
        }
      }
      return
    }
    if (event.type === 'cwd') {
      await this.host.applyHarnessWorkingDirectory(event.cwd)
      return
    }
    if (turn === undefined || turn.closed) {
      this.host.ctx.logger.error(
        `agent ${String(this.host.agent.id)}: adapter emitted ${event.type} outside an active turn (turnId ${event.turnId})`,
      )
      return
    }
    if (event.turnId !== turn.turnId) {
      this.host.ctx.logger.error(
        `agent ${String(this.host.agent.id)}: adapter emitted ${event.type} for turn ${event.turnId}; active turn is ${turn.turnId}`,
      )
      return
    }
    try {
      switch (event.type) {
        case 'turn-end': {
          const unanswered = [...turn.toolCalls].filter(
            ([, call]) => !call.started || !call.completed,
          )
          if (unanswered.length > 0) {
            throw new Error(
              'adapter ended turn with unanswered DSH tool calls: ' +
                unanswered.map(([callId]) => callId).join(', '),
            )
          }
          this.closeActiveTurn(turn, this.turnReason(event, turn))
          return
        }
        case 'assistant-delta':
          this.host.turnStream.pushDelta(turn.turn, turn.step, turn.stepOpen, event)
          return
        case 'timeline': {
          this.host.connection.requireCapability('timeline', 'timeline entries')
          const record = { timelineVersion: 1 as const, ...event.entry }
          const seq = this.host.records.writeTimeline(record)
          this.host.ctx.emit('agent-hub/timeline', {
            sessionId: String(this.host.agent.id),
            seq,
            record,
          })
          return
        }
        case 'external-tool-call': {
          this.host.connection.requireCapability('externalTools', 'external tool events')
          this.host.records.writeExternalToolCall(event.call)
          return
        }
        case 'external-tool-result': {
          this.host.connection.requireCapability('externalTools', 'external tool events')
          this.host.records.writeExternalToolResult(event.result)
          return
        }
        case 'assistant':
          await this.commitAssistant(turn, event)
      }
    } catch (error: unknown) {
      this.closeActiveTurn(turn, {
        kind: 'error',
        error: { message: errorText(error), code: 'HUB_EVENT_ERROR' },
      })
    }
  }

  private closeFatal(turn: ActiveTurn | undefined, failure: HarnessRuntimeFailure): void {
    if (turn !== undefined && !turn.closed) {
      this.closeActiveTurn(turn, {
        kind: 'error',
        error: {
          message: failure.message,
          code: failure.code ?? 'HUB_HARNESS_FAILED',
        },
      })
    }
    this.host.connection.disposeCurrent()
  }

  private async commitAssistant(
    turn: ActiveTurn,
    event: Extract<HarnessEvent, { type: 'assistant' }>,
  ): Promise<void> {
    if (event.interrupted === true && !turn.cancellationPending) {
      throw new Error(
        'adapter marked an assistant message interrupted without a pending cancellation',
      )
    }
    const announced = event.content.flatMap((block) => (block.type === 'tool-call' ? [block] : []))
    this.host.toolClaims.assertNewCallIds(announced.map((block) => block.id))
    if (turn.assistantCommitted) await this.advanceStep(turn)
    if (turn.closed) return
    const messageId = this.host.turnStream.commitAssistant(
      turn.turn,
      turn.step,
      turn.selection,
      event,
    )
    if (event.revertToken !== undefined)
      this.host.recordAssistantRevertPoint(messageId, event.revertToken)
    for (const block of announced) this.host.toolClaims.register(turn, block)
    turn.assistantCommitted = true
  }

  private appendUserMessage(message: UserMessage, recordRevertPoint = false): void {
    this.host.session.append('user/message', message, { surfaceOp: 'append' })
    if (recordRevertPoint && message.source.kind === 'user')
      this.host.recordUserRevertPoint(String(message.id))
  }

  private async advanceStep(turn: ActiveTurn): Promise<void> {
    if (turn.stepOpen) {
      this.closeStepRecovery(turn)
      this.host.session.append('step/end', { turn: turn.turn, step: turn.step })
      turn.stepOpen = false
    }
    const prepared = await this.prepareStep(turn.signal)
    turn.step += 1
    this.host.session.append('step/start', { turn: turn.turn, step: turn.step })
    turn.stepOpen = true
    this.openStepRecovery()
    turn.selection = prepared.selection
    turn.toolStep = prepared.toolStep
    turn.assistantCommitted = false
    this.host.inbox.noteStepStarted()
    for (const update of prepared.assembly.systemUpdates(false)) {
      this.host.session.append(
        'system/message',
        { turn: turn.turn, step: turn.step, message: update.message },
        update.intent,
      )
    }
    const plan = this.logContext(prepared.assembly)
    this.noteRoute(prepared.selection)
    this.dispatchRuntimeUpdates(plan)
    this.flushQueuedSteering()
  }

  private turnReason(
    event: Extract<HarnessEvent, { type: 'turn-end' }>,
    turn: ActiveTurn,
  ): TurnEndReason {
    switch (event.reason) {
      case 'completed':
        return { kind: 'completed' }
      case 'aborted':
        return { kind: 'aborted', reason: abortCause(turn.signal.reason) }
      case 'max-tokens':
        return { kind: 'max-tokens' }
      case 'refusal':
        return { kind: 'blocked' }
      case 'error':
        return {
          kind: 'error',
          error: {
            message: event.error.message,
            code: event.error.code ?? 'HARNESS_ERROR',
          },
        }
      default:
        throw new Error('unknown harness turn reason')
    }
  }

  private async cancelActiveTurn(turn: ActiveTurn): Promise<void> {
    if (turn.cancellationPending || turn.closed) return
    turn.cancellationPending = true
    try {
      await this.host.connection.interruptTurn()
    } catch (error: unknown) {
      this.closeActiveTurn(turn, {
        kind: 'error',
        error: {
          message: 'harness interrupt failed: ' + errorText(error),
          code: 'HUB_INTERRUPT_ERROR',
        },
      })
    }
  }

  private closeActiveTurn(turn: ActiveTurn, reason: TurnEndReason): void {
    if (turn.closed) return
    turn.closed = true
    turn.turnAbort.abort()
    this.lastTurnReasonValue = reason
    try {
      this.host.turnStream.settleStream(turn.turn, turn.step, turn.selection, reason)
      if (reason.kind === 'aborted') {
        this.host.records.settleOpenExternalTools({ status: 'cancelled' })
      } else {
        this.host.records.settleOpenExternalTools({
          status: 'failed',
          error:
            reason.kind === 'error'
              ? reason.error.message
              : 'external tool result was not reported',
        })
      }
      if (turn.stepOpen) {
        this.closeStepRecovery(turn)
        this.host.session.append('step/end', { turn: turn.turn, step: turn.step })
        turn.stepOpen = false
      }
      this.host.session.append('turn/end', { turn: turn.turn, reason })
      this.host.inbox.noteTurnEnd(reason.kind)
    } catch (error: unknown) {
      this.host.ctx.logger.error(
        `agent ${String(this.host.agent.id)}: failed to close turn ${turn.turn}`,
        error,
      )
    } finally {
      if (this.currentTurn === turn) this.currentTurn = undefined
      turn.resolve(reason)
    }
    if (reason.kind === 'error')
      this.host.dispatch.emit('agent/error', {
        turn: turn.turn,
        step: turn.step,
        error: reason.error,
      })
  }

  private openStepRecovery(): void {
    const recovery = new ToolCallRecovery()
    this.stepRecovery = recovery
    this.stopStepRecovery = this.host.ctx.on('session/event', (session, event) => {
      if (session !== this.host.session || this.stepRecovery !== recovery) return
      recovery.observe(event)
    })
  }

  private closeStepRecovery(turn?: ActiveTurn): void {
    const recovery = this.stepRecovery
    const stop = this.stopStepRecovery
    this.stepRecovery = undefined
    this.stopStepRecovery = undefined
    stop?.()
    if (recovery !== undefined) {
      for (const event of recovery.results()) {
        this.host.session.append('tool/result', event.data, {
          surfaceOp: 'append',
          ...(event.sourceEventSeqs === undefined
            ? {}
            : { sourceEventSeqs: event.sourceEventSeqs }),
        })
      }
    }
    turn?.toolCalls.clear()
  }

  private scheduleSteeringDelivery(): void {
    this.host.connection.scheduleSteeringFlush(() => {
      this.flushQueuedSteering()
    })
  }

  private flushQueuedSteering(): void {
    const turn = this.currentTurn
    const harness = this.host.connection.current()
    if (turn === undefined || turn.closed || harness === undefined) return
    while (this.host.inbox.nextStep.length > 0) {
      const mode = this.targetModes.get(String(this.host.inbox.nextStep[0]!.id)) ?? 'inject'
      const claimed = this.host.inbox.claimNextStepBatch(turn.turn)
      for (const message of claimed) {
        this.appendUserMessage(message)
        const messageMode = this.targetModes.get(String(message.id)) ?? mode
        this.targetModes.delete(String(message.id))
        const input: HarnessInput = {
          type: 'message',
          messages: [harnessMessage(message)],
        }
        validateInput(input, this.host.connection.capabilities)
        if (messageMode === 'steer') this.host.connection.requireCapability('steer', 'steer input')
        this.host.connection.deliver(input, messageMode, turn.turnId, true)
      }
    }
  }
}
