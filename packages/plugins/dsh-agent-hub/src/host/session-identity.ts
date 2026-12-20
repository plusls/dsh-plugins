/** 会话运行时类型判定：常规路径只信在线实例与 Hub 记录，保留命名空间只用于早期残留与原生边界。 */

import { HUB_SESSION_PREFIX } from '../shared/contract.ts'
import type { StoredSessionRecord } from '../shared/schema/storage.ts'
import { sessionRuntimeOfRecord } from './session-runtime.ts'

/**
 * 保留命名空间判断仅用于未提交残留、记录冲突检查与原生创建边界。
 * 不得用于常规运行时类型解析，也不能从会话 ID 反推 adapterId。
 */
export function isEarlyStageHubAdapterSessionId(sessionId: string): boolean {
  return sessionId.startsWith(HUB_SESSION_PREFIX)
}

/** 类型分流只需要读取已提交会话记录。 */
export interface SessionIdentityRelations {
  readonly sessionRecord: (sessionId: string) => StoredSessionRecord | undefined
}

/** 同步分流判断：adapter 记录与保留命名空间都必须离开原生路径，交给 Hub 校验或拒绝。 */
export function isAdapterSessionRouting(
  relations: SessionIdentityRelations,
  sessionId: string,
  options: { readonly live?: boolean | undefined } = {},
): boolean {
  if (options.live === true) return true
  const record = relations.sessionRecord(sessionId)
  if (record !== undefined && sessionRuntimeOfRecord(record).kind === 'adapter') return true
  return isEarlyStageHubAdapterSessionId(sessionId)
}
