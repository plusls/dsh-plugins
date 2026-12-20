import { describe, expect, it } from 'vitest'
import type {
  ClientServices,
  RemoteAnswer,
  RemoteBundle,
  RemoteChangeResult,
} from '../src/client/context.ts'
import { HiddenPluginsController, type HiddenPluginsState } from '../src/client/controller.ts'

function bundle(name: string): RemoteBundle {
  return {
    name,
    official: true,
    availability: 'installation',
    enabled: false,
    installed: false,
    optional: true,
    removable: false,
    listedByDefault: false,
  }
}

function controllerWith(
  listBundles: ClientServices['remote']['pluginManager']['listBundles'],
  setBundleEnabled: ClientServices['remote']['pluginManager']['setBundleEnabled'] = () =>
    Promise.resolve({ ok: true, value: { application: 'applied' } }),
): HiddenPluginsController {
  return new HiddenPluginsController({
    remote: {
      pluginManager: { listBundles, setBundleEnabled },
      $on: () => () => undefined,
    },
  })
}

function flush(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0)
  })
}

async function runChange(answer: RemoteAnswer<RemoteChangeResult>): Promise<HiddenPluginsState> {
  const controller = controllerWith(
    async () => ({ ok: true, value: [bundle('x')] }),
    async () => answer,
  )
  controller.setEnabled('x', true)
  expect(controller.store.getSnapshot().busy).toEqual(['x'])
  await flush()
  return controller.store.getSnapshot()
}

describe('HiddenPluginsController', () => {
  it('loads hidden bundles when listBundles receives the argument the Client Remote requires', async () => {
    const controller = controllerWith(async (...args) => {
      if (args.length !== 1)
        throw new Error('client api: pluginManager/listBundles expected 1 argument(s), got 0')
      return { ok: true, value: [bundle('x')] }
    })
    controller.ensure()
    await flush()
    expect(controller.store.getSnapshot()).toMatchObject({ status: 'ready', loadError: undefined })
    expect(controller.store.getSnapshot().bundles.map((item) => item.name)).toEqual(['x'])
  })

  it('keeps the newest list when an older read settles later', async () => {
    const first = Promise.withResolvers<RemoteAnswer<readonly RemoteBundle[]>>()
    let calls = 0
    const controller = controllerWith(() => {
      calls += 1
      return calls === 1 ? first.promise : Promise.resolve({ ok: true, value: [bundle('second')] })
    })
    controller.ensure()
    await Promise.resolve()
    controller.retry()
    await flush()
    expect(controller.store.getSnapshot().bundles.map((item) => item.name)).toEqual(['second'])
    first.resolve({ ok: true, value: [bundle('first')] })
    await flush()
    expect(controller.store.getSnapshot().bundles.map((item) => item.name)).toEqual(['second'])
    expect(controller.store.getSnapshot().status).toBe('ready')
  })

  it('shows a restart notice and clears busy', async () => {
    const state = await runChange({
      ok: true,
      value: { application: 'restart-required', restartReason: 'no-hmr' },
    })
    expect(state.notice).toEqual({ kind: 'restart', name: 'x', restartReason: 'no-hmr' })
    expect(state.busy).toEqual([])
  })

  it('shows a failed change with its Host error and clears busy', async () => {
    const state = await runChange({
      ok: true,
      value: { application: 'failed', error: { code: 'operation-error', diagnostic: 'boom' } },
    })
    expect(state.notice).toMatchObject({
      kind: 'failed',
      name: 'x',
      error: { code: 'operation-error', diagnostic: 'boom' },
    })
    expect(state.busy).toEqual([])
  })

  it('keeps the answer error message when the Remote refuses the change', async () => {
    const state = await runChange({
      ok: false,
      error: { code: 'gateway/internal', message: 'profile is locked' },
    })
    expect(state.notice).toEqual({
      kind: 'failed',
      name: 'x',
      error: undefined,
      reason: 'profile is locked',
    })
    expect(state.busy).toEqual([])
  })

  it("keeps another bundle's failure notice when a concurrent success settles later", async () => {
    const first = Promise.withResolvers<RemoteAnswer<RemoteChangeResult>>()
    const second = Promise.withResolvers<RemoteAnswer<RemoteChangeResult>>()
    const controller = controllerWith(
      async () => ({ ok: true, value: [bundle('a'), bundle('b')] }),
      async (name) => (name === 'a' ? first.promise : second.promise),
    )
    controller.setEnabled('a', true)
    controller.setEnabled('b', true)
    expect(controller.store.getSnapshot().busy).toEqual(['a', 'b'])
    first.resolve({
      ok: true,
      value: { application: 'failed', error: { code: 'operation-error', diagnostic: 'boom' } },
    })
    await flush()
    expect(controller.store.getSnapshot().notice).toMatchObject({ kind: 'failed', name: 'a' })
    second.resolve({ ok: true, value: { application: 'applied' } })
    await flush()
    expect(controller.store.getSnapshot().notice).toMatchObject({ kind: 'failed', name: 'a' })
    expect(controller.store.getSnapshot().busy).toEqual([])
  })

  it('keeps the load failure reason for the retry view', async () => {
    const controller = controllerWith(async () => ({
      ok: false,
      error: { code: 'gateway/internal', message: 'profile is locked' },
    }))
    controller.ensure()
    await flush()
    expect(controller.store.getSnapshot()).toMatchObject({
      status: 'error',
      bundles: [],
      loadError: 'profile is locked',
    })
  })
})
