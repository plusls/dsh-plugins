/** Hub 面向模型的管理工具。 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { HarnessLaunchConfig, HarnessProviderOptions } from '../shared/contract.ts'
import { nonEmptyStringSchema, parseSchema } from '../shared/schema/common.ts'
import { launchConfigSchema, persistenceSchema, providerOptionsSchema } from '../shared/schema/adapter.ts'
import { hubTargetLocationSchema, type HubTargetLocation } from '../shared/schema/hub.ts'
import { sessionRuntimeTargetSchema } from '../shared/schema/session-runtime.ts'
import type { AgentHubService } from './service.ts'
import {
  projectAdapterCatalog,
  projectAdapterList,
  projectAgentList,
  projectCheckoutList,
  prepareAgentListPage,
  prepareCheckoutListPage,
} from './tool-views.ts'

function parseProviderOptions(json: string | undefined, name: string): HarnessProviderOptions | undefined {
  if (json === undefined) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch (error: unknown) {
    throw new TypeError(name + ' must be JSON', { cause: error })
  }
  return parseSchema(providerOptionsSchema, parsed, name)
}

function targetLocation(checkoutId: string | undefined, cwd: string | undefined): HubTargetLocation | undefined {
  if (checkoutId !== undefined && cwd !== undefined) {
    throw new TypeError('checkoutId and cwd cannot be used together')
  }
  if (checkoutId !== undefined) {
    return parseSchema(hubTargetLocationSchema, { kind: 'checkout', checkoutId }, 'target')
  }
  if (cwd !== undefined) {
    return parseSchema(hubTargetLocationSchema, { kind: 'directory', cwd }, 'target')
  }
  return undefined
}

function launchConfig(mode: string | undefined, optionsJson: string | undefined): HarnessLaunchConfig | undefined {
  const providerOptions = parseProviderOptions(optionsJson, 'providerOptions')
  if (mode === undefined && providerOptions === undefined) return undefined
  return parseSchema(launchConfigSchema, {
    ...mode === undefined ? {} : { mode },
    ...providerOptions === undefined ? {} : { providerOptions },
  }, 'launch config')
}

function stringOutput() {
  return {
    schema: { type: 'string' } as const,
    render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }],
  }
}

function configHintError(error: unknown, args: {
  readonly model?: string
  readonly reasoningEffort?: string
  readonly mode?: string
  readonly providerOptions?: string
}): unknown {
  if (args.model === undefined && args.reasoningEffort === undefined
    && args.mode === undefined && args.providerOptions === undefined) return error
  if (!(error instanceof Error)) return error
  if (error.message.includes('available:')) return error
  if (!/model|mode|reasoning|provider|option|choice|effort|config/i.test(error.message)) return error
  return new Error(error.message
    + '. Call hub_inspect_adapter to list valid launch options for this adapter and checkout directory.', { cause: error })
}

export function registerHubTools(ctx: Context, hub: AgentHubService): void {
  ctx.tools.register(defineTool({
    name: 'hub_list_adapters',
    description: 'List registered Agent Hub adapters and whether each is currently available.',
    parameters: {},
    output: stringOutput(),
    async execute() {
      return JSON.stringify(projectAdapterList(await hub.refreshAdapterViews()))
    },
  }))
  ctx.tools.register(defineTool({
    name: 'hub_inspect_adapter',
    description: 'Read the default launch configuration and selectable models, modes, and provider options for one adapter in a working directory. Call only when non-default launch or configuration values are needed; no Session or Checkout is created.',
    parameters: {
      adapterId: { type: 'string', required: true, description: 'Registered harness adapter id.' },
      checkoutId: { type: 'string', description: 'Existing checkout id; defaults to the calling Hub Session checkout.' },
      cwd: { type: 'string', description: 'Existing working directory to inspect instead of a checkout.' },
    },
    output: stringOutput(),
    async execute(args, exec) {
      const target = targetLocation(args.checkoutId, args.cwd)
      const info = await hub.describeCatalog({
        adapterId: args.adapterId,
        ...target === undefined ? {} : { target },
        config: {},
        ...exec.agent === undefined ? {} : { callerSessionId: String(exec.agent.id) },
        signal: exec.signal,
      })
      return JSON.stringify(projectAdapterCatalog(info))
    },
  }))
  ctx.tools.register(defineTool({
    name: 'hub_start_agent',
    description: 'Start a new peer agent with an initial message. It can run in the caller checkout, an existing checkout, or a new checkout for an existing directory. Choose runtime kind dsh for a native DSH session, or kind adapter with adapterId for a registered harness adapter. fork=true is adapter-only and asks the same adapter to fork its native context from the calling Hub Session.',
    parameters: {
      runtime: {
        required: true,
        description: 'Session runtime: { kind: "dsh" } for native DSH, or { kind: "adapter", adapterId } for a registered harness adapter.',
        oneOf: [
          {
            type: 'object',
            additionalProperties: false,
            properties: {
              kind: { type: 'string', const: 'dsh', required: true, description: 'Native DSH runtime.' },
            },
          },
          {
            type: 'object',
            additionalProperties: false,
            properties: {
              kind: { type: 'string', const: 'adapter', required: true, description: 'External harness adapter runtime.' },
              adapterId: { type: 'string', required: true, description: 'Registered harness adapter id.' },
            },
          },
        ],
      },
      message: { type: 'string', required: true, description: 'Initial user message that starts the new agent.' },
      title: { type: 'string', description: 'Optional session title shown immediately in listings.' },
      fork: { type: 'boolean', description: 'Fork native context from a completed turn of the calling Hub Session; adapter runtime only.' },
      checkoutId: { type: 'string', description: 'Existing checkout id; defaults to the calling Hub Session checkout.' },
      cwd: { type: 'string', description: 'Create a new checkout at this working directory instead of using an existing checkout.' },
      model: { type: 'string', description: 'Adapter model id, or for dsh runtime a <provider>/<model> route or model id within the default provider.' },
      reasoningEffort: { type: 'string', description: 'Model reasoning effort id.' },
      agentPreset: { type: 'string', description: 'DSH agent preset id; defaults to the configured default.' },
      mode: { type: 'string', description: 'Initial adapter mode id, or DSH permission preset name for dsh runtime.' },
      providerOptions: { type: 'string', description: 'JSON object of initial adapter provider option values; rejected for dsh runtime.' },
    },
    output: stringOutput(),
    async execute(args, exec) {
      const runtime = parseSchema(sessionRuntimeTargetSchema, args.runtime, 'runtime')
      const target = targetLocation(args.checkoutId, args.cwd)
      const common = {
        message: args.message,
        ...args.title === undefined ? {} : { title: args.title },
        ...target === undefined ? {} : { target },
        ...args.model === undefined ? {} : { model: args.model },
        ...args.reasoningEffort === undefined ? {} : { reasoningEffort: args.reasoningEffort },
        ...args.agentPreset === undefined ? {} : { agentPreset: args.agentPreset },
        ...exec.agent === undefined ? {} : { createdBy: String(exec.agent.id), callerSessionId: String(exec.agent.id) },
        signal: exec.signal,
      }
      if (runtime.kind === 'dsh') {
        if (args.providerOptions !== undefined) {
          throw new TypeError('providerOptions is only supported for adapter sessions')
        }
        if (args.fork === true) throw new TypeError('fork is not supported for dsh runtime')
        return JSON.stringify(await hub.startAgent({
          runtime: { kind: 'dsh' },
          ...common,
          ...args.mode === undefined ? {} : { mode: parseSchema(nonEmptyStringSchema, args.mode, 'mode') },
        }))
      }
      const config = launchConfig(args.mode, args.providerOptions)
      try {
        return JSON.stringify(await hub.startAgent({
          runtime,
          ...common,
          ...args.fork === undefined ? {} : { fork: args.fork },
          ...config === undefined ? {} : { config },
        }))
      } catch (error: unknown) {
        throw configHintError(error, args)
      }
    },
  }))
  ctx.tools.register(defineTool({
    name: 'hub_list_agents',
    description: 'List managed Agent Hub sessions, including Hub adapter sessions and native DSH sessions bound to a checkout. Native sessions have adapterId null. Archived entries are hidden unless includeArchived is true. Use filters and cursor paging as the result set grows.',
    parameters: {
      statuses: {
        type: 'array',
        items: { type: 'string', enum: ['running', 'idle', 'cold'] },
        description: 'Optional status filter: running, idle, or cold.',
      },
      adapterId: { type: 'string', description: 'Only return agents using this harness adapter; native DSH sessions are excluded when set.' },
      checkoutId: { type: 'string', description: 'Only return agents bound to this checkout.' },
      includeArchived: { type: 'boolean', description: 'Include archived agents when true; defaults to false.' },
      limit: { type: 'number', description: 'Maximum entries to return; defaults to 50, max 200.' },
      cursor: { type: 'string', description: 'Opaque cursor returned as nextCursor by a previous call.' },
    },
    output: stringOutput(),
    async execute(args) {
      const page = prepareAgentListPage({
        ...args.limit === undefined ? {} : { limit: args.limit },
        ...args.cursor === undefined ? {} : { cursor: args.cursor },
      })
      const snapshots = await hub.listAgentSnapshots({
        ...args.statuses === undefined ? {} : { statuses: args.statuses },
        ...args.adapterId === undefined ? {} : { adapterId: args.adapterId },
        ...args.checkoutId === undefined ? {} : { checkoutId: args.checkoutId },
        ...args.includeArchived === undefined ? {} : { includeArchived: args.includeArchived },
      })
      return JSON.stringify(projectAgentList(snapshots, page))
    },
  }))
  ctx.tools.register(defineTool({
    name: 'hub_session_state',
    description: 'Read one managed session identity, status, working directory, timestamps, and current configuration. Native DSH sessions bound to a checkout report adapterId null and their model and permission preset.',
    parameters: {
      sessionId: { type: 'string', required: true, description: 'Agent Hub session id.' },
    },
    output: stringOutput(),
    async execute(args) {
      return JSON.stringify(await hub.getSessionDetails(args.sessionId))
    },
  }))
  ctx.tools.register(defineTool({
    name: 'hub_session_activity',
    description: 'Read recent meaningful activity for one managed session: user or agent messages, assistant text replies, tool call summaries, and turn-end events. Supports both Hub adapter sessions and bound native DSH sessions.',
    parameters: {
      sessionId: { type: 'string', required: true, description: 'Agent Hub session id.' },
      limit: { type: 'number', description: 'Maximum entries to return; defaults to 20, max 100.' },
      beforeSeq: { type: 'number', description: 'Return entries with seq strictly less than this value, for paging older activity.' },
    },
    output: stringOutput(),
    async execute(args) {
      return JSON.stringify(await hub.getSessionActivity(args.sessionId, {
        ...args.limit === undefined ? {} : { limit: args.limit },
        ...args.beforeSeq === undefined ? {} : { beforeSeq: args.beforeSeq },
      }))
    },
  }))
  ctx.tools.register(defineTool({
    name: 'hub_configure_agent',
    description: 'Change the title or runtime configuration of a managed session. For Hub adapter sessions: model, reasoning effort, mode, and provider options. For bound native DSH sessions: title, model, reasoning effort, and permission preset via mode; providerOptions is rejected. Runtime changes resume a cold session when needed.',
    parameters: {
      sessionId: { type: 'string', required: true, description: 'Agent Hub session id.' },
      title: { type: 'string', description: 'New non-empty session title.' },
      model: { type: 'string', description: 'New model id; for bound native DSH sessions use <provider>/<model> to switch provider, or a model id within the current provider.' },
      reasoningEffort: { type: 'string', description: 'New reasoning effort id for the selected or current model.' },
      mode: { type: 'string', description: 'New harness mode id for adapter sessions, or DSH permission preset name for native sessions.' },
      providerOptions: { type: 'string', description: 'JSON object replacing all provider options; rejected for native DSH sessions.' },
    },
    output: stringOutput(),
    async execute(args) {
      const providerOptions = parseProviderOptions(args.providerOptions, 'providerOptions')
      return JSON.stringify(await hub.configureSession({
        sessionId: args.sessionId,
        ...args.title === undefined ? {} : { title: args.title },
        ...args.model === undefined ? {} : { model: args.model },
        ...args.reasoningEffort === undefined ? {} : { reasoningEffort: args.reasoningEffort },
        ...args.mode === undefined ? {} : { mode: args.mode },
        ...providerOptions === undefined ? {} : { providerOptions },
      }))
    },
  }))
  ctx.tools.register(defineTool({
    name: 'hub_revert_agent',
    description: 'Revert a Hub adapter session conversation at a user or assistant message by forking a new DSH Session; the original log stays immutable. Native DSH sessions are rejected.',
    parameters: {
      sessionId: { type: 'string', required: true, description: 'Source Agent Hub session id.' },
      messageId: { type: 'string', required: true, description: 'User or assistant message id to revert at.' },
    },
    output: stringOutput(),
    async execute(args, exec) {
      return JSON.stringify(await hub.revertAgent(args.sessionId, {
        messageId: args.messageId,
        ...exec.agent === undefined ? {} : { createdBy: String(exec.agent.id) },
        signal: exec.signal,
      }))
    },
  }))
  ctx.tools.register(defineTool({
    name: 'hub_list_checkouts',
    description: 'List Agent Hub checkouts, optionally filtered by working directory or workspace. Archived checkouts are hidden unless includeArchived is true.',
    parameters: {
      cwd: { type: 'string', description: 'Match checkouts whose path equals this directory or contains it.' },
      workspaceId: { type: 'string', description: 'Only return checkouts in this workspace.' },
      includeArchived: { type: 'boolean', description: 'Include archived checkouts when true; defaults to false.' },
      limit: { type: 'number', description: 'Maximum entries to return; defaults to 50, max 200.' },
      cursor: { type: 'string', description: 'Opaque cursor returned as nextCursor by a previous call.' },
    },
    output: stringOutput(),
    async execute(args) {
      const page = prepareCheckoutListPage({
        ...args.limit === undefined ? {} : { limit: args.limit },
        ...args.cursor === undefined ? {} : { cursor: args.cursor },
      })
      const records = await hub.queryCheckouts({
        ...args.cwd === undefined ? {} : { cwd: args.cwd },
        ...args.workspaceId === undefined ? {} : { workspaceId: args.workspaceId },
        ...args.includeArchived === undefined ? {} : { includeArchived: args.includeArchived },
      })
      return JSON.stringify(projectCheckoutList(records, page))
    },
  }))
  ctx.tools.register(defineTool({
    name: 'hub_list_native_sessions',
    description: 'List native sessions of a harness adapter that can be imported into DSH.',
    parameters: {
      adapterId: { type: 'string', required: true, description: 'Registered harness adapter id.' },
      query: { type: 'string', description: 'Optional adapter-side search query.' },
      cwd: { type: 'string', description: 'Optional working directory filter.' },
      limit: { type: 'number', description: 'Maximum number of summaries.' },
    },
    output: stringOutput(),
    async execute(args) {
      return JSON.stringify(await hub.listRemoteSessions(args.adapterId, {
        ...args.query === undefined ? {} : { query: args.query },
        ...args.cwd === undefined ? {} : { cwd: args.cwd },
        ...args.limit === undefined ? {} : { limit: args.limit },
      }))
    },
  }))
  ctx.tools.register(defineTool({
    name: 'hub_import_session',
    description: 'Import one native harness session into a new DSH Session using its persisted handle.',
    parameters: {
      adapterId: { type: 'string', required: true, description: 'Registered harness adapter id.' },
      persistence: { type: 'string', required: true, description: 'Harness persistence handle as JSON, from list output.' },
      checkoutId: { type: 'string', description: 'Existing checkout id.' },
      cwd: { type: 'string', description: 'Create a new checkout at this working directory.' },
      title: { type: 'string', description: 'Optional Session title.' },
      model: { type: 'string', description: 'Harness-native model id.' },
      reasoningEffort: { type: 'string', description: 'Harness reasoning effort id.' },
      agentPreset: { type: 'string', description: 'DSH agent preset id.' },
      mode: { type: 'string', description: 'Initial harness mode id.' },
      providerOptions: { type: 'string', description: 'JSON object of initial provider option values.' },
    },
    output: stringOutput(),
    async execute(args, exec) {
      let persistenceValue: unknown
      try {
        persistenceValue = JSON.parse(args.persistence)
      } catch (error: unknown) {
        throw new TypeError('persistence must be JSON', { cause: error })
      }
      const persistence = parseSchema(persistenceSchema, persistenceValue, 'persistence')
      const config = launchConfig(args.mode, args.providerOptions)
      const target = targetLocation(args.checkoutId, args.cwd)
      return JSON.stringify(await hub.importSession({
        adapterId: args.adapterId,
        persistence,
        ...target === undefined ? {} : { target },
        ...args.title === undefined ? {} : { title: args.title },
        ...args.model === undefined ? {} : { model: args.model },
        ...args.reasoningEffort === undefined ? {} : { reasoningEffort: args.reasoningEffort },
        ...args.agentPreset === undefined ? {} : { agentPreset: args.agentPreset },
        ...config === undefined ? {} : { config },
        ...exec.agent === undefined ? {} : { createdBy: String(exec.agent.id) },
        ...exec.agent === undefined ? {} : { callerSessionId: String(exec.agent.id) },
        signal: exec.signal,
      }))
    },
  }))
  ctx.tools.register(defineTool({
    name: 'hub_send_message',
    description: 'Send a follow-up message to a managed session, including Hub adapter sessions and native DSH sessions bound to a checkout. Cold sessions are resumed first. activeTurnBehavior controls queue, steer, or interrupt handling while the target is running.',
    parameters: {
      sessionId: { type: 'string', required: true, description: 'Target Agent Hub session id.' },
      text: { type: 'string', required: true, description: 'Message text.' },
      activeTurnBehavior: {
        type: 'string',
        enum: ['queue', 'steer', 'interrupt'],
        description: 'Default queue waits for the current turn; steer joins the next step; interrupt aborts the current turn and starts the next.',
      },
    },
    output: stringOutput(),
    async execute(args, exec) {
      const caller = exec.agent
      if (caller === undefined) throw new Error('hub_send_message requires a calling agent session')
      return JSON.stringify(await hub.sendAgentMessage({
        sessionId: args.sessionId,
        text: args.text,
        senderSessionId: String(caller.id),
        ...args.activeTurnBehavior === undefined ? {} : { activeTurnBehavior: args.activeTurnBehavior },
        signal: exec.signal,
      }))
    },
  }))
  ctx.tools.register(defineTool({
    name: 'hub_cancel_agent',
    description: 'Cancel the active turn of a live managed session (Hub adapter or bound native DSH session); the session stays alive.',
    parameters: {
      sessionId: { type: 'string', required: true, description: 'Target agent session id.' },
    },
    output: stringOutput(),
    async execute(args) {
      hub.cancelAgent(args.sessionId)
      return JSON.stringify({ ok: true })
    },
  }))
  ctx.tools.register(defineTool({
    name: 'hub_link_agents',
    description: 'Add a removable dependency edge from one agent session to another. It does not start, stop, or reparent either agent.',
    parameters: {
      parentSessionId: { type: 'string', required: true, description: 'Parent/owner side session id.' },
      childSessionId: { type: 'string', required: true, description: 'Child/dependent session id.' },
    },
    output: stringOutput(),
    async execute(args) {
      return JSON.stringify(await hub.linkAgents(args.parentSessionId, args.childSessionId))
    },
  }))
  ctx.tools.register(defineTool({
    name: 'hub_unlink_agents',
    description: 'Remove a dependency edge between two agents. Lifecycle and the immutable birth relation are unchanged.',
    parameters: {
      parentSessionId: { type: 'string', required: true, description: 'Parent/owner side session id.' },
      childSessionId: { type: 'string', required: true, description: 'Child/dependent session id.' },
    },
    output: stringOutput(),
    async execute(args) {
      return JSON.stringify({ removed: await hub.unlinkAgents(args.parentSessionId, args.childSessionId) })
    },
  }))
}
