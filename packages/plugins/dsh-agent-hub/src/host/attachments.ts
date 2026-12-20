import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import type { HarnessAttachments } from '../shared/contract.ts'

export function harnessAttachments(store: AttachmentStore): HarnessAttachments {
  return {
    async readImage(attachment, signal) {
      const stored = await store.readImage(attachment, signal)
      return { attachment: stored.ref, data: stored.data }
    },
    async readFile(attachment, signal) {
      const parts: Uint8Array[] = []
      let total = 0
      for await (const chunk of store.readFileStream(attachment, signal)) {
        parts.push(chunk)
        total += chunk.byteLength
      }
      if (total !== attachment.bytes)
        throw new Error('attachment file byte length changed while reading')
      const data = new Uint8Array(total)
      let offset = 0
      for (const part of parts) {
        data.set(part, offset)
        offset += part.byteLength
      }
      return data
    },
  }
}
