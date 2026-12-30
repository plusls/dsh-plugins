import * as z from 'zod/mini'

export const path = '/api/compaction-meter/threshold'

// null 表示会话没有可用的自动压缩策略，客户端沿用原生窗口。
export const thresholdSchema = z.nullable(z.int().check(z.positive()))
