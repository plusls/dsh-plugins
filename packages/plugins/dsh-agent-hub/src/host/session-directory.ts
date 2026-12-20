/** 会话当前工作目录的统一读取规则：live 投影优先，冷会话重放 workspace-root/change，最后回退 header.cwd。 */

import type { SessionEvent } from '@deepseek-ai/dsh-session'

/** 读取当前目录所需的最小会话信息，live 投影与快照重放共用。 */
export interface SessionDirectoryView {
  readonly header: { readonly cwd?: string | undefined }
  snapshotEvents: () => readonly SessionEvent[]
}

/** workingDirectory 服务里只读当前目录的最小接口。 */
export interface WorkingDirectoryReader<S> {
  get: (session: S) => string
}

/** 从 header.cwd 开始按顺序重放 workspace-root/change，返回最终目录；header 无 cwd 时返回 undefined。 */
export function replaySessionDirectory(
  headerCwd: string | undefined,
  events: readonly SessionEvent[],
): string | undefined {
  let cwd = headerCwd
  for (const event of events) {
    if (event.type === 'workspace-root/change') cwd = event.data.cwd
  }
  return cwd
}

/** 读取 live Session 的当前目录：workingDirectory 投影优先，缺失时重放快照事件。 */
export function liveSessionDirectory<S extends SessionDirectoryView>(
  workingDirectory: WorkingDirectoryReader<S> | undefined,
  session: S,
): string | null
export function liveSessionDirectory<S extends SessionDirectoryView>(
  workingDirectory: WorkingDirectoryReader<S> | undefined,
  session: S,
  fallback: string,
): string
export function liveSessionDirectory<S extends SessionDirectoryView>(
  workingDirectory: WorkingDirectoryReader<S> | undefined,
  session: S,
  fallback?: string,
): string | null {
  if (workingDirectory !== undefined) return workingDirectory.get(session)
  return replaySessionDirectory(session.header.cwd, session.snapshotEvents()) ?? fallback ?? null
}

/** 读取任意已加载或冷会话的当前目录；live 且服务存在时用投影，否则用事件重放。 */
export function sessionDirectoryFrom<S extends SessionDirectoryView>(
  workingDirectory: WorkingDirectoryReader<S> | undefined,
  header: { readonly cwd?: string | undefined },
  events: readonly SessionEvent[],
  live?: S,
): string | undefined {
  if (live !== undefined && workingDirectory !== undefined) return workingDirectory.get(live)
  if (header.cwd === undefined || header.cwd.length === 0) return undefined
  return replaySessionDirectory(header.cwd, events)
}
