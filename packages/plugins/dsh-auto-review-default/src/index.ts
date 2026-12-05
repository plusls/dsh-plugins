/**
 * 为新会话提供 Auto review 权限预设的默认值。权限预设服务有意只让设置项
 * 保存配置表中的预设，因此本插件在串行 `agent/created` 事件中把符合条件的
 * 新会话切换到 Auto：此时服务已经写入初始权限，Agent 尚未交还创建方。插件
 * 运行在 Host，不需要浏览器。
 *
 * @module @plusls/dsh-auto-review-default
 */

import type { Context } from '@deepseek-ai/cordis'
import type { SessionStartSource } from '@deepseek-ai/dsh-agent'
import type { PermissionPresetService } from '@deepseek-ai/dsh-permission-presets'

/** Loader 诊断里使用的 Cordis 插件名。 */
export const name = 'dsh-auto-review-default'
/** 本插件要改写的初始权限由该服务固定。 */
export const inject = ['permissionPresets']

/**
 * 仅在当前会话可用的保留预设标识。使用字面量，避免本包在运行时 import
 * 由宿主提供的 DSH 包。
 */
const AUTO_PRESET = 'auto'

/** 区分真正新建普通会话所需的 Session header 字段。 */
export interface NewSessionHeader {
  /** 会话是否包含从分叉继承的事件前缀。 */
  readonly isSeeded: boolean
  /** 非普通会话时为 `subagent` 或 `side`。 */
  readonly origin?: 'subagent' | 'side'
}

/** 从一次 `agent/created` 载荷中取出的判断依据。 */
export interface NewSessionCandidate {
  /** Agent 的创建原因，只有 `startup` 代表新会话。 */
  readonly source: SessionStartSource
  /** Agent 所属会话的 header。 */
  readonly header: NewSessionHeader
}

/** 执行选择并上报结果的回调。 */
export interface AutoDefaultHooks {
  /** Auto review integration 当前是否发布了它的预设。 */
  readonly available: boolean
  /** 为候选会话选择 Auto。 */
  select(): void
  /** 向 Host 日志写一条警告。 */
  warn(message: string): void
}

/** 插件存活期间跨 Agent 创建共享的状态。 */
export interface AutoDefaultState {
  /** 是否已经记录过 Auto 不可用的警告。 */
  unavailableWarned: boolean
}

/**
 * 符合条件的新会话选上 Auto，其余会话保持不动。非 startup 来源、带分叉种子
 * 的会话、侧边对话和子智能体会保留权限服务固定或创建方选择的预设；选择失败
 * 只记录警告，不打断 Agent 创建。
 * @param candidate - Agent 创建载荷里的来源和 header。
 * @param hooks - 可用性判断，以及选择与警告回调。
 * @param state - 去重警告用的可变状态。
 */
export function applyAutoDefault(
  candidate: NewSessionCandidate,
  hooks: AutoDefaultHooks,
  state: AutoDefaultState,
): void {
  if (candidate.source !== 'startup') return
  if (candidate.header.isSeeded || candidate.header.origin !== undefined) return
  if (!hooks.available) {
    if (state.unavailableWarned) return
    state.unavailableWarned = true
    hooks.warn('dsh-auto-review-default: preset "auto" is unavailable; enable the Auto review bundle to make automatic review the default permission')
    return
  }
  try {
    hooks.select()
  } catch (error: unknown) {
    hooks.warn(`dsh-auto-review-default: could not select preset "auto": ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** 安装把符合条件的新会话默认设为 Auto review 的 Host 监听器。 */
export function apply(ctx: Context): void {
  const permissionPresets: Pick<PermissionPresetService, 'names' | 'set'> = ctx.permissionPresets
  const state: AutoDefaultState = { unavailableWarned: false }
  ctx.on('agent/created', ({ agent, source }) => {
    applyAutoDefault(
      { source, header: agent.session.header },
      {
        available: permissionPresets.names.includes(AUTO_PRESET),
        select: () => { permissionPresets.set(agent.session, AUTO_PRESET) },
        warn: (message) => { ctx.logger.warn(message) },
      },
      state,
    )
  })
}
