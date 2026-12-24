/** Codex 实例配置：用户显式添加实例及其运行参数。 */

import Schema from '@deepseek-ai/schemastery'
import type { Volatile } from '@deepseek-ai/cordis'
import { z } from 'zod'
import {
  EFFORT_LEVELS,
  MODE_DEFINITIONS,
  codexModeIdSchema,
  type CodexModeId,
  type EffortLevelName,
} from './catalog.ts'
import { expandHomePath } from './discovery.ts'
import {
  ENV_KEY_PATTERN,
  ENV_KEY_WITHOUT_CODEX_HOME_PATTERN,
  INSTANCE_ID_PATTERN,
} from './instance-id.ts'

/** 归一后供 adapter 使用的完整实例配置。 */
export interface InstanceOptions {
  readonly displayName: string
  /** null 表示自动发现本机 Codex；否则为显式可执行文件路径。 */
  readonly executable: string | null
  /** null 表示沿用 Codex 默认配置目录；否则为该实例的 CODEX_HOME。 */
  readonly configDir: string | null
  /** 实例级环境变量覆盖；没有覆盖时为空对象。 */
  readonly env: Readonly<Record<string, string>>
  /** 新会话默认使用的具体模型 id；null 表示按 Codex 配置解析默认模型。 */
  readonly defaultModel: string | null
  readonly defaultMode: CodexModeId
  /** 按模型 id 覆盖默认推理强度；不存在的键表示沿用模型自身默认档位。 */
  readonly defaultReasoningEfforts: Readonly<Record<string, EffortLevelName>>
  /** 是否强制屏蔽 Codex 原生 multi-agent/subagent 工具；false 表示沿用 Codex 自身配置。 */
  readonly disableNativeSubagents: boolean
}

/** 配置 schema 解析出的实例值。 */
export interface InstanceConfig {
  readonly displayName: string
  /** null 表示自动发现本机 Codex；省略表示使用配置 schema 的默认值 null。 */
  readonly executable?: string | null
  /** null 表示沿用 Codex 默认配置目录；省略表示使用配置 schema 的默认值 null。 */
  readonly configDir?: string | null
  readonly env: Readonly<Record<string, string>>
  /** null 表示按 Codex 配置解析默认模型；省略表示使用配置 schema 的默认值 null。 */
  readonly defaultModel?: string | null
  readonly defaultMode: CodexModeId
  readonly defaultReasoningEfforts: Readonly<Record<string, EffortLevelName>>
  readonly disableNativeSubagents: boolean
}

export interface CodexInstance extends InstanceOptions {
  readonly id: string
}

const nonEmptyString = Schema.string().pattern(/\S/)
const nullableNonEmptyString = Schema.union([nonEmptyString, Schema.const(null)]).default(null)
const modeSchema = Schema.union(MODE_DEFINITIONS.map((mode) => Schema.const(mode.id))).default(
  'default',
)
const effortLevelSchema = Schema.union(EFFORT_LEVELS.map((level) => Schema.const(level)))
const effortsSchema = Schema.dict(effortLevelSchema.required(), nonEmptyString).default({})

const commonInstanceFields = {
  displayName: nonEmptyString.required().description('实例显示名。'),
  executable: nullableNonEmptyString.description('Codex 可执行文件路径；null 表示自动发现。'),
  defaultModel: nullableNonEmptyString.description(
    '新会话默认模型的具体 id；null 表示按 Codex 配置解析。',
  ),
  defaultMode: modeSchema.description('新会话默认权限模式。'),
  defaultReasoningEfforts: effortsSchema.description(
    '按模型 id 覆盖默认推理强度；没有覆盖的模型沿用模型自身默认档位。',
  ),
  disableNativeSubagents: Schema.boolean()
    .default(true)
    .description(
      '是否在 Codex 会话配置中强制屏蔽原生 multi-agent/subagent 工具；默认 true，取消勾选则沿用 Codex 自身配置。',
    ),
}

const defaultConfigDirInstanceSchema = Schema.object({
  ...commonInstanceFields,
  configDir: Schema.const(null).default(null).description('该实例使用 Codex 默认配置目录。'),
  env: Schema.dict(Schema.string().required(), Schema.string().pattern(ENV_KEY_PATTERN))
    .default({})
    .description('附加到该实例 Codex 进程的环境变量。'),
})

const customConfigDirInstanceSchema = Schema.object({
  ...commonInstanceFields,
  configDir: nonEmptyString.required().description('该实例使用的 Codex 配置目录（CODEX_HOME）。'),
  env: Schema.dict(
    Schema.string().required(),
    Schema.string().pattern(ENV_KEY_WITHOUT_CODEX_HOME_PATTERN),
  )
    .default({})
    .description('附加到该实例 Codex 进程的环境变量。'),
})

const instanceObjectSchema = Schema.union([
  defaultConfigDirInstanceSchema,
  customConfigDirInstanceSchema,
])

export interface Config {
  readonly instances: Volatile<Readonly<Record<string, InstanceConfig>>>
}

export const Config = Schema.object({
  instances: Schema.dict(
    instanceObjectSchema.required(),
    Schema.string().pattern(INSTANCE_ID_PATTERN),
  )
    .default({})
    .volatile()
    .description('Codex 实例表；键为实例 id，空对象表示不注册任何实例。'),
})

const zodEffortLevelSchema = z.enum(EFFORT_LEVELS)
const zodNonEmptyStringSchema = z
  .string()
  .refine((value) => value.trim().length > 0, 'must not be blank')
const zodPathSchema = z.string().trim().min(1)

const instanceConfigSchema = z
  .strictObject({
    displayName: zodNonEmptyStringSchema,
    /** null 表示自动发现本机 Codex。 */
    executable: zodPathSchema.nullable().default(null),
    /** null 表示沿用 Codex 默认配置目录。 */
    configDir: zodPathSchema.nullable().default(null),
    env: z.record(z.string().regex(ENV_KEY_PATTERN), z.string()).default({}),
    /** null 表示按 Codex 配置解析默认模型。 */
    defaultModel: zodPathSchema.nullable().default(null),
    defaultMode: codexModeIdSchema.default('default'),
    defaultReasoningEfforts: z.record(z.string(), zodEffortLevelSchema).default({}),
    disableNativeSubagents: z.boolean().default(true),
  })
  .superRefine((value, context) => {
    if (
      value.configDir !== null &&
      Object.keys(value.env).some((key) => key.toUpperCase() === 'CODEX_HOME')
    ) {
      context.addIssue({
        code: 'custom',
        path: ['configDir'],
        message: 'configDir conflicts with CODEX_HOME in env',
      })
    }
  })

function normalizePath(value: string | null, home: string): string | null {
  return value === null ? null : expandHomePath(value, home)
}

/** 把实例表按运行期 schema 解析并归一成完整实例列表。 */
export function resolveInstances(
  raw: Readonly<Record<string, InstanceConfig>>,
  home: string,
): readonly CodexInstance[] {
  return Object.entries(raw).map(([id, options]) => {
    const parsed = instanceConfigSchema.safeParse(options)
    if (!parsed.success) {
      throw new TypeError(
        'invalid Codex instance ' + JSON.stringify(id) + ': ' + parsed.error.message,
        { cause: parsed.error },
      )
    }
    const value = parsed.data
    return {
      id,
      displayName: value.displayName,
      executable: normalizePath(value.executable, home),
      configDir: normalizePath(value.configDir, home),
      env: { ...value.env },
      defaultModel: value.defaultModel,
      defaultMode: value.defaultMode,
      defaultReasoningEfforts: { ...value.defaultReasoningEfforts },
      disableNativeSubagents: value.disableNativeSubagents,
    }
  })
}

/** 生成该实例的 Codex 进程与 CLI 探测环境。 */
export function instanceEnvironment(
  instance: Pick<CodexInstance, 'configDir' | 'env'>,
  base: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, ...instance.env }
  if (instance.configDir !== null) env['CODEX_HOME'] = instance.configDir
  return env
}
