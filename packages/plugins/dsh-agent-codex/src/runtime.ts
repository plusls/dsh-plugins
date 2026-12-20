/** Codex app-server 的 JSON-RPC stdio 进程包装，测试可替换整个运行时。 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'

export interface CodexServerRequest {
  readonly method: string
  readonly params: unknown
  readonly signal: AbortSignal
}

export interface CodexExitInfo {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
  readonly error: Error | undefined
}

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
  readonly warn?: (message: string) => void
}

export interface CodexRuntime {
  start: (options: CodexStartOptions) => Promise<CodexAppServer>
}

interface PendingRequest {
  readonly method: string
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
}

interface JsonRpcResponse {
  readonly id: number | string
  readonly result?: unknown
  readonly error?: { readonly code?: number; readonly message?: string }
}

interface JsonRpcMessage {
  readonly id?: number | string
  readonly method?: string
  readonly params?: unknown
  readonly result?: unknown
  readonly error?: { readonly code?: number; readonly message?: string }
}

const STDERR_TAIL_LIMIT = 4000
const CLOSE_TIMEOUT_MS = 3000

function messageOfUnknown(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isResponse(message: JsonRpcMessage): message is JsonRpcResponse {
  return message.method === undefined && message.id !== undefined
}

class ProcessCodexAppServer implements CodexAppServer {
  private readonly pending = new Map<number, PendingRequest>()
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
        const failure = info.error ?? new Error(
          'Codex app-server exited' + (info.code === null ? '' : ' with code ' + String(info.code))
        )
        for (const pending of this.pending.values()) pending.reject(failure)
        this.pending.clear()
        for (const handler of this.exitHandlers) {
          try { handler(info) } catch (error: unknown) { this.warn('codex: exit handler failed: ' + messageOfUnknown(error)) }
        }
        for (const waiter of this.exitWaiters.splice(0)) waiter()
        resolve()
      }
      this.child.on('error', error => {
        finish({ code: null, signal: null, error })
      })
      this.child.on('exit', (code, signal) => {
        finish({ code, signal, error: undefined })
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
      this.pending.set(id, { method, resolve, reject })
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
    try { this.child.stdin.end() } catch { /* 进程已关闭时忽略 */ }
    try { this.child.kill('SIGTERM') } catch { /* 进程已退出时忽略 */ }
    const timer = setTimeout(() => {
      if (!this.exited) {
        try { this.child.kill('SIGKILL') } catch { /* 进程已退出时忽略 */ }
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

  private consume(chunk: string): void {
    this.buffer += chunk
    let index: number
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).trim()
      this.buffer = this.buffer.slice(index + 1)
      if (line.length === 0) continue
      let message: JsonRpcMessage
      try {
        const parsed: unknown = JSON.parse(line)
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue
        message = parsed
      } catch {
        this.warn('codex: ignored non-JSON app-server output: ' + line.slice(0, 200))
        continue
      }
      this.handleMessage(message)
    }
  }

  private handleMessage(message: JsonRpcMessage): void {
    if (isResponse(message)) {
      const id = typeof message.id === 'number' ? message.id : undefined
      const pending = id === undefined ? undefined : this.pending.get(id)
      if (pending === undefined || id === undefined) return
      this.pending.delete(id)
      if (message.error !== undefined) {
        const detail = message.error.message ?? 'JSON-RPC error'
        pending.reject(new Error('Codex app-server ' + pending.method + ' failed: ' + detail))
        return
      }
      pending.resolve(message.result)
      return
    }
    if (message.method === undefined) return
    if (message.id !== undefined) {
      void this.handleServerRequest(message.id, message.method, message.params)
      return
    }
    for (const handler of this.notificationHandlers) {
      try { handler(message.method, message.params) } catch (error: unknown) {
        this.warn('codex: notification handler failed: ' + messageOfUnknown(error))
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
      return new ProcessCodexAppServer(child, options.warn ?? (() => undefined))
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
  const initialAbort = abortError()
  if (initialAbort !== undefined) {
    await server.close().catch(() => undefined)
    throw initialAbort
  }
  const onAbort = (): void => { void server.close() }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    await initializeCodexAppServer(server)
    const initializedAbort = abortError()
    if (initializedAbort !== undefined) throw initializedAbort
    return server
  } catch (error: unknown) {
    await server.close().catch(() => undefined)
    throw error
  } finally {
    signal?.removeEventListener('abort', onAbort)
  }
}