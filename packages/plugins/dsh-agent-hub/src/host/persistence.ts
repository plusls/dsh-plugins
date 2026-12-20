/** adapter 原生句柄的持久化接口。 */

import type { HarnessPersistence, HarnessPersistenceStore } from '../shared/contract.ts'

export interface HubPersistenceHost {
  /** 返回 null 表示当前会话尚未保存过外部恢复句柄。 */
  read: () => Promise<HarnessPersistence | null>
  write: (state: HarnessPersistence) => Promise<void>
}

export class HubPersistence implements HarnessPersistenceStore {
  constructor(private readonly host: HubPersistenceHost) {}

  read(): Promise<HarnessPersistence | null> {
    return this.host.read()
  }

  write(state: HarnessPersistence): Promise<void> {
    return this.host.write(state)
  }
}
