/** 外部 harness 工具调用的公共语义、事件和插件记录 schema。 */

import { z } from 'zod'
import { ADAPTER_ID_PATTERN } from '../contract.ts'
import { jsonValueSchema, nonEmptyStringSchema } from './common.ts'

/** 公共动作类别与标准字段；adapter 无法归类时统一落到 other 并保留原始参数。 */
const shellInputSchema = z.strictObject({
  kind: z.literal('shell'),
  command: nonEmptyStringSchema,
  /** null 表示工具未指定工作目录，由执行环境决定。 */
  cwd: nonEmptyStringSchema.nullable(),
  /** null 表示未提供命令说明。 */
  description: z.string().nullable(),
})

const readInputSchema = z.strictObject({
  kind: z.literal('read'),
  path: nonEmptyStringSchema,
  /** null 表示未指定读取起始偏移。 */
  offset: z.number().int().nonnegative().nullable(),
  /** null 表示未指定读取行数上限。 */
  limit: z.number().int().positive().nullable(),
})

const writeInputSchema = z.strictObject({
  kind: z.literal('write'),
  path: nonEmptyStringSchema,
  /** null 表示参数未携带写入内容，空文件内容使用空字符串。 */
  content: z.string().nullable(),
})

const editReplaceInputSchema = z.strictObject({
  kind: z.literal('edit'),
  form: z.literal('replace'),
  path: nonEmptyStringSchema,
  oldText: z.string(),
  newText: z.string(),
})

const editPatchInputSchema = z.strictObject({
  kind: z.literal('edit'),
  form: z.literal('patch'),
  patch: z.string(),
  /** adapter 能确定的补丁路径；未知时为空数组。 */
  paths: z.array(nonEmptyStringSchema),
})

const searchInputSchema = z.strictObject({
  kind: z.literal('search'),
  scope: z.enum(['content', 'files', 'web']),
  query: nonEmptyStringSchema,
  /** null 表示未限定搜索路径。 */
  path: nonEmptyStringSchema.nullable(),
  /** null 表示未限定 glob。 */
  glob: nonEmptyStringSchema.nullable(),
})

const fetchInputSchema = z.strictObject({
  kind: z.literal('fetch'),
  url: nonEmptyStringSchema,
  /** null 表示未指定请求方法，不代表 GET。 */
  method: nonEmptyStringSchema.nullable(),
})

const codeInputSchema = z.strictObject({
  kind: z.literal('code'),
  /** null 表示未标注语言，由执行环境推断。 */
  language: nonEmptyStringSchema.nullable(),
  source: z.string(),
})

const subagentInputSchema = z.strictObject({
  kind: z.literal('subagent'),
  /** null 表示未提供委派说明。 */
  description: z.string().nullable(),
  /** null 表示未提供委派提示词。 */
  prompt: z.string().nullable(),
})

const planInputSchema = z.strictObject({
  kind: z.literal('plan'),
  text: z.string(),
})

const todoItemSchema = z.strictObject({
  text: nonEmptyStringSchema,
  status: z.enum(['pending', 'in_progress', 'completed']),
})

const todoInputSchema = z.strictObject({
  kind: z.literal('todo'),
  items: z.array(todoItemSchema),
})

const otherInputSchema = z.strictObject({
  kind: z.literal('other'),
  /** 未归类工具的完整原始参数；null 表示工具没有参数。 */
  input: jsonValueSchema,
})

export const externalToolInputSchema = z.union([
  shellInputSchema,
  readInputSchema,
  writeInputSchema,
  editReplaceInputSchema,
  editPatchInputSchema,
  searchInputSchema,
  fetchInputSchema,
  codeInputSchema,
  subagentInputSchema,
  planInputSchema,
  todoInputSchema,
  otherInputSchema,
])
export type ExternalToolInput = z.infer<typeof externalToolInputSchema>
export type ExternalToolTodoItem = z.infer<typeof todoItemSchema>

export const externalToolCallSchema = z.strictObject({
  callId: nonEmptyStringSchema,
  /** harness 原始工具名，始终保留用于展示与自定义渲染。 */
  name: nonEmptyStringSchema,
  /** null 表示 adapter 未另行保留原始参数；非 null 时是原始参数的 JSON 副本。 */
  rawInput: jsonValueSchema.nullable(),
  /** null 表示没有独立展示标题，界面按 kind 和标准字段生成。 */
  title: nonEmptyStringSchema.nullable(),
  input: externalToolInputSchema,
})
export type ExternalToolCall = z.infer<typeof externalToolCallSchema>

const completedOutcomeSchema = z.strictObject({
  status: z.literal('completed'),
  /** 完整结果正文；空字符串表示结果确实为空文本。 */
  output: z.string(),
  error: z.null(),
  /** true 表示 output 已截断，不能当作完整结果。 */
  truncated: z.boolean(),
})

const failedOutcomeSchema = z.strictObject({
  status: z.literal('failed'),
  /** null 表示失败前没有产生结果正文。 */
  output: z.string().nullable(),
  error: nonEmptyStringSchema,
  truncated: z.boolean(),
})

const cancelledOutcomeSchema = z.strictObject({
  status: z.literal('cancelled'),
  output: z.null(),
  error: z.null(),
  truncated: z.boolean(),
})

export const externalToolOutcomeSchema = z.discriminatedUnion('status', [
  completedOutcomeSchema,
  failedOutcomeSchema,
  cancelledOutcomeSchema,
])
export type ExternalToolOutcome = z.infer<typeof externalToolOutcomeSchema>

export const externalToolResultSchema = z.strictObject({
  callId: nonEmptyStringSchema,
  outcome: externalToolOutcomeSchema,
})
export type ExternalToolResult = z.infer<typeof externalToolResultSchema>

/** 合并后的展示条目；outcome 为 null 表示调用尚未完成，仍在运行中。 */
export interface ExternalToolView {
  readonly adapterId: string
  readonly call: ExternalToolCall
  readonly outcome: ExternalToolOutcome | null
}

/** 非 surface 的会话插件记录包装；adapterId 让客户端展示与自定义渲染无需额外查询。 */
export const externalToolCallRecordSchema = z.strictObject({
  adapterId: z.string().regex(ADAPTER_ID_PATTERN),
  call: externalToolCallSchema,
})
export type ExternalToolCallRecord = z.infer<typeof externalToolCallRecordSchema>

export const externalToolResultRecordSchema = z.strictObject({
  adapterId: z.string().regex(ADAPTER_ID_PATTERN),
  result: externalToolResultSchema,
})
export type ExternalToolResultRecord = z.infer<typeof externalToolResultRecordSchema>
