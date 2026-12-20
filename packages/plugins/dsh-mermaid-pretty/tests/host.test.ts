import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'
import { createRuntimeRoute, inject, name } from '../src/index.ts'
import { RUNTIME_ROUTE } from '../src/shared.ts'

describe('Mermaid 运行时 Host 路由', () => {
  it('注册只读运行时路由并返回 JavaScript 资源', async () => {
    expect(name).toBe('mermaid-pretty')
    expect(inject).toEqual(['connection'])
    const bytes = new TextEncoder().encode('window.mermaid = {}')
    const route = createRuntimeRoute(() =>
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    )
    expect(route.path).toBe(RUNTIME_ROUTE)
    expect(route.methods).toEqual(['GET'])
    const response = await route.fetch(new Request(`http://localhost${RUNTIME_ROUTE}`))
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/javascript')
    expect(response.headers.get('content-length')).toBe(String(bytes.byteLength))
    expect(await response.text()).toBe('window.mermaid = {}')
    const etag = response.headers.get('etag')
    expect(etag).toMatch(/^"[A-Za-z0-9_-]+"$/)
    const revalidated = await route.fetch(
      new Request(`http://localhost${RUNTIME_ROUTE}`, {
        headers: { 'if-none-match': etag ?? '' },
      }),
    )
    expect(revalidated.status).toBe(304)
    expect(revalidated.headers.get('etag')).toBe(etag)
  })

  it('运行时缺失时返回 404', async () => {
    const route = createRuntimeRoute(() => null)
    const response = await route.fetch(new Request(`http://localhost${RUNTIME_ROUTE}`))
    expect(response.status).toBe(404)
  })

  it('能解析到安装的 mermaid 浏览器运行时', () => {
    const require = createRequire(import.meta.url)
    expect(require.resolve('mermaid/dist/mermaid.min.js')).toContain('mermaid')
  })
})
