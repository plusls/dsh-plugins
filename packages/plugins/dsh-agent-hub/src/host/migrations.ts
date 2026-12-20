/** Agent Hub SQLite 域迁移脚本：按注册顺序幂等执行，完成后记录到 migrations 表。 */

import type { HubDomain } from './relations.ts'
import { checkoutRecordSchema } from '../shared/schema/storage.ts'
import { parseSchema } from '../shared/schema/common.ts'

export interface HubMigration {
  readonly id: string
  apply: (domain: HubDomain) => Promise<void>
}

export const HUB_MIGRATIONS: readonly HubMigration[] = [
  {
    id: 'v8-checkout-first-session',
    async apply(domain) {
      const checkouts = domain.table('checkouts')
      const sessions = domain.table('sessions')
      for (const [id, record] of checkouts.entries()) {
        if (record.firstSessionId !== undefined) continue
        const first = [...sessions.entries()]
          .filter(([, session]) => session.checkout_id === id)
          .toSorted(
            ([leftId, left], [rightId, right]) =>
              left.created_at - right.created_at || leftId.localeCompare(rightId),
          )[0]?.[0]
        if (first === undefined) continue
        const next = parseSchema(
          checkoutRecordSchema,
          { ...record, firstSessionId: first },
          'checkout record migration',
        )
        await checkouts.put(id, next)
      }
    },
  },
]
