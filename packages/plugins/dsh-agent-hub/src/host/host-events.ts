/** Hub 状态变化的 Server-Sent Events 流；每个连接订阅 Host 事件并在断开时清理。 */

import type { Context } from '@deepseek-ai/cordis'

const NL = String.fromCharCode(10)
const HEADER = 'retry: 1000' + NL + NL + ': hub events' + NL + NL
const CHANGED = 'event: changed' + NL + 'data: {}' + NL + NL
const SESSION_CHANGED_PREFIX = 'event: session-changed' + NL + 'data: '
const EVENT_END = NL + NL
const NOOP = (): void => {}

export function hubEventStream(ctx: Context, signal: AbortSignal): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  let closed = false
  let stop = NOOP
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const finish = (): void => {
        if (closed) return
        closed = true
        stop()
        try {
          controller.close()
        } catch {
          // 流已被取消时 close 可能抛错，忽略。
        }
      }
      const send = (text: string): void => {
        if (closed) return
        try {
          controller.enqueue(encoder.encode(text))
        } catch {
          finish()
        }
      }
      const changed = (): void => {
        send(CHANGED)
      }
      const agentsChanged = (sessionId: string): void => {
        send(CHANGED)
        send(SESSION_CHANGED_PREFIX + JSON.stringify({ sessionId }) + EVENT_END)
      }
      const offAdapters = ctx.on('agent-hub/adapters-changed', changed)
      const offAgents = ctx.on('agent-hub/agents-changed', agentsChanged)
      const offState = ctx.on('agent-hub/state-changed', changed)
      stop = () => {
        offAdapters()
        offAgents()
        offState()
        signal.removeEventListener('abort', finish)
      }
      signal.addEventListener('abort', finish, { once: true })
      if (signal.aborted) {
        finish()
        return
      }
      send(HEADER)
    },
    cancel() {
      closed = true
      stop()
    },
  })
}
