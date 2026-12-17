import { describe, expect, it, vi } from 'vitest'
import {
  getHarnessTimelineRenderer,
  registerHarnessTimelineRenderer,
  subscribeHarnessTimelineRenderers,
} from '../src/client/timeline.ts'
import {
  externalToolDisplayModel,
  getHarnessExternalToolRenderer,
  registerHarnessExternalToolRenderer,
  subscribeHarnessExternalToolRenderers,
} from '../src/client/external-tools.ts'
import type { ExternalToolView } from '../src/shared/contract.ts'
import {
  matchExternalToolRecord,
  startExternalToolRecord,
  updateExternalToolRecord,
} from '../src/client/external-tool-definition.ts'

const renderer = () => null
const otherRenderer = () => null
const replacementRenderer = () => null

describe('harness timeline renderers', () => {
  it('rejects an invalid adapter id, kind or version', () => {
    expect(() => registerHarnessTimelineRenderer('Bad_Id', 'kind', 1, renderer)).toThrow()
    expect(() => registerHarnessTimelineRenderer('adapter', '-bad', 1, renderer)).toThrow()
    expect(() => registerHarnessTimelineRenderer('adapter', 'kind', 0, renderer)).toThrow()
  })

  it('matches registrations by version and unregisters only its own entry', () => {
    const disposeV1 = registerHarnessTimelineRenderer('test-adapter', 'kind', 1, renderer)
    const disposeV2 = registerHarnessTimelineRenderer('test-adapter', 'kind', 2, otherRenderer)
    expect(getHarnessTimelineRenderer('test-adapter', 'kind', 1)).toBe(renderer)
    expect(getHarnessTimelineRenderer('test-adapter', 'kind', 2)).toBe(otherRenderer)
    expect(getHarnessTimelineRenderer('test-adapter', 'kind', 3)).toBeUndefined()

    disposeV1()
    disposeV1()
    expect(getHarnessTimelineRenderer('test-adapter', 'kind', 1)).toBeUndefined()
    expect(getHarnessTimelineRenderer('test-adapter', 'kind', 2)).toBe(otherRenderer)

    const disposeReplacement = registerHarnessTimelineRenderer('test-adapter', 'kind', 1, replacementRenderer)
    disposeV1()
    expect(getHarnessTimelineRenderer('test-adapter', 'kind', 1)).toBe(replacementRenderer)
    disposeReplacement()
    disposeV2()
  })

  it('rejects duplicate keys and notifies subscribers on registration changes', () => {
    const listener = vi.fn()
    const unsubscribe = subscribeHarnessTimelineRenderers(listener)
    try {
      const dispose = registerHarnessTimelineRenderer('test-adapter', 'notify', 1, renderer)
      expect(listener).toHaveBeenCalledTimes(1)
      expect(() => registerHarnessTimelineRenderer('test-adapter', 'notify', 1, otherRenderer)).toThrow()
      dispose()
      expect(listener).toHaveBeenCalledTimes(2)
      dispose()
      expect(listener).toHaveBeenCalledTimes(2)
    } finally {
      unsubscribe()
    }
  })
})

describe('harness external tool renderers', () => {
  it('registers by adapter and raw tool name and unregisters only its own entry', () => {
    const dispose = registerHarnessExternalToolRenderer('test-adapter', 'Bash', renderer)
    const disposeOther = registerHarnessExternalToolRenderer('test-adapter', 'Read', otherRenderer)
    expect(getHarnessExternalToolRenderer('test-adapter', 'Bash')).toBe(renderer)
    expect(getHarnessExternalToolRenderer('test-adapter', 'Read')).toBe(otherRenderer)
    expect(getHarnessExternalToolRenderer('other-adapter', 'Bash')).toBeUndefined()
    expect(() => registerHarnessExternalToolRenderer('test-adapter', 'Bash', otherRenderer)).toThrow()
    expect(() => registerHarnessExternalToolRenderer('Bad_Id', 'Bash', renderer)).toThrow()
    expect(() => registerHarnessExternalToolRenderer('test-adapter', '', renderer)).toThrow()
    dispose()
    dispose()
    expect(getHarnessExternalToolRenderer('test-adapter', 'Bash')).toBeUndefined()
    const replacement = registerHarnessExternalToolRenderer('test-adapter', 'Bash', otherRenderer)
    dispose()
    expect(getHarnessExternalToolRenderer('test-adapter', 'Bash')).toBe(otherRenderer)
    replacement()
    disposeOther()
  })

  it('notifies subscribers on registration changes', () => {
    const listener = vi.fn()
    const unsubscribe = subscribeHarnessExternalToolRenderers(listener)
    try {
      const dispose = registerHarnessExternalToolRenderer('test-adapter', 'notify-tool', () => null)
      expect(listener).toHaveBeenCalledTimes(1)
      dispose()
      expect(listener).toHaveBeenCalledTimes(2)
      dispose()
      expect(listener).toHaveBeenCalledTimes(2)
    } finally {
      unsubscribe()
    }
  })

  it('derives display models for public kinds and explicit null running state', () => {
    const running: ExternalToolView = {
      adapterId: 'fake',
      call: {
        callId: 'call-1',
        name: 'Bash',
        rawInput: null,
        title: null,
        input: { kind: 'shell', command: 'echo hi', cwd: null, description: null },
      },
      outcome: null,
    }
    expect(externalToolDisplayModel(running)).toMatchObject({
      status: 'running',
      running: true,
      summary: 'echo hi',
      outputText: null,
      errorText: null,
      truncated: false,
    })
    const failed: ExternalToolView = {
      ...running,
      outcome: { status: 'failed', output: null, error: 'boom', truncated: true },
    }
    expect(externalToolDisplayModel(failed)).toMatchObject({
      status: 'failed',
      running: false,
      outputText: null,
      errorText: 'boom',
      truncated: true,
    })
    const cancelled: ExternalToolView = {
      ...running,
      outcome: { status: 'cancelled', output: null, error: null, truncated: false },
    }
    expect(externalToolDisplayModel(cancelled)).toMatchObject({
      status: 'cancelled',
      outputText: null,
      errorText: null,
    })
    const patch: ExternalToolView = {
      adapterId: 'fake',
      call: {
        callId: 'call-2',
        name: 'apply_patch',
        rawInput: null,
        title: null,
        input: { kind: 'edit', form: 'patch', patch: '\n', paths: ['a.ts', 'b.ts'] },
      },
      outcome: { status: 'completed', output: 'done', error: null, truncated: false },
    }
    expect(externalToolDisplayModel(patch)).toMatchObject({
      summary: 'a.ts, b.ts',
      status: 'completed',
      outputText: 'done',
    })
    const other: ExternalToolView = {
      adapterId: 'fake',
      call: {
        callId: 'call-3',
        name: 'mystery',
        rawInput: null,
        title: null,
        input: { kind: 'other', input: { value: 42 } },
      },
      outcome: null,
    }
    expect(externalToolDisplayModel(other).summary).toBe('{"value":42}')
  })
})

describe('external tool conversation definition records', () => {
  const callRecord = {
    adapterId: 'fake',
    call: {
      callId: 'call-1',
      name: 'Bash',
      rawInput: { command: 'echo hi' },
      title: null,
      input: { kind: 'shell' as const, command: 'echo hi', cwd: null, description: null },
    },
  }
  const resultRecord = {
    adapterId: 'fake',
    result: {
      callId: 'call-1',
      outcome: { status: 'completed' as const, output: 'hi', error: null, truncated: false },
    },
  }

  it('matches call and result plugin records by callId and rejects malformed data', () => {
    expect(matchExternalToolRecord('plugin:agent-hub/external-tool-call', callRecord))
      .toEqual({ id: 'call-1', role: 'start' })
    expect(matchExternalToolRecord('plugin:agent-hub/external-tool-result', resultRecord))
      .toEqual({ id: 'call-1', role: 'update' })
    expect(matchExternalToolRecord('plugin:agent-hub/external-tool-call', { adapterId: 'fake' })).toBeNull()
    expect(matchExternalToolRecord('plugin:agent-hub/other', callRecord)).toBeNull()
  })

  it('merges call and result records and rejects mismatched or duplicate results', () => {
    const started = startExternalToolRecord(callRecord)
    expect(started).toEqual({
      adapterId: 'fake',
      call: callRecord.call,
      outcome: null,
    })
    const finished = updateExternalToolRecord(started, resultRecord)
    expect(finished.outcome).toEqual(resultRecord.result.outcome)
    expect(() => updateExternalToolRecord(finished, resultRecord)).toThrow(/already finished/)
    expect(() => updateExternalToolRecord(started, {
      ...resultRecord,
      adapterId: 'other',
    })).toThrow(/adapter changed/)
    expect(() => updateExternalToolRecord(started, {
      ...resultRecord,
      result: { ...resultRecord.result, callId: 'call-2' },
    })).toThrow(/does not match/)
  })
})
