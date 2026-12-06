import { useSyncExternalStore } from 'react'
import { compact, percent } from './format.ts'
import { ArrowDownIcon, ArrowUpIcon } from './icons.tsx'
import { getSnapshot, store, subscribe } from './instance.ts'
import { rereadRateOf } from './state.ts'

/** 侧边栏底部只关心累计值。 */
export interface FooterProps {
  readonly wide?: boolean
}

/**
 * 侧边栏底部的累计读数。宽布局显示读入、输入与回读占比；折叠成窄轨道时只保留读入数值，
 * 完整读数与单位放在可访问名称里。
 * @param props - 侧边栏是否处于宽布局。
 */
export function Footer(props: FooterProps) {
  const state = useSyncExternalStore(subscribe, getSnapshot)
  const wide = props.wide !== false
  const read = compact(state.stats.total.readChars)
  const typed = compact(state.stats.total.typedChars)
  const rate = rereadRateOf(state.stats.total)
  const reread = rate === undefined ? undefined : percent(rate)
  const description = `huken：累计读入 ${read} huk，累计输入 ${typed} 字${reread === undefined ? '' : `，回读占比 ${reread}`}，打开明细`
  return (
    <button
      type='button'
      className='ht-footer'
      data-wide={wide}
      data-connected={state.connected}
      onClick={() => { store.toggle() }}
      title={description}
      aria-label={description}
      aria-haspopup='dialog'
      aria-expanded={state.open}
    >
      <span className='ht-footerItem' data-kind='read'>
        <ArrowDownIcon />
        <span className='ht-footerLabel'>读入</span>
        <span className='ht-footerValue'>{read}</span>
      </span>
      <span className='ht-footerDot' aria-hidden='true' />
      <span className='ht-footerItem' data-kind='typed'>
        <ArrowUpIcon />
        <span className='ht-footerLabel'>输入</span>
        <span className='ht-footerValue'>{typed}</span>
      </span>
      {reread === undefined
        ? null
        : (
          <>
            <span className='ht-footerDot' aria-hidden='true' />
            <span className='ht-footerItem' data-kind='reread'>
              <span className='ht-footerLabel'>回读占比</span>
              <span className='ht-footerValue'>{reread}</span>
            </span>
          </>
        )}
    </button>
  )
}