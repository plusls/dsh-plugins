/**
 * human-tokens 的浏览器半：采样聊天区的阅读进度，定期把增量送到 Host，并把 Host 的汇总显示出来。
 *
 * 浏览器不判断「这是第几次读」，它只知道每个段落的进度条走到哪里；所有语义判断都在 Host。
 *
 * @module client/index
 */

import type { Context } from '@deepseek-ai/cordis'
import type { DayStats, StatsResponse } from '../host/stats.ts'
import { loadProgress, saveProgress } from './cache.ts'
import { Footer } from './Footer.tsx'
import { InputProbe } from './InputProbe.tsx'
import { attachUploader, store } from './instance.ts'
import { Panel } from './Panel.tsx'
import { createReader } from './reader.ts'
import { createUploader, INGEST_ROUTE, STATS_ROUTE, UploadError } from './upload.ts'
import { STYLES } from './styles.ts'
import { dayKeyOf } from './time.ts'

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

function fieldOf(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null ? Reflect.get(value, name) : undefined
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function textOf(value: unknown, name: string): string {
  const text = fieldOf(value, name)
  return typeof text === 'string' ? text : ''
}

function dayFrom(value: unknown): DayStats {
  return {
    readChars: count(fieldOf(value, 'readChars')),
    completedChars: count(fieldOf(value, 'completedChars')),
    rereadChars: count(fieldOf(value, 'rereadChars')),
    typedChars: count(fieldOf(value, 'typedChars')),
    activeReadMs: count(fieldOf(value, 'activeReadMs')),
    activeRereadMs: count(fieldOf(value, 'activeRereadMs')),
    activeTypingMs: count(fieldOf(value, 'activeTypingMs')),
    messages: count(fieldOf(value, 'messages')),
    revisits: count(fieldOf(value, 'revisits')),
    switches: count(fieldOf(value, 'switches')),
  }
}

/**
 * 校验 Host 返回的汇总。Host 是同一个进程里的服务端，但仍然逐字段读取，
 * 免得接口改动后界面显示成 undefined。
 * @param value - 已解析的响应。
 * @returns 可用的汇总。
 */
function statsFrom(value: unknown): StatsResponse {
  const rawDays = fieldOf(value, 'days')
  const rawSlots = fieldOf(value, 'slots')
  const rawSessions = fieldOf(value, 'sessions')
  const rawProjects = fieldOf(value, 'projects')
  return {
    day: textOf(value, 'day'),
    today: dayFrom(fieldOf(value, 'today')),
    total: dayFrom(fieldOf(value, 'total')),
    producedChars: count(fieldOf(value, 'producedChars')),
    days: Array.isArray(rawDays)
      ? rawDays.map((row) => ({ day: textOf(row, 'day'), ...dayFrom(row) }))
      : [],
    slots: Array.isArray(rawSlots)
      ? rawSlots.map((row) => ({
          slot: count(fieldOf(row, 'slot')),
          readChars: count(fieldOf(row, 'readChars')),
          rereadChars: count(fieldOf(row, 'rereadChars')),
          typedChars: count(fieldOf(row, 'typedChars')),
          activeReadMs: count(fieldOf(row, 'activeReadMs')),
          activeRereadMs: count(fieldOf(row, 'activeRereadMs')),
          activeTypingMs: count(fieldOf(row, 'activeTypingMs')),
          switches: count(fieldOf(row, 'switches')),
        }))
      : [],
    sessions: Array.isArray(rawSessions)
      ? rawSessions.map((row) => ({
          sessionId: textOf(row, 'sessionId'),
          project: textOf(row, 'project'),
          readChars: count(fieldOf(row, 'readChars')),
          completedChars: count(fieldOf(row, 'completedChars')),
          messages: count(fieldOf(row, 'messages')),
          lastAt: count(fieldOf(row, 'lastAt')),
        }))
      : [],
    projects: Array.isArray(rawProjects)
      ? rawProjects.map((row) => ({
          project: textOf(row, 'project'),
          readChars: count(fieldOf(row, 'readChars')),
          messages: count(fieldOf(row, 'messages')),
          sessions: count(fieldOf(row, 'sessions')),
          lastAt: count(fieldOf(row, 'lastAt')),
        }))
      : [],
  }
}

async function post(body: unknown): Promise<unknown> {
  const response = await fetch(INGEST_ROUTE, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!response.ok) throw new UploadError(response.status)
  const json: unknown = await response.json()
  return fieldOf(json, 'stats')
}

/**
 * 按浏览器自己的日期取汇总。Host 用传入的日期查询，两端时区不同也不会把桶标到别的日子。
 * @param day - 本地日期键。
 * @returns 汇总。
 */
async function fetchStats(day: string): Promise<StatsResponse> {
  const response = await fetch(`${STATS_ROUTE}?day=${encodeURIComponent(day)}`)
  if (!response.ok) throw new Error(`查询失败：${response.status}`)
  const json: unknown = await response.json()
  return statsFrom(fieldOf(json, 'stats'))
}

/** 按浏览器当前日期取一次汇总并写入界面状态。 */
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
  // 样式按插件注入一次，组件只挂类名。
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
  reader.restoreProgress(loadProgress())

  const uploader = createUploader({
    takePending: () => reader.takePending(),
    commit: (taken) => {
      reader.commit(taken)
    },
    onStats: (stats) => {
      store.setStats(statsFrom(stats))
    },
    onFailure: () => {
      store.setConnected(false)
    },
    send: async (body) => post(body),
    beacon: (body) =>
      navigator.sendBeacon(
        INGEST_ROUTE,
        new Blob([JSON.stringify(body)], { type: 'application/json' }),
      ),
  })
  attachUploader(uploader)

  void refreshStats()
  // 页面空闲跨过午夜时没有新的上报批次来更新汇总，定时刷新让「今日」自然翻页。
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

  // 页面卸载时普通 fetch 会被取消，只有 beacon 能保证发出去，
  // 所以先存进度再同步发送，避免刷新后进度已推进但增量没上报。
  const onLeave = (): void => {
    uploader.flushSync()
    saveProgress(reader.snapshot())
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
