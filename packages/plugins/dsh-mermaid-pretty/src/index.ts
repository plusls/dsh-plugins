/**
 * Mermaid 图表插件的 Host 半：按需向浏览器提供打包好的 Mermaid 运行时。
 *
 * 插件只注册一条只读路由，不保存会话内容。
 */

import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import type { Context } from '@deepseek-ai/cordis'
import { RUNTIME_ROUTE } from './shared.ts'

/** Cordis 插件名。 */
export const name = 'mermaid-pretty'
/** 需要 Host 的 Fetch 路由服务。 */
export const inject = ['connection']

interface FetchRoute {
  readonly path: string
  readonly methods: readonly string[]
  readonly requestBody: 'buffered' | 'streaming'
  fetch: (request: Request) => Promise<Response>
}

/** 创建只读运行时路由；loadAsset 返回 null 时响应 404。 */
export function createRuntimeRoute(loadAsset: () => ArrayBuffer | null): FetchRoute {
  let lastAsset: ArrayBuffer | null | undefined
  let lastEtag = ''
  const etagOf = (asset: ArrayBuffer): string => {
    if (lastAsset !== asset) {
      lastAsset = asset
      lastEtag = `"${createHash('sha256').update(new Uint8Array(asset)).digest('base64url').slice(0, 16)}"`
    }
    return lastEtag
  }
  return {
    path: RUNTIME_ROUTE,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const asset = loadAsset()
      if (asset === null) {
        return Response.json(
          { error: 'Mermaid runtime unavailable' },
          {
            status: 404,
            headers: { 'cache-control': 'no-store' },
          },
        )
      }
      const etag = etagOf(asset)
      if (request.headers.get('if-none-match') === etag) {
        return new Response(null, { status: 304, headers: { etag, 'cache-control': 'no-cache' } })
      }
      return new Response(asset, {
        status: 200,
        headers: {
          'content-type': 'text/javascript; charset=utf-8',
          'content-length': String(asset.byteLength),
          etag,
          'cache-control': 'no-cache',
          'x-content-type-options': 'nosniff',
        },
      })
    },
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    readonly connection: {
      readonly fetch: { register: (route: FetchRoute) => () => void }
    }
  }
}

/** 解析 mermaid 包内的独立浏览器运行时。 */
function runtimeAssetPath(): string {
  const require = createRequire(import.meta.url)
  return require.resolve('mermaid/dist/mermaid.min.js')
}

/**
 * 注册运行时路由；浏览器第一次打开图表时才下载脚本，避免每个会话都加载 5 MB 运行时。
 * @param ctx - Host 插件上下文。
 */
export function apply(ctx: Context): void {
  let cached: ArrayBuffer | null | undefined
  const loadAsset = (): ArrayBuffer | null => {
    if (cached !== undefined) return cached
    try {
      const bytes = readFileSync(runtimeAssetPath())
      const buffer = new ArrayBuffer(bytes.byteLength)
      new Uint8Array(buffer).set(bytes)
      cached = buffer
    } catch (error) {
      cached = null
      console.error('mermaid-pretty: failed to read mermaid runtime', error)
    }
    return cached
  }

  ctx.effect(
    () => ctx.connection.fetch.register(createRuntimeRoute(loadAsset)),
    'mermaid-pretty: runtime route',
  )
}
