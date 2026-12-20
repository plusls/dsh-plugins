/** 会话输入框下方统计栏里的 Magpie pill 和明细弹层。 */

import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import type { CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import type {
  MagpieSnapshot,
  ProviderUsageSeries,
  QuotaCardView,
  QuotaWindowView,
  UsageDay,
} from '../shared.ts'
import {
  compactTokens,
  costText,
  dayLabel,
  formatClock,
  formatDateTime,
  percentText,
  resetText,
  sumDays,
  todayOf,
  toneForPercent,
  totalOf,
  usedPercentOf,
  windowLabel,
  isTodayDay,
  type Tone,
} from './format.ts'
import { GaugeIcon, RefreshIcon } from './icons.tsx'
import { store, type StoreSnapshot } from './store.ts'
import type { UiTranslate } from './ui-locales.ts'

interface WithText {
  readonly t: UiTranslate
}

function Meter({ percent, tone }: { readonly percent: number; readonly tone: Tone }) {
  return (
    <span className="mps-meter" data-tone={tone} aria-hidden="true">
      <span style={{ width: percent.toFixed(1) + '%' }} />
    </span>
  )
}

function Alert({ title, detail }: { readonly title?: string; readonly detail: string }) {
  return (
    <div className="mps-alert" role="alert">
      {title === undefined ? null : <span className="mps-alertTitle">{title}</span>}
      <span className="mps-alertDetail">{detail}</span>
    </div>
  )
}

function WindowRow({
  window,
  now,
  t,
}: { readonly window: QuotaWindowView; readonly now: number } & WithText) {
  const used = usedPercentOf(window)
  const tone = toneForPercent(window.remaining)
  const detail = resetText(window, now, t)
  const meta: string[] = []
  if (window.display !== null && !window.text) meta.push(window.display)
  if (!window.text && !window.unlimited && window.remaining !== null) {
    meta.push(t('remaining', { percent: percentText(window.remaining) }))
  }
  if (detail !== null) meta.push(detail)
  const meterPercent = !window.unlimited && !window.text ? used : null
  return (
    <div className="mps-window">
      <div className="mps-windowHead">
        <span className="mps-windowName">{windowLabel(window.name, t)}</span>
        <span className="mps-windowValue" data-tone={tone}>
          {window.unlimited
            ? t('unlimited')
            : window.text || used === null
              ? (window.display ?? '—')
              : t('used', { percent: percentText(used) })}
        </span>
      </div>
      {meterPercent === null ? null : <Meter percent={meterPercent} tone={tone} />}
      {meta.length === 0 ? null : (
        <div className="mps-windowMeta">
          {meta.map((part) => (
            <span key={part}>{part}</span>
          ))}
        </div>
      )}
    </div>
  )
}

function QuotaCard({
  card,
  now,
  t,
}: { readonly card: QuotaCardView; readonly now: number } & WithText) {
  const meta = [card.plan, card.account].filter(
    (part): part is string => part !== null && part !== '',
  )
  const readTitle =
    card.readAt === null ? undefined : t('readAt', { time: formatDateTime(card.readAt) })
  return (
    <section className="mps-card" title={readTitle}>
      <div className="mps-cardHead">
        <span className="mps-cardName">{card.name}</span>
        {meta.length === 0 ? null : <span className="mps-cardMeta">{meta.join(' · ')}</span>}
      </div>
      {card.error === null ? null : <div className="mps-cardError">{card.error}</div>}
      {card.balance === null ? null : (
        <div className="mps-balance">{t('balance', { amount: card.balance })}</div>
      )}
      {card.windows.map((window, index) => (
        <WindowRow
          key={card.provider + '-' + String(index) + '-' + window.name}
          window={window}
          now={now}
          t={t}
        />
      ))}
      {card.windows.length === 0 && card.balance === null && card.error === null ? (
        <div className="mps-emptyLine">{t('noWindows')}</div>
      ) : null}
    </section>
  )
}

function BarColumn({
  day,
  max,
  active,
  onActivate,
  t,
}: {
  readonly day: UsageDay
  readonly max: number
  readonly active: boolean
  readonly onActivate: () => void
} & WithText) {
  const total = totalOf(day)
  const shareOf = (value: number): number => (max === 0 ? 0 : (value / max) * 100)
  return (
    <div
      className="mps-barCol"
      data-active={active}
      role="button"
      aria-pressed={active}
      aria-label={dayLabel(day.time) + ' ' + t('tooltipTotal', { total: compactTokens(total) })}
      tabIndex={0}
      onMouseEnter={onActivate}
      onFocus={onActivate}
      onClick={onActivate}
    >
      <span className="mps-barValue">{compactTokens(total)}</span>
      <div className="mps-bar" data-empty={total === 0}>
        {day.output > 0 ? (
          <span
            className="mps-barOutput"
            style={{ height: shareOf(day.output).toFixed(2) + '%' }}
          />
        ) : null}
        {day.input > 0 ? (
          <span className="mps-barInput" style={{ height: shareOf(day.input).toFixed(2) + '%' }} />
        ) : null}
        {day.cacheWrite > 0 ? (
          <span
            className="mps-barCacheWrite"
            style={{ height: shareOf(day.cacheWrite).toFixed(2) + '%' }}
          />
        ) : null}
        {day.cacheRead > 0 ? (
          <span
            className="mps-barCacheRead"
            style={{ height: shareOf(day.cacheRead).toFixed(2) + '%' }}
          />
        ) : null}
      </div>
      <span className="mps-barDate">{dayLabel(day.time)}</span>
    </div>
  )
}

function DayReadout({ day, now, t }: { readonly day: UsageDay; readonly now: number } & WithText) {
  const sameDay = isTodayDay(day.time, now)
  return (
    <div className="mps-chartReadout">
      <span className="mps-chartReadoutMain">
        {dayLabel(day.time) +
          (sameDay ? t('tooltipTodaySuffix') : '') +
          ' · ' +
          t('tooltipTotal', { total: compactTokens(totalOf(day)) })}
      </span>
      <span>
        {t('tooltipInputOutput', {
          input: compactTokens(day.input),
          output: compactTokens(day.output),
        })}
      </span>
      <span>
        {t('tooltipCache', {
          cacheRead: compactTokens(day.cacheRead),
          cacheWrite: compactTokens(day.cacheWrite),
        })}
      </span>
      <span>
        {t('tooltipReasoning', { reasoning: compactTokens(day.reasoning), calls: day.calls })}
      </span>
      <span>{t('tooltipCost', { cost: costText(day.cost) })}</span>
    </div>
  )
}

function DayChart({
  days,
  range,
  now,
  compact = false,
  label,
  t,
}: {
  readonly days: readonly UsageDay[]
  readonly range: 7 | 30
  readonly now: number
  readonly compact?: boolean
  readonly label: string
} & WithText) {
  const shown = days.slice(-range)
  const [picked, setPicked] = useState<string | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    const scroller = scrollRef.current
    if (scroller === null) return
    scroller.scrollLeft = scroller.scrollWidth
  }, [range, shown.length])
  if (shown.length === 0) return <p className="mps-state">{t('noDailyData')}</p>
  const max = Math.max(...shown.map(totalOf), 0)
  const activeDay = shown.find((day) => day.time === picked) ?? shown[shown.length - 1]
  return (
    <div
      className={'mps-chart' + (compact ? ' mps-chartCompact' : '')}
      role="group"
      aria-label={label}
    >
      <div className="mps-chartScroller" ref={scrollRef}>
        <div className="mps-bars">
          {shown.map((day) => (
            <BarColumn
              key={day.time}
              day={day}
              max={max}
              active={day.time === activeDay?.time}
              onActivate={() => {
                setPicked(day.time)
              }}
              t={t}
            />
          ))}
        </div>
      </div>
      {max === 0 ? <div className="mps-chartEmpty">{t('noPeriodUsage')}</div> : null}
      {activeDay === undefined ? null : <DayReadout day={activeDay} now={now} t={t} />}
    </div>
  )
}

function UsageSection({
  days,
  providers,
  providerError,
  range,
  onRange,
  now,
  t,
}: {
  readonly days: readonly UsageDay[]
  readonly providers: readonly ProviderUsageSeries[]
  readonly providerError: string | null
  readonly range: 7 | 30
  readonly onRange: (range: 7 | 30) => void
  readonly now: number
} & WithText) {
  const shown = days.slice(-range)
  const today = todayOf(days, now)
  const totals = sumDays(shown)
  const todayDetail =
    today === undefined
      ? t('noToday')
      : t('todayDetail', {
          cacheRead: compactTokens(today.cacheRead),
          cacheWrite: compactTokens(today.cacheWrite),
          reasoning: compactTokens(today.reasoning),
          calls: today.calls,
        })
  return (
    <section className="mps-section">
      <div className="mps-sectionHead">
        <span className="mps-sectionTitle">{t('usageTitle')}</span>
        <div className="mps-ranges" role="group" aria-label={t('periodGroupAria')}>
          {([7, 30] as const).map((value) => (
            <button
              key={value}
              type="button"
              className="mps-range"
              aria-pressed={range === value}
              data-active={range === value}
              onClick={() => {
                onRange(value)
              }}
            >
              {t('rangeDays', { days: value })}
            </button>
          ))}
        </div>
      </div>
      <div className="mps-todayLabel">{t('todayLabel')}</div>
      <div className="mps-todayGrid">
        <div className="mps-todayCell">
          <span className="mps-todayLabel">{t('totalLabel')}</span>
          <span className="mps-todayValue">
            {today === undefined ? '—' : compactTokens(totalOf(today))}
          </span>
        </div>
        <div className="mps-todayCell">
          <span className="mps-todayLabel">{t('inputLabel')}</span>
          <span className="mps-todayValue">
            {today === undefined ? '—' : compactTokens(today.input)}
          </span>
        </div>
        <div className="mps-todayCell">
          <span className="mps-todayLabel">{t('outputLabel')}</span>
          <span className="mps-todayValue">
            {today === undefined ? '—' : compactTokens(today.output)}
          </span>
        </div>
        <div className="mps-todayCell">
          <span className="mps-todayLabel">{t('costLabel')}</span>
          <span className="mps-todayValue">{today === undefined ? '—' : costText(today.cost)}</span>
        </div>
      </div>
      <div className="mps-todayDetail">{todayDetail}</div>
      <div className="mps-charts">
        <div className="mps-chartBlock">
          <div className="mps-chartHead">
            <span className="mps-chartName">{t('chartTotal')}</span>
            <span className="mps-chartTotal">{compactTokens(totalOf(totals))}</span>
          </div>
          <DayChart
            days={days}
            range={range}
            now={now}
            label={t('chartTotalAria', { days: range })}
            t={t}
          />
        </div>
        {providers.map((provider) => {
          const providerTotals = sumDays(provider.days.slice(-range))
          return (
            <div className="mps-chartBlock" key={provider.provider}>
              <div className="mps-chartHead">
                <span className="mps-chartName">{provider.name}</span>
                <span className="mps-chartTotal">{compactTokens(totalOf(providerTotals))}</span>
              </div>
              <DayChart
                days={provider.days}
                range={range}
                now={now}
                compact
                label={t('providerChartAria', { days: range, provider: provider.name })}
                t={t}
              />
            </div>
          )
        })}
      </div>
      {providerError === null ? null : (
        <p className="mps-state">{t('providerErrorNote', { error: providerError })}</p>
      )}
      <div className="mps-periodTotals">
        <span>{t('periodNear', { days: range })}</span>
        <span>
          {t('periodTotals', {
            total: compactTokens(totalOf(totals)),
            input: compactTokens(totals.input),
            output: compactTokens(totals.output),
            cost: costText(totals.cost),
          })}
        </span>
      </div>
      <div className="mps-legend" aria-hidden="true">
        <span>
          <i className="mps-swatch mps-swatchOutput" />
          {t('outputLabel')}
        </span>
        <span>
          <i className="mps-swatch mps-swatchInput" />
          {t('inputLabel')}
        </span>
        <span>
          <i className="mps-swatch mps-swatchCacheWrite" />
          {t('cacheWriteLabel')}
        </span>
        <span>
          <i className="mps-swatch mps-swatchCacheRead" />
          {t('cacheReadLabel')}
        </span>
      </div>
    </section>
  )
}

function ReadyBody({
  snapshot,
  now,
  range,
  onRange,
  busy,
  onRefresh,
  staleError,
  t,
}: {
  readonly snapshot: MagpieSnapshot
  readonly now: number
  readonly range: 7 | 30
  readonly onRange: (range: 7 | 30) => void
  readonly busy: boolean
  readonly onRefresh: () => void
  readonly staleError: string | null
} & WithText) {
  return (
    <>
      {staleError === null ? null : (
        <Alert title={t('alertRefreshFailed')} detail={t('staleDetail', { error: staleError })} />
      )}
      {snapshot.quotaError === null ? null : (
        <Alert title={t('alertQuotaUnavailable')} detail={snapshot.quotaError} />
      )}
      {snapshot.quotas === null ? null : snapshot.quotas.cards.length === 0 ? (
        <p className="mps-state">{t('noCards')}</p>
      ) : (
        <section className="mps-section">
          <div className="mps-sectionHead">
            <span className="mps-sectionTitle">{t('quotaTitle')}</span>
          </div>
          {snapshot.quotas.cards.map((card, index) => (
            <QuotaCard key={card.provider + '-' + String(index)} card={card} now={now} t={t} />
          ))}
        </section>
      )}
      {snapshot.usageError === null ? null : (
        <Alert title={t('alertUsageUnavailable')} detail={snapshot.usageError} />
      )}
      {snapshot.usage === null ? null : (
        <UsageSection
          days={snapshot.usage.days}
          providers={snapshot.usage.providers}
          providerError={snapshot.usage.providerError}
          range={range}
          onRange={onRange}
          now={now}
          t={t}
        />
      )}
      <div className="mps-dialogFooter">
        <span>
          {snapshot.fetchedAt === ''
            ? ''
            : t('footerUpdated', { time: formatClock(snapshot.fetchedAt) })}
        </span>
        <RefreshButton busy={busy} onClick={onRefresh} t={t} />
      </div>
    </>
  )
}

function RefreshButton({
  busy,
  onClick,
  t,
}: {
  readonly busy: boolean
  readonly onClick: () => void
} & WithText) {
  return (
    <button
      type="button"
      className="mps-refresh"
      aria-disabled={busy ? 'true' : undefined}
      onClick={() => {
        if (!busy) onClick()
      }}
    >
      <RefreshIcon busy={busy} />
      <span>{busy ? t('refreshing') : t('refresh')}</span>
    </button>
  )
}

type LoadedState = Exclude<StoreSnapshot['state'], { kind: 'loading' }>

function pillView(
  state: LoadedState,
  t: UiTranslate,
): {
  label: string
  description: string
  tone: Tone | undefined
} {
  if (state.kind === 'error') {
    return {
      label: t('pillUnavailable'),
      tone: 'danger',
      description: t('descFailed', { message: state.message }),
    }
  }
  const snapshot = state.snapshot
  const usageUnavailable = snapshot.usage === null || snapshot.usageError !== null
  const today = snapshot.usage === null ? undefined : todayOf(snapshot.usage.days)
  const label = usageUnavailable
    ? t('pillUsageUnavailable')
    : today === undefined
      ? t('pillTodayEmpty')
      : t('pillToday', { value: compactTokens(totalOf(today)) })
  const descriptions: string[] = []
  if (today !== undefined) {
    descriptions.push(
      t('descToday', {
        input: compactTokens(today.input),
        output: compactTokens(today.output),
        cache: compactTokens(today.cacheRead),
        cacheWrite: compactTokens(today.cacheWrite),
        cost: costText(today.cost),
      }),
    )
  } else if (snapshot.usage !== null) {
    descriptions.push(t('descNoToday'))
  }
  if (usageUnavailable) {
    descriptions.push(t('descUsageUnavailable', { error: snapshot.usageError ?? t('descNoData') }))
  }
  if (state.error !== null) descriptions.push(t('descRefreshFailed', { error: state.error }))
  descriptions.push(t('descOpen'))
  const tone: Tone | undefined = usageUnavailable
    ? 'danger'
    : state.error !== null
      ? 'warning'
      : undefined
  return { label, description: descriptions.join('；'), tone }
}

export function MagpiePill({ t }: WithText) {
  const { state, busy } = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const [open, setOpen] = useState(false)
  const [range, setRange] = useState<7 | 30>(7)
  const [now, setNow] = useState(() => Date.now())
  const rootRef = useRef<HTMLSpanElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const buttonRef = useRef<HTMLButtonElement | null>(null)
  const anchorName = '--dsh-mps-' + useId().replace(/[^\w-]/g, '')
  const dialogId = useId()

  useEffect(() => {
    if (!open) return undefined
    const inside = (target: EventTarget | null): boolean =>
      target instanceof Node &&
      (rootRef.current?.contains(target) === true || panelRef.current?.contains(target) === true)
    const onPointerDown = (event: PointerEvent): void => {
      if (!inside(event.target)) setOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      setOpen(false)
      buttonRef.current?.focus()
    }
    globalThis.document.addEventListener('pointerdown', onPointerDown, true)
    globalThis.document.addEventListener('keydown', onKeyDown)
    return () => {
      globalThis.document.removeEventListener('pointerdown', onPointerDown, true)
      globalThis.document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  useEffect(() => {
    if (open) panelRef.current?.focus()
  }, [open])

  useEffect(() => {
    if (!open) return undefined
    setNow(Date.now())
    const timer = globalThis.setInterval(() => {
      setNow(Date.now())
    }, 30_000)
    return () => {
      globalThis.clearInterval(timer)
    }
  }, [open])

  if (state.kind === 'loading') return null
  const message = pillView(state, t)
  const accessibleName = message.label + ': ' + message.description
  const rootStyle = { anchorName } as CSSProperties
  const panelStyle = { positionAnchor: anchorName } as CSSProperties

  return (
    <>
      <span
        ref={rootRef}
        className="mps-anchor"
        data-composer-stat="magpie-stats"
        style={rootStyle}
      >
        <button
          ref={buttonRef}
          type="button"
          className="mps-pill"
          data-tone={message.tone}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={open ? dialogId : undefined}
          aria-label={accessibleName}
          title={accessibleName}
          onClick={() => {
            const next = !open
            setOpen(next)
            if (next) {
              setNow(Date.now())
              store.refresh(false)
            }
          }}
        >
          <span className="mps-pillIcon" data-tone={message.tone}>
            <GaugeIcon size={14} />
          </span>
          <span className="mps-pillLabel" aria-hidden="true">
            {message.label}
          </span>
        </button>
      </span>
      {open
        ? createPortal(
            <div
              ref={panelRef}
              id={dialogId}
              className="mps-dialog"
              role="dialog"
              aria-label={t('dialogTitle')}
              tabIndex={-1}
              style={panelStyle}
            >
              <div className="mps-dialogHeader">
                <span className="mps-dialogTitle">
                  <GaugeIcon size={14} />
                  <span>Magpie</span>
                </span>
              </div>
              <div className="mps-dialogRule" aria-hidden="true" />
              <div className="mps-dialogBody">
                {state.kind === 'error' ? (
                  <>
                    <Alert title={t('pillUnavailable')} detail={state.message} />
                    <div className="mps-dialogFooter">
                      <span />
                      <RefreshButton
                        busy={busy}
                        onClick={() => {
                          store.refresh(true)
                        }}
                        t={t}
                      />
                    </div>
                  </>
                ) : (
                  <ReadyBody
                    snapshot={state.snapshot}
                    now={now}
                    range={range}
                    onRange={setRange}
                    busy={busy}
                    onRefresh={() => {
                      store.refresh(true)
                    }}
                    staleError={state.error}
                    t={t}
                  />
                )}
              </div>
            </div>,
            globalThis.document.body,
          )
        : null}
    </>
  )
}
