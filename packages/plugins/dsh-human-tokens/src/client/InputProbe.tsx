import { useEffect, useRef } from 'react'
import { addTyped } from './instance.ts'
import { attachPasteTracking, takeTyped } from './paste.ts'

/** 输入区提供的实时草稿。 */
export interface InputProbeProps {
  readonly input?: { readonly draft?: string; readonly draftRev?: number } | undefined
}

/**
 * 只观察草稿长度，不渲染任何东西。每次修订把净增长记为输入，粘贴进来的部分不计。
 * @param props - 输入区的实时草稿与修订号。
 */
export function InputProbe(props: InputProbeProps) {
  const previous = useRef<string | undefined>(undefined)
  const draft = props.input?.draft ?? ''
  const revision = props.input?.draftRev ?? 0
  useEffect(() => attachPasteTracking(globalThis.document), [])
  useEffect(() => {
    const last = previous.current
    previous.current = draft
    if (last === undefined) return
    addTyped(takeTyped(draft.length - last.length))
  }, [revision])
  return null
}