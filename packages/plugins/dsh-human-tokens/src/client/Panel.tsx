import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Charts } from './charts.tsx'
import { compact, duration, percent, shortId, speedText, typingSpeedText } from './format.ts'
import { ArrowDownIcon, ArrowUpIcon, ChartIcon } from './icons.tsx'
import { getSnapshot, store, subscribe } from './instance.ts'
import { DWELL_MS, IDLE_MS, MIN_VISIBLE_PX } from './measure.ts'
import {
  readShareOf,
  readSpeedOf,
  readingTimeOf,
  rereadRateOf,
  rereadSpeedOf,
  typingSpeedOf,
} from './state.ts'
import type { DayStats, SessionStats } from '../stats-contract.ts'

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
 * @param extras - 追加在网格末尾的额外格子。
 */
function metrics(stats: DayStats, extras?: ReactNode) {
  return (
    <div className="ht-grid">
      {cell('回读', compact(stats.rereadHuks))}
      {cell('回读占比', percent(rereadRateOf(stats)), '回读量占总阅读量的比例')}
      {cell(
        '阅读时间',
        duration(readingTimeOf(stats)),
        `页面前台且最近有操作，并且有达到门槛的可见正文时的时长；没有操作超过 ${IDLE_MS / 1000} 秒或输入期间不计入`,
      )}
      {cell('首读速度', speedText(readSpeedOf(stats)), '首读 huk 数除以首读时间')}
      {cell('重读速度', speedText(rereadSpeedOf(stats)), '回读 huk 数除以重读时间')}
      {cell(
        '输入速度',
        typingSpeedText(typingSpeedOf(stats)),
        `人类输入 huk 数除以活跃输入时间 ${duration(stats.typingMs)}`,
      )}
      {cell('会话切换', `${stats.switches} 次`)}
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
    readonly ratio: number | null
  }[],
  empty: string,
) {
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
                {row.ratio === null ? null : (
                  <span className="ht-meter" title="读入占产出的比例">
                    <span style={{ width: `${row.ratio * 100}%` }} />
                  </span>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function sessionRows(sessions: readonly SessionStats[]) {
  return sessions
    .filter((session) => session.readHuks > 0)
    .slice(0, 5)
    .map((session) => ({
      key: session.sessionId,
      name: session.title ?? shortId(session.sessionId),
      meta: `产出 ${compact(session.producedHuks)} huk · ${session.producedMessages} 条`,
      value: session.readHuks,
      title: session.title === null ? session.sessionId : `${session.title} · ${session.sessionId}`,
      ratio: session.producedHuks > 0 ? Math.min(1, session.readHuks / session.producedHuks) : null,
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
                  <span className="ht-heroValue">{compact(today.readHuks)}</span>
                  <span className="ht-heroSub">累计 {compact(total.readHuks)} huk</span>
                </div>
                <div className="ht-heroCell">
                  <span className="ht-heroLabel">
                    <ArrowUpIcon />
                    今日输入
                  </span>
                  <span className="ht-heroValue">{compact(today.typedHuks)}</span>
                  <span className="ht-heroSub">累计 {compact(total.typedHuks)} huk</span>
                </div>
              </div>
              <section className="ht-section">
                <div className="ht-sectionTitle">今日</div>
                {metrics(today)}
              </section>
              <section className="ht-section">
                <div className="ht-sectionTitle">累计</div>
                {metrics(
                  total,
                  <>
                    {cell(
                      'AI 产出',
                      compact(state.stats.producedHuks),
                      '最近 180 天看过的会话里已完成 AI 回复的 huk 总数',
                    )}
                    {cell(
                      '阅读比例',
                      state.stats.producedComplete
                        ? percent(readShareOf(total, state.stats.producedHuks))
                        : '—',
                      state.stats.producedComplete
                        ? '最近 180 天读入除以看过的会话 AI 产出'
                        : '有会话的产出暂时无法读取，分母不完整，暂不展示比例',
                    )}
                  </>,
                )}
              </section>
              {ranking('近两周按会话', sessionRows(state.stats.sessions), '近两周还没有按会话记录')}
            </>
          )}
        </div>
        <div className="ht-dialogFoot">
          统计按可见 huk 与活跃时间估算：中文按字、英文按词；段落停留达到 {DWELL_MS / 1000}{' '}
          秒且露出至少 {MIN_VISIBLE_PX}px 后才开始计入覆盖与时间；无操作超过 {IDLE_MS / 1000}{' '}
          秒暂停阅读计时，输入期间不计入阅读时间。同一会话内相同内容只计一次，fork
          等不同会话各自累计；不计推理、表格与公式；阅读指标与会话标记保留 180 天，段落状态与上报
          批次保留 14 天。
        </div>
      </div>
    </div>,
    globalThis.document.body,
  )
}
