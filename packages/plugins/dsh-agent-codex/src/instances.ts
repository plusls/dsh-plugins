/** Codex 实例配置：用户显式添加实例及其运行参数。 */

import Schema from '@deepseek-ai/schemastery'
import type { Volatile } from '@deepseek-ai/cordis'
import { EFFORT_LEVELS, MODE_DEFINITIONS, type CodexModeId, type EffortLevelName } from './catalog.ts'
import { expandHomePath } from './discovery.ts'
import { ENV_KEY_PATTERN, ENV_KEY_WITHOUT_CODEX_HOME_PATTERN, INSTANCE_ID_PATTERN } from './instance-id.ts'

/** 归一后供 adapter 使用的完整实例配置。 */
export interface InstanceOptions {
  readonly displayName: string
  /** null 表示自动发现本机 Codex；否则为显式可执行文件路径。 */
  readonly executable: string | null
  /** null 表示沿用 Codex 默认配置目录；否则为该实例的 CODEX_HOME。 */
  readonly configDir: string | null
  /** 实例级环境变量覆盖；没有覆盖时为空对象。 */
  readonly env: Readonly<Record<string, string>>
  /** 新会话默认使用的具体模型 id；为 default 时由 adapter 解析 Codex 配置中的模型。 */
  readonly defaultModel: string
  readonly defaultMode: CodexModeId
  /** 按模型 id 覆盖默认推理强度；不存在的键表示沿用模型自身默认档位。 */
  readonly defaultReasoningEfforts: Readonly<Record<string, EffortLevelName>>
}

/** 配置 schema 解析出的实例值；旧版单值默认推理强度仅用于兼容迁移。 */
export interface InstanceConfig {
  readonly displayName: string
  readonly executable?: string | null
  readonly configDir?: string | null
  readonly env: Readonly<Record<string, string>>
  readonly defaultModel?: string | null
  readonly defaultMode?: CodexModeId
  readonly defaultReasoningEfforts?: Readonly<Record<string, EffortLevelName>>
  readonly defaultReasoningEffort?: EffortLevelName | null
}

export interface CodexInstance extends InstanceOptions {
  readonly id: string
}

const nonEmptyString = Schema.string().pattern(/\S/)
const nullableNonEmptyString = Schema.union([nonEmptyString, Schema.const(null)]).default(null)
const modeSchema = Schema.union(MODE_DEFINITIONS.map(mode => Schema.const(mode.id))).default('default')
const effortLevelSchema = Schema.union(EFFORT_LEVELS.map(level => Schema.const(level)))
const effortsSchema = Schema.dict(effortLevelSchema.required(), nonEmptyString).default({})
const legacyEffortSchema = Schema.union([...EFFORT_LEVELS.map(level => Schema.const(level)), Schema.const(null)])

const commonInstanceFields = {
  displayName: nonEmptyString.required().description('实例显示名。'),
  executable: nullableNonEmptyString.description('Codex 可执行文件路径；null 表示自动发现。'),
  defaultModel: nullableNonEmptyString.description('新会话默认模型的具体 id；null 时按 Codex 配置中的模型解析。'),
  defaultMode: modeSchema.description('新会话默认权限模式。'),
  defaultReasoningEfforts: effortsSchema.description('按模型 id 覆盖默认推理强度；没有覆盖的模型沿用模型自身默认档位。'),
  defaultReasoningEffort: legacyEffortSchema.description('旧版单值默认推理强度；读取时迁移到 defaultReasoningEfforts。'),
}

const defaultConfigDirInstanceSchema = Schema.object({
  ...commonInstanceFields,
  configDir: Schema.const(null).default(null).description('该实例使用 Codex 默认配置目录。'),
  env: Schema.dict(Schema.string().required(), Schema.string().pattern(ENV_KEY_PATTERN)).default({}).description('附加到该实例 Codex 进程的环境变量。'),
})

const customConfigDirInstanceSchema = Schema.object({
  ...commonInstanceFields,
  configDir: nonEmptyString.required().description('该实例使用的 Codex 配置目录（CODEX_HOME）。'),
  env: Schema.dict(Schema.string().required(), Schema.string().pattern(ENV_KEY_WITHOUT_CODEX_HOME_PATTERN)).default({}).description('附加到该实例 Codex 进程的环境变量。'),
})

const instanceObjectSchema = Schema.union([defaultConfigDirInstanceSchema, customConfigDirInstanceSchema])

export interface Config {
  readonly instances: Volatile<Readonly<Record<string, InstanceConfig>>>
}

export const Config = Schema.object({
  instances: Schema.dict(instanceObjectSchema.required(),
    Schema.string().pattern(INSTANCE_ID_PATTERN)).default({}).volatile()
    .description('Codex 实例表；键为实例 id，空对象表示不注册任何实例。'),
})

function normalizePath(value: string | null): string | null {
  return value === null ? null : expandHomePath(value.trim())
}

/** 把已通过 Config schema 的实例表归一成运行期完整的实例列表，并迁移旧版默认档位配置。 */
export function resolveInstances(raw: Readonly<Record<string, InstanceConfig>>): readonly CodexInstance[] {
  return Object.entries(raw).map(([id, options]) => {
    const executable = normalizePath(options.executable ?? null)
    const configDir = normalizePath(options.configDir ?? null)
    const env = { ...options.env }
    const configuredModel = (options.defaultModel ?? '').trim()
    const defaultModel = configuredModel.length === 0 ? 'default' : configuredModel
    const defaultReasoningEfforts: Record<string, EffortLevelName> = options.defaultReasoningEfforts === undefined ? {} : { ...options.defaultReasoningEfforts }
    if (options.defaultReasoningEffort !== undefined && options.defaultReasoningEffort !== null
      && defaultReasoningEfforts[defaultModel] === undefined) {
      defaultReasoningEfforts[defaultModel] = options.defaultReasoningEffort
    }
    return {
      id,
      displayName: options.displayName,
      executable,
      configDir,
      env,
      defaultModel,
      defaultMode: options.defaultMode ?? 'default',
      defaultReasoningEfforts,
    }
  })
}

/** 生成该实例的 Codex 进程与 CLI 探测环境。 */
export function instanceEnvironment(instance: Pick<CodexInstance, 'configDir' | 'env'>, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, ...instance.env }
  if (instance.configDir !== null) env['CODEX_HOME'] = instance.configDir
  return env
}
