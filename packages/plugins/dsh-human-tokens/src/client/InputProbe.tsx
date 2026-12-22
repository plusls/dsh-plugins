import { useEffect, useRef } from 'react'
import { countHuks } from '../huks.ts'
import { addTyped } from './instance.ts'
import { attachPasteTracking, takeTyped } from './paste.ts'

/** 输入区提供的会话快照与实时草稿。 */
export interface InputProbeProps {
  readonly input?: { readonly draft?: string; readonly draftRev?: number } | undefined
}

/**
 * 只观察草稿 huk 数，不渲染任何东西。
 * 每次修订把草稿 huk 数的净增长记为输入（粘贴不计）。
 * @param props - 输入区的实时草稿。
 */
export function InputProbe(props: InputProbeProps) {
  const previous = useRef<number | undefined>(undefined)
  const draft = props.input?.draft ?? ''
  const revision = props.input?.draftRev ?? 0
  useEffect(() => attachPasteTracking(globalThis.document), [])
  useEffect(() => {
    const last = previous.current
    const current = countHuks(draft)
    previous.current = current
    if (last === undefined) return
    addTyped(takeTyped(current - last))
  }, [revision])
  return null
}
