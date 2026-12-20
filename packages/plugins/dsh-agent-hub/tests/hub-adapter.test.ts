/** Hub 测试：agent hub 适配器与模型。 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  withCtx,
  FakeAdapter,
  FakeConnection,
  FakeSession,
  HUB_ACTION_PATH,
  brandString,
  cleanupRoots,
  completeTurn,
  eventText,
  hubActionSchema,
  hubAdapterViewSchema,
  hubStateSchema,
  hubTableRecords,
  imageMessage,
  inputText,
  join,
  lastTurnEnd,
  liveAgent,
  mount,
  recordEvents,
  storedEvents,
  userMessage,
  waitFor,
  workspaceDir,
  type HarnessCatalogInfo,
  type HarnessEvent,
  type HarnessPersistence,
  type SessionId,
} from './support/hub-harness.ts'
import { createCheckoutFixture } from './support/hub-harness.ts'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'

afterEach(cleanupRoots)

describe('agent hub: agent hub 适配器与模型', () => {
  it('validates adapter protocol, status and capability contracts at registration', async () => {
    const root = await workspaceDir()
    await withCtx(await mount(root), async (ctx) => {
      const badProtocol = new FakeAdapter()
      Reflect.set(badProtocol, 'protocolVersion', 5)
      await expect(ctx.agentHub.registerAdapter(badProtocol)).rejects.toThrow(/incompatible/)

      const noCatalog = new FakeAdapter()
      Reflect.set(noCatalog.capabilities, 'describeCatalog', false)
      await expect(ctx.agentHub.registerAdapter(noCatalog)).rejects.toThrow(
        /must declare describeCatalog/,
      )

      const noCatalogMethod = new FakeAdapter()
      Reflect.set(noCatalogMethod, 'describeCatalog', undefined)
      await expect(ctx.agentHub.registerAdapter(noCatalogMethod)).rejects.toThrow(
        /requires method describeCatalog/,
      )

      const badType = new FakeAdapter()
      Reflect.deleteProperty(badType, 'type')
      await expect(ctx.agentHub.registerAdapter(badType)).rejects.toThrow(
        /invalid harness adapter type/,
      )

      const unknownCapability = new FakeAdapter()
      Reflect.set(unknownCapability.capabilities, 'sneaky', true)
      await expect(ctx.agentHub.registerAdapter(unknownCapability)).rejects.toThrow(/sneaky/)

      const skillsOnly = new FakeAdapter()
      skillsOnly.capabilities = { ...skillsOnly.capabilities, skills: true }
      await expect(ctx.agentHub.registerAdapter(skillsOnly)).rejects.toThrow(
        /skills requires commands/,
      )

      const noListSessions = new FakeAdapter()
      noListSessions.capabilities = { ...noListSessions.capabilities, listSessions: true }
      await expect(ctx.agentHub.registerAdapter(noListSessions)).rejects.toThrow(
        /requires method listSessions/,
      )

      const noReadHistory = new FakeAdapter()
      noReadHistory.capabilities = { ...noReadHistory.capabilities, history: true }
      await expect(ctx.agentHub.registerAdapter(noReadHistory)).rejects.toThrow(
        /requires method readHistory/,
      )

      const noUnarchive = new FakeAdapter()
      noUnarchive.capabilities = { ...noUnarchive.capabilities, archive: true }
      noUnarchive.archiveImpl = async () => {}
      await expect(ctx.agentHub.registerAdapter(noUnarchive)).rejects.toThrow(
        /requires method unarchive/,
      )

      expect(ctx.agentHub.listAdapters()).toHaveLength(0)
      const methodless = new FakeAdapter('methodless')
      methodless.capabilities = { ...methodless.capabilities, commands: true }
      methodless.omitSessionMethods = ['listCommands']
      await ctx.agentHub.registerAdapter(methodless)
      await expect(
        ctx.agentHub.startAgent({
          message: 'bad',
          runtime: { kind: 'adapter', adapterId: 'methodless' },
          target: { kind: 'new-checkout', cwd: root },
        }),
      ).rejects.toThrow(/requires method listCommands/)
      expect(ctx.agentHub.listAgents()).toEqual([])
      const unavailable = new FakeAdapter()
      unavailable.statusValue = {
        available: false,
        diagnostic: 'native binary missing',
        warnings: [],
        info: [],
      }
      await ctx.agentHub.registerAdapter(unavailable)
      expect(await ctx.agentHub.adapterStatus('fake')).toEqual({
        available: false,
        diagnostic: 'native binary missing',
        warnings: [],
        info: [],
      })
      expect((await ctx.agentHub.describe()).adapters).toContainEqual(
        expect.objectContaining({
          id: 'fake',
          status: { available: false, diagnostic: 'native binary missing', warnings: [], info: [] },
        }),
      )
      await expect(
        ctx.agentHub.startAgent({
          message: 'start',
          runtime: { kind: 'adapter', adapterId: 'fake' },
          target: { kind: 'new-checkout', cwd: root },
        }),
      ).rejects.toThrow(/unavailable: native binary missing/)
    })
  })

  it('reports adapter status warnings through describe and the shared HTTP state schemas', async () => {
    const root = await workspaceDir()
    const { ctx } = await mount(root)
    const adapter = new FakeAdapter()
    adapter.statusValue = {
      available: true,
      warnings: ['slow native startup'],
      info: [{ label: '版本', value: '1.0.0', description: null }],
    }
    const unregister = await ctx.agentHub.registerAdapter(adapter)
    try {
      expect(await ctx.agentHub.adapterStatus('fake')).toEqual({
        available: true,
        warnings: ['slow native startup'],
        info: [{ label: '版本', value: '1.0.0', description: null }],
      })
      const statusSpy = vi.spyOn(adapter, 'status')
      const available = await ctx.agentHub.describe()
      const view = available.adapters[0]
      if (view === undefined) throw new Error('missing adapter view')
      expect(hubAdapterViewSchema.parse(view).status).toEqual({
        available: true,
        warnings: ['slow native startup'],
        info: [{ label: '版本', value: '1.0.0', description: null }],
      })
      expect(hubStateSchema.parse(available).adapters[0]?.status).toEqual({
        available: true,
        warnings: ['slow native startup'],
        info: [{ label: '版本', value: '1.0.0', description: null }],
      })
      expect(statusSpy).not.toHaveBeenCalled()
      adapter.statusValue = {
        available: false,
        diagnostic: 'native missing',
        warnings: ['retry later'],
        info: [{ label: '配置路径', value: '/bad/claude', description: null }],
      }
      expect((await ctx.agentHub.describe()).adapters[0]?.status).toEqual({
        available: true,
        warnings: ['slow native startup'],
        info: [{ label: '版本', value: '1.0.0', description: null }],
      })
      await ctx.agentHub.refreshAdapters()
      expect(statusSpy).toHaveBeenCalledTimes(1)
      const unavailable = await ctx.agentHub.describe()
      expect(hubStateSchema.parse(unavailable).adapters[0]?.status).toEqual({
        available: false,
        diagnostic: 'native missing',
        warnings: ['retry later'],
        info: [{ label: '配置路径', value: '/bad/claude', description: null }],
      })
      expect(statusSpy).toHaveBeenCalledTimes(1)
      statusSpy.mockRestore()
      const bad = new FakeAdapter('bad-status')
      Reflect.set(bad, 'statusValue', { available: true, warnings: [42], info: [] })
      await expect(ctx.agentHub.registerAdapter(bad)).rejects.toThrow(/adapter status/)
      const legacy = new FakeAdapter('legacy-status')
      Reflect.set(legacy, 'statusValue', { available: true })
      await expect(ctx.agentHub.registerAdapter(legacy)).rejects.toThrow(/adapter status/)
      const invalidStatuses: readonly [string, unknown][] = [
        ['missing warnings', { available: true, info: [] }],
        ['missing info', { available: true, warnings: [] }],
        ['missing unavailable warnings', { available: false, diagnostic: 'x', info: [] }],
        ['missing unavailable info', { available: false, diagnostic: 'x', warnings: [] }],
        [
          'empty label',
          { available: true, warnings: [], info: [{ label: '', value: 'x', description: null }] },
        ],
        [
          'empty description',
          { available: true, warnings: [], info: [{ label: '版本', value: 'x', description: '' }] },
        ],
      ]
      for (const [name, statusValue] of invalidStatuses) {
        const invalid = new FakeAdapter('invalid-' + name.replaceAll(' ', '-'))
        Reflect.set(invalid, 'statusValue', statusValue)
        await expect(ctx.agentHub.registerAdapter(invalid)).rejects.toThrow(/adapter status/)
      }
      expect(ctx.agentHub.listAdapters().map((registered) => registered.id)).toEqual(['fake'])
    } finally {
      await unregister()
      await ctx.fiber.dispose()
    }
  })

  it('validates the session catalog returned when a harness opens', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    await withCtx(await mount(root, adapter), async (ctx) => {
      adapter.models = [
        { id: 'same', reasoningEfforts: [], defaultReasoningEffort: null },
        { id: 'same', reasoningEfforts: [], defaultReasoningEffort: null },
      ]
      await expect(
        ctx.agentHub.startAgent({
          message: 'start',
          runtime: { kind: 'adapter', adapterId: 'fake' },
          target: { kind: 'new-checkout', cwd: root },
        }),
      ).rejects.toThrow(/duplicate model id/)
      adapter.models = [
        {
          id: 'm',
          reasoningEfforts: [{ id: 'high' }, { id: 'high' }],
          defaultReasoningEffort: 'high',
        },
      ]
      await expect(
        ctx.agentHub.startAgent({
          message: 'start',
          runtime: { kind: 'adapter', adapterId: 'fake' },
          target: { kind: 'new-checkout', cwd: root },
        }),
      ).rejects.toThrow(/duplicate reasoning effort/)
      adapter.models = [
        { id: 'm', reasoningEfforts: [{ id: 'low' }], defaultReasoningEffort: 'max' },
      ]
      await expect(
        ctx.agentHub.startAgent({
          message: 'start',
          runtime: { kind: 'adapter', adapterId: 'fake' },
          target: { kind: 'new-checkout', cwd: root },
        }),
      ).rejects.toThrow(/default reasoning effort is not advertised/)
      expect(ctx.agentHub.listAgents()).toEqual([])
    })
  })

  it('requires a concrete default reasoning effort for models with reasoning efforts', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    await withCtx(await mount(root, adapter), async (ctx) => {
      const start = () =>
        ctx.agentHub.startAgent({
          message: 'start',
          runtime: { kind: 'adapter', adapterId: 'fake' },
          target: { kind: 'new-checkout', cwd: root },
        })
      adapter.models = [
        { id: 'm', reasoningEfforts: [{ id: 'high' }], defaultReasoningEffort: null },
      ]
      await expect(start()).rejects.toThrow(
        /model with reasoning efforts requires a default reasoning effort/,
      )
      adapter.models = [{ id: 'm', reasoningEfforts: [], defaultReasoningEffort: 'high' }]
      await expect(start()).rejects.toThrow(
        /model without reasoning efforts requires a null default reasoning effort/,
      )
      adapter.models = [
        { id: 'm', reasoningEfforts: [{ id: 'high' }], defaultReasoningEffort: 'high' },
      ]
      adapter.describeConfigHook = (session) => ({ ...session.config, reasoningEffort: null })
      await expect(start()).rejects.toThrow(/requires a reasoning effort/)
      adapter.models = [{ id: 'm', reasoningEfforts: [], defaultReasoningEffort: null }]
      adapter.describeConfigHook = (session) => ({ ...session.config, reasoningEffort: 'high' })
      await expect(start()).rejects.toThrow(/does not advertise reasoning efforts/)
      adapter.models = [
        {
          id: 'm',
          reasoningEfforts: [{ id: 'low' }, { id: 'high' }],
          defaultReasoningEffort: 'high',
        },
      ]
      adapter.describeConfigHook = undefined
      adapter.defaultEffortFor = () => 'low'
      await expect(
        ctx.agentHub.startAgent({
          message: 'start',
          runtime: { kind: 'adapter', adapterId: 'fake' },
          target: { kind: 'new-checkout', cwd: root },
          model: 'm',
        }),
      ).rejects.toThrow(/does not match the model default/)
      adapter.models = []
      adapter.defaultModel = 'native-default'
      adapter.describeConfigHook = (session) => ({ ...session.config, reasoningEffort: 'high' })
      await expect(start()).rejects.toThrow(/does not advertise reasoning efforts/)
      expect(ctx.agentHub.listAgents()).toEqual([])
    })
  })

  it('uses the target model default effort when switching models without an explicit effort', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.models = [
      { id: 'one', reasoningEfforts: [], defaultReasoningEffort: null },
      {
        id: 'two',
        reasoningEfforts: [{ id: 'low' }, { id: 'high' }],
        defaultReasoningEffort: 'high',
      },
    ]
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      const summary = await ctx.agentHub.startAgent({
        message: 'start',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      await liveAgent(ctx, summary.sessionId).whenIdle()
      const switched = await ctx.agentHub.selectModel(summary.sessionId, { model: 'two' })
      expect(switched.selection).toEqual({ model: 'two', reasoningEffort: 'high' })
      expect(adapter.sessions.at(-1)?.modelChanges).toEqual([
        { model: 'two', reasoningEffort: 'high' },
      ])
      const configured = await ctx.agentHub.configureSession({
        sessionId: summary.sessionId,
        model: 'one',
      })
      expect(configured.config).toMatchObject({ model: 'one', reasoningEffort: null })
      expect(adapter.sessions.at(-1)?.modelChanges.at(-1)).toEqual({
        model: 'one',
        reasoningEffort: undefined,
      })
      const viaTool = await ctx.agentHub.configureSession({
        sessionId: summary.sessionId,
        model: 'two',
      })
      expect(viaTool.config).toMatchObject({ model: 'two', reasoningEffort: 'high' })
      expect(adapter.sessions.at(-1)?.modelChanges.at(-1)).toEqual({
        model: 'two',
        reasoningEffort: 'high',
      })
      const created = await ctx.agentHub.startAgent({
        message: 'new two',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
        model: 'two',
      })
      expect((await ctx.agentHub.getSessionState(created.sessionId)).selection).toEqual({
        model: 'two',
        reasoningEffort: 'high',
      })
    })
  })

  it('describes adapter catalogs for draft config and resolves checkout, new-checkout and caller targets without side effects', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const direct = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.capabilities = {
      ...adapter.capabilities,
      describeCatalog: true,
      commands: true,
      skills: true,
    }
    adapter.models = [
      { id: 'one', reasoningEfforts: [], defaultReasoningEffort: null },
      { id: 'two', reasoningEfforts: [{ id: 'high' }], defaultReasoningEffort: 'high' },
    ]
    adapter.modes = [{ id: 'plan', name: 'Plan' }]
    adapter.providerOptionsSchema = {
      type: 'object',
      additionalProperties: false,
      properties: { thinking: { type: 'boolean' } },
    }
    adapter.commandList = [{ name: 'review', description: 'Review target' }]
    adapter.skillList = [{ name: 'helper', description: 'Native helper' }]
    const info: HarnessCatalogInfo = {
      config: {
        model: 'two',
        reasoningEffort: 'high',
        mode: 'plan',
        providerOptions: { thinking: true },
      },
      catalog: {
        models: adapter.models,
        modes: adapter.modes,
        providerOptionsSchema: adapter.providerOptionsSchema,
      },
      commands: adapter.commandList,
      skills: adapter.skillList,
    }
    adapter.describeCatalogImpl = async (request) => ({
      ...info,
      config: {
        model: request.model ?? 'one',
        reasoningEffort: request.reasoningEffort ?? null,
        mode: request.config.mode ?? 'plan',
        providerOptions: request.config.providerOptions ?? {},
      },
    })
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      const checkout = await createCheckoutFixture(ctx, { path: cwd, title: 'catalog' })
      const checkouts = ctx.agentHub.listCheckouts().length
      const config = { mode: 'plan', providerOptions: { thinking: true } }
      const returned = await ctx.agentHub.describeCatalog({
        adapterId: 'fake',
        target: { kind: 'checkout', checkoutId: checkout.id },
        model: 'two',
        reasoningEffort: 'high',
        config,
      })
      expect(returned).toEqual(info)
      expect(adapter.catalogRequests.at(-1)).toEqual({
        cwd: checkout.path,
        model: 'two',
        reasoningEffort: 'high',
        config,
      })
      expect(adapter.catalogSignals.at(-1)?.aborted).toBe(false)
      expect(adapter.launches).toHaveLength(0)
      expect(adapter.sessions).toHaveLength(0)
      expect(ctx.agentHub.listAgents()).toEqual([])
      expect((await ctx.agentHub.describe()).agents).toEqual([])
      const action = hubActionSchema.parse({
        type: 'describeCatalog',
        adapterId: 'fake',
        target: { kind: 'checkout', checkoutId: checkout.id },
        model: 'two',
        reasoningEffort: 'high',
        config,
      })
      expect(action).toMatchObject({
        adapterId: 'fake',
        target: { kind: 'checkout', checkoutId: checkout.id },
        model: 'two',
        reasoningEffort: 'high',
      })

      await ctx.agentHub.describeCatalog({
        adapterId: 'fake',
        target: { kind: 'checkout', checkoutId: checkout.id },
        config: { mode: null },
      })
      expect(adapter.catalogRequests.at(-1)?.cwd).toBe(checkout.path)
      expect(ctx.agentHub.listCheckouts()).toHaveLength(checkouts)
      await ctx.agentHub.describeCatalog({
        adapterId: 'fake',
        target: { kind: 'new-checkout', cwd: direct },
        config: { mode: null },
      })
      expect(adapter.catalogRequests.at(-1)?.cwd).toBe(direct)
      expect(ctx.agentHub.listCheckouts()).toHaveLength(checkouts)
      const requests = adapter.catalogRequests.length
      await expect(
        ctx.agentHub.describeCatalog({
          adapterId: 'fake',
          target: { kind: 'new-checkout', cwd: join(root, 'missing-catalog-dir') },
          config: { mode: null },
        }),
      ).rejects.toThrow()
      expect(adapter.catalogRequests).toHaveLength(requests)
      expect(ctx.agentHub.listCheckouts()).toHaveLength(checkouts)

      const summary = await ctx.agentHub.startAgent({
        message: 'caller',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: direct },
      })
      await liveAgent(ctx, summary.sessionId).whenIdle()
      const callerCheckout = ctx.agentHub
        .listCheckouts()
        .find((record) => record.id === summary.checkoutId)
      if (callerCheckout === undefined) throw new Error('missing caller checkout')
      const launches = adapter.launches.length
      const before = await storedEvents(ctx, summary.sessionId)
      await ctx.agentHub.describeCatalog({
        adapterId: 'fake',
        config: { mode: null },
        callerSessionId: summary.sessionId,
      })
      expect(adapter.catalogRequests.at(-1)?.cwd).toBe(callerCheckout.path)
      expect((await ctx.agentHub.getSessionState(summary.sessionId)).checkoutId).toBe(
        summary.checkoutId,
      )
      expect(adapter.launches).toHaveLength(launches)
      expect((await storedEvents(ctx, summary.sessionId)).map((event) => event.seq)).toEqual(
        before.map((event) => event.seq),
      )

      await ctx.agentHub.setCheckoutArchived(checkout.id, true)
      await expect(
        ctx.agentHub.describeCatalog({
          adapterId: 'fake',
          target: { kind: 'checkout', checkoutId: checkout.id },
          config: { mode: null },
        }),
      ).rejects.toThrow(/archived/)
    })
  })

  it('rejects invalid, unavailable, aborted and unsupported catalog queries', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.capabilities = { ...adapter.capabilities, describeCatalog: true }
    const valid: HarnessCatalogInfo = {
      config: { model: 'fake-model', reasoningEffort: null, providerOptions: {} },
      catalog: {
        models: adapter.models,
        modes: [],
        providerOptionsSchema: { type: 'object', additionalProperties: true },
      },
      commands: [],
      skills: [],
    }
    const providerOptionsSchema = { type: 'object', additionalProperties: true } as const
    const catalogResponse: HarnessCatalogInfo = {
      ...valid,
      catalog: { ...valid.catalog },
      config: { ...valid.config },
      commands: [],
      skills: [],
    }
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<HarnessCatalogInfo>()
    let gateMode = false
    adapter.describeCatalogImpl = async () => {
      if (gateMode) {
        entered.resolve()
        return await gate.promise
      }
      return catalogResponse
    }
    const { ctx } = await mount(root, adapter)
    const call = () =>
      ctx.agentHub.describeCatalog({
        adapterId: 'fake',
        target: { kind: 'new-checkout', cwd: root },
        config: { mode: null },
      })
    try {
      expect(await call()).toEqual(valid)
      Reflect.set(catalogResponse.catalog, 'providerOptionsSchema', { type: 'string' })
      await expect(call()).rejects.toThrow(/providerOptionsSchema/)
      Reflect.set(catalogResponse.catalog, 'providerOptionsSchema', providerOptionsSchema)
      catalogResponse.config = {
        model: 'unknown-model',
        reasoningEffort: null,
        providerOptions: {},
      }
      await expect(call()).rejects.toThrow(/harness catalog info config/)
      catalogResponse.config = { ...valid.config }
      catalogResponse.commands = [
        { name: 'review', description: 'one' },
        { name: 'review', description: 'two' },
      ]
      await expect(call()).rejects.toThrow(/duplicates command name/)
      catalogResponse.commands = [{ name: 'review', description: 'one' }]
      await expect(call()).rejects.toThrow(/without command capability/)
      catalogResponse.commands = []
      catalogResponse.skills = [{ name: 'helper', description: 'skill' }]
      await expect(call()).rejects.toThrow(/without skill capability/)
      catalogResponse.skills = []
      adapter.statusValue = {
        available: false,
        diagnostic: 'native missing',
        warnings: [],
        info: [],
      }
      await expect(call()).rejects.toThrow(/unavailable: native missing/)
      Reflect.set(adapter, 'statusValue', { available: true, warnings: [42], info: [] })
      await expect(call()).rejects.toThrow(/adapter status/)
      adapter.statusValue = { available: true, warnings: [], info: [] }
      expect(await call()).toEqual(valid)

      gateMode = true
      const preAborted = new AbortController()
      preAborted.abort(new Error('cancelled before call'))
      const requestsBefore = adapter.catalogRequests.length
      await expect(
        ctx.agentHub.describeCatalog({
          adapterId: 'fake',
          target: { kind: 'new-checkout', cwd: root },
          config: { mode: null },
          signal: preAborted.signal,
        }),
      ).rejects.toThrow(/cancelled before call/)
      expect(adapter.catalogRequests).toHaveLength(requestsBefore)
      const controller = new AbortController()
      const pending = ctx.agentHub.describeCatalog({
        adapterId: 'fake',
        target: { kind: 'new-checkout', cwd: root },
        config: { mode: null },
        signal: controller.signal,
      })
      await entered.promise
      expect(adapter.catalogSignals.at(-1)).toBe(controller.signal)
      controller.abort(new Error('cancelled catalog result'))
      gate.resolve(valid)
      await expect(pending).rejects.toThrow(/cancelled catalog result/)
    } finally {
      await ctx.fiber.dispose()
    }

    const noCapability = new FakeAdapter()
    noCapability.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    const connection = new FakeConnection()
    await withCtx(await mount(root, noCapability, { connection }), async (noCapabilityCtx) => {
      expect(() =>
        hubActionSchema.parse({
          type: 'describeCatalog',
          adapterId: 'fake',
          target: { kind: 'new-checkout', cwd: root },
        }),
      ).toThrow()
      const action = hubActionSchema.parse({
        type: 'describeCatalog',
        adapterId: 'fake',
        target: { kind: 'new-checkout', cwd: root },
        config: { mode: null },
      })
      expect(action).toMatchObject({
        type: 'describeCatalog',
        adapterId: 'fake',
        target: { kind: 'new-checkout', cwd: root },
        config: { mode: null },
      })
      expect(
        (
          await noCapabilityCtx.agentHub.describeCatalog({
            adapterId: 'fake',
            target: { kind: 'new-checkout', cwd: root },
            config: { mode: null },
          })
        ).catalog.models,
      ).toHaveLength(1)
      const route = connection.routes.get(HUB_ACTION_PATH)
      if (route === undefined) throw new Error('missing Agent Hub action route')
      const httpResponse = await route.fetch(
        new Request('http://localhost' + HUB_ACTION_PATH, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            type: 'describeCatalog',
            adapterId: 'fake',
            target: { kind: 'new-checkout', cwd: root },
            config: { mode: null },
          }),
        }),
      )
      expect(httpResponse.ok).toBe(true)
      expect(await noCapabilityCtx.agentHub.adapterStatus('fake')).toEqual({
        available: true,
        warnings: [],
        info: [],
      })
      const summary = await noCapabilityCtx.agentHub.startAgent({
        message: 'normal',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      await liveAgent(noCapabilityCtx, summary.sessionId).whenIdle()
      expect(noCapabilityCtx.agentHub.listAgents()).toHaveLength(1)
    })
  })

  it('accepts an empty model catalog using config.model as the default selection in live and cold state', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.models = []
    adapter.defaultModel = 'native-default'
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    const first = await mount(root, adapter)
    let sessionId = ''
    try {
      const summary = await first.ctx.agentHub.startAgent({
        message: 'start',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      sessionId = summary.sessionId
      expect(summary.model).toBe('native-default')
      await liveAgent(first.ctx, sessionId).whenIdle()
      const state = await first.ctx.agentHub.getSessionState(sessionId)
      expect(state.selection).toEqual({ model: 'native-default', reasoningEffort: null })
      expect(state.config.model).toBe('native-default')
      expect(state.catalog?.models).toEqual([])
    } finally {
      await first.ctx.fiber.dispose()
    }
    const second = await mount(root, new FakeAdapter())
    try {
      const cold = await second.ctx.agentHub.getSessionState(sessionId)
      expect(cold.status).toBe('cold')
      expect(cold.selection).toEqual({ model: 'native-default', reasoningEffort: null })
      expect(cold.config.model).toBe('native-default')
      expect(cold.catalog).toBeNull()
    } finally {
      await second.ctx.fiber.dispose()
    }
  })

  it('reconciles restored config with the durable model selection or rejects the mismatch', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.models = [
      {
        id: 'fake-model',
        reasoningEfforts: [{ id: 'low' }, { id: 'high' }],
        defaultReasoningEffort: 'high',
      },
      { id: 'other-model', reasoningEfforts: [{ id: 'high' }], defaultReasoningEffort: 'high' },
    ]
    let sessionId = ''
    const first = await mount(root, adapter)
    try {
      const summary = await first.ctx.agentHub.startAgent({
        message: 'start',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
        model: 'fake-model',
        reasoningEffort: 'high',
      })
      sessionId = summary.sessionId
    } finally {
      await first.ctx.fiber.dispose()
    }
    adapter.describeConfigHook = (session) => ({ ...session.config, model: 'other-model' })
    const second = await mount(root, adapter)
    try {
      await expect(
        second.ctx.agents.resume({ resumeSessionId: brandString<SessionId>(sessionId) }),
      ).rejects.toThrow(/does not match the active model/)
    } finally {
      await second.ctx.fiber.dispose()
    }
    adapter.describeConfigHook = (session) => ({
      ...session.config,
      model: 'fake-model',
      reasoningEffort: 'low',
    })
    const third = await mount(root, adapter)
    try {
      await expect(
        third.ctx.agents.resume({ resumeSessionId: brandString<SessionId>(sessionId) }),
      ).rejects.toThrow(/reasoning effort does not match the active selection/)
    } finally {
      await third.ctx.fiber.dispose()
    }
  })

  it('adopts the adapter reported effort when restoring a legacy selection without effort', async () => {
    const root = await workspaceDir()
    const initial = new FakeAdapter()
    initial.models = [{ id: 'one', reasoningEfforts: [], defaultReasoningEffort: null }]
    initial.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    let sessionId = ''
    const first = await mount(root, initial)
    try {
      const summary = await first.ctx.agentHub.startAgent({
        message: 'start',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
        model: 'one',
      })
      sessionId = summary.sessionId
      await liveAgent(first.ctx, sessionId).whenIdle()
    } finally {
      await first.ctx.fiber.dispose()
    }
    const adapter = new FakeAdapter()
    adapter.capabilities = { ...adapter.capabilities, modelSwitch: false }
    adapter.models = [
      {
        id: 'one',
        reasoningEfforts: [{ id: 'low' }, { id: 'high' }],
        defaultReasoningEffort: 'high',
      },
    ]
    adapter.defaultEffortFor = () => 'low'
    const second = await mount(root, adapter)
    try {
      await second.ctx.agents.resume({ resumeSessionId: brandString<SessionId>(sessionId) })
      const state = await second.ctx.agentHub.getSessionState(sessionId)
      expect(state.selection).toEqual({ model: 'one', reasoningEffort: 'low' })
      expect(adapter.sessions.at(-1)?.modelChanges).toEqual([])
    } finally {
      await second.ctx.fiber.dispose()
    }
  })

  it('stores adapter type separately from the adapter instance id', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter('fake-b', 'fake')
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      const summary = await ctx.agentHub.startAgent({
        message: 'typed',
        runtime: { kind: 'adapter', adapterId: 'fake-b' },
        target: { kind: 'new-checkout', cwd: root },
      })
      await liveAgent(ctx, summary.sessionId).whenIdle()
      expect(hubTableRecords(root, 'sessions').get(summary.sessionId)).toMatchObject({
        adapter_type: 'fake',
        adapter_id: 'fake-b',
        checkout_id: summary.checkoutId,
      })
    })
  })

  it('validates, configures and persists live config updates', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.capabilities = { ...adapter.capabilities, configure: true }
    adapter.models = [
      {
        id: 'fake-model',
        reasoningEfforts: [{ id: 'low' }, { id: 'high' }],
        defaultReasoningEffort: 'low',
      },
    ]
    adapter.modes = [
      { id: 'plan', name: 'Plan' },
      { id: 'build', name: 'Build' },
    ]
    adapter.providerOptionsSchema = {
      type: 'object',
      additionalProperties: false,
      properties: {
        thinking: { type: 'boolean' },
        style: { type: 'string', enum: ['short', 'long'] },
      },
    }
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    const connection = new FakeConnection()
    await withCtx(await mount(root, adapter, { connection }), async (ctx) => {
      await expect(
        ctx.agentHub.startAgent({
          message: 'bad',
          runtime: { kind: 'adapter', adapterId: 'fake' },
          target: { kind: 'new-checkout', cwd: root },
          config: { mode: 'missing' },
        }),
      ).rejects.toThrow(/unknown harness mode/)
      await expect(
        ctx.agentHub.startAgent({
          message: 'bad',
          runtime: { kind: 'adapter', adapterId: 'fake' },
          target: { kind: 'new-checkout', cwd: root },
          config: { mode: null, providerOptions: { missing: true } },
        }),
      ).rejects.toThrow(/providerOptions\.missing/)
      await expect(
        ctx.agentHub.startAgent({
          message: 'bad',
          runtime: { kind: 'adapter', adapterId: 'fake' },
          target: { kind: 'new-checkout', cwd: root },
          config: { mode: null, providerOptions: { thinking: 'yes' } },
        }),
      ).rejects.toThrow(/providerOptions\.thinking/)
      await expect(
        ctx.agentHub.startAgent({
          message: 'bad',
          runtime: { kind: 'adapter', adapterId: 'fake' },
          target: { kind: 'new-checkout', cwd: root },
          config: { mode: null, providerOptions: { style: 'medium' } },
        }),
      ).rejects.toThrow(/providerOptions\.style/)
      const summary = await ctx.agentHub.startAgent({
        message: 'first',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      const before = await ctx.agentHub.configureAgent(summary.sessionId, {
        mode: 'plan',
        providerOptions: { thinking: true },
      })
      expect(before).toMatchObject({
        model: 'fake-model',
        mode: 'plan',
        providerOptions: { thinking: true },
      })
      const catalogState = await ctx.agentHub.getSessionState(summary.sessionId)
      expect(catalogState.catalog?.modes.map((mode) => mode.id)).toEqual(['plan', 'build'])
      expect(catalogState.catalog?.providerOptionsSchema).toEqual(adapter.providerOptionsSchema)
      const launchCount = adapter.launches.length
      expect(hubTableRecords(root, 'session_adapter_configs').get(summary.sessionId)).toEqual({
        permission_mode: 'plan',
        options_json: { thinking: true },
      })
      const agent = liveAgent(ctx, summary.sessionId)
      await agent.whenIdle()
      expect(adapter.launches).toHaveLength(launchCount)
      expect(adapter.launches.at(-1)?.config).toEqual({ mode: null })
      const after = await ctx.agentHub.configureAgent(summary.sessionId, {
        mode: 'build',
        providerOptions: { thinking: false, style: 'long' },
      })
      expect(adapter.configureCalls).toEqual([
        { mode: 'plan', providerOptions: { thinking: true } },
        { mode: 'build', providerOptions: { thinking: false, style: 'long' } },
      ])
      expect(after).toMatchObject({
        model: 'fake-model',
        mode: 'build',
        providerOptions: { thinking: false, style: 'long' },
      })
      expect(hubTableRecords(root, 'session_adapter_configs').get(summary.sessionId)).toEqual({
        permission_mode: 'build',
        options_json: { thinking: false, style: 'long' },
      })
      const state = await ctx.agentHub.getSessionState(summary.sessionId)
      expect(state.config).toMatchObject({
        model: 'fake-model',
        mode: 'build',
        providerOptions: { thinking: false, style: 'long' },
      })
      adapter.describeCatalogHook = () => ({
        models: adapter.models,
        modes: adapter.modes,
        providerOptionsSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            thinking: { type: 'boolean' },
            style: { type: 'string', enum: ['short', 'long'] },
            fresh: { type: 'boolean' },
          },
        },
      })
      const fresh = await ctx.agentHub.configureAgent(summary.sessionId, {
        providerOptions: { thinking: false, style: 'long', fresh: true },
      })
      expect(fresh.providerOptions).toEqual({ thinking: false, style: 'long', fresh: true })
      expect(adapter.configureCalls).toHaveLength(3)
      expect(
        (await ctx.agentHub.getSessionState(summary.sessionId)).catalog?.providerOptionsSchema,
      ).toMatchObject({
        properties: { fresh: { type: 'boolean' } },
      })

      const describeSpy = vi.spyOn(FakeSession.prototype, 'describe')
      await ctx.agentHub.selectModel(summary.sessionId, {
        model: 'fake-model',
        reasoningEffort: 'low',
      })
      expect(describeSpy).toHaveBeenCalledTimes(1)
      describeSpy.mockClear()
      await ctx.agentHub.configureSession({ sessionId: summary.sessionId, mode: 'plan' })
      expect(describeSpy).toHaveBeenCalledTimes(1)
      describeSpy.mockClear()
      const route = connection.routes.get(HUB_ACTION_PATH)
      if (route === undefined) throw new Error('missing Agent Hub action route')
      const response = await route.fetch(
        new Request('http://localhost' + HUB_ACTION_PATH, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            type: 'configure',
            sessionId: summary.sessionId,
            changes: { mode: 'build' },
          }),
        }),
      )
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({
        sessionId: summary.sessionId,
        config: { mode: 'build' },
      })
      expect(describeSpy).toHaveBeenCalledTimes(1)
      describeSpy.mockRestore()
    })
  })

  it('accepts arbitrary JSON providerOptions including null when the adapter schema allows it', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.providerOptionsSchema = {
      type: 'object',
      additionalProperties: false,
      properties: {
        nested: { type: 'object', additionalProperties: true },
        list: { type: 'array' },
        nullable: { oneOf: [{ type: 'string' }, { type: 'null' }] },
      },
    }
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      const providerOptions = {
        nested: { a: [1, null, { b: true }] },
        list: [1, 'x'],
        nullable: null,
      }
      const summary = await ctx.agentHub.startAgent({
        message: 'json options',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
        config: { mode: null, providerOptions },
      })
      await liveAgent(ctx, summary.sessionId).whenIdle()
      const state = await ctx.agentHub.getSessionState(summary.sessionId)
      expect(state.config.providerOptions).toEqual(providerOptions)
      expect(hubTableRecords(root, 'session_adapter_configs').get(summary.sessionId)).toMatchObject(
        {
          options_json: providerOptions,
        },
      )
    })
  })

  it('applies harness config events to the durable config record', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.modes = [{ id: 'plan', name: 'Plan' }]
    adapter.providerOptionsSchema = {
      type: 'object',
      additionalProperties: false,
      properties: { thinking: { type: 'boolean' } },
    }
    adapter.behavior = (session, _input, _mode, context) => {
      session.config = session.configWith({ mode: 'plan', providerOptions: { thinking: true } })
      session.push({
        type: 'config',
        config: session.config,
        catalog: {
          models: adapter.models,
          modes: adapter.modes,
          providerOptionsSchema: adapter.providerOptionsSchema,
        },
      })
      completeTurn(session, context, 'configured')
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      const summary = await ctx.agentHub.startAgent({
        message: 'configure',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      await liveAgent(ctx, summary.sessionId).whenIdle()
      const state = await ctx.agentHub.getSessionState(summary.sessionId)
      expect(state.config).toMatchObject({
        model: 'fake-model',
        mode: 'plan',
        providerOptions: { thinking: true },
      })
      expect(hubTableRecords(root, 'session_adapter_configs').get(summary.sessionId)).toEqual({
        permission_mode: 'plan',
        options_json: { thinking: true },
      })
    })
  })

  it('updates the recorded model selection when an adapter config event changes the model', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.models = [
      { id: 'fake-model', reasoningEfforts: [], defaultReasoningEffort: null },
      { id: 'other-model', reasoningEfforts: [], defaultReasoningEffort: null },
    ]
    adapter.capabilities = { ...adapter.capabilities, modelSwitch: false }
    adapter.behavior = (session, _input, _mode, context) => {
      session.config = { ...session.config, model: 'other-model' }
      session.push({
        type: 'config',
        config: session.config,
        catalog: {
          models: adapter.models,
          modes: [],
          providerOptionsSchema: adapter.providerOptionsSchema,
        },
      })
      completeTurn(session, context, 'configured')
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      const summary = await ctx.agentHub.startAgent({
        message: 'configure',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      await liveAgent(ctx, summary.sessionId).whenIdle()
      const state = await ctx.agentHub.getSessionState(summary.sessionId)
      expect(state.config.model).toBe('other-model')
      expect(state.selection.model).toBe('other-model')
      const events = await storedEvents(ctx, summary.sessionId)
      expect(events.filter((event) => event.type === 'model/selection').at(-1)?.data).toMatchObject(
        {
          provider: 'agent-hub:fake',
          model: 'other-model',
        },
      )
      expect(events.filter((event) => event.type === 'model/selection')).toHaveLength(2)
    })
  })

  it('passes the recorded model selection when resuming an adapter without modelSwitch', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.models = [
      { id: 'fake-model', reasoningEfforts: [], defaultReasoningEffort: null },
      { id: 'other-model', reasoningEfforts: [], defaultReasoningEffort: null },
    ]
    adapter.capabilities = { ...adapter.capabilities, modelSwitch: false }
    adapter.behavior = (session, _input, _mode, context) => {
      session.config = { ...session.config, model: 'other-model' }
      session.push({
        type: 'config',
        config: session.config,
        catalog: {
          models: adapter.models,
          modes: [],
          providerOptionsSchema: adapter.providerOptionsSchema,
        },
      })
      completeTurn(session, context, 'configured')
    }
    const first = await mount(root, adapter)
    let sessionId = ''
    try {
      const started = await first.ctx.agentHub.startAgent({
        message: 'configure',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      sessionId = started.sessionId
      await liveAgent(first.ctx, sessionId).whenIdle()
      expect((await first.ctx.agentHub.getSessionState(sessionId)).selection.model).toBe(
        'other-model',
      )
    } finally {
      await first.ctx.fiber.dispose()
    }

    const secondAdapter = new FakeAdapter()
    secondAdapter.models = [
      { id: 'fake-model', reasoningEfforts: [], defaultReasoningEffort: null },
      { id: 'other-model', reasoningEfforts: [], defaultReasoningEffort: null },
    ]
    secondAdapter.capabilities = { ...secondAdapter.capabilities, modelSwitch: false }
    secondAdapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    const second = await mount(root, secondAdapter)
    try {
      const handle = await second.ctx.agents.resume({
        resumeSessionId: brandString<SessionId>(sessionId),
      })
      expect(secondAdapter.launches[0]?.model).toBe('other-model')
      handle.agent.followup(userMessage('continue'))
      await handle.agent.whenIdle()
      const state = await second.ctx.agentHub.getSessionState(sessionId)
      expect(state.selection.model).toBe('other-model')
      expect(state.config.model).toBe('other-model')
    } finally {
      await second.ctx.fiber.dispose()
    }
  })

  it('keeps a pending next-step model selection when only mode changes', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.models = [
      { id: 'fake-model', reasoningEfforts: [], defaultReasoningEffort: null },
      { id: 'other-model', reasoningEfforts: [], defaultReasoningEffort: null },
    ]
    adapter.modes = [
      { id: 'plan', name: 'Plan' },
      { id: 'build', name: 'Build' },
    ]
    adapter.capabilities = { ...adapter.capabilities, configure: true }
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      const summary = await ctx.agentHub.startAgent({
        message: 'start',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      const agent = liveAgent(ctx, summary.sessionId)
      await agent.whenIdle()
      agent.model.select({ provider: 'agent-hub:fake', model: 'other-model' })
      await ctx.agentHub.configureAgent(summary.sessionId, { mode: 'build' })
      const events = await storedEvents(ctx, summary.sessionId)
      expect(
        events.filter((event) => event.type === 'model/selection').map((event) => event.data.model),
      ).toEqual(['fake-model', 'other-model'])
      const state = await ctx.agentHub.getSessionState(summary.sessionId)
      expect(state.selection.model).toBe('other-model')
      expect(state.config.model).toBe('fake-model')
      expect(state.config.mode).toBe('build')
    })
  })

  it('records a config event model change even after refresh already read the new config', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.models = [
      { id: 'fake-model', reasoningEfforts: [], defaultReasoningEffort: null },
      { id: 'other-model', reasoningEfforts: [], defaultReasoningEffort: null },
    ]
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      const summary = await ctx.agentHub.startAgent({
        message: 'start',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      const agent = liveAgent(ctx, summary.sessionId)
      await agent.whenIdle()
      const session = adapter.sessions[0]
      if (session === undefined) throw new Error('missing fake session')
      session.config = { ...session.config, model: 'other-model' }
      await ctx.agentHub.getSessionState(summary.sessionId)
      session.push({
        type: 'config',
        config: session.config,
        catalog: {
          models: adapter.models,
          modes: [],
          providerOptionsSchema: adapter.providerOptionsSchema,
        },
      })
      await waitFor(
        () => liveAgent(ctx, summary.sessionId).model.current()?.model === 'other-model',
        'config event sync',
      )
      const events = await storedEvents(ctx, summary.sessionId)
      expect(events.filter((event) => event.type === 'model/selection').at(-1)?.data).toMatchObject(
        { model: 'other-model' },
      )
    })
  })

  it('does not let an accepted config snapshot overwrite a later model selection', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.models = [
      { id: 'fake-model', reasoningEfforts: [], defaultReasoningEffort: null },
      { id: 'other-model', reasoningEfforts: [], defaultReasoningEffort: null },
      { id: 'third-model', reasoningEfforts: [], defaultReasoningEffort: null },
    ]
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      const summary = await ctx.agentHub.startAgent({
        message: 'start',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      const agent = liveAgent(ctx, summary.sessionId)
      await agent.whenIdle()
      const session = adapter.sessions[0]
      if (session === undefined) throw new Error('missing fake session')
      let applied = false
      ctx.on('agent-hub/agents-changed', (id) => {
        if (id === summary.sessionId) applied = true
      })
      session.push({
        type: 'config',
        config: { ...session.config, model: 'other-model' },
        catalog: {
          models: adapter.models,
          modes: [],
          providerOptionsSchema: adapter.providerOptionsSchema,
        },
      })
      await Promise.resolve()
      agent.model.select({ provider: 'agent-hub:fake', model: 'third-model' })
      await waitFor(() => applied, 'config event applied')
      const events = await storedEvents(ctx, summary.sessionId)
      expect(events.filter((event) => event.type === 'model/selection').at(-1)?.data).toMatchObject(
        { model: 'third-model' },
      )
    })
  })

  it('resolves default modes, resets to the adapter default, and rejects modes without capability', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.modes = [
      { id: 'plan', name: 'Plan' },
      { id: 'build', name: 'Build' },
    ]
    adapter.defaultMode = 'build'
    adapter.capabilities = { ...adapter.capabilities, configure: true }
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      const summary = await ctx.agentHub.startAgent({
        message: 'default mode',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      expect(adapter.launches[0]?.config).toEqual({ mode: null })
      const initial = await ctx.agentHub.getSessionState(summary.sessionId)
      expect(initial.capabilities.modes).toBe(true)
      expect(initial.config.mode).toBe('build')
      const configured = await ctx.agentHub.configureAgent(summary.sessionId, { mode: 'plan' })
      expect(configured.mode).toBe('plan')
      const reset = await ctx.agentHub.configureAgent(summary.sessionId, { mode: null })
      expect(reset.mode).toBe('build')
    })

    const noCapacity = new FakeAdapter()
    noCapacity.modes = [{ id: 'plan', name: 'Plan' }]
    noCapacity.capabilities = { ...noCapacity.capabilities, modes: false }
    noCapacity.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    await withCtx(await mount(root, noCapacity), async (ctx) => {
      await expect(
        ctx.agentHub.startAgent({
          message: 'bad modes',
          runtime: { kind: 'adapter', adapterId: 'fake' },
          target: { kind: 'new-checkout', cwd: root },
        }),
      ).rejects.toThrow(/modes capability/)
    })

    const noModes = new FakeAdapter()
    noModes.capabilities = { ...noModes.capabilities, modelSwitch: false, configure: true }
    noModes.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    await withCtx(await mount(root, noModes), async (ctx) => {
      const summary = await ctx.agentHub.startAgent({
        message: 'no modes',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      expect(noModes.launches[0]?.config).toEqual({ mode: null })
      const state = await ctx.agentHub.getSessionState(summary.sessionId)
      expect(state.capabilities.modes).toBe(false)
      expect(state.config.mode).toBeUndefined()
      await expect(
        ctx.agentHub.configureAgent(summary.sessionId, { mode: 'plan' }),
      ).rejects.toThrow(/does not support modes/)
    })
  })

  it('rejects an explicit undefined mode in adapter session config', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    adapter.describeConfigHook = (session) => {
      const config = { ...session.config }
      Reflect.set(config, 'mode', undefined)
      return config
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      await expect(
        ctx.agentHub.startAgent({
          message: 'bad mode field',
          runtime: { kind: 'adapter', adapterId: 'fake' },
          target: { kind: 'new-checkout', cwd: root },
        }),
      ).rejects.toThrow(/config\.mode/)
      expect(adapter.sessions[0]?.disposed).toBe(true)
    })
  })

  it('rejects image input until the adapter declares it and then forwards it', async () => {
    const root = await workspaceDir()
    const firstAdapter = new FakeAdapter()
    firstAdapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context)
    }
    const first = await mount(root, firstAdapter)
    try {
      const events = recordEvents(first.ctx)
      const summary = await first.ctx.agentHub.startAgent({
        message: 'start',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      const agent = liveAgent(first.ctx, summary.sessionId)
      await agent.whenIdle()
      agent.followup(imageMessage())
      await agent.whenIdle()
      const reason = lastTurnEnd(events).data.reason
      expect(reason).toMatchObject({
        kind: 'error',
        error: { message: expect.stringContaining('does not accept image input') },
      })
      expect(firstAdapter.launches).toHaveLength(1)
    } finally {
      await first.ctx.fiber.dispose()
    }
    const secondAdapter = new FakeAdapter()
    secondAdapter.capabilities = { ...secondAdapter.capabilities, inputs: ['text', 'image'] }
    secondAdapter.behavior = (session, input, _mode, context) => {
      completeTurn(session, context, inputText(input).length === 0 ? 'saw image' : 'ok')
    }
    const second = await mount(root, secondAdapter)
    try {
      expect(second.ctx.agentHub.adapterInfo('fake')?.capabilities.inputs).toEqual([
        'text',
        'image',
      ])
      const events = recordEvents(second.ctx)
      const summary = await second.ctx.agentHub.startAgent({
        message: 'start',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      const agent = liveAgent(second.ctx, summary.sessionId)
      await agent.whenIdle()
      agent.followup(imageMessage())
      await agent.whenIdle()
      const followup = secondAdapter.sessions[0]?.sent
        .filter((item) => item.mode === 'followup')
        .at(-1)
      expect(followup?.input).toMatchObject({
        type: 'message',
        messages: [
          {
            content: [expect.objectContaining({ type: 'image' })],
            source: { kind: 'user' },
          },
        ],
      })
      expect(lastTurnEnd(events).data.reason.kind).toBe('completed')
      expect(events.filter((event) => event.type === 'assistant/message').map(eventText)).toContain(
        'saw image',
      )
    } finally {
      await second.ctx.fiber.dispose()
    }
  })

  it('reads stored attachments through launch attachments and rejects invalid or cancelled reads', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    const { ctx } = await mount(root, adapter)
    const bytes = new TextEncoder().encode('attachment body')
    const ref = await ctx.attachments.saveFile({ data: bytes, name: 'note.txt' })
    const invalidRef = { ...ref, attachmentId: AttachmentId('sha256:' + '0'.repeat(64)) }
    let readData: Uint8Array | undefined
    let invalidError: unknown
    let abortedError: unknown
    try {
      adapter.behavior = async (session, _input, _mode, context) => {
        readData = await session.launch.attachments.readFile(ref, session.launch.signal)
        try {
          await session.launch.attachments.readFile(invalidRef, session.launch.signal)
        } catch (error: unknown) {
          invalidError = error
        }
        const controller = new AbortController()
        controller.abort()
        try {
          await session.launch.attachments.readFile(ref, controller.signal)
        } catch (error: unknown) {
          abortedError = error
        }
        completeTurn(session, context, 'read')
      }
      const summary = await ctx.agentHub.startAgent({
        message: 'attachments',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
      })
      await liveAgent(ctx, summary.sessionId).whenIdle()
      expect(Array.from(readData ?? [])).toEqual(Array.from(bytes))
      expect(invalidError).toBeDefined()
      expect(abortedError).toBeDefined()
    } finally {
      await ctx.fiber.dispose()
    }
  })
  it('classifies fatal and malformed harness events as turn errors', async () => {
    {
      const root = await workspaceDir()
      const adapter = new FakeAdapter()
      adapter.behavior = (session) => {
        session.push({ type: 'fatal', error: { message: 'fatal boom', code: 'FATAL_TEST' } })
      }
      const { ctx } = await mount(root, adapter)
      try {
        const events = recordEvents(ctx)
        const summary = await ctx.agentHub.startAgent({
          message: 'first',
          runtime: { kind: 'adapter', adapterId: 'fake' },
          target: { kind: 'new-checkout', cwd: root },
        })
        const agent = liveAgent(ctx, summary.sessionId)
        await agent.whenIdle()
        expect(lastTurnEnd(events).data.reason).toEqual({
          kind: 'error',
          error: { message: 'fatal boom', code: 'FATAL_TEST' },
        })
        agent.followup(userMessage('second'))
        await agent.whenIdle()
        expect(lastTurnEnd(events).data.reason).toMatchObject({
          kind: 'error',
          error: { message: expect.stringContaining('runtime failed: fatal boom') },
        })
        expect(adapter.launches).toHaveLength(1)
      } finally {
        await ctx.fiber.dispose()
      }
    }
    {
      const root = await workspaceDir()
      const adapter = new FakeAdapter()
      let calls = 0
      adapter.behavior = (session, _input, _mode, context) => {
        calls += 1
        if (calls === 1) {
          const malformed: HarnessEvent = {
            type: 'assistant',
            turnId: context.turnId,
            content: [{ type: 'text', text: 'bad event' }],
          }
          Reflect.set(malformed, 'type', 'not-an-event')
          session.push(malformed)
          return
        }
        completeTurn(session, context, 'valid again')
      }
      const { ctx } = await mount(root, adapter)
      try {
        const events = recordEvents(ctx)
        const summary = await ctx.agentHub.startAgent({
          message: 'first',
          runtime: { kind: 'adapter', adapterId: 'fake' },
          target: { kind: 'new-checkout', cwd: root },
        })
        const agent = liveAgent(ctx, summary.sessionId)
        await agent.whenIdle()
        expect(lastTurnEnd(events).data.reason).toMatchObject({
          kind: 'error',
          error: {
            code: 'HUB_EVENT_ERROR',
            message: expect.stringContaining('harness event.type'),
          },
        })
        agent.followup(userMessage('second'))
        await agent.whenIdle()
        expect(lastTurnEnd(events).data.reason).toEqual({ kind: 'completed' })
        expect(
          events.filter((event) => event.type === 'assistant/message').map(eventText),
        ).toContain('valid again')
        expect(adapter.launches).toHaveLength(1)
      } finally {
        await ctx.fiber.dispose()
      }
    }
  })

  it('queries the session catalog and switches models without persisting the catalog', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.models = [
      { id: 'one', reasoningEfforts: [], defaultReasoningEffort: null },
      { id: 'two', reasoningEfforts: [{ id: 'high' }], defaultReasoningEffort: 'high' },
    ]
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    let catalogReads = 0
    let includeTwo = true
    adapter.describeCatalogHook = () => {
      catalogReads += 1
      return {
        models: adapter.models.filter((model) => includeTwo || model.id !== 'two'),
        modes: adapter.modes,
        providerOptionsSchema: adapter.providerOptionsSchema,
      }
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      expect(await ctx.llm.listModels('agent-hub:fake')).toEqual([])
      await expect(
        ctx.agentHub.startAgent({
          message: 'bad',
          runtime: { kind: 'adapter', adapterId: 'fake' },
          target: { kind: 'new-checkout', cwd: root },
          reasoningEffort: 'max',
        }),
      ).rejects.toThrow(/does not advertise reasoning effort/)
      const summary = await ctx.agentHub.startAgent({
        message: 'start',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
        model: 'one',
      })
      expect(adapter.launches.at(-1)?.model).toBe('one')
      await liveAgent(ctx, summary.sessionId).whenIdle()
      const readsAfterStart = catalogReads
      expect(readsAfterStart).toBeGreaterThan(0)
      const initial = await ctx.agentHub.getSessionState(summary.sessionId)
      expect(initial.selection).toEqual({ model: 'one', reasoningEffort: null })
      expect(initial.catalog?.models.map((model) => model.id)).toEqual(['one', 'two'])
      expect(catalogReads).toBeGreaterThan(readsAfterStart)

      includeTwo = false
      const refreshed = await ctx.agentHub.getSessionState(summary.sessionId)
      expect(refreshed.catalog?.models.map((model) => model.id)).toEqual(['one'])
      expect(refreshed.selection).toEqual({ model: 'one', reasoningEffort: null })
      const beforeReject = (await storedEvents(ctx, summary.sessionId)).filter(
        (event) => event.type === 'model/selection',
      ).length
      await expect(ctx.agentHub.selectModel(summary.sessionId, { model: 'two' })).rejects.toThrow(
        /unknown harness model/,
      )
      expect(adapter.sessions.at(-1)?.modelChanges).toEqual([])
      const afterReject = (await storedEvents(ctx, summary.sessionId)).filter(
        (event) => event.type === 'model/selection',
      ).length
      expect(afterReject).toBe(beforeReject)

      includeTwo = true
      const switched = await ctx.agentHub.selectModel(summary.sessionId, {
        model: 'two',
        reasoningEffort: 'high',
      })
      expect(switched.selection).toEqual({ model: 'two', reasoningEffort: 'high' })
      expect(switched.catalog?.models.map((model) => model.id)).toEqual(['one', 'two'])
      expect(adapter.sessions.at(-1)?.modelChanges).toEqual([
        { model: 'two', reasoningEffort: 'high' },
      ])
      const selections = (await storedEvents(ctx, summary.sessionId)).flatMap((event) =>
        event.type === 'model/selection' ? [event.data] : [],
      )
      expect(selections.at(-1)).toEqual({
        provider: 'agent-hub:fake',
        model: 'two',
        reasoningEffort: 'high',
      })
      expect(selections).toHaveLength(beforeReject + 1)
      const session = adapter.sessions.at(-1)
      if (session === undefined) throw new Error('missing fake session')
      session.setModel = async () => {
        throw new Error('native switch refused')
      }
      await expect(ctx.agentHub.selectModel(summary.sessionId, { model: 'one' })).rejects.toThrow(
        /native switch refused/,
      )
      const afterFailure = await ctx.agentHub.getSessionState(summary.sessionId)
      expect(afterFailure.selection).toEqual({ model: 'two', reasoningEffort: 'high' })
      expect(afterFailure.config.model).toBe('two')
      expect(
        (await storedEvents(ctx, summary.sessionId)).filter(
          (event) => event.type === 'model/selection',
        ),
      ).toHaveLength(selections.length)
    })
  })

  it('returns only durable cold state and recovers an unavailable saved selection with a fresh selection', async () => {
    const root = await workspaceDir()
    const initialAdapter = new FakeAdapter()
    initialAdapter.models = [
      { id: 'old-model', reasoningEfforts: [], defaultReasoningEffort: null },
    ]
    initialAdapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    const first = await mount(root, initialAdapter)
    let sessionId = ''
    try {
      const summary = await first.ctx.agentHub.startAgent({
        message: 'start',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
        model: 'old-model',
      })
      sessionId = summary.sessionId
      await liveAgent(first.ctx, sessionId).whenIdle()
    } finally {
      await first.ctx.fiber.dispose()
    }
    const adapter = new FakeAdapter()
    adapter.models = [{ id: 'new-model', reasoningEfforts: [], defaultReasoningEffort: null }]
    adapter.describeCatalogHook = () => {
      throw new Error('cold state must not ask the harness for its catalog')
    }
    const second = await mount(root, adapter)
    try {
      const state = await second.ctx.agentHub.getSessionState(sessionId)
      expect(state.status).toBe('cold')
      expect(state.selection).toEqual({ model: 'old-model', reasoningEffort: null })
      expect(state.catalog).toBeNull()
      expect(adapter.launches).toHaveLength(0)
      expect(hubTableRecords(root, 'sessions').get(sessionId)).toMatchObject({
        adapter_type: 'fake',
        adapter_id: 'fake',
      })

      adapter.describeCatalogHook = undefined
      adapter.behavior = (session, _input, _mode, context) => {
        completeTurn(session, context, 'ok')
      }
      const handle = await second.ctx.agents.resume({
        resumeSessionId: brandString<SessionId>(sessionId),
      })
      expect(adapter.launches).toHaveLength(1)
      const stale = await second.ctx.agentHub.getSessionState(sessionId)
      expect(stale.selection).toEqual({ model: 'old-model', reasoningEffort: null })
      expect(stale.catalog?.models.map((model) => model.id)).toEqual(['new-model'])
      expect(stale.config.model).toBe('new-model')
      const events = recordEvents(second.ctx)
      handle.agent.followup(userMessage('first'))
      await handle.agent.whenIdle()
      expect(lastTurnEnd(events).data.reason).toMatchObject({
        kind: 'error',
        error: { message: expect.stringContaining('unknown harness model') },
      })
      const recovered = await second.ctx.agentHub.selectModel(sessionId, { model: 'new-model' })
      expect(recovered.selection).toEqual({ model: 'new-model', reasoningEffort: null })
      expect(adapter.sessions.at(-1)?.modelChanges).toEqual([
        { model: 'new-model', reasoningEffort: undefined },
      ])
      handle.agent.followup(userMessage('second'))
      await handle.agent.whenIdle()
      expect(lastTurnEnd(events).data.reason).toEqual({ kind: 'completed' })
    } finally {
      await second.ctx.fiber.dispose()
    }
  })

  it('restricts DSH model selection to the owning adapter and applies it at the next step', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.models = [
      { id: 'one', reasoningEfforts: [], defaultReasoningEffort: null },
      { id: 'two', reasoningEfforts: [{ id: 'high' }], defaultReasoningEffort: 'high' },
    ]
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      const events = recordEvents(ctx)
      const summary = await ctx.agentHub.startAgent({
        message: 'first',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
        model: 'one',
      })
      const agent = liveAgent(ctx, summary.sessionId)
      await agent.whenIdle()
      expect(() => {
        agent.model.select({ provider: 'other-provider', model: 'two' })
      }).toThrow(/provider does not match/)
      const selectionEvents = async (): Promise<number> =>
        (await storedEvents(ctx, summary.sessionId)).filter(
          (event) => event.type === 'model/selection',
        ).length
      const before = await selectionEvents()
      expect(before).toBe(1)
      agent.model.select({ provider: 'agent-hub:fake', model: 'two' })
      expect(await selectionEvents()).toBe(2)
      const recorded = (await storedEvents(ctx, summary.sessionId))
        .filter((event) => event.type === 'model/selection')
        .at(-1)?.data
      expect(recorded).toEqual({
        provider: 'agent-hub:fake',
        model: 'two',
        reasoningEffort: 'high',
      })
      expect(adapter.sessions.at(-1)?.modelChanges).toEqual([])
      agent.followup(userMessage('switch'))
      await agent.whenIdle()
      expect(adapter.sessions.at(-1)?.modelChanges).toEqual([
        { model: 'two', reasoningEffort: 'high' },
      ])
      expect(lastTurnEnd(events).data.reason).toEqual({ kind: 'completed' })
      const state = await ctx.agentHub.getSessionState(summary.sessionId)
      expect(state.selection).toEqual({ model: 'two', reasoningEffort: 'high' })
    })
  })

  it('unregisters an adapter by releasing its live agents, waiting for dispose and keeping Sessions resumable', async () => {
    const root = await workspaceDir()
    const cwd = await workspaceDir()
    const adapter = new FakeAdapter()
    const persistence: HarnessPersistence = { version: 1, data: { native: 'unregister' } }
    adapter.behavior = async (session, _input, _mode, context) => {
      if (session.launch.origin.kind === 'resume') {
        completeTurn(session, context, 'resumed')
        return
      }
      await session.launch.persistence.write(persistence)
      session.turn(context.turnId).assistant([{ type: 'text', text: 'working' }])
    }
    const { ctx } = await mount(root)
    const unregister = await ctx.agentHub.registerAdapter(adapter)
    try {
      expect(ctx.agentHub.listAdapters().map((registered) => registered.id)).toEqual(['fake'])
      const events = recordEvents(ctx)
      const summary = await ctx.agentHub.startAgent({
        message: 'work',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd },
      })
      const sessionId = summary.sessionId
      await waitFor(
        () => events.some((event) => event.type === 'assistant/message'),
        'running agent message',
      )
      const session = adapter.sessions[0]
      if (session === undefined) throw new Error('missing fake session')
      const disposeGate = Promise.withResolvers<void>()
      const disposeEntered = Promise.withResolvers<void>()
      session.disposeImpl = async () => {
        disposeEntered.resolve()
        await disposeGate.promise
      }
      const releasing = unregister()
      expect(ctx.agentHub.listAdapters()).toEqual([])
      await expect(
        ctx.agentHub.startAgent({
          message: 'blocked',
          runtime: { kind: 'adapter', adapterId: 'fake' },
          target: { kind: 'new-checkout', cwd },
        }),
      ).rejects.toThrow(/unknown harness adapter/)
      await expect(
        ctx.agentHub.importSession({
          adapterId: 'fake',
          persistence,
          target: { kind: 'new-checkout', cwd },
        }),
      ).rejects.toThrow(/unknown harness adapter/)
      await disposeEntered.promise
      let released = false
      void releasing.then(() => {
        released = true
      })
      await waitFor(() => session.disposeCalls === 1, 'harness dispose call')
      expect(released).toBe(false)
      disposeGate.resolve()
      await releasing
      expect(released).toBe(true)
      expect(ctx.agents.get(brandString<SessionId>(sessionId))).toBeUndefined()
      expect(session.disposed).toBe(true)
      expect(lastTurnEnd(events).data.reason).toEqual({
        kind: 'aborted',
        reason: { kind: 'disposed' },
      })
      const stored = await storedEvents(ctx, sessionId)
      expect(stored.some((event) => eventText(event) === 'working')).toBe(true)
      expect(hubTableRecords(root, 'session_adapter_resume_handles').get(sessionId)).toEqual({
        adapter_resume_protocol_version: persistence.version,
        data_json: persistence.data,
      })
      await unregister()
      await unregister()
      expect(session.disposeCalls).toBe(1)
      await expect(
        ctx.agents.resume({ resumeSessionId: brandString<SessionId>(sessionId) }),
      ).rejects.toThrow(/unknown harness adapter/)

      const unregisterAgain = await ctx.agentHub.registerAdapter(adapter)
      try {
        expect(ctx.agentHub.listAdapters().map((registered) => registered.id)).toEqual(['fake'])
        const resumed = await ctx.agents.resume({
          resumeSessionId: brandString<SessionId>(sessionId),
        })
        expect(adapter.launches).toHaveLength(2)
        expect(adapter.launches[1]?.origin).toEqual({ kind: 'resume' })
        expect(adapter.persistenceReads.at(-1)).toEqual(persistence)
        resumed.agent.followup(userMessage('continue'))
        await resumed.agent.whenIdle()
        const after = await storedEvents(ctx, sessionId)
        expect(after.filter((event) => event.type === 'assistant/message').map(eventText)).toEqual(
          expect.arrayContaining(['working', 'resumed']),
        )
      } finally {
        await unregisterAgain()
      }
      expect(ctx.agentHub.listAdapters()).toEqual([])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('does not expose a caller target kind in the shared schema', () => {
    expect(
      hubActionSchema.safeParse({
        type: 'describeCatalog',
        adapterId: 'fake',
        target: { kind: 'caller' },
        config: { mode: null },
      }).success,
    ).toBe(false)
  })

  it('validates providerOptions against describeCatalog before opening a session', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.providerOptionsSchema = {
      type: 'object',
      additionalProperties: false,
      properties: { fast: { type: 'boolean' } },
    }
    adapter.describeConfigHook = (session) => ({
      ...session.config,
      providerOptions: { fast: true },
    })
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      await expect(
        ctx.agentHub.startAgent({
          message: 'bad options',
          runtime: { kind: 'adapter', adapterId: 'fake' },
          target: { kind: 'new-checkout', cwd: root },
          config: { mode: null, providerOptions: { missing: true } },
        }),
      ).rejects.toThrow(/providerOptions\.missing/)
      expect(ctx.agentHub.listAgents()).toEqual([])
      expect(ctx.agentHub.listCheckouts()).toEqual([])
      expect(adapter.launches).toHaveLength(0)
      expect(adapter.sessions).toHaveLength(0)

      const started = await ctx.agentHub.startAgent({
        message: 'good options',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
        config: { mode: null, providerOptions: { fast: false } },
      })
      await liveAgent(ctx, started.sessionId).whenIdle()
    })
  })

  it('preserves providerOptions presence on initial open and passes actual config on resume', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    const first = await mount(root, adapter)
    let withEmptyId = ''
    let omittedId = ''
    try {
      const withEmpty = await first.ctx.agentHub.startAgent({
        message: 'with empty options',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
        config: { mode: null, providerOptions: {} },
      })
      withEmptyId = withEmpty.sessionId
      await liveAgent(first.ctx, withEmptyId).whenIdle()
      const omitted = await first.ctx.agentHub.startAgent({
        message: 'without options',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'checkout', checkoutId: withEmpty.checkoutId },
      })
      omittedId = omitted.sessionId
      await liveAgent(first.ctx, omittedId).whenIdle()
      expect(adapter.launches[0]?.config).toEqual({ mode: null, providerOptions: {} })
      expect(Object.hasOwn(adapter.launches[0]?.config ?? {}, 'providerOptions')).toBe(true)
      expect(adapter.launches[1]?.config).toEqual({ mode: null })
      expect(Object.hasOwn(adapter.launches[1]?.config ?? {}, 'providerOptions')).toBe(false)
    } finally {
      await first.ctx.fiber.dispose()
    }
    const secondAdapter = new FakeAdapter()
    secondAdapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    const second = await mount(root, secondAdapter)
    try {
      const resumedEmpty = await second.ctx.agents.resume({
        resumeSessionId: brandString<SessionId>(withEmptyId),
      })
      expect(secondAdapter.launches[0]?.config).toEqual({ mode: null, providerOptions: {} })
      resumedEmpty.agent.followup(userMessage('resume'))
      await resumedEmpty.agent.whenIdle()
      const resumedOmitted = await second.ctx.agents.resume({
        resumeSessionId: brandString<SessionId>(omittedId),
      })
      expect(secondAdapter.launches[1]?.config).toEqual({ mode: null, providerOptions: {} })
      resumedOmitted.agent.followup(userMessage('resume'))
      await resumedOmitted.agent.whenIdle()
    } finally {
      await second.ctx.fiber.dispose()
    }
  })

  it('preserves an own __proto__ key in providerOptions', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.providerOptionsSchema = { type: 'object', additionalProperties: true }
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      const providerOptions = { nested: { a: null } }
      Object.defineProperty(providerOptions, '__proto__', {
        value: { keep: true },
        enumerable: true,
        configurable: true,
        writable: true,
      })
      const started = await ctx.agentHub.startAgent({
        message: 'proto options',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
        config: { mode: null, providerOptions },
      })
      await liveAgent(ctx, started.sessionId).whenIdle()
      const launched = adapter.launches[0]?.config.providerOptions
      expect(launched === undefined ? false : Object.hasOwn(launched, '__proto__')).toBe(true)
      const state = await ctx.agentHub.getSessionState(started.sessionId)
      expect(Object.hasOwn(state.config.providerOptions, '__proto__')).toBe(true)
      expect(
        Object.getOwnPropertyDescriptor(state.config.providerOptions, '__proto__')?.value,
      ).toEqual({ keep: true })
    })
  })

  it('reuses the prevalidation catalog when choosing the first launch model', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.capabilities = { ...adapter.capabilities, describeCatalog: true }
    adapter.providerOptionsSchema = {
      type: 'object',
      additionalProperties: false,
      properties: { fast: { type: 'boolean' } },
    }
    adapter.describeCatalogImpl = async (request) => ({
      config: {
        model: 'fake-model',
        reasoningEffort: null,
        providerOptions: request.config.providerOptions ?? {},
      },
      catalog: {
        models: adapter.models,
        modes: adapter.modes,
        providerOptionsSchema: adapter.providerOptionsSchema,
      },
      commands: [],
      skills: [],
    })
    adapter.behavior = (session, _input, _mode, context) => {
      completeTurn(session, context, 'ok')
    }
    await withCtx(await mount(root, adapter), async (ctx) => {
      const started = await ctx.agentHub.startAgent({
        message: 'prefetched catalog',
        runtime: { kind: 'adapter', adapterId: 'fake' },
        target: { kind: 'new-checkout', cwd: root },
        config: { mode: null, providerOptions: { fast: true } },
      })
      await liveAgent(ctx, started.sessionId).whenIdle()
      expect(adapter.catalogRequests).toHaveLength(1)
      expect(adapter.catalogRequests[0]?.config).toEqual({
        mode: null,
        providerOptions: { fast: true },
      })
      expect(adapter.launches[0]?.config).toEqual({ mode: null, providerOptions: { fast: true } })
    })
  })

  it('validates launch config before creating a blank adapter session', async () => {
    const root = await workspaceDir()
    const adapter = new FakeAdapter()
    adapter.capabilities = { ...adapter.capabilities, describeCatalog: true }
    adapter.providerOptionsSchema = {
      type: 'object',
      additionalProperties: false,
      properties: { fast: { type: 'boolean' } },
    }
    adapter.describeCatalogImpl = async (request) => ({
      config: {
        model: 'fake-model',
        reasoningEffort: null,
        providerOptions: request.config.providerOptions ?? {},
      },
      catalog: {
        models: adapter.models,
        modes: adapter.modes,
        providerOptionsSchema: adapter.providerOptionsSchema,
      },
      commands: [],
      skills: [],
    })
    await withCtx(await mount(root, adapter), async (ctx) => {
      const checkout = await createCheckoutFixture(ctx, { path: root })
      await expect(
        ctx.agentHub.startBlankAgent({
          checkoutId: checkout.id,
          adapterId: 'fake',
          config: { mode: null, providerOptions: { missing: true } },
        }),
      ).rejects.toThrow(/providerOptions\.missing/)
      expect(adapter.launches).toHaveLength(0)
      expect(ctx.agentHub.listAgents()).toEqual([])
    })
  })
})
