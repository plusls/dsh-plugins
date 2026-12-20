/** 客户端草稿发送桥测试：adapter 草稿经 Hub 提交、等待运行时与标题同步且不触碰占位会话本地状态。 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  changeDraftRuntime,
  configureDraftSession,
  submitDraftPrompt,
  syncDraftCheckoutTitle,
  waitForDraftMutations,
} from '../src/client/draft-session.ts'
import { installAdapterCommandGuard } from '../src/client/dsh-compat/index.ts'
import {
  installConversationDraftSendBridge,
  type DraftSendBridgeHooks,
} from '../src/client/dsh-compat/index.ts'

afterEach(() => {
  vi.unstubAllGlobals()
})

function createDraftSendFixture(draftSessionId = 'session-draft') {
  const released: string[] = []
  const realSession = {
    sessionId: draftSessionId,
    beginCalls: 0,
    promptCalls: 0,
    beginSubmission(_input: unknown) {
      this.beginCalls += 1
      return { requestId: 'real-request', abandon: () => {} }
    },
    async prompt(_content: unknown, _mode: string, _signal?: AbortSignal, _requestId?: string) {
      this.promptCalls += 1
      return { ok: true as const, value: { accepted: true as const } }
    },
  }
  const conversation = {
    async sendSession(
      session: typeof realSession,
      text: string,
      _attachmentIds: readonly string[],
      mode: 'queue' | 'steer',
      _signal?: AbortSignal,
    ): Promise<{ kind: 'success' | 'error' }> {
      const submission = session.beginSubmission({})
      const result = await session.prompt(
        [{ type: 'text', text }],
        mode,
        undefined,
        submission.requestId,
      )
      return result.ok ? { kind: 'success' } : { kind: 'error' }
    },
    releaseDraftAttachment(id: string) {
      released.push(id)
    },
  }
  return { released, realSession, conversation }
}

describe('client draft send bridge', () => {
  it('routes an adapter draft through Hub submission without accepting on the placeholder session', async () => {
    const { released, realSession, conversation } = createDraftSendFixture()
    const originalCrypto = globalThis.crypto
    vi.stubGlobal('crypto', {
      getRandomValues: originalCrypto.getRandomValues.bind(originalCrypto),
    })
    const calls: { readonly sessionId: string; readonly request: unknown }[] = []
    const committed: [string, string][] = []
    const submit: DraftSendBridgeHooks['submitDraftPrompt'] = async (sessionId, request) => {
      calls.push({ sessionId, request })
      return { accepted: true, sessionId: 'hub-fake-new-session' }
    }
    const restore = installConversationDraftSendBridge(conversation, {
      isAdapterDraft: (sessionId) => sessionId === 'session-draft',
      submitDraftPrompt: submit,
      onCommitted: (draftSessionId, sessionId) => {
        committed.push([draftSessionId, sessionId])
      },
    })
    try {
      const outcome = await conversation.sendSession(
        realSession,
        'hello adapter',
        ['att-1', 'att-2'],
        'queue',
      )
      expect(outcome).toEqual({ kind: 'success' })
      expect(calls).toHaveLength(1)
      expect(calls[0]?.sessionId).toBe('session-draft')
      expect(calls[0]?.request).toMatchObject({
        mode: 'queue',
        content: [{ type: 'text', text: 'hello adapter' }],
      })
      expect(realSession.beginCalls).toBe(0)
      expect(realSession.promptCalls).toBe(0)
      expect(released).toEqual(['att-1', 'att-2'])
      expect(committed).toEqual([])
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(committed).toEqual([['session-draft', 'hub-fake-new-session']])
    } finally {
      restore()
      vi.unstubAllGlobals()
    }
    expect(Object.hasOwn(conversation, 'sendSession')).toBe(true)

    const nativeRestore = installConversationDraftSendBridge(conversation, {
      isAdapterDraft: () => false,
      submitDraftPrompt: submit,
      onCommitted: () => {},
    })
    try {
      const outcome = await conversation.sendSession(realSession, 'native draft', [], 'queue')
      expect(outcome).toEqual({ kind: 'success' })
      expect(calls).toHaveLength(1)
      expect(realSession.beginCalls).toBe(1)
      expect(realSession.promptCalls).toBe(1)
      expect(released).toEqual(['att-1', 'att-2'])
    } finally {
      nativeRestore()
    }
  })

  it('keeps the draft when a pending runtime switch fails', async () => {
    const { released, realSession, conversation } = createDraftSendFixture()
    const submitted: unknown[] = []
    const gate = Promise.withResolvers<void>()
    vi.stubGlobal('fetch', async () => {
      await gate.promise
      return new Response(JSON.stringify({ error: 'adapter unavailable' }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      })
    })
    const restore = installConversationDraftSendBridge(conversation, {
      isAdapterDraft: () => true,
      submitDraftPrompt: async (sessionId, request) => {
        submitted.push({ sessionId, request })
        return { accepted: true, sessionId: 'hub-never' }
      },
      onCommitted: () => {},
    })
    try {
      const changing = changeDraftRuntime('session-draft', {
        kind: 'adapter',
        adapterId: 'missing',
      })
      const sending = conversation.sendSession(realSession, 'keep me', [], 'queue')
      gate.resolve()
      await expect(changing).rejects.toThrow(/adapter unavailable/)
      await expect(sending).rejects.toThrow(/adapter unavailable/)
      expect(submitted).toEqual([])
      expect(realSession.beginCalls).toBe(0)
      expect(realSession.promptCalls).toBe(0)
      expect(released).toEqual([])
    } finally {
      restore()
    }
  })

  it('waits for pending draft runtime changes and propagates failures', async () => {
    const gate = Promise.withResolvers<void>()
    vi.stubGlobal('fetch', async () => {
      await gate.promise
      return new Response(JSON.stringify({ error: 'adapter unavailable' }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      })
    })
    const changing = changeDraftRuntime('session-runtime', {
      kind: 'adapter',
      adapterId: 'missing',
    })
    const waiting = waitForDraftMutations('session-runtime')
    gate.resolve()
    await expect(changing).rejects.toThrow(/adapter unavailable/)
    await expect(waiting).rejects.toThrow(/adapter unavailable/)
    await expect(waitForDraftMutations('session-runtime')).resolves.toBeUndefined()
  })

  it('keeps the draft when a failed runtime switch is followed by a successful title sync', async () => {
    const { released, realSession, conversation } = createDraftSendFixture()
    const submitted: unknown[] = []
    const gate = Promise.withResolvers<void>()
    let runtimeCalls = 0
    vi.stubGlobal('fetch', async (_url: unknown, init?: RequestInit) => {
      const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      const type = typeof body === 'object' && body !== null ? Reflect.get(body, 'type') : undefined
      if (type === 'setDraftRuntime') {
        runtimeCalls += 1
        if (runtimeCalls === 1) {
          await gate.promise
          return new Response(JSON.stringify({ error: 'adapter unavailable' }), {
            status: 500,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Response(
          JSON.stringify({
            sessionId: 'session-draft',
            runtime: { kind: 'adapter', adapterId: 'fake-a' },
            target: { kind: 'new-checkout', workspaceId: 'workspace-project', checkoutTitle: null },
            config: null,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (type === 'submitDraftPrompt') {
        submitted.push(body)
        return new Response(JSON.stringify({ accepted: true, sessionId: 'hub-new' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })
    const restore = installConversationDraftSendBridge(conversation, {
      isAdapterDraft: () => true,
      submitDraftPrompt: async (sessionId, request) => {
        submitted.push({ sessionId, request })
        return { accepted: true, sessionId: 'hub-never' }
      },
      onCommitted: () => {},
    })
    try {
      const switching = changeDraftRuntime('session-draft', {
        kind: 'adapter',
        adapterId: 'missing',
      })
      const title = syncDraftCheckoutTitle('session-draft', 'pending title')
      const sending = conversation.sendSession(realSession, 'keep me', [], 'queue')
      gate.resolve()
      await expect(switching).rejects.toThrow(/adapter unavailable/)
      await title
      await expect(sending).rejects.toThrow(/adapter unavailable/)
      expect(submitted).toEqual([])
      expect(released).toEqual([])
      expect(realSession.beginCalls).toBe(0)
      expect(realSession.promptCalls).toBe(0)
      await expect(
        changeDraftRuntime('session-draft', { kind: 'adapter', adapterId: 'fake-a' }),
      ).resolves.toMatchObject({ runtime: { kind: 'adapter', adapterId: 'fake-a' } })
      await expect(
        submitDraftPrompt('session-draft', {
          requestId: 'retry-request',
          mode: 'queue',
          content: [{ type: 'text', text: 'retry' }],
        }),
      ).resolves.toEqual({ accepted: true, sessionId: 'hub-new' })
      expect(submitted).toHaveLength(1)
    } finally {
      restore()
    }
  })

  it('routes and submits the draft before a later runtime switch can take over', async () => {
    const sessionId = 'session-route-race'
    const { realSession, conversation } = createDraftSendFixture(sessionId)
    const events: string[] = []
    const gate = Promise.withResolvers<void>()
    vi.stubGlobal('fetch', async (_url: unknown, init?: RequestInit) => {
      const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      const type = typeof body === 'object' && body !== null ? Reflect.get(body, 'type') : undefined
      if (type === 'configureDraft') {
        events.push('configure')
        await gate.promise
        return new Response(
          JSON.stringify({
            sessionId,
            runtime: { kind: 'adapter', adapterId: 'a' },
            target: { kind: 'new-checkout', workspaceId: 'workspace-project', checkoutTitle: null },
            config: { model: 'a-model', reasoningEffort: null, providerOptions: {} },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (type === 'setDraftRuntime') {
        events.push('switch')
        return new Response(
          JSON.stringify({
            sessionId,
            runtime: { kind: 'adapter', adapterId: 'b' },
            target: { kind: 'new-checkout', workspaceId: 'workspace-project', checkoutTitle: null },
            config: null,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })
    const restore = installConversationDraftSendBridge(conversation, {
      isAdapterDraft: () => true,
      submitDraftPrompt: async () => {
        events.push('submit')
        return { accepted: true, sessionId: 'hub-new' }
      },
      onCommitted: () => {},
    })
    try {
      const configuring = configureDraftSession(sessionId, { model: 'a-model' })
      const sending = conversation.sendSession(realSession, 'hello', [], 'queue')
      const switching = changeDraftRuntime(sessionId, { kind: 'adapter', adapterId: 'b' })
      gate.resolve()
      await configuring
      await expect(sending).resolves.toEqual({ kind: 'success' })
      await switching
      expect(events).toEqual(['configure', 'submit', 'switch'])
    } finally {
      restore()
    }
  })

  it('waits for queued draft checkout title syncs before submitting', async () => {
    const gate = Promise.withResolvers<void>()
    const bodies: string[] = []
    vi.stubGlobal('fetch', async (_url: unknown, init?: RequestInit) => {
      const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      const type = typeof body === 'object' && body !== null ? Reflect.get(body, 'type') : undefined
      if (typeof type === 'string') bodies.push(type)
      if (type === 'setDraftCheckoutTitle') await gate.promise
      if (type === 'submitDraftPrompt') {
        return new Response(JSON.stringify({ accepted: true, sessionId: 'hub-title-new' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })
    const first = syncDraftCheckoutTitle('session-title', 'A')
    const second = syncDraftCheckoutTitle('session-title', 'B')
    const submitting = submitDraftPrompt('session-title', {
      requestId: 'title-request',
      mode: 'queue',
      content: [{ type: 'text', text: 'hello' }],
    })
    try {
      await Promise.resolve()
      await Promise.resolve()
      expect(bodies).not.toContain('submitDraftPrompt')
      gate.resolve()
      await Promise.all([first, second, submitting])
      expect(bodies).toEqual([
        'setDraftCheckoutTitle',
        'setDraftCheckoutTitle',
        'submitDraftPrompt',
      ])
    } finally {
      gate.resolve()
    }
  })
})

describe('client adapter command guard', () => {
  it('disables slash commands on adapter drafts and hides client contributions on adapter sessions', async () => {
    const calls: string[] = []
    const live = {
      contributions: new Map<
        string,
        { name: string; available: (session: { readonly sessionId: string }) => boolean }
      >(),
      decorations: new Map<
        string,
        { name: string; available: (session: { readonly sessionId: string }) => boolean }
      >(),
    }
    const commandUi = {
      live,
      register(entry: {
        name: string
        available: (session: { readonly sessionId: string }) => boolean
      }) {
        live.contributions.set(entry.name, entry)
        return () => {
          live.contributions.delete(entry.name)
        }
      },
      decorate(entry: {
        name: string
        available: (session: { readonly sessionId: string }) => boolean
      }) {
        live.decorations.set(entry.name, entry)
        return () => {
          live.decorations.delete(entry.name)
        }
      },
      async candidates(session: {
        readonly sessionId: string
      }): Promise<readonly { readonly name: string }[]> {
        calls.push('candidates:' + session.sessionId)
        return [{ name: 'plan' }]
      },
      dispatch(pick: { readonly session: { readonly sessionId: string } }): string {
        calls.push('dispatch:' + pick.session.sessionId)
        return 'handled'
      },
      matchSpace(session: { readonly sessionId: string }, _token: string): undefined {
        calls.push('matchSpace:' + session.sessionId)
        return undefined
      },
      async matchClaim(
        session: { readonly sessionId: string },
        _token: string,
        _signal: AbortSignal,
      ) {
        calls.push('matchClaim:' + session.sessionId)
        return { claim: { name: 'plan' } }
      },
      async matchEnter(
        session: { readonly sessionId: string },
        _line: string,
        _signal: AbortSignal,
      ) {
        calls.push('matchEnter:' + session.sessionId)
        return { claim: { name: 'plan' } }
      },
    }
    const existingContribution = { name: 'model', available: () => true }
    const existingDecoration = { name: 'goal', available: () => true }
    commandUi.register(existingContribution)
    commandUi.decorate(existingDecoration)
    const restore = installAdapterCommandGuard(commandUi, {
      isAdapterDraft: (sessionId) => sessionId === 'session-draft',
      isAdapterSession: (sessionId) => sessionId === 'session-adapter',
    })
    try {
      expect(await commandUi.candidates({ sessionId: 'session-draft' })).toEqual([])
      expect(commandUi.dispatch({ session: { sessionId: 'session-draft' } })).toBe('handled')
      expect(commandUi.matchSpace({ sessionId: 'session-draft' }, '/plan')).toBeUndefined()
      expect(
        await commandUi.matchClaim(
          { sessionId: 'session-draft' },
          '/plan',
          new AbortController().signal,
        ),
      ).toBeUndefined()
      expect(
        await commandUi.matchEnter(
          { sessionId: 'session-draft' },
          '/plan',
          new AbortController().signal,
        ),
      ).toBeUndefined()
      expect(calls).toEqual([])
      await commandUi.matchEnter(
        { sessionId: 'session-native' },
        '/plan',
        new AbortController().signal,
      )
      expect(calls).toEqual(['matchEnter:session-native'])
      await commandUi.matchEnter(
        { sessionId: 'session-adapter' },
        '/plan',
        new AbortController().signal,
      )
      expect(calls).toEqual(['matchEnter:session-native', 'matchEnter:session-adapter'])
      expect(live.contributions.get('model')?.available({ sessionId: 'session-adapter' })).toBe(
        false,
      )
      expect(live.decorations.get('goal')?.available({ sessionId: 'session-adapter' })).toBe(false)
      expect(live.contributions.get('model')?.available({ sessionId: 'session-native' })).toBe(true)
      const registered = { name: 'theme', available: () => true }
      commandUi.register(registered)
      expect(live.contributions.get('theme')?.available({ sessionId: 'session-draft' })).toBe(false)
      expect(live.contributions.get('theme')?.available({ sessionId: 'session-native' })).toBe(true)
    } finally {
      restore()
    }
    expect(Object.hasOwn(commandUi, 'matchEnter')).toBe(true)
    expect(live.contributions.get('model')?.available({ sessionId: 'session-adapter' })).toBe(true)
    expect(live.decorations.get('goal')?.available({ sessionId: 'session-adapter' })).toBe(true)
    expect(live.contributions.get('theme')?.available({ sessionId: 'session-draft' })).toBe(true)
  })
})
