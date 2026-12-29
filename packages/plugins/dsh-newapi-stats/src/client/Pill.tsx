/** 会话输入框下方统计栏里的 New API pill 和明细弹层。 */

import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import type { CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import type {
  BalanceView,
  ChannelQuotaCardView,
  ChannelQuotaWindowView,
  CurrencyView,
  ModelUsageSeries,
  NewApiSnapshot,
  UsageDay,
} from '../shared.ts'
import {
  amountText,
  compactTokens,
  dayLabel,
  formatDateTime,
  formatClock,
  isTodayDay,
  moneyText,
  otherOf,
  percentText,
  quotaTone,
  resetText,
  sumDays,
  todayOf,
  totalOf,
} from './format.ts'
import { GaugeIcon, RefreshIcon } from './icons.tsx'
import { store, type ChannelQuotasStateView, type StoreSnapshot } from './store.ts'
import type { UiTranslate } from './ui-locales.ts'

interface WithText {
  readonly t: UiTranslate
}

/** 模型图表默认展示的数量，其余模型可展开查看。 */
const VISIBLE_MODEL_CHARTS = 5

function Alert({ title, detail }: { readonly title?: string; readonly detail: string }) {
  return (
    <div className="nps-alert" role="alert">
      {title === undefined ? null : <span className="nps-alertTitle">{title}</span>}
      <span className="nps-alertDetail">{detail}</span>
    </div>
  )
}

function BalanceCard({
  balance,
  currency,
  t,
}: {
  readonly balance: BalanceView
  readonly currency: CurrencyView
} & WithText) {
  const meta: string[] = []
  if (balance.displayName !== null && balance.displayName !== balance.username) {
    meta.push(balance.displayName)
  }
  if (balance.group !== null) meta.push(balance.group)
  return (
    <div className="nps-card">
      <div className="nps-cardHead">
        <span className="nps-cardName">{balance.username}</span>
        {meta.length === 0 ? null : <span className="nps-cardMeta">{meta.join(' · ')}</span>}
      </div>
      <div className="nps-balanceGrid">
        <div className="nps-balanceItem">
          <span className="nps-balanceLabel">{t('remainingLabel')}</span>
          <span className="nps-balanceValue">{moneyText(balance.remainingUsd, currency)}</span>
        </div>
        <div className="nps-balanceItem">
          <span className="nps-balanceLabel">{t('usedLabel')}</span>
          <span className="nps-balanceValue">{moneyText(balance.usedUsd, currency)}</span>
        </div>
        <div className="nps-balanceItem">
          <span className="nps-balanceLabel">{t('requestsLabel')}</span>
          <span className="nps-balanceValue">{String(balance.requestCount)}</span>
        </div>
      </div>
    </div>
  )
}

function QuotaWindowRow({
  window,
  now,
  t,
}: { readonly window: ChannelQuotaWindowView; readonly now: number } & WithText) {
  const tone = quotaTone(window.usedPercent)
  const reset = resetText(window, now, t)
  const meta: string[] = []
  if (window.used !== null && window.limit !== null) {
    const amount =
      t('channelQuotaUsedAmount', {
        used: amountText(window.used),
        limit: amountText(window.limit),
      }) + (window.unit === null ? '' : ' ' + window.unit)
    meta.push(amount)
  }
  if (reset !== null) meta.push(reset)
  return (
    <div className="nps-quotaWindow">
      <div className="nps-quotaWindowHead">
        <span className="nps-quotaWindowName">{window.name}</span>
        <span className="nps-quotaWindowValue" data-tone={tone}>
          {window.usedPercent === null
            ? '—'
            : t('channelQuotaUsed', { percent: percentText(window.usedPercent) })}
        </span>
      </div>
      {window.usedPercent === null ? null : (
        <span className="nps-quotaMeter" data-tone={tone} aria-hidden="true">
          <span style={{ width: window.usedPercent.toFixed(1) + '%' }} />
        </span>
      )}
      {meta.length === 0 ? null : (
        <div className="nps-quotaWindowMeta">
          {meta.map((part) => (
            <span key={part}>{part}</span>
          ))}
        </div>
      )}
    </div>
  )
}

function ChannelQuotaCard({
  card,
  now,
  t,
}: { readonly card: ChannelQuotaCardView; readonly now: number } & WithText) {
  const readTitle =
    card.readAt === null
      ? undefined
      : t('channelQuotaReadAt', { time: formatDateTime(card.readAt) })
  return (
    <section className="nps-quotaCard" title={readTitle}>
      <div className="nps-cardHead">
        <span className="nps-cardName">{card.name}</span>
        {card.plan === null ? null : <span className="nps-cardMeta">{card.plan}</span>}
      </div>
      {card.error === null ? null : <div className="nps-quotaCardError">{card.error}</div>}
      {card.windows.map((window, index) => (
        <QuotaWindowRow
          key={card.id + '-' + String(index) + '-' + window.name}
          window={window}
          now={now}
          t={t}
        />
      ))}
      {card.windows.length === 0 && card.error === null ? (
        <div className="nps-quotaEmpty">{t('channelQuotaNoWindows')}</div>
      ) : null}
    </section>
  )
}

function ChannelQuotaSection({
  cards,
  now,
  t,
}: { readonly cards: readonly ChannelQuotaCardView[]; readonly now: number } & WithText) {
  return (
    <section className="nps-section">
      <div className="nps-sectionHead">
        <span className="nps-sectionTitle">{t('channelQuotaTitle')}</span>
      </div>
      {cards.length === 0 ? (
        <p className="nps-state">{t('channelQuotaEmpty')}</p>
      ) : (
        cards.map((card) => <ChannelQuotaCard key={card.id} card={card} now={now} t={t} />)
      )}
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
      className="nps-barCol"
      data-active={active}
      role="button"
      aria-pressed={active}
      aria-label={dayLabel(day.time) + ' ' + t('tooltipTotal', { total: compactTokens(total) })}
      tabIndex={0}
      onMouseEnter={onActivate}
      onFocus={onActivate}
      onClick={onActivate}
    >
      <span className="nps-barValue">{compactTokens(total)}</span>
      <div className="nps-bar" data-empty={total === 0}>
        {otherOf(day) > 0 ? (
          <span
            className="nps-barOther"
            style={{ height: shareOf(otherOf(day)).toFixed(2) + '%' }}
          />
        ) : null}
        {day.cacheWrite > 0 ? (
          <span
            className="nps-barCacheWrite"
            style={{ height: shareOf(day.cacheWrite).toFixed(2) + '%' }}
          />
        ) : null}
        {day.cacheRead > 0 ? (
          <span
            className="nps-barCacheRead"
            style={{ height: shareOf(day.cacheRead).toFixed(2) + '%' }}
          />
        ) : null}
      </div>
      <span className="nps-barDate">{dayLabel(day.time)}</span>
    </div>
  )
}

function DayReadout({
  day,
  now,
  currency,
  t,
}: {
  readonly day: UsageDay
  readonly now: number
  readonly currency: CurrencyView
} & WithText) {
  const sameDay = isTodayDay(day.time, now)
  return (
    <div className="nps-chartReadout">
      <span className="nps-chartReadoutMain">
        {dayLabel(day.time) +
          (sameDay ? t('tooltipTodaySuffix') : '') +
          ' · ' +
          t('tooltipTotal', { total: compactTokens(totalOf(day)) })}
      </span>
      <span>{t('tooltipOther', { other: compactTokens(otherOf(day)) })}</span>
      <span>
        {t('tooltipCache', {
          cacheRead: compactTokens(day.cacheRead),
          cacheWrite: compactTokens(day.cacheWrite),
        })}
      </span>
      <span>{t('tooltipCalls', { calls: day.calls })}</span>
      <span>{t('tooltipCost', { cost: moneyText(day.cost, currency) })}</span>
    </div>
  )
}

function DayChart({
  days,
  range,
  now,
  currency,
  compact = false,
  label,
  t,
}: {
  readonly days: readonly UsageDay[]
  readonly range: 7 | 30
  readonly now: number
  readonly currency: CurrencyView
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
  if (shown.length === 0) return <p className="nps-state">{t('noDailyData')}</p>
  const max = Math.max(...shown.map(totalOf), 0)
  const activeDay = shown.find((day) => day.time === picked) ?? shown[shown.length - 1]
  return (
    <div
      className={'nps-chart' + (compact ? ' nps-chartCompact' : '')}
      role="group"
      aria-label={label}
    >
      <div className="nps-chartScroller" ref={scrollRef}>
        <div className="nps-bars">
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
      {max === 0 ? <div className="nps-chartEmpty">{t('noPeriodUsage')}</div> : null}
      {activeDay === undefined ? null : (
        <DayReadout day={activeDay} now={now} currency={currency} t={t} />
      )}
    </div>
  )
}

function UsageSection({
  days,
  models,
  currency,
  range,
  onRange,
  now,
  t,
}: {
  readonly days: readonly UsageDay[]
  readonly models: readonly ModelUsageSeries[]
  readonly currency: CurrencyView
  readonly range: 7 | 30
  readonly onRange: (range: 7 | 30) => void
  readonly now: number
} & WithText) {
  const shown = days.slice(-range)
  const today = todayOf(days, now)
  const totals = sumDays(shown)
  const [showAllModels, setShowAllModels] = useState(false)
  const modelsInRange = models
    .map((series) => ({ series, tokens: sumDays(series.days.slice(-range)).tokens }))
    .filter((entry) => entry.tokens > 0)
    .toSorted((a, b) => b.tokens - a.tokens || a.series.model.localeCompare(b.series.model))
  const visibleModels = showAllModels ? modelsInRange : modelsInRange.slice(0, VISIBLE_MODEL_CHARTS)
  const todayDetail =
    today === undefined
      ? t('noToday')
      : t('todayDetail', {
          other: compactTokens(otherOf(today)),
          calls: today.calls,
        })
  return (
    <section className="nps-section">
      <div className="nps-sectionHead">
        <span className="nps-sectionTitle">{t('usageTitle')}</span>
        <div className="nps-ranges" role="group" aria-label={t('periodGroupAria')}>
          {([7, 30] as const).map((value) => (
            <button
              key={value}
              type="button"
              className="nps-range"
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
      <div className="nps-todayLabel">{t('todayLabel')}</div>
      <div className="nps-todayGrid">
        <div className="nps-todayCell">
          <span className="nps-todayLabel">{t('totalLabel')}</span>
          <span className="nps-todayValue">
            {today === undefined ? '—' : compactTokens(totalOf(today))}
          </span>
        </div>
        <div className="nps-todayCell">
          <span className="nps-todayLabel">{t('cacheReadLabel')}</span>
          <span className="nps-todayValue">
            {today === undefined ? '—' : compactTokens(today.cacheRead)}
          </span>
        </div>
        <div className="nps-todayCell">
          <span className="nps-todayLabel">{t('cacheWriteLabel')}</span>
          <span className="nps-todayValue">
            {today === undefined ? '—' : compactTokens(today.cacheWrite)}
          </span>
        </div>
        <div className="nps-todayCell">
          <span className="nps-todayLabel">{t('costLabel')}</span>
          <span className="nps-todayValue">
            {today === undefined ? '—' : moneyText(today.cost, currency)}
          </span>
        </div>
      </div>
      <div className="nps-todayDetail">{todayDetail}</div>
      <div className="nps-charts">
        <div className="nps-chartBlock">
          <div className="nps-chartHead">
            <span className="nps-chartName">{t('chartTotal')}</span>
            <span className="nps-chartTotal">{compactTokens(totals.tokens)}</span>
          </div>
          <DayChart
            days={days}
            range={range}
            now={now}
            currency={currency}
            label={t('chartTotalAria', { days: range })}
            t={t}
          />
        </div>
        {visibleModels.map(({ series, tokens }) => {
          const modelName = series.model.trim() === '' ? t('unknownModel') : series.model
          return (
            <div className="nps-chartBlock" key={series.model}>
              <div className="nps-chartHead">
                <span className="nps-chartName">{modelName}</span>
                <span className="nps-chartTotal">{compactTokens(tokens)}</span>
              </div>
              <DayChart
                days={series.days}
                range={range}
                now={now}
                currency={currency}
                compact
                label={t('modelChartAria', { days: range, model: modelName })}
                t={t}
              />
            </div>
          )
        })}
      </div>
      {modelsInRange.length > VISIBLE_MODEL_CHARTS ? (
        <button
          type="button"
          className="nps-modelsToggle"
          aria-expanded={showAllModels}
          onClick={() => {
            setShowAllModels((value) => !value)
          }}
        >
          {showAllModels
            ? t('showTopModels', { count: VISIBLE_MODEL_CHARTS })
            : t('showAllModels', { count: modelsInRange.length })}
        </button>
      ) : null}
      <div className="nps-periodTotals">
        <span>{t('periodNear', { days: range })}</span>
        <span>
          {t('periodTotals', {
            total: compactTokens(totals.tokens),
            cacheRead: compactTokens(totals.cacheRead),
            cacheWrite: compactTokens(totals.cacheWrite),
            cost: moneyText(totals.cost, currency),
          })}
        </span>
      </div>
      <div className="nps-legend" aria-hidden="true">
        <span>
          <i className="nps-swatch nps-swatchOther" />
          {t('otherLabel')}
        </span>
        <span>
          <i className="nps-swatch nps-swatchCacheWrite" />
          {t('cacheWriteLabel')}
        </span>
        <span>
          <i className="nps-swatch nps-swatchCacheRead" />
          {t('cacheReadLabel')}
        </span>
      </div>
    </section>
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
      className="nps-refresh"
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

function ReadyBody({
  snapshot,
  now,
  range,
  onRange,
  staleError,
  channelQuotas,
  t,
}: {
  readonly snapshot: NewApiSnapshot
  readonly now: number
  readonly range: 7 | 30
  readonly onRange: (range: 7 | 30) => void
  readonly staleError: string | null
  readonly channelQuotas: ChannelQuotasStateView
} & WithText) {
  return (
    <>
      {staleError === null ? null : (
        <Alert title={t('alertRefreshFailed')} detail={t('staleDetail', { error: staleError })} />
      )}
      {snapshot.balance.ok ? (
        <section className="nps-section">
          <div className="nps-sectionHead">
            <span className="nps-sectionTitle">{t('balanceTitle')}</span>
          </div>
          <BalanceCard balance={snapshot.balance.value} currency={snapshot.currency} t={t} />
        </section>
      ) : (
        <Alert title={t('alertBalanceUnavailable')} detail={snapshot.balance.error} />
      )}
      {channelQuotas.kind === 'ready' ? (
        channelQuotas.state.ok ? (
          <ChannelQuotaSection cards={channelQuotas.state.value.cards} now={now} t={t} />
        ) : channelQuotas.state.reason === 'error' ? (
          <Alert title={t('alertChannelQuotaUnavailable')} detail={channelQuotas.state.error} />
        ) : null
      ) : channelQuotas.kind === 'error' ? (
        <Alert title={t('alertChannelQuotaUnavailable')} detail={channelQuotas.message} />
      ) : null}
      {snapshot.usage.ok ? (
        <UsageSection
          days={snapshot.usage.value.days}
          models={snapshot.usage.value.models}
          currency={snapshot.currency}
          range={range}
          onRange={onRange}
          now={now}
          t={t}
        />
      ) : (
        <Alert title={t('alertUsageUnavailable')} detail={snapshot.usage.error} />
      )}
    </>
  )
}

type LoadedState = Exclude<StoreSnapshot['state'], { kind: 'loading' }>

function pillView(
  state: LoadedState,
  t: UiTranslate,
): {
  label: string
  description: string
  tone: 'warning' | 'danger' | undefined
} {
  if (state.kind === 'error') {
    return {
      label: t('pillUnavailable'),
      tone: 'danger',
      description: t('descFailed', { message: state.message }),
    }
  }
  const snapshot = state.snapshot
  const usageUnavailable = !snapshot.usage.ok
  const today = snapshot.usage.ok ? todayOf(snapshot.usage.value.days) : undefined
  const label = usageUnavailable
    ? t('pillUsageUnavailable')
    : today === undefined
      ? t('pillTodayEmpty')
      : t('pillToday', { value: compactTokens(totalOf(today)) })
  const descriptions: string[] = []
  if (today !== undefined) {
    descriptions.push(
      t('descToday', {
        tokens: compactTokens(totalOf(today)),
        cacheRead: compactTokens(today.cacheRead),
        cacheWrite: compactTokens(today.cacheWrite),
        cost: moneyText(today.cost, snapshot.currency),
      }),
    )
  } else if (snapshot.usage.ok) {
    descriptions.push(t('descNoToday'))
  }
  if (!snapshot.usage.ok) {
    descriptions.push(t('descUsageUnavailable', { error: snapshot.usage.error }))
  }
  if (state.error !== null) descriptions.push(t('descRefreshFailed', { error: state.error }))
  descriptions.push(t('descOpen'))
  const tone = usageUnavailable ? 'danger' : state.error !== null ? 'warning' : undefined
  return { label, description: descriptions.join('；'), tone }
}

export function NewApiPill({ t }: WithText) {
  const { state, busy, channelQuotas } = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const [open, setOpen] = useState(false)
  const [range, setRange] = useState<7 | 30>(7)
  const [now, setNow] = useState(() => Date.now())
  const rootRef = useRef<HTMLSpanElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const buttonRef = useRef<HTMLButtonElement | null>(null)
  const anchorName = '--dsh-nps-' + useId().replace(/[^\w-]/g, '')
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
        className="nps-anchor"
        data-composer-stat="newapi-stats"
        style={rootStyle}
      >
        <button
          ref={buttonRef}
          type="button"
          className="nps-pill"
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
              store.loadChannelQuotas()
            }
          }}
        >
          <span className="nps-pillIcon" data-tone={message.tone}>
            <GaugeIcon size={14} />
          </span>
          <span className="nps-pillLabel" aria-hidden="true">
            {message.label}
          </span>
        </button>
      </span>
      {open
        ? createPortal(
            <div
              ref={panelRef}
              id={dialogId}
              className="nps-dialog"
              role="dialog"
              aria-label={t('dialogTitle')}
              tabIndex={-1}
              style={panelStyle}
            >
              <div className="nps-dialogHeader">
                <span className="nps-dialogTitle">
                  <GaugeIcon size={14} />
                  <span>{t('dialogTitle')}</span>
                </span>
              </div>
              <div className="nps-dialogRule" aria-hidden="true" />
              <div className="nps-dialogBody">
                {state.kind === 'error' ? (
                  <Alert title={t('pillUnavailable')} detail={state.message} />
                ) : (
                  <ReadyBody
                    snapshot={state.snapshot}
                    now={now}
                    range={range}
                    onRange={setRange}
                    staleError={state.error}
                    channelQuotas={channelQuotas}
                    t={t}
                  />
                )}
              </div>
              <div className="nps-dialogFooter">
                <span>
                  {state.kind === 'ready'
                    ? t('footerUpdated', { time: formatClock(state.snapshot.fetchedAt) })
                    : ''}
                </span>
                <RefreshButton
                  busy={busy}
                  onClick={() => {
                    store.refresh(true)
                    store.loadChannelQuotas()
                  }}
                  t={t}
                />
              </div>
            </div>,
            globalThis.document.body,
          )
        : null}
    </>
  )
}
