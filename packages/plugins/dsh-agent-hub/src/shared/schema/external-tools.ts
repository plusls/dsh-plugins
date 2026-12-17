/** 外部 harness 工具调用的严格公共协议、结果信封与合并视图。 */

import { z } from 'zod'
import { jsonValueSchema, nonEmptyStringSchema, positiveIntegerSchema } from './common.ts'

export const ADAPTER_CUSTOM_TOOL_KIND = 'adapter_custom'

export const STANDARD_TOOL_KINDS = [
  'shell',
  'read',
  'write',
  'edit_replace',
  'edit_patch',
  'fetch',
  'file_search',
  'content_search',
  'web_search',
] as const

export const standardToolKindSchema = z.enum(STANDARD_TOOL_KINDS)
export type StandardToolKind = z.infer<typeof standardToolKindSchema>

export const externalToolOutcomeSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('completed'),
    /** 完整结果正文；空字符串表示结果确实为空文本。 */
    output: z.string(),
    error: z.null(),
    /** true 表示 output 已截断，不能当作完整结果。 */
    truncated: z.boolean(),
  }),
  z.strictObject({
    status: z.literal('failed'),
    /** null 表示失败前没有产生结果正文。 */
    output: z.string().nullable(),
    error: nonEmptyStringSchema,
    truncated: z.boolean(),
  }),
  z.strictObject({
    status: z.literal('cancelled'),
    /** 取消前已经产生的部分输出；null 表示没有输出。 */
    output: z.string().nullable(),
    error: z.null(),
    truncated: z.boolean(),
  }),
])
export type ExternalToolOutcome = z.infer<typeof externalToolOutcomeSchema>

/** 标准公共 kind 的调用私有字段；固定字段之外不保留扩展点。 */
const shellCallDataSchema = z.strictObject({
  command: nonEmptyStringSchema,
  cwd: nonEmptyStringSchema.nullable(),
  description: z.string().nullable(),
})
const readCallDataSchema = z.strictObject({
  path: nonEmptyStringSchema,
  offset: z.number().int().nonnegative().nullable(),
  limit: z.number().int().positive().nullable(),
})
const writeCallDataSchema = z.strictObject({
  path: nonEmptyStringSchema,
  /** null 表示参数未携带写入内容，空文件内容使用空字符串。 */
  content: z.string().nullable(),
})
const editReplaceCallDataSchema = z.strictObject({
  path: nonEmptyStringSchema,
  oldText: z.string(),
  newText: z.string(),
})
const editPatchCallDataSchema = z.strictObject({
  patch: nonEmptyStringSchema,
  /** null 表示 adapter 无法确定补丁涉及的路径。 */
  paths: z.array(nonEmptyStringSchema).nullable(),
})
const fetchCallDataSchema = z.strictObject({
  url: nonEmptyStringSchema,
  prompt: z.string().nullable(),
})
const fileSearchCallDataSchema = z.strictObject({
  pattern: nonEmptyStringSchema,
  path: nonEmptyStringSchema.nullable(),
})
const contentSearchCallDataSchema = z.strictObject({
  query: nonEmptyStringSchema,
  path: nonEmptyStringSchema.nullable(),
  glob: nonEmptyStringSchema.nullable(),
})
const webSearchCallDataSchema = z.strictObject({
  query: nonEmptyStringSchema,
})

const shellResultDataSchema = z.strictObject({
  /** null 表示未报告退出码，不能推断成 0 或 1。 */
  exitCode: z.number().int().nullable(),
})
const nullResultDataSchema = z.null()

function standardCallSchema<Kind extends StandardToolKind, Data extends z.ZodTypeAny>(kind: Kind, data: Data) {
  return z.strictObject({
    id: nonEmptyStringSchema,
    kind: z.literal(kind),
    kindVersion: z.literal(1),
    name: nonEmptyStringSchema,
    data,
  })
}

function standardResultSchema<Kind extends StandardToolKind, Data extends z.ZodTypeAny>(kind: Kind, data: Data) {
  return z.strictObject({
    id: nonEmptyStringSchema,
    kind: z.literal(kind),
    kindVersion: z.literal(1),
    outcome: externalToolOutcomeSchema,
    data,
  })
}

const adapterCustomCallSchema = z.strictObject({
  id: nonEmptyStringSchema,
  kind: z.literal(ADAPTER_CUSTOM_TOOL_KIND),
  adapterCustomKindVersion: positiveIntegerSchema,
  name: nonEmptyStringSchema,
  /** adapter 自己的展示载荷，Hub 只校验它是合法 JSON。 */
  data: jsonValueSchema,
})

const adapterCustomResultSchema = z.strictObject({
  id: nonEmptyStringSchema,
  kind: z.literal(ADAPTER_CUSTOM_TOOL_KIND),
  adapterCustomKindVersion: positiveIntegerSchema,
  outcome: externalToolOutcomeSchema,
  data: jsonValueSchema,
})

const shellCallSchema = standardCallSchema('shell', shellCallDataSchema)
const readCallSchema = standardCallSchema('read', readCallDataSchema)
const writeCallSchema = standardCallSchema('write', writeCallDataSchema)
const editReplaceCallSchema = standardCallSchema('edit_replace', editReplaceCallDataSchema)
const editPatchCallSchema = standardCallSchema('edit_patch', editPatchCallDataSchema)
const fetchCallSchema = standardCallSchema('fetch', fetchCallDataSchema)
const fileSearchCallSchema = standardCallSchema('file_search', fileSearchCallDataSchema)
const contentSearchCallSchema = standardCallSchema('content_search', contentSearchCallDataSchema)
const webSearchCallSchema = standardCallSchema('web_search', webSearchCallDataSchema)

const shellResultSchema = standardResultSchema('shell', shellResultDataSchema)
const readResultSchema = standardResultSchema('read', nullResultDataSchema)
const writeResultSchema = standardResultSchema('write', nullResultDataSchema)
const editReplaceResultSchema = standardResultSchema('edit_replace', nullResultDataSchema)
const editPatchResultSchema = standardResultSchema('edit_patch', nullResultDataSchema)
const fetchResultSchema = standardResultSchema('fetch', nullResultDataSchema)
const fileSearchResultSchema = standardResultSchema('file_search', nullResultDataSchema)
const contentSearchResultSchema = standardResultSchema('content_search', nullResultDataSchema)
const webSearchResultSchema = standardResultSchema('web_search', nullResultDataSchema)

/** adapter 事件携带的工具调用；Hub 再包装成 timeline 记录。 */
export const externalToolCallSchema = z.union([
  shellCallSchema,
  readCallSchema,
  writeCallSchema,
  editReplaceCallSchema,
  editPatchCallSchema,
  fetchCallSchema,
  fileSearchCallSchema,
  contentSearchCallSchema,
  webSearchCallSchema,
  adapterCustomCallSchema,
])
export type ExternalToolCall = z.infer<typeof externalToolCallSchema>

/** adapter 事件携带的工具结果；只保存结果侧字段，按 id 合并回调用。 */
export const externalToolResultSchema = z.union([
  shellResultSchema,
  readResultSchema,
  writeResultSchema,
  editReplaceResultSchema,
  editPatchResultSchema,
  fetchResultSchema,
  fileSearchResultSchema,
  contentSearchResultSchema,
  webSearchResultSchema,
  adapterCustomResultSchema,
])
export type ExternalToolResult = z.infer<typeof externalToolResultSchema>

/** 结果必须和调用属于同一个 kind、同一版协议，才允许按 id 合并。 */
export function externalToolResultMatchesCall(call: ExternalToolCall, result: ExternalToolResult): boolean {
  if (call.kind === 'adapter_custom' || result.kind === 'adapter_custom') {
    return call.kind === 'adapter_custom' && result.kind === 'adapter_custom'
      && call.adapterCustomKindVersion === result.adapterCustomKindVersion
  }
  return call.kind === result.kind && call.kindVersion === result.kindVersion
}

const callRecordEnvelope = { timelineVersion: z.literal(1), type: z.literal('external-tool-call') }
const resultRecordEnvelope = { timelineVersion: z.literal(1), type: z.literal('external-tool-result') }

/** 写入 plugin:agent-hub/timeline 的工具调用记录。 */
export const externalToolCallTimelineRecordSchema = z.union([
  shellCallSchema.extend(callRecordEnvelope),
  readCallSchema.extend(callRecordEnvelope),
  writeCallSchema.extend(callRecordEnvelope),
  editReplaceCallSchema.extend(callRecordEnvelope),
  editPatchCallSchema.extend(callRecordEnvelope),
  fetchCallSchema.extend(callRecordEnvelope),
  fileSearchCallSchema.extend(callRecordEnvelope),
  contentSearchCallSchema.extend(callRecordEnvelope),
  webSearchCallSchema.extend(callRecordEnvelope),
  adapterCustomCallSchema.extend(callRecordEnvelope),
])
export type ExternalToolCallTimelineRecord = z.infer<typeof externalToolCallTimelineRecordSchema>

/** 写入 plugin:agent-hub/timeline 的工具结果记录。 */
export const externalToolResultTimelineRecordSchema = z.union([
  shellResultSchema.extend(resultRecordEnvelope),
  readResultSchema.extend(resultRecordEnvelope),
  writeResultSchema.extend(resultRecordEnvelope),
  editReplaceResultSchema.extend(resultRecordEnvelope),
  editPatchResultSchema.extend(resultRecordEnvelope),
  fetchResultSchema.extend(resultRecordEnvelope),
  fileSearchResultSchema.extend(resultRecordEnvelope),
  contentSearchResultSchema.extend(resultRecordEnvelope),
  webSearchResultSchema.extend(resultRecordEnvelope),
  adapterCustomResultSchema.extend(resultRecordEnvelope),
])
export type ExternalToolResultTimelineRecord = z.infer<typeof externalToolResultTimelineRecordSchema>

/** 合并后的工具调用视图；result 为 null 表示调用仍在运行。 */
export interface ExternalToolView {
  readonly call: ExternalToolCall
  readonly result: ExternalToolResult | null
}
