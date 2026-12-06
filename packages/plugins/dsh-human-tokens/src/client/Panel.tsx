import { useSyncExternalStore } from 'react'
import { basenameOf, compact, duration, percent, shortId, speedText, tailPathOf } from './format.ts'
import { getSnapshot, store, subscribe } from './instance.ts'
import { completionRateOf, measuredSpeedOf, reviewRateOf } from './state.ts'

function row(label: string, value: string, key: string = label, title?: string) {
  return (
    <div key={key} style={{ display: 'flex', justifyContent: 'space-between', gap: '12px', padding: '3px 0' }}>
      <span
        title={title ?? label}
        style={{
          minWidth: 0,
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
          color: 'var(--dsw-alias-label-secondary, rgba(127,127,127,0.9))',
        }}
      >{label}</span>
      <span style={{ flexShrink: 0 }}>{value}</span>
    </div>
  )
}

function heading(text: string) {
  return (
    <div key={text} style={{
      marginTop: '10px',
      marginBottom: '2px',
      fontSize: '11px',
      letterSpacing: '0.05em',
      textTransform: 'uppercase',
      color: 'var(--dsw-alias-label-secondary, rgba(127,127,127,0.9))',
    }}>{text}</div>
  )
}

/**
 * 明细面板。所有读数都来自 Host，浏览器只做展示。
 */
export function Panel() {
  const state = useSyncExternalStore(subscribe, getSnapshot)
  if (!state.open) return null
  const today = state.stats.today
  const total = state.stats.total
  return (
    <div
      role='dialog'
      aria-label='huken'
      onClick={() => { store.toggle(false) }}
      style={{
        position: 'fixed',
        inset: '0',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        background: 'rgba(0,0,0,0.35)',
        zIndex: 60,
      }}
    >
      <div
        onClick={(event) => { event.stopPropagation() }}
        style={{
          minWidth: '320px',
          maxWidth: '440px',
          maxHeight: '80vh',
          overflowY: 'auto',
          padding: '16px 20px',
          borderRadius: '12px',
          background: 'var(--dsw-alias-bg-layer-1, #1f1f21)',
          border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35))',
          color: 'inherit',
          fontSize: '13px',
        }}
      >
        <h3 style={{ margin: '0 0 4px', fontSize: '14px' }}>huken</h3>
        {heading('今日')}
        {row('读入', compact(today.readChars))}
        {row('读完', compact(today.completedChars))}
        {row('读完率', percent(completionRateOf(today)))}
        {row('回读', compact(today.missChars))}
        {row('重读', `${today.revisits} 次`)}
        {row('重读率', percent(reviewRateOf(today)))}
        {row('输入', compact(today.typedChars))}
        {row('阅读时长', duration(today.visibleMs))}
        {row('实测读速', speedText(measuredSpeedOf(today)))}
        {row('消息', String(today.messages))}
        {row('切换', `${today.switches} 次`)}
        {heading('累计')}
        {row('读入', compact(total.readChars))}
        {row('读完', compact(total.completedChars))}
        {row('读完率', percent(completionRateOf(total)))}
        {row('回读', compact(total.missChars))}
        {row('重读', `${total.revisits} 次`)}
        {row('重读率', percent(reviewRateOf(total)))}
        {row('输入', compact(total.typedChars))}
        {row('阅读时长', duration(total.visibleMs))}
        {row('实测读速', speedText(measuredSpeedOf(total)))}
        {row('切换', `${total.switches} 次`)}
        {state.stats.projects.length > 0 ? heading('近两周按项目') : null}
        {state.stats.projects.slice(0, 5).map(project => row(
          tailPathOf(project.project),
          `${compact(project.readChars)} · ${project.messages} 条`,
          project.project,
          project.project,
        ))}
        {state.stats.sessions.length > 0 ? heading('近两周按会话') : null}
        {state.stats.sessions.slice(0, 5).map(session => row(
          session.project === '' ? shortId(session.sessionId) : `${basenameOf(session.project)} ${shortId(session.sessionId)}`,
          compact(session.readChars),
          session.sessionId,
          `${session.project} ${session.sessionId}`.trim(),
        ))}
        <p style={{
          margin: '12px 0 0',
          fontSize: '11px',
          color: 'var(--dsw-alias-label-secondary, rgba(127,127,127,0.9))',
        }}>
          读入按可见字符数与停留时间估算，每段上限是它露出过的部分；不计推理、表格、公式与图片。
          读完率用来判断读速常数是否合适，健康区间大约六成到八成。
          {state.connected ? '' : ' 与 Host 的连接中断，读数可能已经落后。'}
        </p>
      </div>
    </div>
  )
}