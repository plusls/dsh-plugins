/** Agent Hub SQLite 域迁移脚本：按注册顺序幂等执行，完成后记录到 migrations 表。 */

import type { HubDomain } from './relations.ts'

export interface HubMigration {
  readonly id: string
  apply: (domain: HubDomain) => Promise<void>
}

export const HUB_MIGRATIONS: readonly HubMigration[] = [
  {
    id: 'v5-drop-checkout-branches',
    async apply(domain) {
      const checkouts = domain.table('checkouts')
      // 解码已丢掉旧 branch/baseBranch 字段；重写让记录以 v5 结构落盘。
      for (const [id, record] of checkouts.entries()) {
        await checkouts.put(id, record)
      }
    },
  },
]
