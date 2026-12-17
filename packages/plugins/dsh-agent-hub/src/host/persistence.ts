/** adapter 原生句柄的持久化接口。 */

import type { HarnessPersistence, HarnessPersistenceStore } from '../shared/contract.ts'
import type { HubRelations } from './relations.ts'

export class HubPersistence implements HarnessPersistenceStore {
  constructor(
    private readonly relations: HubRelations,
    private readonly sessionId: string,
  ) {}

  read(): Promise<HarnessPersistence | undefined> {
    return Promise.resolve(this.relations.resumeHandleOf(this.sessionId))
  }

  write(state: HarnessPersistence): Promise<void> {
    return this.relations.writeResumeHandle(this.sessionId, state)
  }
}