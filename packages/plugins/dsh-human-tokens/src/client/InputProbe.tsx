import { useEffect, useRef } from 'react'
import { addTyped } from './instance.ts'
import { attachPasteTracking, takeTyped } from './paste.ts'
import { rememberProject } from './projects.ts'

/** 会话列表里本项目关心的那一行。 */
interface SessionRow {
  readonly cwd?: string
}

/** 输入区提供的会话快照与实时草稿。 */
export interface InputProbeProps {
  readonly input?: { readonly draft?: string; readonly draftRev?: number } | undefined
  readonly session?: { readonly sessionId?: string } | undefined
  /** 全局插槽属性里的会话选择器，DSH 对所有插槽都会提供。 */
  readonly useSessions: (
    selector: (state: { readonly byId: Record<string, SessionRow> }) => string | undefined,
  ) => string | undefined
}

/**
 * 只观察草稿长度与当前会话，不渲染任何东西。
 * 每次修订把净增长记为输入（粘贴不计），顺带记下当前会话的工作目录。
 * @param props - 输入区提供的会话与草稿。
 */
export function InputProbe(props: InputProbeProps) {
  const previous = useRef<string | undefined>(undefined)
  const draft = props.input?.draft ?? ''
  const revision = props.input?.draftRev ?? 0
  const sessionId = props.session?.sessionId
  const cwd = props.useSessions((state) =>
    sessionId === undefined ? undefined : state.byId[sessionId]?.cwd,
  )
  useEffect(() => attachPasteTracking(globalThis.document), [])
  useEffect(() => {
    if (sessionId !== undefined && cwd !== undefined) rememberProject(sessionId, cwd)
  }, [sessionId, cwd])
  useEffect(() => {
    const last = previous.current
    previous.current = draft
    if (last === undefined) return
    addTyped(takeTyped(draft.length - last.length))
  }, [revision])
  return null
}
