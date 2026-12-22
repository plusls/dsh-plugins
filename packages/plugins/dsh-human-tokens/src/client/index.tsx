/**
 * human-tokens 的浏览器半：采样阅读覆盖、活跃时间和输入，定期上报并显示 Host 汇总。
 *
 * 浏览器按连续可见片段上报段落覆盖和活跃时间观测，首读/回读分类与持久化由 Host 负责。
 *
 * @module client/index
 */

import type { Context } from '@deepseek-ai/cordis'
import type { StatsResponse } from '../stats-contract.ts'
import { Footer } from './Footer.tsx'
import { InputProbe } from './InputProbe.tsx'
import { attachUploader, store } from './instance.ts'
import { Panel } from './Panel.tsx'
import { createReader } from './reader.ts'
import { createUploader, INGEST_ROUTE, STATS_ROUTE, UploadError } from './upload.ts'
import { parseStatsResponse } from './stats-parse.ts'
import { STYLES } from './styles.ts'
import { dayKeyOf, timeZoneOf } from './time.ts'

/** 浏览器插件需要插槽服务。 */
export const inject = ['slots']

interface SlotsFace {
  inject: (name: string, factory: () => () => void) => () => void
  register: (options: Record<string, unknown>, component: unknown) => () => void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    readonly slots: SlotsFace
  }
}

function querySuffix(): string {
  const day = encodeURIComponent(dayKeyOf(new Date()))
  const tz = encodeURIComponent(timeZoneOf())
  return `?day=${day}&tz=${tz}`
}

async function post(body: unknown): Promise<StatsResponse> {
  const response = await fetch(`${INGEST_ROUTE}${querySuffix()}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!response.ok) throw new UploadError(response.status)
  return parseStatsResponse(await response.json())
}

async function fetchStats(day: string): Promise<StatsResponse> {
  const tz = encodeURIComponent(timeZoneOf())
  const response = await fetch(`${STATS_ROUTE}?day=${encodeURIComponent(day)}&tz=${tz}`)
  if (!response.ok) throw new Error(`查询失败：${response.status}`)
  return parseStatsResponse(await response.json())
}

function refreshStats(): Promise<void> {
  return fetchStats(dayKeyOf(new Date())).then(
    (stats) => {
      store.setStats(stats)
    },
    () => {
      store.setConnected(false)
    },
  )
}

/**
 * 启动采样与上报，并注册三处界面。
 * @param ctx - 浏览器插件上下文。
 */
export function apply(ctx: Context): void {
  ctx.effect(() => {
    const element = globalThis.document.createElement('style')
    element.dataset.humanTokens = ''
    element.textContent = STYLES
    globalThis.document.head.append(element)
    return () => {
      element.remove()
    }
  }, 'human-tokens: styles')

  const reader = createReader({ document: globalThis.document, window: globalThis.window })

  const uploader = createUploader({
    takePending: () => reader.takePending(),
    commit: (taken) => {
      reader.commit(taken)
    },
    onStats: (stats) => {
      store.setStats(stats)
    },
    onFailure: () => {
      store.setConnected(false)
    },
    send: async (body) => post(body),
    beacon: (body) =>
      navigator.sendBeacon(
        `${INGEST_ROUTE}${querySuffix()}`,
        new Blob([JSON.stringify(body)], { type: 'application/json' }),
      ),
  })
  attachUploader(uploader)

  void refreshStats()
  ctx.effect(() => {
    const timer = globalThis.setInterval(() => {
      void refreshStats()
    }, 60_000)
    return () => {
      globalThis.clearInterval(timer)
    }
  }, 'human-tokens: stats refresh')
  reader.start()
  uploader.start()

  const onLeave = (): void => {
    uploader.flushSync()
  }
  const onVisibility = (): void => {
    if (globalThis.document.visibilityState === 'hidden') onLeave()
  }
  globalThis.addEventListener('pagehide', onLeave)
  globalThis.document.addEventListener('visibilitychange', onVisibility)

  ctx.effect(
    () => () => {
      reader.stop()
      uploader.stop()
      globalThis.removeEventListener('pagehide', onLeave)
      globalThis.document.removeEventListener('visibilitychange', onVisibility)
    },
    'human-tokens: sampler',
  )
  ctx.effect(
    () =>
      ctx.slots.inject('sidebar.footer.action', () =>
        ctx.slots.register(
          {
            name: 'sidebar.footer.action',
            id: 'human-tokens',
            order: 5,
          },
          Footer,
        ),
      ),
    'human-tokens: footer',
  )
  ctx.effect(
    () =>
      ctx.slots.inject('shell.overlay', () =>
        ctx.slots.register(
          {
            name: 'shell.overlay',
            id: 'human-tokens-panel',
          },
          Panel,
        ),
      ),
    'human-tokens: panel',
  )
  ctx.effect(
    () =>
      ctx.slots.inject('conversation.input.dock', () =>
        ctx.slots.register(
          {
            name: 'conversation.input.dock',
            id: 'human-tokens-input',
          },
          InputProbe,
        ),
      ),
    'human-tokens: input probe',
  )
}
