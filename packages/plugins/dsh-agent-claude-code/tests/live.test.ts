import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import SessionStore from '@deepseek-ai/dsh-session-store'
import LocalAttachmentStore from '@deepseek-ai/dsh-attachment-local'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionQueryEngine from '@deepseek-ai/dsh-session-query'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { afterEach, describe, expect, it } from 'vitest'
import * as AgentHubPlugin from '@plusls/dsh-agent-hub'
import * as ClaudeCodePlugin from '../src/index.ts'

/** 需要本机已登录 Claude Code；设置 CLAUDE_CODE_LIVE_TEST=1 才运行。 */
const live = process.env['CLAUDE_CODE_LIVE_TEST'] === '1'
const roots: string[] = []

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

describe.skipIf(!live)('live Claude Code plugin', () => {
  it('runs a DSH turn through the local Claude Code CLI', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-claude-live-'))
    roots.push(root)
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(LocalAttachmentStore, { dshHome: join(root, 'home') })
    await ctx.plugin(CommandRuntime)
    await ctx.plugin(UserQuestionService)
    await ctx.plugin(ApprovalService)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SessionQueryEngine, [])
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolRegistry)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(JsonlSessionPersistence, { root })
    await ctx.plugin(AgentLoop)
    const environmentDirectories = new Map<string, string>()
    const makeWorkspace = (id: string, path: string) => {
      const defaultEnvironmentId = 'environment-' + id
      environmentDirectories.set(defaultEnvironmentId, path)
      const workspace = {
        id,
        defaultEnvironmentId,
        path,
        title: id === 'workspace-live' ? 'live' : path,
        sessionIds: [] as string[],
        attachSession: async (sessionId: string) => {
          if (!workspace.sessionIds.includes(sessionId)) workspace.sessionIds.push(sessionId)
        },
        detachSession: async (sessionId: string) => {
          const index = workspace.sessionIds.indexOf(sessionId)
          if (index !== -1) workspace.sessionIds.splice(index, 1)
        },
      }
      return workspace
    }
    const workspaces = [makeWorkspace('workspace-live', root)]
    ctx.provide('workspaceRegistry', {
      archivedSessionIds: [] as string[],
      archiveSession: async () => {},
      unarchiveSession: async () => {},
      list: () => workspaces,
      resolveByPath: async (path: string) =>
        workspaces.find((workspace) => workspace.path === path),
      resolveBySession: (sessionId: string) =>
        workspaces.find((workspace) => workspace.sessionIds.includes(sessionId)),
      environments: {
        mainDirectory: (id: string) => {
          const directory = environmentDirectories.get(id)
          if (directory === undefined) throw new Error('unknown environment ' + id)
          return directory
        },
      },
      create: async (path: string) => {
        const workspace = makeWorkspace('workspace-live-' + String(workspaces.length), path)
        workspaces.push(workspace)
        return workspace
      },
    })
    await ctx.plugin(AgentHubPlugin, { path: join(root, 'agent-hub.sqlite') })
    await ctx.plugin(ClaudeCodePlugin, {
      instances: {
        'claude-code': {
          displayName: 'Claude Code',
          executable: null,
          configDir: null,
          env: {},
          defaultModel: 'sonnet',
          defaultMode: 'default',
          defaultReasoningEfforts: { sonnet: 'high' },
        },
      },
    })
    ctx.tools.register(
      defineTool({
        name: 'smoke_echo',
        description:
          'Echo the given text. Use this tool when the user asks to test DSH tool bridging.',
        parameters: { text: { type: 'string', required: true, description: 'Text to echo back.' } },
        output: {
          schema: { type: 'string' },
          render: (_args: unknown, value: string) => [{ type: 'text', text: value }],
        },
        async execute(args) {
          return args.text
        },
      }),
    )
    const events: SessionEvent[] = []
    ctx.on('session/event', (_session, event) => {
      events.push(event)
    })
    // 没有浏览器 UI 时自动批准权限询问，让真实 CLI 工具调用能继续。
    ctx.on('user-questions/request', (request) => {
      const answers = request.questions.map((question) => {
        const option = question.options?.[0]
        if (option === undefined)
          throw new Error('unexpected question in live test: ' + question.id)
        return { id: question.id, selected: [option.label] }
      })
      return Promise.resolve({ answers })
    })
    try {
      const catalog = await ctx.agentHub.describeCatalog({
        adapterId: 'claude-code',
        owner: { kind: 'workspace', workspaceId: 'workspace-live' },
        config: { mode: null },
      })
      expect(catalog.catalog.models.length).toBeGreaterThan(0)
      expect(catalog.catalog.models.some((model) => model.id === catalog.config.model)).toBe(true)
      expect(catalog.commands).toEqual([])
      await ctx.agentHub.startAgent({
        runtime: { kind: 'adapter', adapterId: 'claude-code' },
        owner: { kind: 'workspace', workspaceId: 'workspace-live' },
        message:
          'Call the smoke_echo tool with text OK, then reply with the single word DONE and no other text.',
      })
      const deadline = Date.now() + 90_000
      while (!events.some((event) => event.type === 'turn/end')) {
        if (Date.now() > deadline) throw new Error('live turn timed out')
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      const end = events.findLast((event) => event.type === 'turn/end')
      expect(end?.type).toBe('turn/end')
      if (end?.type !== 'turn/end') throw new Error('missing turn/end')
      expect(end.data.reason).toEqual({ kind: 'completed' })
      const assistant = events.findLast((event) => event.type === 'assistant/message')
      if (assistant?.type !== 'assistant/message') throw new Error('missing assistant message')
      const text = assistant.data.message.content
        .flatMap((block) => (block.type === 'text' ? [block.text] : []))
        .join(' ')
      expect(text).toMatch(/DONE/)
      expect(events.some((event) => event.type === 'tool/call')).toBe(true)
      expect(events.some((event) => event.type === 'tool/result')).toBe(true)
    } finally {
      await ctx.fiber.dispose()
    }
  }, 120_000)
})
