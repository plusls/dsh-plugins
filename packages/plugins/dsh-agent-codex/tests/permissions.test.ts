import { describe, expect, it } from 'vitest'
import type {
  HarnessInteractionRequest,
  HarnessInteractionResponse,
  HarnessLaunch,
  HarnessToolCall,
  HarnessToolResult,
} from '@plusls/dsh-agent-hub'
import { handleCodexServerRequest as handleRequest } from '../src/permissions.ts'

const handleCodexServerRequest = (
  launch: HarnessLaunch,
  method: string,
  rawParams: unknown,
  signal: AbortSignal,
): Promise<unknown> => handleRequest(launch, method, rawParams, signal, () => 0)

type Responder = (
  request: HarnessInteractionRequest,
  signal: AbortSignal,
) => Promise<HarnessInteractionResponse>

function makeLaunch(responder: Responder, signal = new AbortController().signal): HarnessLaunch {
  return {
    sessionId: 'session-1',
    cwd: '/tmp',
    config: { mode: 'default' },
    origin: { kind: 'create' },
    systemPrompt: '',
    tools: {
      listTools: async () => [],
      callTool: async (_request: HarnessToolCall): Promise<HarnessToolResult> => ({
        content: [{ type: 'text', text: 'ok' }],
        isError: false,
      }),
    },
    persistence: {
      read: async () => null,
      write: async () => undefined,
    },
    interactions: { request: responder },
    attachments: {
      readImage: async (attachment) => ({ attachment, data: new Uint8Array() }),
      readFile: async () => new Uint8Array(),
    },
    signal,
  }
}

describe('Codex server request handling', () => {
  it('maps command approval actions and decisions', async () => {
    const requests: HarnessInteractionRequest[] = []
    const launch = makeLaunch(async (request) => {
      requests.push(request)
      return { kind: 'permission', decision: 'allowed-once', actionId: 'allow', updatedInput: null }
    })
    const result = await handleCodexServerRequest(
      launch,
      'item/commandExecution/requestApproval',
      {
        kind: 'command',
        threadId: 't',
        turnId: 'u',
        itemId: 'i',
        startedAtMs: 0,
        command: 'ls -la',
        cwd: '/tmp',
        reason: 'list files',
        availableDecisions: ['accept', 'acceptForSession'],
      },
      launch.signal,
    )
    expect(result).toEqual({ decision: 'accept' })
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({
      kind: 'permission',
      title: 'Allow command execution',
      actions: [
        { id: 'allow', label: 'Allow', behavior: 'allow' },
        { id: 'allow-session', label: 'Allow for session', behavior: 'allow' },
      ],
    })
    expect(requests[0]?.kind === 'permission' ? requests[0].description : '').toContain(
      'command: ls -la',
    )
    expect(requests[0]?.kind === 'permission' ? requests[0].description : '').toContain('cwd: /tmp')
  })

  it('maps exec policy and network amendments from protocol decisions', async () => {
    let actionId = 'allow-session'
    let mode: 'allow-session' | 'execpolicy' | 'network' | 'reject' | 'cancel' | 'unavailable' =
      'allow-session'
    const requests: HarnessInteractionRequest[] = []
    const launch = makeLaunch(async (request) => {
      requests.push(request)
      if (request.kind !== 'permission') throw new Error('expected permission')
      if (mode === 'allow-session' || mode === 'execpolicy' || mode === 'network') {
        return { kind: 'permission', decision: 'allowed-once', actionId, updatedInput: null }
      }
      if (mode === 'reject')
        return { kind: 'permission', decision: 'rejected', actionId: null, reason: null }
      if (mode === 'unavailable') return { kind: 'permission', decision: 'unavailable' }
      return { kind: 'permission', decision: 'cancelled' }
    })
    const params = {
      kind: 'command',
      threadId: 't',
      turnId: 'u',
      itemId: 'i',
      startedAtMs: 0,
      command: 'curl https://example.com',
      cwd: '/tmp',
      reason: 'fetch data',
      networkApprovalContext: { host: 'example.com', protocol: 'https' },
      additionalPermissions: { network: { enabled: true }, fileSystem: null },
      availableDecisions: [
        'accept',
        'acceptForSession',
        { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['curl'] } },
        {
          applyNetworkPolicyAmendment: {
            network_policy_amendment: { host: 'example.com', action: 'allow' },
          },
        },
      ],
      proposedExecpolicyAmendment: ['curl'],
      proposedNetworkPolicyAmendments: [
        { host: 'blocked.example', action: 'deny' },
        { host: 'example.com', action: 'allow' },
      ],
    }
    expect(
      await handleCodexServerRequest(
        launch,
        'item/commandExecution/requestApproval',
        params,
        launch.signal,
      ),
    ).toEqual({ decision: 'acceptForSession' })
    const request = requests[0]
    if (request?.kind !== 'permission') throw new Error('missing permission request')
    expect(request.actions.map((action) => action.id)).toEqual([
      'allow',
      'allow-session',
      'allow-execpolicy-0',
      'allow-network-0',
    ])
    expect(request.actions.find((action) => action.id === 'allow-execpolicy-0')?.label).toContain(
      'curl',
    )
    expect(request.actions.find((action) => action.id === 'allow-network-0')?.label).toContain(
      'example.com',
    )
    expect(request.description).toContain('network: https://example.com')
    expect(request.description).toContain('additional permissions')

    actionId = 'allow-execpolicy-0'
    mode = 'execpolicy'
    expect(
      await handleCodexServerRequest(
        launch,
        'item/commandExecution/requestApproval',
        params,
        launch.signal,
      ),
    ).toEqual({ decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['curl'] } } })
    actionId = 'allow-network-0'
    mode = 'network'
    expect(
      await handleCodexServerRequest(
        launch,
        'item/commandExecution/requestApproval',
        params,
        launch.signal,
      ),
    ).toEqual({
      decision: {
        applyNetworkPolicyAmendment: {
          network_policy_amendment: { host: 'example.com', action: 'allow' },
        },
      },
    })
    mode = 'reject'
    expect(
      await handleCodexServerRequest(
        launch,
        'item/commandExecution/requestApproval',
        params,
        launch.signal,
      ),
    ).toEqual({ decision: 'cancel' })
    mode = 'cancel'
    expect(
      await handleCodexServerRequest(
        launch,
        'item/commandExecution/requestApproval',
        params,
        launch.signal,
      ),
    ).toEqual({ decision: 'cancel' })
    mode = 'unavailable'
    expect(
      await handleCodexServerRequest(
        launch,
        'item/commandExecution/requestApproval',
        params,
        launch.signal,
      ),
    ).toEqual({ decision: 'cancel' })
  })

  it('does not offer deny network amendments as allow actions', async () => {
    let request: HarnessInteractionRequest | undefined
    const launch = makeLaunch(async (interaction) => {
      request = interaction
      return { kind: 'permission', decision: 'allowed-once', actionId: 'allow', updatedInput: null }
    })
    await handleCodexServerRequest(
      launch,
      'item/commandExecution/requestApproval',
      {
        kind: 'command',
        threadId: 't',
        turnId: 'u',
        itemId: 'i',
        startedAtMs: 0,
        command: 'ls',
        cwd: '/tmp',
        availableDecisions: [
          'accept',
          {
            applyNetworkPolicyAmendment: {
              network_policy_amendment: { host: 'evil.example', action: 'deny' },
            },
          },
        ],
        proposedNetworkPolicyAmendments: [{ host: 'evil.example', action: 'deny' }],
      },
      launch.signal,
    )
    if (request?.kind !== 'permission') throw new Error('missing permission request')
    expect(request.actions.map((action) => action.id)).toEqual(['allow', 'deny'])
  })

  it('uses only decisions allowed by the Codex approval request', async () => {
    const requests: HarnessInteractionRequest[] = []
    let allow = true
    const launch = makeLaunch(async (request) => {
      requests.push(request)
      if (request.kind !== 'permission') throw new Error('expected permission')
      const selected = request.actions.find(
        (action) => action.behavior === (allow ? 'allow' : 'deny'),
      )
      if (selected === undefined) throw new Error('missing action')
      if (selected.behavior === 'deny')
        return { kind: 'permission', decision: 'rejected', actionId: selected.id, reason: null }
      return {
        kind: 'permission',
        decision: 'allowed-once',
        actionId: selected.id,
        updatedInput: null,
      }
    })
    const params = {
      kind: 'command',
      threadId: 't',
      turnId: 'u',
      itemId: 'i',
      startedAtMs: 0,
      command: 'ls',
      cwd: '/tmp',
      availableDecisions: ['accept', 'cancel'],
    }
    expect(
      await handleCodexServerRequest(
        launch,
        'item/commandExecution/requestApproval',
        params,
        launch.signal,
      ),
    ).toEqual({ decision: 'accept' })
    expect(
      requests[0]?.kind === 'permission' ? requests[0].actions.map((action) => action.id) : [],
    ).toEqual(['allow', 'deny'])
    expect(
      requests[0]?.kind === 'permission'
        ? requests[0].actions.find((action) => action.id === 'deny')?.label
        : '',
    ).toBe('Cancel')
    allow = false
    expect(
      await handleCodexServerRequest(
        launch,
        'item/commandExecution/requestApproval',
        params,
        launch.signal,
      ),
    ).toEqual({ decision: 'cancel' })

    // 只有拒绝决策时不发起 Hub 交互，直接按允许的决策返回。
    const noAllowRequests: HarnessInteractionRequest[] = []
    const noAllowLaunch = makeLaunch(async (request) => {
      noAllowRequests.push(request)
      throw new Error('should not request interaction')
    })
    expect(
      await handleCodexServerRequest(
        noAllowLaunch,
        'item/commandExecution/requestApproval',
        {
          kind: 'command',
          threadId: 't',
          turnId: 'u',
          itemId: 'i',
          startedAtMs: 0,
          command: 'ls',
          cwd: '/tmp',
          availableDecisions: ['decline', 'cancel'],
        },
        noAllowLaunch.signal,
      ),
    ).toEqual({ decision: 'decline' })
    expect(noAllowRequests).toHaveLength(0)

    await expect(
      handleCodexServerRequest(
        noAllowLaunch,
        'item/commandExecution/requestApproval',
        {
          kind: 'command',
          threadId: 't',
          turnId: 'u',
          itemId: 'i',
          startedAtMs: 0,
          command: 'ls',
          cwd: '/tmp',
          availableDecisions: [],
        },
        noAllowLaunch.signal,
      ),
    ).rejects.toThrow(/no available decisions/)
  })

  it('rejects malformed exec policy amendments', async () => {
    const launch = makeLaunch(async () => ({
      kind: 'permission',
      decision: 'allowed-once',
      actionId: 'allow',
      updatedInput: null,
    }))
    await expect(
      handleCodexServerRequest(
        launch,
        'item/commandExecution/requestApproval',
        {
          kind: 'command',
          threadId: 't',
          turnId: 'u',
          itemId: 'i',
          startedAtMs: 0,
          command: 'ls',
          cwd: '/tmp',
          availableDecisions: ['accept'],
          proposedExecpolicyAmendment: { prefix: ['ls'] },
        },
        launch.signal,
      ),
    ).rejects.toThrow(/proposedExecpolicyAmendment/)
  })

  it('maps file change approval', async () => {
    const request = makeLaunch(async (req) => {
      if (req.kind !== 'permission') throw new Error('expected permission')
      expect(req.title).toBe('Allow file changes')
      expect(req.actions.map((action) => action.id)).toEqual(['allow', 'allow-session', 'deny'])
      return {
        kind: 'permission',
        decision: 'allowed-once',
        actionId: 'allow-session',
        updatedInput: null,
      }
    })
    expect(
      await handleCodexServerRequest(
        request,
        'item/fileChange/requestApproval',
        {
          threadId: 't',
          turnId: 'u',
          itemId: 'i',
          startedAtMs: 0,
          reason: 'edit',
          grantRoot: '/tmp',
        },
        request.signal,
      ),
    ).toEqual({ decision: 'acceptForSession' })
  })

  it('maps permissions approval and fails closed on rejection', async () => {
    let allow = true
    const launch = makeLaunch(async (request) => {
      if (request.kind !== 'permission') throw new Error('expected permission')
      return allow
        ? {
            kind: 'permission',
            decision: 'allowed-once',
            actionId: 'allow-session',
            updatedInput: null,
          }
        : { kind: 'permission', decision: 'rejected', actionId: null, reason: 'no' }
    })
    const params = {
      threadId: 't',
      turnId: 'u',
      itemId: 'i',
      environmentId: null,
      startedAtMs: 0,
      cwd: '/tmp',
      reason: 'need network',
      permissions: { network: { enabled: true }, fileSystem: null },
    }
    expect(
      await handleCodexServerRequest(
        launch,
        'item/permissions/requestApproval',
        params,
        launch.signal,
      ),
    ).toEqual({ permissions: { network: { enabled: true } }, scope: 'session' })
    allow = false
    await expect(
      handleCodexServerRequest(launch, 'item/permissions/requestApproval', params, launch.signal),
    ).rejects.toThrow(/denied/)
  })

  it('maps user input questions and answers including legacy method name', async () => {
    const requests: HarnessInteractionRequest[] = []
    const launch = makeLaunch(async (request) => {
      requests.push(request)
      return {
        kind: 'questions',
        answers: [
          { id: 'q1', selected: ['A'], custom: 'extra' },
          { id: 'q2', selected: [], custom: 'typed' },
        ],
      }
    })
    const result = await handleCodexServerRequest(
      launch,
      'tool/requestUserInput',
      {
        threadId: 't',
        turnId: 'u',
        itemId: 'i',
        isBlocking: true,
        autoResolutionMs: null,
        questions: [
          {
            id: 'q1',
            header: 'H',
            question: 'Pick',
            isOther: true,
            isSecret: false,
            options: [
              { label: 'A', description: 'a' },
              { label: 'B', description: 'b' },
            ],
          },
          {
            id: 'q2',
            header: 'H2',
            question: 'Free',
            isOther: true,
            isSecret: false,
            options: null,
          },
        ],
      },
      launch.signal,
    )
    expect(result).toEqual({
      answers: { q1: { answers: ['A', 'extra'] }, q2: { answers: ['typed'] } },
    })
    expect(requests[0]).toEqual({
      kind: 'questions',
      questions: [
        {
          id: 'q1',
          question: 'Pick',
          header: 'H',
          options: [
            { label: 'A', description: 'a' },
            { label: 'B', description: 'b' },
          ],
        },
        { id: 'q2', question: 'Free', header: 'H2' },
      ],
    })
  })

  it('rejects secret questions and propagates interaction failures', async () => {
    const launch = makeLaunch(async (request) => {
      if (request.kind === 'permission') throw new Error('unused')
      throw new Error('question aborted')
    })
    await expect(
      handleCodexServerRequest(
        launch,
        'item/tool/requestUserInput',
        {
          threadId: 't',
          turnId: 'u',
          itemId: 'i',
          isBlocking: true,
          autoResolutionMs: null,
          questions: [
            {
              id: 'q1',
              header: 'H',
              question: 'API key',
              isOther: true,
              isSecret: true,
              options: null,
            },
          ],
        },
        launch.signal,
      ),
    ).rejects.toThrow(/secret user input/)
    await expect(
      handleCodexServerRequest(
        launch,
        'item/tool/requestUserInput',
        {
          threadId: 't',
          turnId: 'u',
          itemId: 'i',
          isBlocking: true,
          autoResolutionMs: null,
          questions: [
            {
              id: 'q1',
              header: 'H',
              question: 'Pick',
              isOther: true,
              isSecret: false,
              options: null,
            },
          ],
        },
        launch.signal,
      ),
    ).rejects.toThrow(/question aborted/)
  })

  it('maps MCP approval elicitations and generic forms', async () => {
    let permissionAction = 'allow'
    let formValues: Record<string, string | string[]> = {}
    const requestKinds: HarnessInteractionRequest['kind'][] = []
    const launch = makeLaunch(async (request) => {
      requestKinds.push(request.kind)
      if (request.kind === 'permission') {
        if (permissionAction === 'allow')
          return {
            kind: 'permission',
            decision: 'allowed-once',
            actionId: 'allow',
            updatedInput: null,
          }
        if (permissionAction === 'cancel') return { kind: 'permission', decision: 'cancelled' }
        return { kind: 'permission', decision: 'rejected', actionId: null, reason: null }
      }
      if (request.kind === 'form') return { kind: 'form', values: formValues }
      throw new Error('unexpected interaction')
    })
    const approvalParams = {
      threadId: 't',
      turnId: 'u',
      serverName: 'other',
      mode: 'form',
      message: 'Allow the other MCP server to run tool lookup?',
      requestedSchema: { type: 'object', properties: {}, required: [] },
      _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'lookup', tool_params: { q: 'x' } },
    }
    expect(
      await handleCodexServerRequest(
        launch,
        'mcpServer/elicitation/request',
        approvalParams,
        launch.signal,
      ),
    ).toEqual({ action: 'accept', content: {}, _meta: null })
    permissionAction = 'reject'
    expect(
      await handleCodexServerRequest(
        launch,
        'mcpServer/elicitation/request',
        approvalParams,
        launch.signal,
      ),
    ).toEqual({ action: 'decline', content: null, _meta: null })
    permissionAction = 'cancel'
    expect(
      await handleCodexServerRequest(
        launch,
        'mcpServer/elicitation/request',
        approvalParams,
        launch.signal,
      ),
    ).toEqual({ action: 'cancel', content: null, _meta: null })

    formValues = {
      name: 'Ada',
      count: '3',
      flag: 'true',
      role: 'Admin',
      tags: ['A'],
      mode: 'Fast mode',
      optionalText: '',
      optionalCount: '',
      optionalFlag: '',
      optionalTags: [],
    }
    const formResult = await handleCodexServerRequest(
      launch,
      'mcpServer/elicitation/request',
      {
        threadId: 't',
        turnId: 'u',
        serverName: 'other',
        mode: 'form',
        message: 'Fill the form',
        requestedSchema: {
          type: 'object',
          required: ['name'],
          properties: {
            name: { type: 'string', title: 'Name', description: 'Your name' },
            count: { type: 'number' },
            flag: { type: 'boolean' },
            role: {
              type: 'string',
              oneOf: [
                { const: 'admin', title: 'Admin' },
                { const: 'user', title: 'User' },
              ],
            },
            tags: {
              type: 'array',
              items: {
                anyOf: [
                  { const: 'a', title: 'A' },
                  { const: 'b', title: 'B' },
                ],
              },
            },
            mode: { type: 'string', enum: ['fast', 'slow'], enumNames: ['Fast mode', 'Slow mode'] },
            optionalText: { type: 'string' },
            optionalCount: { type: 'number' },
            optionalFlag: { type: 'boolean' },
            optionalTags: { type: 'array', items: { type: 'string', enum: ['x', 'y'] } },
          },
        },
        _meta: null,
      },
      launch.signal,
    )
    expect(formResult).toEqual({
      action: 'accept',
      content: { name: 'Ada', count: 3, flag: true, role: 'admin', tags: ['a'], mode: 'fast' },
      _meta: null,
    })
    expect(requestKinds).toEqual(['permission', 'permission', 'permission', 'form'])

    formValues = { optionalCount: 'abc' }
    await expect(
      handleCodexServerRequest(
        launch,
        'mcpServer/elicitation/request',
        {
          threadId: 't',
          turnId: 'u',
          serverName: 'other',
          mode: 'form',
          message: 'Fill the form',
          requestedSchema: { type: 'object', properties: { optionalCount: { type: 'number' } } },
          _meta: null,
        },
        launch.signal,
      ),
    ).rejects.toThrow(/finite number/)

    await expect(
      handleCodexServerRequest(
        launch,
        'mcpServer/elicitation/request',
        {
          threadId: 't',
          turnId: 'u',
          serverName: 'other',
          mode: 'form',
          message: 'Fill the form',
          requestedSchema: { type: 'object', properties: { broken: { type: 'object' } } },
          _meta: null,
        },
        launch.signal,
      ),
    ).rejects.toThrow()

    expect(
      await handleCodexServerRequest(
        launch,
        'mcpServer/elicitation/request',
        {
          threadId: 't',
          turnId: 'u',
          serverName: 'other',
          mode: 'url',
          message: 'Open URL',
          url: 'https://example.com',
          elicitationId: 'e',
          _meta: null,
        },
        launch.signal,
      ),
    ).toEqual({ action: 'decline', content: null, _meta: null })
  })

  it('confirms empty MCP forms through permission interaction', async () => {
    const requestKinds: HarnessInteractionRequest['kind'][] = []
    let actionId = 'allow'
    const launch = makeLaunch(async (request) => {
      requestKinds.push(request.kind)
      if (request.kind !== 'permission') throw new Error('unexpected interaction')
      if (actionId === 'cancel') return { kind: 'permission', decision: 'cancelled' }
      if (actionId === 'deny')
        return { kind: 'permission', decision: 'rejected', actionId: null, reason: null }
      return { kind: 'permission', decision: 'allowed-once', actionId: 'allow', updatedInput: null }
    })
    const params = {
      threadId: 't',
      turnId: 'u',
      serverName: 'other',
      mode: 'form',
      message: 'Confirm empty request',
      requestedSchema: { type: 'object', properties: {} },
      _meta: null,
    }
    expect(
      await handleCodexServerRequest(
        launch,
        'mcpServer/elicitation/request',
        params,
        launch.signal,
      ),
    ).toEqual({ action: 'accept', content: {}, _meta: null })
    actionId = 'deny'
    expect(
      await handleCodexServerRequest(
        launch,
        'mcpServer/elicitation/request',
        params,
        launch.signal,
      ),
    ).toEqual({ action: 'decline', content: null, _meta: null })
    actionId = 'cancel'
    expect(
      await handleCodexServerRequest(
        launch,
        'mcpServer/elicitation/request',
        params,
        launch.signal,
      ),
    ).toEqual({ action: 'cancel', content: null, _meta: null })
    expect(requestKinds).toEqual(['permission', 'permission', 'permission'])
  })

  it('rejects malformed server request params at the zod boundary', async () => {
    const launch = makeLaunch(async () => ({
      kind: 'permission',
      decision: 'rejected',
      actionId: null,
      reason: null,
    }))
    await expect(
      handleCodexServerRequest(
        launch,
        'item/commandExecution/requestApproval',
        {
          kind: 'command',
          threadId: 't',
          turnId: 'u',
          itemId: 'i',
          startedAtMs: 0,
          command: 123,
          cwd: '/tmp',
        },
        launch.signal,
      ),
    ).rejects.toThrow()
    await expect(
      handleCodexServerRequest(
        launch,
        'item/permissions/requestApproval',
        {
          threadId: 't',
          turnId: 'u',
          itemId: 'i',
          environmentId: null,
          startedAtMs: 0,
          cwd: '/tmp',
          reason: null,
          permissions: 'all',
        },
        launch.signal,
      ),
    ).rejects.toThrow()
    await expect(
      handleCodexServerRequest(
        launch,
        'mcpServer/elicitation/request',
        {
          threadId: 't',
          turnId: 'u',
          serverName: 'other',
          mode: 'unknown',
          message: 'x',
        },
        launch.signal,
      ),
    ).rejects.toThrow()
  })

  it('rejects malformed permissions and MCP form constraints at the boundary', async () => {
    const launch = makeLaunch(async () => ({
      kind: 'permission',
      decision: 'rejected',
      actionId: null,
      reason: null,
    }))
    const baseParams = {
      threadId: 't',
      turnId: 'u',
      itemId: 'i',
      environmentId: null,
      startedAtMs: 0,
      cwd: '/tmp',
      reason: null,
    }
    await expect(
      handleCodexServerRequest(
        launch,
        'item/permissions/requestApproval',
        {
          ...baseParams,
          permissions: { network: { enabled: 'yes' }, fileSystem: null },
        },
        launch.signal,
      ),
    ).rejects.toThrow()
    await expect(
      handleCodexServerRequest(
        launch,
        'item/permissions/requestApproval',
        {
          ...baseParams,
          permissions: { network: null, fileSystem: 42 },
        },
        launch.signal,
      ),
    ).rejects.toThrow()
    await expect(
      handleCodexServerRequest(
        launch,
        'item/commandExecution/requestApproval',
        {
          kind: 'unknown',
          threadId: 't',
          turnId: 'u',
          itemId: 'i',
          startedAtMs: 0,
          command: 'ls',
          cwd: '/tmp',
          networkApprovalContext: { host: 'example.com', protocol: 'ftp' },
          availableDecisions: [],
        },
        launch.signal,
      ),
    ).rejects.toThrow()
    await expect(
      handleCodexServerRequest(
        launch,
        'item/tool/requestUserInput',
        {
          threadId: 't',
          turnId: 'u',
          itemId: 'i',
          isBlocking: true,
          autoResolutionMs: null,
          questions: [],
        },
        launch.signal,
      ),
    ).rejects.toThrow()
    await expect(
      handleCodexServerRequest(
        launch,
        'item/tool/requestUserInput',
        {
          threadId: 't',
          turnId: 'u',
          itemId: 'i',
          isBlocking: true,
          autoResolutionMs: null,
          questions: [
            { id: 'q1', header: '', question: 'A', isOther: false, isSecret: false, options: null },
            { id: 'q1', header: '', question: 'B', isOther: false, isSecret: false, options: null },
          ],
        },
        launch.signal,
      ),
    ).rejects.toThrow(/unique/)
    await expect(
      handleCodexServerRequest(
        launch,
        'mcpServer/elicitation/request',
        {
          threadId: 't',
          turnId: 'u',
          serverName: 'other',
          mode: 'form',
          message: 'Fill',
          requestedSchema: {
            type: 'object',
            properties: { bad: { type: 'string', enum: [] } },
          },
          _meta: null,
        },
        launch.signal,
      ),
    ).rejects.toThrow()
    await expect(
      handleCodexServerRequest(
        launch,
        'mcpServer/elicitation/request',
        {
          threadId: 't',
          turnId: 'u',
          serverName: 'other',
          mode: 'form',
          message: 'Fill',
          requestedSchema: {
            type: 'object',
            properties: { '': { type: 'string' } },
          },
          _meta: null,
        },
        launch.signal,
      ),
    ).rejects.toThrow()
  })

  it('validates MCP form constraints and maps options by label', async () => {
    let formValues: Record<string, string | string[]> = {}
    const launch = makeLaunch(async (request) => {
      if (request.kind !== 'form') throw new Error('expected form')
      return { kind: 'form', values: formValues }
    })
    const params = {
      threadId: 't',
      turnId: 'u',
      serverName: 'other',
      mode: 'form',
      message: 'Fill',
      requestedSchema: {
        type: 'object',
        required: ['name'],
        properties: {
          name: { type: 'string', minLength: 3, maxLength: 5 },
          count: { type: 'number', minimum: 1, maximum: 10 },
          tags: {
            type: 'array',
            minItems: 1,
            maxItems: 2,
            items: { type: 'string', enum: ['a', 'b'] },
          },
          choice: {
            type: 'string',
            oneOf: [
              { title: 'A', const: 'B' },
              { title: 'B', const: 'C' },
            ],
          },
        },
      },
      _meta: null,
    }
    formValues = { name: 'Ada', count: '3', tags: ['a'], choice: 'B' }
    expect(
      await handleCodexServerRequest(
        launch,
        'mcpServer/elicitation/request',
        params,
        launch.signal,
      ),
    ).toEqual({
      action: 'accept',
      content: { name: 'Ada', count: 3, tags: ['a'], choice: 'C' },
      _meta: null,
    })
    formValues = { name: 'B', count: '3', tags: ['a'], choice: 'B' }
    await expect(
      handleCodexServerRequest(launch, 'mcpServer/elicitation/request', params, launch.signal),
    ).rejects.toThrow(/at least 3 characters/)
    formValues = { name: 'Ada', count: '0', tags: ['a'], choice: 'B' }
    await expect(
      handleCodexServerRequest(launch, 'mcpServer/elicitation/request', params, launch.signal),
    ).rejects.toThrow(/at least 1/)
    formValues = { name: 'Ada', count: '3', tags: [], choice: 'B' }
    await expect(
      handleCodexServerRequest(launch, 'mcpServer/elicitation/request', params, launch.signal),
    ).rejects.toThrow(/at least 1 items/)
  })

  it('answers current time, maps legacy approvals and rejects unknown requests', async () => {
    const launch = makeLaunch(async (request) => {
      if (request.kind !== 'permission') throw new Error('expected permission')
      return {
        kind: 'permission',
        decision: 'allowed-once',
        actionId: 'allow-session',
        updatedInput: null,
      }
    })
    const current = await handleRequest(
      launch,
      'currentTime/read',
      { threadId: 't' },
      launch.signal,
      () => 1_700_000_000_500,
    )
    expect(current).toEqual({ currentTimeAt: 1_700_000_000 })
    expect(
      await handleCodexServerRequest(
        launch,
        'execCommandApproval',
        {
          conversationId: 't',
          callId: 'c',
          approvalId: null,
          command: ['ls', '-la'],
          cwd: '/tmp',
          reason: null,
          parsedCmd: [],
        },
        launch.signal,
      ),
    ).toEqual({ decision: 'approved_for_session' })
    expect(
      await handleCodexServerRequest(
        launch,
        'applyPatchApproval',
        {
          conversationId: 't',
          callId: 'c',
          fileChanges: {},
          reason: 'patch',
          grantRoot: null,
        },
        launch.signal,
      ),
    ).toEqual({ decision: 'approved_for_session' })
    await expect(
      handleCodexServerRequest(launch, 'unknown/request', {}, launch.signal),
    ).rejects.toThrow(/unsupported Codex server request/)
  })
})
