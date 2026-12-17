import { describe, expect, it } from 'vitest'
import type { HarnessLaunch, HarnessToolCall, HarnessToolResult } from '@plusls/dsh-agent-hub'
import { callToolWithStepRetry } from '../src/tools.ts'

function makeRequest(signal: AbortSignal = new AbortController().signal): HarnessToolCall {
  return { callId: 'call-1', name: 'read', arguments: '{}', signal }
}

function makeLaunch(callTool: (request: HarnessToolCall) => Promise<HarnessToolResult>): Pick<HarnessLaunch, 'tools'> {
  return {
    tools: {
      listTools: () => Promise.resolve([]),
      callTool,
    },
  }
}

describe('Claude Code MCP tool bridge', () => {
  it('retries transient Hub step-not-ready errors before the tool executes', async () => {
    const messages = [
      'harness tool call arrived outside an active step',
      'harness tool call arrived outside an open step',
    ]
    let calls = 0
    const result: HarnessToolResult = { content: [{ type: 'text', text: 'ok' }], isError: false }
    const launch = makeLaunch(async () => {
      calls += 1
      if (calls <= 2) throw new Error(messages[calls - 1])
      return result
    })
    await expect(callToolWithStepRetry(launch, makeRequest(), { attempts: 5, delayMs: 1 })).resolves.toEqual(result)
    expect(calls).toBe(3)
  })

  it('does not retry other errors', async () => {
    let calls = 0
    const launch = makeLaunch(async () => {
      calls += 1
      throw new Error('tool call name mismatch')
    })
    await expect(callToolWithStepRetry(launch, makeRequest(), { attempts: 5, delayMs: 1 }))
      .rejects.toThrow('tool call name mismatch')
    expect(calls).toBe(1)
  })

  it('stops retrying when the call is aborted', async () => {
    const controller = new AbortController()
    let calls = 0
    const launch = makeLaunch(async () => {
      calls += 1
      throw new Error('harness tool call arrived outside an active step')
    })
    const pending = callToolWithStepRetry(launch, makeRequest(controller.signal), { attempts: 100, delayMs: 1000 })
    setTimeout(() => { controller.abort(new Error('cancelled')) }, 5)
    await expect(pending).rejects.toThrow('cancelled')
    expect(calls).toBe(1)
  })
})
