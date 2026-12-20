/** Codex 实例配置的共享校验规则；实例 id 与 Hub 的 ADAPTER_ID_PATTERN 一致。 */

export const INSTANCE_ID_PATTERN = /^[a-z][a-z0-9-]*$/
const ENV_KEY_BODY = '^(?!(?:.*_)?(?:TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_KEY|ACCESS_KEY|PRIVATE_KEY)(?:_.*)?$)[A-Za-z_][A-Za-z0-9_]*$'
/** 环境变量名只接受标准字符；认证、密钥类变量必须通过宿主环境或 Codex 配置提供。 */
export const ENV_KEY_PATTERN = new RegExp(ENV_KEY_BODY, 'i')
/** 设置了独立 configDir 的实例不允许再用环境变量 CODEX_HOME 指定另一个目录。 */
export const ENV_KEY_WITHOUT_CODEX_HOME_PATTERN = new RegExp('^(?!CODEX_HOME$)' + ENV_KEY_BODY.slice(1), 'i')

export function isInstanceId(value: string): boolean {
  return INSTANCE_ID_PATTERN.test(value)
}

export function isEnvKey(value: string): boolean {
  return ENV_KEY_PATTERN.test(value)
}

/** Codex 会话列表与历史通过独立 app-server 进程投递实例环境，因此每个实例都支持原生会话发现。 */
export function supportsNativeSessionDiscovery(_instance: {
  readonly configDir?: string | null
  readonly env?: Readonly<Record<string, string>>
}): boolean {
  return true
}
