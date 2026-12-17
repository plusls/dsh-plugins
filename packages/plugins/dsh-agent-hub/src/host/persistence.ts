/** adapter 原生句柄的持久化接口。 */

import type { HarnessPersistence, HarnessPersistenceStore } from '../shared/contract.ts'

export interface HubPersistenceHost {
  read: () => Promise<HarnessPersistence | undefined>
  write: (state: HarnessPersistence) => Promise<void>
}

export class HubPersistence implements HarnessPersistenceStore {
  constructor(private readonly host: HubPersistenceHost) {}

  read(): Promise<HarnessPersistence | undefined> {
    return this.host.read()
  }

  write(state: HarnessPersistence): Promise<void> {
    return this.host.write(state)
  }
}
