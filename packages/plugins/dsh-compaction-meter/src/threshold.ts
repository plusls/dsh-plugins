import type { ModelSelection } from '@deepseek-ai/dsh-agent/types'
import { z } from 'zod'

const ratio = z.number().positive().max(1)
const headroom = z.int().nonnegative()
const positiveInteger = z.int().positive()

type Retention = { retainRatio: number } | { retainTokens: number }

// null 表示两种保留形式同时存在，undefined 表示当前层没有覆盖保留形式。
function readRetention(value: {
  retainRatio?: number | undefined
  retainTokens?: number | undefined
}): Retention | null | undefined {
  if (value.retainRatio !== undefined && value.retainTokens !== undefined) return null
  if (value.retainTokens !== undefined) return { retainTokens: value.retainTokens }
  if (value.retainRatio !== undefined) return { retainRatio: value.retainRatio }
  return undefined
}

// compaction 服务只约定了压缩操作，只有 compaction-basic 提供这组已解析的配置。
const engineSchema = z.object({
  config: z.object({
    auto: z.boolean(),
    thresholdRatio: ratio,
    headroomTokens: headroom,
    retainTail: z.boolean(),
    retainRatio: ratio.optional(),
    retainTokens: headroom.optional(),
    maxTokens: positiveInteger,
    minSummaryTokens: positiveInteger,
    summarizationProvider: z.string(),
    modelPolicies: z.array(
      z.object({
        provider: z.string(),
        model: z.string(),
        // 单个模型可以只覆盖一项，其余沿用引擎配置。
        thresholdRatio: ratio.optional(),
        headroomTokens: headroom.optional(),
        retainTail: z.boolean().optional(),
        retainRatio: ratio.optional(),
        retainTokens: headroom.optional(),
        maxTokens: positiveInteger.optional(),
        minSummaryTokens: positiveInteger.optional(),
        summarizationProvider: z.string().optional(),
      }),
    ),
  }),
})

// preset 的 compaction 服务可以由其他实现提供，只有识别出自动压缩策略才查询模型窗口。
export function thresholdFor(
  engine: unknown,
  route: ModelSelection,
  contextWindow: number | undefined,
  reservedCompletionTokens: number,
): number | null {
  const parsed = engineSchema.safeParse(engine)
  if (!parsed.success || !parsed.data.config.auto) return null
  if (
    contextWindow === undefined ||
    !Number.isInteger(contextWindow) ||
    contextWindow <= 0 ||
    !Number.isInteger(reservedCompletionTokens) ||
    reservedCompletionTokens < 0
  )
    return null
  const { config } = parsed.data
  const override = config.modelPolicies.find(
    (p) => p.provider === route.provider && p.model === route.model,
  )
  const configRetention = readRetention(config)
  const overrideRetention = override === undefined ? undefined : readRetention(override)
  if (configRetention === null || overrideRetention === null) return null
  const retention = overrideRetention ?? configRetention
  const policy = {
    thresholdRatio: override?.thresholdRatio ?? config.thresholdRatio,
    headroomTokens: override?.headroomTokens ?? config.headroomTokens,
    retainTail: override?.retainTail ?? config.retainTail,
    maxTokens: override?.maxTokens ?? config.maxTokens,
    minSummaryTokens: override?.minSummaryTokens ?? config.minSummaryTokens,
    summarizationProvider: override?.summarizationProvider ?? config.summarizationProvider,
  }
  const pressureBudgetTokens = contextWindow - policy.headroomTokens
  if (pressureBudgetTokens <= 0) return null
  // compaction-basic 的 resolveCompactSpec 没有从包入口导出。这里同步它的失败条件，避免展示不会实际采用的阈值。
  const threshold = Math.floor(
    Math.min(contextWindow * policy.thresholdRatio, pressureBudgetTokens),
  )
  if (threshold <= 0) return null

  if (policy.summarizationProvider.length === 0) {
    const room = contextWindow - threshold
    const summaryTokens = Math.min(policy.maxTokens, Math.floor(room - Math.min(32_768, room / 4)))
    if (summaryTokens < policy.minSummaryTokens) return null
  }

  if (policy.retainTail) {
    if (retention === undefined) return null
    const retainTokens =
      'retainTokens' in retention
        ? retention.retainTokens
        : contextWindow - reservedCompletionTokens <= 0
          ? undefined
          : Math.floor((contextWindow - reservedCompletionTokens) * retention.retainRatio)
    if (retainTokens === undefined || retainTokens >= threshold) return null
  }
  return threshold
}
