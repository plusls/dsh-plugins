import { useSyncExternalStore } from 'react'
import { compact } from './format.ts'
import { getSnapshot, store, subscribe } from './instance.ts'

/** 侧边栏底部只关心累计值。 */
export interface FooterProps {
  readonly wide?: boolean
}

/**
 * 侧边栏底部的累计读数：下行是读入，上行是输入。
 * @param props - 侧边栏是否处于宽布局。
 */
export function Footer(props: FooterProps) {
  const state = useSyncExternalStore(subscribe, getSnapshot)
  const wide = props.wide !== false
  return (
    <button
      type='button'
      onClick={() => { store.toggle() }}
      title='huken：读入 / 输入'
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: wide ? 'flex-start' : 'center',
        gap: '10px',
        width: '100%',
        padding: '4px 8px',
        border: 'none',
        background: 'transparent',
        color: state.connected
          ? 'var(--dsw-alias-label-secondary, rgba(127,127,127,0.9))'
          : 'var(--dsw-alias-state-warning, rgba(200,120,0,0.9))',
        fontSize: '12px',
        cursor: 'pointer',
      }}
    >
      <span>{`↓ ${compact(state.stats.total.readChars)}`}</span>
      <span>{`↑ ${compact(state.stats.total.typedChars)}`}</span>
    </button>
  )
}