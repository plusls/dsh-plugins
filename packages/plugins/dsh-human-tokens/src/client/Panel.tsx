import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Charts } from './charts.tsx'
import {
  basenameOf,
  compact,
  duration,
  percent,
  shortId,
  speedText,
  tailPathOf,
  typingSpeedText,
} from './format.ts'
import { ArrowDownIcon, ArrowUpIcon, ChartIcon } from './icons.tsx'
import { getSnapshot, store, subscribe } from './instance.ts'
import { IDLE_MS, READ_SPEED } from './measure.ts'
import {
  completionRateOf,
  readShareOf,
  readSpeedOf,
  readingTimeOf,
  rereadRateOf,
  rereadSpeedOf,
  typingSpeedOf,
} from './state.ts'
import type { DayStats, ProjectStats, SessionStats } from '../host/stats.ts'

/** 一格指标。 */
function cell(label: string, value: string, title?: string) {
  return (
    <div className="ht-cell" key={label} title={title ?? label}>
      <span className="ht-cellLabel">{label}</span>
      <span className="ht-cellValue">{value}</span>
    </div>
  )
}

/**
 * 指定统计周期的指标格。读写量放在顶部的大数字卡里，这里不重复。
 * @param stats - 某个周期或累计的读数。
 * @param withMessages - 是否显示消息数，累计视图不展示以保持矮一些。
 * @param extras - 追加在网格末尾的额外格子。
 */
function metrics(stats: DayStats, withMessages: boolean, extras?: ReactNode) {
  return (
    <div className="ht-grid">
      {cell('读完', compact(stats.completedChars))}
      {cell(
        '读完率',
        percent(completionRateOf(stats)),
        '被判断为读完的字符量占读入的比例，受段落长度与可见范围影响，没有通用健康区间',
      )}
      {cell('回读', compact(stats.rereadChars))}
      {cell('回读占比', percent(rereadRateOf(stats)), '回读量占已读完内容的比例')}
      {cell('重读次数', `${stats.revisits} 次`)}
      {cell(
        '阅读时间',
        duration(readingTimeOf(stats)),
        `页面前台且有操作迹象、还有可读内容时的时长；没有操作超过 ${IDLE_MS / 1000} 秒或可见内容全部读满时暂停`,
      )}
      {cell(
        '读速',
        speedText(readSpeedOf(stats)),
        `有效推进速度：读入除以首次阅读时间，按可见字符分摊活跃时间；最多 ${READ_SPEED} huk/秒，不是真实阅读速度`,
      )}
      {cell('回读速度', speedText(rereadSpeedOf(stats)), '回读除以回读时间，含义与读速相同')}
      {cell(
        '输入速度',
        typingSpeedText(typingSpeedOf(stats)),
        `人类输入除以活跃输入时间 ${duration(stats.activeTypingMs)}`,
      )}
      {cell('会话切换', `${stats.switches} 次`)}
      {withMessages ? cell('消息数', String(stats.messages)) : null}
      {extras}
    </div>
  )
}

/**
 * 行列出来源排行，右侧带占比条。
 * @param title - 分组标题。
 * @param rows - 已经排好的行数据。
 * @param empty - 没有数据时的提示。
 */
function ranking(
  title: string,
  rows: readonly {
    readonly key: string
    readonly name: string
    readonly meta: string
    readonly value: number
    readonly title: string
  }[],
  empty: string,
) {
  const max = Math.max(...rows.map((row) => row.value), 1)
  return (
    <section className="ht-section">
      <div className="ht-sectionTitle">{title}</div>
      {rows.length === 0 ? (
        <div className="ht-empty">{empty}</div>
      ) : (
        <ul className="ht-list">
          {rows.map((row) => (
            <li className="ht-listRow" key={row.key}>
              <div className="ht-listMain">
                <span className="ht-listName" title={row.title}>
                  {row.name}
                </span>
                <span className="ht-listMeta">{row.meta}</span>
              </div>
              <div className="ht-listSide">
                <span className="ht-listValue">{compact(row.value)}</span>
                <span className="ht-meter">
                  <span style={{ width: `${(row.value / max) * 100}%` }} />
                </span>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function projectRows(projects: readonly ProjectStats[]) {
  return projects.slice(0, 5).map((project) => ({
    key: project.project,
    name: tailPathOf(project.project),
    meta: `${project.messages} 条消息 · ${project.sessions} 个会话`,
    value: project.readChars,
    title: project.project,
  }))
}

function sessionRows(sessions: readonly SessionStats[]) {
  return sessions.slice(0, 5).map((session) => ({
    key: session.sessionId,
    name:
      session.project === ''
        ? shortId(session.sessionId)
        : `${basenameOf(session.project)} ${shortId(session.sessionId)}`,
    meta: session.project === '' ? '项目未记录' : session.project,
    value: session.readChars,
    title: `${session.project} ${session.sessionId}`.trim(),
  }))
}

/**
 * 明细面板。所有读数都来自 Host，浏览器只做展示；图表视图复用同一份汇总。
 * 面板挂在 document.body 上，避免被 shell.overlay 的层级限制压到抽屉遮罩下面。
 */
export function Panel() {
  const state = useSyncExternalStore(subscribe, getSnapshot)
  const [view, setView] = useState<'detail' | 'chart'>('detail')
  const dialogRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!state.open) return undefined
    const previous =
      globalThis.document.activeElement instanceof HTMLElement
        ? globalThis.document.activeElement
        : null
    dialogRef.current?.focus()
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      store.toggle(false)
    }
    globalThis.document.addEventListener('keydown', onKey)
    return () => {
      globalThis.document.removeEventListener('keydown', onKey)
      previous?.focus()
    }
  }, [state.open])
  if (!state.open) return null
  const today = state.stats.today
  const total = state.stats.total
  return createPortal(
    <div className="ht-root">
      <div
        className="ht-mask"
        onClick={() => {
          store.toggle(false)
        }}
      />
      <div
        className="ht-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="huken 阅读统计"
        tabIndex={-1}
        ref={dialogRef}
      >
        <div className="ht-head">
          <span className="ht-title">
            <ChartIcon />
            huken
          </span>
          <div className="ht-tabs" role="group" aria-label="视图">
            {(['detail', 'chart'] as const).map((tab) => (
              <button
                key={tab}
                type="button"
                className="ht-tab"
                aria-pressed={view === tab}
                data-active={view === tab}
                onClick={() => {
                  setView(tab)
                }}
              >
                {tab === 'detail' ? '明细' : '图表'}
              </button>
            ))}
          </div>
        </div>
        <div className="ht-rule" />
        <div className="ht-body">
          {state.connected ? null : (
            <div className="ht-banner" role="status">
              与 Host 的连接中断，读数可能已经落后。
            </div>
          )}
          {view === 'chart' ? (
            <Charts slots={state.stats.slots} days={state.stats.days} today={state.stats.day} />
          ) : (
            <>
              <div className="ht-hero">
                <div className="ht-heroCell">
                  <span className="ht-heroLabel">
                    <ArrowDownIcon />
                    今日读入
                  </span>
                  <span className="ht-heroValue">{compact(today.readChars)}</span>
                  <span className="ht-heroSub">累计 {compact(total.readChars)}</span>
                </div>
                <div className="ht-heroCell">
                  <span className="ht-heroLabel">
                    <ArrowUpIcon />
                    今日输入
                  </span>
                  <span className="ht-heroValue">{compact(today.typedChars)}</span>
                  <span className="ht-heroSub">累计 {compact(total.typedChars)}</span>
                </div>
              </div>
              <section className="ht-section">
                <div className="ht-sectionTitle">今日</div>
                {metrics(today, true)}
              </section>
              <section className="ht-section">
                <div className="ht-sectionTitle">累计</div>
                {metrics(
                  total,
                  false,
                  <>
                    {cell(
                      'AI 产出',
                      compact(state.stats.producedChars),
                      '插件见过的已完成 AI 回复的字符总数',
                    )}
                    {cell(
                      '已读占比',
                      percent(readShareOf(total, state.stats.producedChars)),
                      '累计读入除以 AI 产出',
                    )}
                  </>,
                )}
              </section>
              {ranking('近两周按项目', projectRows(state.stats.projects), '近两周还没有按项目记录')}
              {ranking('近两周按会话', sessionRows(state.stats.sessions), '近两周还没有按会话记录')}
            </>
          )}
        </div>
        <div className="ht-dialogFoot">
          统计按可见字符与活跃时间估算：无操作超过 {IDLE_MS / 1000}{' '}
          秒或可见内容全部读满时暂停计时，每段读入上限是它露出过的部分；同一内容跨 fork
          与设备只计一次，不计推理、表格、公式与图片，读速最多 {READ_SPEED} huk/秒。
        </div>
      </div>
    </div>,
    globalThis.document.body,
  )
}
