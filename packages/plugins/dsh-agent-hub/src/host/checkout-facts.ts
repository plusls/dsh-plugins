/** 从原生 Session 日志中提取 Checkout 登记需要的工作树元数据。 */

import { z } from 'zod'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { pluginRecordOf } from '@deepseek-ai/dsh-session-store'

const WORKTREE_CREATED_RECORD = 'plugin:worktree/created'

const worktreeCreatedSchema = z.object({
  path: z.string().min(1),
})

export interface WorktreeCreationFact {
  readonly path: string
}

export interface SessionWorktreeFacts {
  readonly created?: WorktreeCreationFact
}

/** 读取最新工作树创建记录，仅用于判定 Checkout 的 kind。 */
export function sessionWorktreeFacts(events: readonly SessionEvent[]): SessionWorktreeFacts {
  let created: WorktreeCreationFact | undefined
  for (const event of events) {
    const record = pluginRecordOf(event)
    if (record?.type !== WORKTREE_CREATED_RECORD) continue
    const parsed = worktreeCreatedSchema.safeParse(record.data)
    if (parsed.success) created = { path: parsed.data.path }
  }
  return created === undefined ? {} : { created }
}
