import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { LlmRuntime } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { z } from 'zod'
import { path } from './shared.ts'
import { thresholdFor } from './threshold.ts'

export const name = 'compaction-meter'
export const inject = ['agents', 'agentPresets', 'llm', 'connection']

type MeterHost = Context & {
  readonly llm: Pick<LlmRuntime, 'resolveModelInfo'>
  readonly agentPresets: {
    // 不同 preset 可以挂载不同的压缩实现。
    serviceFor: (agent: Agent, name: 'compaction') => unknown
  }
  readonly connection: {
    readonly fetch: {
      register: (route: {
        path: string
        methods: string[]
        requestBody: 'buffered'
        fetch: (request: Request) => Promise<Response>
      }) => () => Promise<void>
    }
  }
}

const querySchema = z.object({
  sessionId: z
    .string()
    .min(1)
    .transform(brandString<SessionId>),
  provider: z.string().min(1),
  model: z.string().min(1),
})

async function readThreshold(
  ctx: MeterHost,
  query: z.infer<typeof querySchema>,
  signal: AbortSignal,
) {
  // 只读已加载的 Agent，查看历史时不唤醒会话。
  const agent = ctx.agents.get(query.sessionId)
  if (!agent) return null
  const route = agent.model.current()
  if (!route || route.provider !== query.provider || route.model !== query.model) return null
  const info = await ctx.llm.resolveModelInfo(route.provider, route.model, signal)
  const header = agent.session.requestHeader()
  const reservedCompletionTokens =
    header?.adapterDefaults?.maxTokens === true
      ? (info.defaultMaxTokens ?? 0)
      : (header?.config.maxTokens ?? info.defaultMaxTokens ?? 0)
  return thresholdFor(
    ctx.agentPresets.serviceFor(agent, 'compaction'),
    route,
    info.context?.contextWindow,
    reservedCompletionTokens,
  )
}

export function apply(ctx: MeterHost): void {
  ctx.effect(
    () =>
      ctx.connection.fetch.register({
        path,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: async (request) => {
          const query = querySchema.safeParse(Object.fromEntries(new URL(request.url).searchParams))
          if (!query.success) return new Response(null, { status: 400 })
          const threshold = await readThreshold(ctx, query.data, request.signal)
          return Response.json(threshold, { headers: { 'cache-control': 'no-store' } })
        },
      }),
    'compaction-meter: threshold',
  )
}
