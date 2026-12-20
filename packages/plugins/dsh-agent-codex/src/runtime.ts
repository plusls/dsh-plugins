/** Codex app-server 的 JSON-RPC stdio 进程包装，测试可替换整个运行时。 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { jsonRpcMessageSchema, type JsonRpcError, type JsonRpcMessage } from './protocol.ts'

export interface CodexServerRequest {
  readonly method: string
  readonly params: unknown
  readonly signal: AbortSignal
}

/** 进程结束原因；exited 分支的 code/signal 为 null 沿用 Node child_process exit 事件语义。 */
export type CodexExitInfo =
  | { readonly kind: 'error'; readonly error: Error }
  | { readonly kind: 'exited'; readonly code: number | null; readonly signal: NodeJS.Signals | null }

export interface CodexAppServer {
  request: (method: string, params?: unknown) => Promise<unknown>
  notify: (method: string, params?: unknown) => void
  onNotification: (handler: (method: string, params: unknown) => void) => () => void
  onServerRequest: (handler: (request: CodexServerRequest) => Promise<unknown>) => () => void
  onExit: (handler: (info: CodexExitInfo) => void) => () => void
  close: () => Promise<void>
  stderrTail: () => string
}

export interface CodexStartOptions {
  readonly executable: string
  readonly env: NodeJS.ProcessEnv
  readonly cwd: string
  readonly warn: (message: string) => void
}

export interface CodexRuntime {
  start: (options: CodexStartOptions) => Promise<CodexAppServer>
}

interface PendingRequest {
  readonly method: string
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
}

const STDERR_TAIL_LIMIT = 4000
const CLOSE_TIMEOUT_MS = 3000

function messageOfUnknown(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

class ProcessCodexAppServer implements CodexAppServer {
  private readonly pending = new Map<string, PendingRequest>()
  private readonly notificationHandlers = new Set<(method: string, params: unknown) => void>()
  private readonly exitHandlers = new Set<(info: CodexExitInfo) => void>()
  private serverRequestHandler: ((request: CodexServerRequest) => Promise<unknown>) | undefined
  private nextId = 1
  private buffer = ''
  private stderr = ''
  private exited = false
  private exitWaiters: (() => void)[] = []
  private readonly lifetime = new AbortController()
  private readonly exitPromise: Promise<void>
  private readonly warn: (message: string) => void

  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    warn: (message: string) => void,
  ) {
    this.warn = warn
    this.exitPromise = new Promise(resolve => {
      const finish = (info: CodexExitInfo): void => {
        if (this.exited) return
        this.exited = true
        this.lifetime.abort(new Error('Codex app-server closed'))
        const failure = info.kind === 'error'
          ? info.error
          : new Error('Codex app-server exited' + (info.code === null ? '' : ' with code ' + String(info.code)))
        for (const pending of this.pending.values()) pending.reject(failure)
        this.pending.clear()
        for (const handler of this.exitHandlers) {
          try { handler(info) } catch (error: unknown) {
            this.warn('codex: exit handler failed: ' + messageOfUnknown(error))
          }
        }
        for (const waiter of this.exitWaiters.splice(0)) waiter()
        resolve()
      }
      this.child.on('error', error => {
        finish({ kind: 'error', error })
      })
      this.child.on('exit', (code, signal) => {
        finish({ kind: 'exited', code, signal })
      })
    })
    this.child.stdout.setEncoding('utf8')
    this.child.stdout.on('data', (chunk: string) => { this.consume(chunk) })
    this.child.stderr.setEncoding('utf8')
    this.child.stderr.on('data', (chunk: string) => {
      this.stderr = (this.stderr + chunk).slice(-STDERR_TAIL_LIMIT)
    })
    this.child.stdin.on('error', error => {
      this.warn('codex: app-server stdin error: ' + messageOfUnknown(error))
    })
  }

  request(method: string, params?: unknown): Promise<unknown> {
    if (this.exited) return Promise.reject(new Error('Codex app-server is not running'))
    const id = this.nextId++
    return new Promise<unknown>((resolve, reject) => {
      this.pending.set(String(id), { method, resolve, reject })
      this.write({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) })
    })
  }

  notify(method: string, params?: unknown): void {
    if (this.exited) return
    this.write({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) })
  }

  onNotification(handler: (method: string, params: unknown) => void): () => void {
    this.notificationHandlers.add(handler)
    return () => { this.notificationHandlers.delete(handler) }
  }

  onServerRequest(handler: (request: CodexServerRequest) => Promise<unknown>): () => void {
    this.serverRequestHandler = handler
    return () => { if (this.serverRequestHandler === handler) this.serverRequestHandler = undefined }
  }

  onExit(handler: (info: CodexExitInfo) => void): () => void {
    this.exitHandlers.add(handler)
    return () => { this.exitHandlers.delete(handler) }
  }

  stderrTail(): string {
    return this.stderr
  }

  async close(): Promise<void> {
    if (this.exited) return
    try { this.child.stdin.end() } catch (error: unknown) {
      this.warn('codex: app-server stdin close failed: ' + messageOfUnknown(error))
    }
    try { this.child.kill('SIGTERM') } catch (error: unknown) {
      this.warn('codex: app-server terminate failed: ' + messageOfUnknown(error))
    }
    const timer = setTimeout(() => {
      if (!this.exited) {
        try { this.child.kill('SIGKILL') } catch (error: unknown) {
          this.warn('codex: app-server kill failed: ' + messageOfUnknown(error))
        }
      }
    }, CLOSE_TIMEOUT_MS)
    timer.unref()
    await this.exitPromise
    clearTimeout(timer)
  }

  private write(message: unknown): void {
    try {
      this.child.stdin.write(JSON.stringify(message) + '\n')
    } catch (error: unknown) {
      this.warn('codex: app-server write failed: ' + messageOfUnknown(error))
    }
  }

  private failPending(error: Error): void {
    for (const pending of this.pending.values()) pending.reject(error)
    this.pending.clear()
  }

  private consume(chunk: string): void {
    this.buffer += chunk
    let index: number
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).trim()
      this.buffer = this.buffer.slice(index + 1)
      if (line.length === 0) continue
      let value: unknown
      try {
        value = JSON.parse(line)
      } catch (error: unknown) {
        const failure = new Error('Codex app-server emitted invalid JSON: ' + messageOfUnknown(error), { cause: error })
        this.warn('codex: ' + failure.message)
        this.failPending(failure)
        continue
      }
      const parsed = jsonRpcMessageSchema.safeParse(value)
      if (!parsed.success) {
        const failure = new Error('Codex app-server emitted an invalid JSON-RPC message: ' + parsed.error.message, { cause: parsed.error })
        this.warn('codex: ' + failure.message)
        this.failPending(failure)
        continue
      }
      this.handleMessage(parsed.data)
    }
  }

  private handleMessage(parsed: JsonRpcMessage): void {
    switch (parsed.kind) {
      case 'request':
        void this.handleServerRequest(parsed.id, parsed.method, parsed.params)
        return
      case 'notification':
        for (const handler of this.notificationHandlers) {
          try { handler(parsed.method, parsed.params) } catch (error: unknown) {
            const failure = new Error('codex: notification handler failed: ' + messageOfUnknown(error), { cause: error })
            this.warn(failure.message)
            this.failPending(failure)
          }
        }
        return
      case 'success': {
        const key = String(parsed.id)
        const pending = this.pending.get(key)
        if (pending === undefined) {
          const failure = new Error('Codex app-server responded with unknown request id ' + key)
          this.warn('codex: ' + failure.message)
          this.failPending(failure)
          return
        }
        this.pending.delete(key)
        pending.resolve(parsed.result)
        return
      }
      case 'error': {
        const key = String(parsed.id)
        const pending = this.pending.get(key)
        if (pending === undefined) {
          const failure = new Error('Codex app-server returned an error for unknown request id ' + key)
          this.warn('codex: ' + failure.message)
          this.failPending(failure)
          return
        }
        this.pending.delete(key)
        const error: JsonRpcError = parsed.error
        pending.reject(new Error(
          'Codex app-server ' + pending.method + ' failed: ' + error.message + ' (code ' + String(error.code) + ')',
          { cause: error },
        ))
        return
      }
      default: {
        const exhaustive: never = parsed
        throw new TypeError('unexpected JSON-RPC message ' + JSON.stringify(exhaustive))
      }
    }
  }

  private async handleServerRequest(id: number | string, method: string, params: unknown): Promise<void> {
    const handler = this.serverRequestHandler
    if (handler === undefined) {
      this.write({ jsonrpc: '2.0', id, error: { code: -32601, message: 'unsupported Codex server request: ' + method } })
      return
    }
    try {
      const result = await handler({ method, params, signal: this.lifetime.signal })
      this.write({ jsonrpc: '2.0', id, result: result ?? null })
    } catch (error: unknown) {
      this.write({ jsonrpc: '2.0', id, error: { code: -32603, message: messageOfUnknown(error) } })
    }
  }
}

export function createCodexRuntime(): CodexRuntime {
  return {
    async start(options) {
      const child = spawn(options.executable, ['app-server', '--stdio'], {
        cwd: options.cwd,
        env: options.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
      })
      await new Promise<void>((resolve, reject) => {
        const onSpawn = (): void => { cleanup(); resolve() }
        const onError = (error: Error): void => { cleanup(); reject(error) }
        const cleanup = (): void => {
          child.off('spawn', onSpawn)
          child.off('error', onError)
        }
        child.once('spawn', onSpawn)
        child.once('error', onError)
      })
      return new ProcessCodexAppServer(child, options.warn)
    },
  }
}

export async function initializeCodexAppServer(server: CodexAppServer): Promise<void> {
  await server.request('initialize', {
    clientInfo: { name: 'dsh-agent-codex', title: 'DSH Agent Codex', version: '0.1.0' },
    capabilities: { experimentalApi: true, requestAttestation: false },
  })
  server.notify('initialized', {})
}

/** 启动并初始化一个 app-server 进程；初始化失败或被取消时关闭进程后再抛出。 */
export async function openCodexAppServer(
  runtime: CodexRuntime,
  options: CodexStartOptions,
  signal?: AbortSignal,
): Promise<CodexAppServer> {
  signal?.throwIfAborted()
  const server = await runtime.start(options)
  const abortError = (): Error | undefined => {
    if (signal === undefined || !signal.aborted) return undefined
    return signal.reason instanceof Error ? signal.reason : new Error('Codex app-server startup aborted')
  }
  const closeServer = async (): Promise<void> => {
    try {
      await server.close()
    } catch (error: unknown) {
      options.warn('codex: app-server cleanup failed: ' + messageOfUnknown(error))
    }
  }
  const initialAbort = abortError()
  if (initialAbort !== undefined) {
    await closeServer()
    throw initialAbort
  }
  const onAbort = (): void => { void closeServer() }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    await initializeCodexAppServer(server)
    const initializedAbort = abortError()
    if (initializedAbort !== undefined) throw initializedAbort
    return server
  } catch (error: unknown) {
    await closeServer()
    throw error
  } finally {
    signal?.removeEventListener('abort', onAbort)
  }
}
