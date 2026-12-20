/** Claude Code 设置页浏览器入口：在 DSH 设置页和插件行里配置实例。 */

// Type-only joins for the client services and the settings.section SlotMap entry.
import type { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import type { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { ClaudeCodeSettings, type ClaudeCodeConfigValue } from './ClaudeCodeSettings.tsx'
import { en, zh } from './locales.ts'

export type { ClaudeCodeConfigValue, ClaudeCodeSettingsProps } from './ClaudeCodeSettings.tsx'
export type { ClaudeCodeSettingsLocaleKey } from './locales.ts'

/** Client locale dictionary namespace owned by this plugin. */
export const NS = 'claudeCodeSettings'

/** Host plugin row id; also the settings namespace exposed by configForms. */
const SETTINGS_NAMESPACE = 'dsh-agent-claude-code'

/** Required client services. */
export const inject = ['slots', 'locale', 'configForms']

/** Mount the Claude Code instance settings page while the Host serves its namespace. */
export function apply(ctx: ClientContext): void {
  const locale: LocaleRuntime = ctx.locale
  const slots: SlotRegistry = ctx.slots
  ctx.effect(() => locale.register(NS, 'zh', zh), 'claudeCodeSettings:zh dictionary')
  ctx.effect(() => locale.register(NS, 'en', en), 'claudeCodeSettings:en dictionary')
  const t = locale.bind(NS)
  const form: ConfigForm<ClaudeCodeConfigValue> =
    ctx.configForms.get<ClaudeCodeConfigValue>(SETTINGS_NAMESPACE)
  ctx.effect(
    () =>
      ctx.configForms.whileServed([SETTINGS_NAMESPACE], () =>
        slots.inject('settings.section', () =>
          slots.register(
            {
              name: 'settings.section',
              id: 'claude-code',
              order: 100,
              label: () => t('title'),
              locale: NS,
              inject: () => ({ form }),
            },
            ClaudeCodeSettings,
          ),
        ),
      ),
    'claudeCodeSettings: page',
  )
}
