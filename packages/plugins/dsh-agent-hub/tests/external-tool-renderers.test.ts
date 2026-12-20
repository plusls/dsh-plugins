import { describe, expect, it, vi } from 'vitest'
import {
  getHarnessExternalToolRenderer,
  getHarnessTimelineRenderer,
  registerHarnessExternalToolRenderer,
  registerHarnessTimelineRenderer,
  subscribeHarnessExternalToolRenderers,
  subscribeHarnessTimelineRenderers,
} from '../src/client/timeline.ts'
import { externalToolDisplayModel } from '../src/client/tool-display.ts'
import {
  matchTimelineRecord,
  startTimelineRecord,
  updateTimelineRecord,
} from '../src/client/timeline-definition.ts'
import { TIMELINE_RECORD, type ExternalToolView } from '../src/shared/contract.ts'

const renderer = () => null
const otherRenderer = () => null

const shellView = (result: ExternalToolView['result'] = null): ExternalToolView => ({
  call: {
    id: 'call-1',
    kind: 'shell',
    kindVersion: 1,
    name: 'Bash',
    data: { command: 'echo hi', cwd: null, description: null },
  },
  result,
})

describe('harness timeline renderer registries', () => {
  it('registers custom tool renderers by adapter type, raw tool name and version', () => {
    const dispose = registerHarnessExternalToolRenderer('test-adapter', 'Bash', 1, renderer)
    const disposeOther = registerHarnessExternalToolRenderer(
      'test-adapter',
      'Read',
      1,
      otherRenderer,
    )
    expect(getHarnessExternalToolRenderer('test-adapter', 'Bash', 1)).toBe(renderer)
    expect(getHarnessExternalToolRenderer('test-adapter', 'Read', 1)).toBe(otherRenderer)
    expect(getHarnessExternalToolRenderer('test-adapter', 'Bash', 2)).toBeUndefined()
    expect(getHarnessExternalToolRenderer('other-adapter', 'Bash', 1)).toBeUndefined()
    expect(() =>
      registerHarnessExternalToolRenderer('test-adapter', 'Bash', 1, otherRenderer),
    ).toThrow()
    expect(() => registerHarnessExternalToolRenderer('Bad_Id', 'Bash', 1, renderer)).toThrow()
    expect(() => registerHarnessExternalToolRenderer('test-adapter', '', 1, renderer)).toThrow()
    expect(() => registerHarnessExternalToolRenderer('test-adapter', 'Bash', 0, renderer)).toThrow()
    dispose()
    dispose()
    expect(getHarnessExternalToolRenderer('test-adapter', 'Bash', 1)).toBeUndefined()
    const replacement = registerHarnessExternalToolRenderer(
      'test-adapter',
      'Bash',
      1,
      otherRenderer,
    )
    dispose()
    expect(getHarnessExternalToolRenderer('test-adapter', 'Bash', 1)).toBe(otherRenderer)
    replacement()
    disposeOther()
  })

  it('registers adapter_custom event renderers by adapter type, kind and version', () => {
    const dispose = registerHarnessTimelineRenderer('test-adapter', 'plan-card', 1, renderer)
    expect(getHarnessTimelineRenderer('test-adapter', 'plan-card', 1)).toBe(renderer)
    expect(getHarnessTimelineRenderer('test-adapter', 'plan-card', 2)).toBeUndefined()
    expect(() =>
      registerHarnessTimelineRenderer('test-adapter', 'plan-card', 1, otherRenderer),
    ).toThrow()
    expect(() =>
      registerHarnessTimelineRenderer('test-adapter', 'bad kind!', 1, renderer),
    ).toThrow()
    expect(() =>
      registerHarnessTimelineRenderer('test-adapter', 'plan-card', 0, renderer),
    ).toThrow()
    dispose()
    expect(getHarnessTimelineRenderer('test-adapter', 'plan-card', 1)).toBeUndefined()
  })

  it('notifies subscribers on registration changes', () => {
    const toolListener = vi.fn()
    const timelineListener = vi.fn()
    const unsubscribeTool = subscribeHarnessExternalToolRenderers(toolListener)
    const unsubscribeTimeline = subscribeHarnessTimelineRenderers(timelineListener)
    try {
      const disposeTool = registerHarnessExternalToolRenderer(
        'test-adapter',
        'notify-tool',
        1,
        () => null,
      )
      expect(toolListener).toHaveBeenCalledTimes(1)
      const disposeTimeline = registerHarnessTimelineRenderer(
        'test-adapter',
        'notify-event',
        1,
        () => null,
      )
      expect(toolListener).toHaveBeenCalledTimes(2)
      expect(timelineListener).toHaveBeenCalledTimes(2)
      disposeTool()
      disposeTimeline()
      expect(toolListener).toHaveBeenCalledTimes(4)
      expect(timelineListener).toHaveBeenCalledTimes(4)
    } finally {
      unsubscribeTool()
      unsubscribeTimeline()
    }
  })
})

describe('external tool display models', () => {
  it('derives running, failed and cancelled states with explicit null output semantics', () => {
    const running = shellView()
    expect(externalToolDisplayModel(running)).toMatchObject({
      status: 'running',
      running: true,
      summary: 'echo hi',
      outputText: null,
      errorText: null,
      truncated: false,
      terminal: { command: 'echo hi', cwd: null, exitCode: undefined },
    })
    const failed = shellView({
      id: 'call-1',
      kind: 'shell',
      kindVersion: 1,
      outcome: { status: 'failed', output: null, error: 'boom', truncated: true },
      data: { exitCode: 1 },
    })
    expect(externalToolDisplayModel(failed)).toMatchObject({
      status: 'failed',
      running: false,
      outputText: null,
      errorText: 'boom',
      truncated: true,
      terminal: { command: 'echo hi', cwd: null, exitCode: 1 },
    })
    const cancelled = shellView({
      id: 'call-1',
      kind: 'shell',
      kindVersion: 1,
      outcome: { status: 'cancelled', output: 'partial', error: null, truncated: false },
      data: { exitCode: null },
    })
    expect(externalToolDisplayModel(cancelled)).toMatchObject({
      status: 'cancelled',
      outputText: 'partial',
      errorText: null,
      terminal: { command: 'echo hi', cwd: null, exitCode: undefined },
    })
    const completedUnknownExit = shellView({
      id: 'call-1',
      kind: 'shell',
      kindVersion: 1,
      outcome: { status: 'completed', output: 'ok', error: null, truncated: false },
      data: { exitCode: null },
    })
    expect(externalToolDisplayModel(completedUnknownExit)).toMatchObject({
      status: 'completed',
      state: 'ok',
      terminal: { command: 'echo hi', cwd: null, exitCode: undefined },
    })
  })

  it('derives card data for all standard kinds and adapter custom fallback', () => {
    const write: ExternalToolView = {
      call: {
        id: 'write-1',
        kind: 'write',
        kindVersion: 1,
        name: 'Write',
        data: { path: '/tmp/a.txt', content: 'hello' },
      },
      result: null,
    }
    expect(externalToolDisplayModel(write).diff).toEqual([
      { path: '/tmp/a.txt', oldText: null, newText: 'hello' },
    ])
    const emptyWrite: ExternalToolView = {
      call: {
        id: 'write-2',
        kind: 'write',
        kindVersion: 1,
        name: 'Write',
        data: { path: '/tmp/empty.txt', content: '' },
      },
      result: null,
    }
    expect(externalToolDisplayModel(emptyWrite).diff).toEqual([
      { path: '/tmp/empty.txt', oldText: null, newText: '' },
    ])

    const editReplace: ExternalToolView = {
      call: {
        id: 'edit-1',
        kind: 'edit_replace',
        kindVersion: 1,
        name: 'Edit',
        data: { path: '/tmp/a.txt', oldText: 'a', newText: '' },
      },
      result: null,
    }
    expect(externalToolDisplayModel(editReplace).diff).toEqual([
      { path: '/tmp/a.txt', oldText: 'a', newText: '' },
    ])

    const editPatch: ExternalToolView = {
      call: {
        id: 'edit-2',
        kind: 'edit_patch',
        kindVersion: 1,
        name: 'apply_patch',
        data: { patch: '*** Begin Patch', paths: null },
      },
      result: null,
    }
    expect(externalToolDisplayModel(editPatch)).toMatchObject({
      summary: '*** Begin Patch',
      inputText: '*** Begin Patch',
      diff: null,
    })

    const contentSearch: ExternalToolView = {
      call: {
        id: 'search-1',
        kind: 'content_search',
        kindVersion: 1,
        name: 'Grep',
        data: { query: 'needle', path: '/tmp', glob: null },
      },
      result: null,
    }
    expect(externalToolDisplayModel(contentSearch).summary).toBe('needle · /tmp')
    expect(externalToolDisplayModel(contentSearch).inputText).toBe(
      JSON.stringify({ path: '/tmp' }, null, 2),
    )

    const fetch: ExternalToolView = {
      call: {
        id: 'fetch-1',
        kind: 'fetch',
        kindVersion: 1,
        name: 'WebFetch',
        data: { url: 'https://example.com', prompt: 'summarize' },
      },
      result: null,
    }
    expect(externalToolDisplayModel(fetch)).toMatchObject({
      summary: 'https://example.com',
      inputText: JSON.stringify({ prompt: 'summarize' }, null, 2),
    })

    const custom: ExternalToolView = {
      call: {
        id: 'custom-1',
        kind: 'adapter_custom',
        adapterCustomKindVersion: 1,
        name: 'generate_image',
        data: { value: 42 },
      },
      result: null,
    }
    expect(externalToolDisplayModel(custom)).toMatchObject({
      summary: '{"value":42}',
      inputText: JSON.stringify({ value: 42 }, null, 2),
    })

    const failed = externalToolDisplayModel({
      ...editPatch,
      result: {
        id: 'edit-2',
        kind: 'edit_patch',
        kindVersion: 1,
        outcome: { status: 'failed', output: null, error: 'boom\nmore', truncated: false },
        data: null,
      },
    })
    expect(failed.state).toBe('error')
    expect(failed.errorSummary).toBe('boom')
    expect(failed.errorText).toBe('boom\nmore')
  })
})

describe('unified timeline conversation definition records', () => {
  const callRecord = {
    timelineVersion: 1,
    type: 'external-tool-call',
    id: 'call-1',
    kind: 'shell',
    kindVersion: 1,
    name: 'Bash',
    data: { command: 'echo hi', cwd: null, description: null },
  }
  const resultRecord = {
    timelineVersion: 1,
    type: 'external-tool-result',
    id: 'call-1',
    kind: 'shell',
    kindVersion: 1,
    outcome: { status: 'completed', output: 'hi', error: null, truncated: false },
    data: { exitCode: 0 },
  }
  const adapterEvent = {
    timelineVersion: 1,
    type: 'adapter_custom',
    id: 'plan-1',
    kind: 'plan-card',
    kindVersion: 1,
    data: { title: 'plan' },
  }

  it('matches unified timeline records by type and stable id', () => {
    expect(matchTimelineRecord(TIMELINE_RECORD, callRecord)).toEqual({
      id: 'tool:call-1',
      role: 'start',
    })
    expect(matchTimelineRecord(TIMELINE_RECORD, resultRecord)).toEqual({
      id: 'tool:call-1',
      role: 'update',
    })
    expect(matchTimelineRecord(TIMELINE_RECORD, adapterEvent)).toEqual({
      id: 'adapter:plan-1',
      role: 'start',
    })
    expect(matchTimelineRecord(TIMELINE_RECORD, { timelineVersion: 1, type: 'other' })).toBeNull()
    expect(matchTimelineRecord('plugin:agent-hub/other', callRecord)).toBeNull()
  })

  it('merges tool call and result records and rejects mismatched or duplicate results', () => {
    const started = startTimelineRecord(callRecord)
    const call = {
      id: 'call-1',
      kind: 'shell',
      kindVersion: 1,
      name: 'Bash',
      data: { command: 'echo hi', cwd: null, description: null },
    }
    expect(started).toEqual({ type: 'external-tool', view: { call, result: null } })
    const finished = updateTimelineRecord(started, resultRecord)
    if (finished.type !== 'external-tool') throw new Error('expected tool node')
    expect(finished.view.result?.outcome).toEqual(resultRecord.outcome)
    expect(() => updateTimelineRecord(finished, resultRecord)).toThrow(/already finished/)
    expect(() => updateTimelineRecord(started, { ...resultRecord, id: 'call-2' })).toThrow(
      /does not match/,
    )
    expect(() =>
      updateTimelineRecord(started, { ...resultRecord, kind: 'read', data: null }),
    ).toThrow(/kind or version/)
    expect(() => updateTimelineRecord(started, { ...resultRecord, kindVersion: 2 })).toThrow()
  })

  it('accepts adapter_custom external tool calls and results without kindVersion', () => {
    const customCall = {
      timelineVersion: 1,
      type: 'external-tool-call',
      id: 'custom-1',
      kind: 'adapter_custom',
      adapterCustomKindVersion: 2,
      name: 'generate_image',
      data: { prompt: 'cat' },
    }
    const customResult = {
      timelineVersion: 1,
      type: 'external-tool-result',
      id: 'custom-1',
      kind: 'adapter_custom',
      adapterCustomKindVersion: 2,
      outcome: { status: 'completed', output: 'done', error: null, truncated: false },
      data: { url: 'file://image.png' },
    }
    expect(matchTimelineRecord(TIMELINE_RECORD, customCall)).toEqual({
      id: 'tool:custom-1',
      role: 'start',
    })
    expect(matchTimelineRecord(TIMELINE_RECORD, customResult)).toEqual({
      id: 'tool:custom-1',
      role: 'update',
    })
    const started = startTimelineRecord(customCall)
    expect(started).toEqual({
      type: 'external-tool',
      view: {
        call: {
          id: 'custom-1',
          kind: 'adapter_custom',
          adapterCustomKindVersion: 2,
          name: 'generate_image',
          data: { prompt: 'cat' },
        },
        result: null,
      },
    })
    const finished = updateTimelineRecord(started, customResult)
    if (finished.type !== 'external-tool') throw new Error('expected tool node')
    expect(finished.view.result?.outcome).toEqual(customResult.outcome)
    expect(() =>
      updateTimelineRecord(started, { ...customResult, adapterCustomKindVersion: 3 }),
    ).toThrow(/kind or version/)
  })

  it('updates adapter_custom events by id and rejects kind or id changes', () => {
    const started = startTimelineRecord(adapterEvent)
    expect(started).toEqual({
      type: 'adapter_custom',
      id: 'plan-1',
      kind: 'plan-card',
      kindVersion: 1,
      data: { title: 'plan' },
    })
    const updated = updateTimelineRecord(started, { ...adapterEvent, data: { title: 'next' } })
    expect(updated).toEqual({
      type: 'adapter_custom',
      id: 'plan-1',
      kind: 'plan-card',
      kindVersion: 1,
      data: { title: 'next' },
    })
    expect(() => updateTimelineRecord(started, { ...adapterEvent, id: 'plan-2' })).toThrow(/id/)
    expect(() => updateTimelineRecord(started, { ...adapterEvent, kind: 'other-card' })).toThrow(
      /kind or version/,
    )
  })
})
