/**
 * 为新会话提供 Auto review 权限预设的默认值。权限预设服务有意只让设置项
 * 保存配置表中的预设，因此本插件在串行 `agent/created` 事件中把没有显式权限
 * 的新会话切换到 Auto。插件运行在 Host，不需要浏览器。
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

/**
 * 表征会话权限的三类事件，与权限预设服务折叠当前预设时读取的事件一致。
 * 创建方可能只写其中一种，例如委派子会话只固定审批策略，任意一种都说明权限
 * 已经由创建方给出。
 */
const PERMISSION_EVENT_TYPES: ReadonlySet<string> = new Set([
  'permission/preset',
  'sandbox/mode',
  'approval/policy',
])

/** 区分真正新建普通会话所需的 Session header 字段。 */
export interface NewSessionHeader {
  /** 会话是否包含从分叉继承的事件前缀。 */
  readonly isSeeded: boolean
  /** 非普通会话时为 `subagent`、`side` 或 `rewind`。 */
  readonly origin?: 'subagent' | 'side' | 'rewind'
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
  select: () => void
  /** 向 Host 日志写一条警告。 */
  warn: (message: string) => void
}

/** 插件存活期间跨 Agent 创建共享的状态。 */
export interface AutoDefaultState {
  /** 是否已经记录过 Auto 不可用的警告。 */
  unavailableWarned: boolean
}

/**
 * 判断事件日志里是否已经存在任意一类权限事件。
 * @param events - 按日志顺序排列的事件对象。
 * @returns 出现 `permission/preset`、`sandbox/mode` 或 `approval/policy` 时为 true。
 */
export function hasPermissionEvent(events: Iterable<{ readonly type: string }>): boolean {
  for (const event of events) {
    if (PERMISSION_EVENT_TYPES.has(event.type)) return true
  }
  return false
}

/**
 * 判断载荷是否属于需要检查的新建普通会话；恢复、fork 种子以及非普通 origin
 * 保持原有权限。
 * @param candidate - Agent 创建载荷里的来源和 header。
 * @returns 只有新建普通会话返回 true。
 */
function isNewOrdinarySession(candidate: NewSessionCandidate): boolean {
  return (
    candidate.source === 'startup' &&
    !candidate.header.isSeeded &&
    candidate.header.origin === undefined
  )
}

/**
 * 符合条件且没有显式权限的新会话选上 Auto，其余会话保持不动。Auto 不可用或
 * 选择失败只记录警告，不打断 Agent 创建。
 * @param candidate - Agent 创建载荷里的来源和 header。
 * @param hasExplicitPermission - 会话日志里是否已有创建方写入的权限事件。
 * @param hooks - 可用性判断，以及选择与警告回调。
 * @param state - 去重警告用的可变状态。
 */
export function applyAutoDefault(
  candidate: NewSessionCandidate,
  hasExplicitPermission: boolean,
  hooks: AutoDefaultHooks,
  state: AutoDefaultState,
): void {
  if (!isNewOrdinarySession(candidate)) return
  if (hasExplicitPermission) return
  if (!hooks.available) {
    if (state.unavailableWarned) return
    state.unavailableWarned = true
    hooks.warn(
      'dsh-auto-review-default: preset "auto" is unavailable; enable the Auto review bundle to make automatic review the default permission',
    )
    return
  }
  try {
    hooks.select()
  } catch (error: unknown) {
    hooks.warn(
      `dsh-auto-review-default: could not select preset "auto": ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

/** 安装把没有显式权限的新会话默认设为 Auto review 的 Host 监听器。 */
export function apply(ctx: Context): void {
  const permissionPresets: Pick<PermissionPresetService, 'names' | 'set'> = ctx.permissionPresets
  const state: AutoDefaultState = { unavailableWarned: false }
  // 本插件注入 permissionPresets，激活晚于权限服务在 [Service.init] 中注册的默认权限
  // 填充；同为 prepend 时后注册的监听排在前面，因此这里先于填充运行，读到的权限
  // 事件只来自创建方。serial 派发会等待本监听器读完事件并完成选择再交给填充。
  // 去掉 prepend 或改变注册时机后，填充写入的事件会让所有新会话都被判定为已有
  // 权限而跳过。
  ctx.on(
    'agent/created',
    async ({ agent, source }) => {
      const candidate: NewSessionCandidate = { source, header: agent.session.header }
      if (!isNewOrdinarySession(candidate)) return
      // 读取期间其他调用方可以向已开放的会话写入权限，所以按 seq 追平后才做决定；
      // 最后一次 seq 核对、权限判断和 set 之间不能有 await，否则仍会覆盖并发写入。
      let hasPermission = false
      try {
        for (;;) {
          const events = await agent.session.readEvents()
          if (hasPermissionEvent(events)) {
            hasPermission = true
            break
          }
          if (events.length === agent.session.seq) break
        }
      } catch (error: unknown) {
        ctx.logger.warn(
          `dsh-auto-review-default: could not inspect existing permission events: ${error instanceof Error ? error.message : String(error)}`,
        )
        return
      }
      applyAutoDefault(
        candidate,
        hasPermission,
        {
          available: permissionPresets.names.includes(AUTO_PRESET),
          select: () => {
            permissionPresets.set(agent.session, AUTO_PRESET)
          },
          warn: (message) => {
            ctx.logger.warn(message)
          },
        },
        state,
      )
    },
    { prepend: true },
  )
}
