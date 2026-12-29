import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { describe, expect, it } from 'vitest'
import { apply } from '../src/index.ts'
import { parsePatSaveResponse } from '../src/client/parse.ts'
import { errorResponseSchema, parseSchema } from '../src/shared.ts'

type RouteFetch = (request: Request) => Promise<Response>

interface FakeOptions {
  readonly requiredScopeDenied: boolean
  readonly channelScopeDenied: boolean
}

async function withServer(
  options: FakeOptions,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    const send = (status: number, body: unknown): void => {
      response.writeHead(status, { 'content-type': 'application/json' })
      response.end(JSON.stringify(body))
    }
    if (url.pathname === '/api/user/self') {
      if (options.requiredScopeDenied) {
        send(403, { success: false, code: 'ACCESS_TOKEN_SCOPE_DENIED', message: 'missing profile' })
        return
      }
      send(200, {
        success: true,
        data: { username: 'alice', quota: 1, used_quota: 0, request_count: 0 },
      })
      return
    }
    if (url.pathname === '/api/data/self') {
      send(200, { success: true, data: [] })
      return
    }
    if (url.pathname === '/api/channel/') {
      if (options.channelScopeDenied) {
        send(403, { success: false, code: 'ACCESS_TOKEN_SCOPE_DENIED', message: 'missing channel' })
        return
      }
      send(200, { success: true, data: { items: [], total: 0 } })
      return
    }
    send(404, { success: false, message: 'not found' })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('server address unavailable')
  const baseUrl = 'http://127.0.0.1:' + String(address.port)
  try {
    await run(baseUrl)
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error === undefined) resolve()
        else reject(error)
      })
    })
  }
}

function fakeContext() {
  const routes = new Map<string, RouteFetch>()
  let stored: string | undefined
  let baseUrl = ''
  const sets: string[] = []
  const config = {
    baseUrl: {
      get: () => baseUrl,
    },
  }
  const ctx = {
    effect: (factory: () => unknown) => {
      factory()
      return () => undefined
    },
    connection: {
      fetch: {
        register: (route: { readonly path: string; readonly fetch: RouteFetch }) => {
          routes.set(route.path, route.fetch)
          return () => undefined
        },
      },
    },
    credentials: {
      resolve: async () => (stored === undefined ? undefined : { value: stored }),
      describe: async () => ({
        configured: stored !== undefined,
        writable: true,
        masked: stored === undefined ? undefined : 'pat-***',
      }),
      set: async (_ref: string, value: string) => {
        sets.push(value)
        stored = value
      },
      unset: async () => {
        stored = undefined
      },
    },
    settings: {
      configure: () => () => undefined,
      mutate: async (
        _ns: string,
        ops: ReadonlyArray<{ readonly path: readonly string[]; readonly value?: unknown }>,
      ) => {
        for (const op of ops) {
          if (op.path[0] === 'baseUrl' && typeof op.value === 'string') baseUrl = op.value
        }
      },
    },
  }
  return { ctx, routes, config, sets }
}

function startPatRoute() {
  const fake = fakeContext()
  Reflect.apply(apply, undefined, [fake.ctx, fake.config])
  const route = fake.routes.get('/api/newapi-stats/pat')
  if (route === undefined) throw new Error('pat route missing')
  return { fake, route }
}

function saveRequest(route: RouteFetch, baseUrl: string): Promise<Response> {
  return route(
    new Request('http://localhost/api/newapi-stats/pat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ baseUrl, token: 'pat-123' }),
    }),
  )
}

describe('pat save route', () => {
  it('rejects a save without writing credentials when a required permission fails', async () => {
    await withServer({ requiredScopeDenied: true, channelScopeDenied: false }, async (baseUrl) => {
      const { fake, route } = startPatRoute()
      const response = await saveRequest(route, baseUrl)
      expect(response.status).toBe(400)
      const body = parseSchema(errorResponseSchema, await response.json(), '错误响应')
      expect(body.error).toContain('profile:read')
      expect(fake.sets).toEqual([])
      expect(fake.config.baseUrl.get()).toBe('')
    })
  })

  it('saves while keeping the optional channel permission warning', async () => {
    await withServer({ requiredScopeDenied: false, channelScopeDenied: true }, async (baseUrl) => {
      const { fake, route } = startPatRoute()
      const response = await saveRequest(route, baseUrl)
      expect(response.status).toBe(200)
      const body = parsePatSaveResponse(await response.json())
      expect(fake.sets).toEqual(['pat-123'])
      expect(fake.config.baseUrl.get()).toBe(baseUrl)
      expect(body.permissions.find((item) => item.scope === 'profile:read')?.result.ok).toBe(true)
      expect(body.permissions.find((item) => item.scope === 'usage:read')?.result.ok).toBe(true)
      const channel = body.permissions.find((item) => item.scope === 'channel:read')
      expect(channel?.required).toBe(false)
      expect(channel?.result.ok).toBe(false)
    })
  })
})
