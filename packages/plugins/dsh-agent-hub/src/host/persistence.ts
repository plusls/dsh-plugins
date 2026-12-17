/** adapter 原生句柄的持久化接口。 */

import type { HarnessPersistence, HarnessPersistenceStore } from '../shared/contract.ts'
import type { HubRecords } from './records.ts'

export class HubPersistence implements HarnessPersistenceStore {
  constructor(private readonly records: HubRecords) {}

  read(): Promise<HarnessPersistence | undefined> {
    return this.records.persistenceRead()
  }

  write(state: HarnessPersistence): Promise<void> {
    return this.records.persistenceWrite(state)
  }
}
