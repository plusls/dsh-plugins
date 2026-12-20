import type { AgentOptions, Model, ModelSelection } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'

function sameSelection(left: ModelSelection | null | undefined, right: ModelSelection): boolean {
  return (
    left !== null &&
    left !== undefined &&
    left.provider === right.provider &&
    left.model === right.model &&
    left.reasoningEffort === right.reasoningEffort
  )
}

function selectionFromHeaderEvent(event: SessionEvent<'request/header'>): ModelSelection {
  const { config, adapterDefaults } = event.data.header
  return {
    provider: config.provider,
    model: config.model,
    ...(config.reasoningEffort === undefined || adapterDefaults?.reasoningEffort === true
      ? {}
      : { reasoningEffort: config.reasoningEffort }),
  }
}

/** Hub Agent 的模型选择投影；不依赖 AgentLoop 的私有 reader。 */
export class HubModel implements Model {
  private lastUsed: ModelSelection | null = null
  private pending: ModelSelection | null = null
  private requested = false

  constructor(
    private readonly session: Session,
    events: readonly SessionEvent[],
    private readonly options: AgentOptions,
    private readonly resolve: (selection: ModelSelection) => ModelSelection,
  ) {
    for (const event of events) {
      if (event.type === 'model/selection') {
        this.pending = event.data
      } else if (event.type === 'request/header') {
        this.lastUsed = selectionFromHeaderEvent(event)
        if (sameSelection(this.pending, this.lastUsed)) this.pending = null
      }
    }
  }

  current(): Readonly<ModelSelection> | undefined {
    const recorded = this.pending ?? this.lastUsed
    if (recorded !== null) return { ...recorded }
    if (this.options.provider !== undefined && this.options.model !== undefined) {
      return {
        provider: this.options.provider,
        model: this.options.model,
        ...(this.options.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: this.options.reasoningEffort }),
      }
    }
    return undefined
  }

  /** 调用方已通过 model.select 指定下一步选择，但 adapter 尚未确认生效。 */
  get hasPendingSelection(): boolean {
    return this.requested
  }

  select(selection: Readonly<ModelSelection>): void {
    const next = this.resolve(this.normalize(selection))
    const recorded = this.pending ?? this.lastUsed
    if (sameSelection(recorded, next)) return
    this.session.append('model/selection', next)
    this.pending = next
    this.requested = true
  }

  /** adapter 主动上报的生效选择：目录已在接受配置时校验，不要求 modelSwitch 能力。 */
  recordReported(selection: Readonly<ModelSelection>): void {
    const next = this.normalize(selection)
    const recorded = this.pending ?? this.lastUsed
    if (!sameSelection(recorded, next)) this.session.append('model/selection', next)
    this.pending = next
    this.requested = false
  }

  /** 初始选择由打开后的会话目录推导，调用方已完成目录校验。 */
  recordInitial(selection: Readonly<ModelSelection>): void {
    const next = this.normalize(selection)
    this.session.append('model/selection', next)
    this.pending = next
    this.requested = false
  }

  private normalize(selection: Readonly<ModelSelection>): ModelSelection {
    return {
      provider: selection.provider,
      model: selection.model,
      ...(selection.reasoningEffort === undefined
        ? {}
        : { reasoningEffort: selection.reasoningEffort }),
    }
  }
}
