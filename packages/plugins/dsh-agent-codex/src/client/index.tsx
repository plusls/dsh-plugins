/** Codex 设置页浏览器入口：在 DSH 设置页和插件行里配置实例。 */

// 仅为客户端服务与 settings.section SlotMap 条目建立类型关联。
import type { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import type { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { CodexSettings, type CodexConfigValue } from './CodexSettings.tsx'
import { en, zh } from './locales.ts'

export type { CodexConfigValue, CodexSettingsProps } from './CodexSettings.tsx'
export type { CodexSettingsLocaleKey } from './locales.ts'

/** Client locale dictionary namespace owned by this plugin. */
export const NS = 'codexSettings'

/** Host plugin row id; also the settings namespace exposed by configForms. */
const SETTINGS_NAMESPACE = 'dsh-agent-codex'

/** Required client services. */
export const inject = ['slots', 'locale', 'configForms']

/** Mount the Codex instance settings page while the Host serves its namespace. */
export function apply(ctx: ClientContext): void {
  const locale: LocaleRuntime = ctx.locale
  const slots: SlotRegistry = ctx.slots
  ctx.effect(() => locale.register(NS, 'zh', zh), 'codexSettings:zh dictionary')
  ctx.effect(() => locale.register(NS, 'en', en), 'codexSettings:en dictionary')
  const t = locale.bind(NS)
  const form: ConfigForm<CodexConfigValue> =
    ctx.configForms.get<CodexConfigValue>(SETTINGS_NAMESPACE)
  ctx.effect(
    () =>
      ctx.configForms.whileServed([SETTINGS_NAMESPACE], () =>
        slots.inject('settings.section', () =>
          slots.register(
            {
              name: 'settings.section',
              id: 'codex',
              order: 100,
              label: () => t('title'),
              locale: NS,
              inject: () => ({ form }),
            },
            CodexSettings,
          ),
        ),
      ),
    'codexSettings: page',
  )
}
