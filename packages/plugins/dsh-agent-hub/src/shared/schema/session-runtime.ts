/** 创建或切换会话时选择的运行时目标。 */
export type SessionRuntimeTarget =
  { readonly kind: 'dsh' } | { readonly kind: 'adapter'; readonly adapterId: string }

/** Hub SQLite sessions 行记录的完整运行时身份。 */
export type SessionRuntime =
  | { readonly kind: 'dsh' }
  | { readonly kind: 'adapter'; readonly adapterType: string; readonly adapterId: string }

/** 比较两个运行时目标是否指向同一运行时。 */
export function sameRuntimeTarget(
  left: SessionRuntimeTarget,
  right: SessionRuntimeTarget,
): boolean {
  if (left.kind === 'dsh') return right.kind === 'dsh'
  return right.kind === 'adapter' && left.adapterId === right.adapterId
}
