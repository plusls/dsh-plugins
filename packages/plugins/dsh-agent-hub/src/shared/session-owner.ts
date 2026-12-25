/** 会话所有者的类型辅助：只复用类型定义，避免客户端因导入 schema 模块引入 Zod 运行时。 */

import type { SessionOwner } from './schema/hub.ts'

/** 判断两个会话所有者是否指向同一个 Workspace 或同一个 Agent。 */
export function sameSessionOwner(left: SessionOwner, right: SessionOwner): boolean {
  if (left.kind !== right.kind) return false
  return left.kind === 'agent' && right.kind === 'agent'
    ? left.sessionId === right.sessionId
    : left.kind === 'workspace' && right.kind === 'workspace'
      ? left.workspaceId === right.workspaceId
      : false
}
