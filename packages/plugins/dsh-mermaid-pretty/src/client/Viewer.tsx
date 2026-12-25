/** 全屏查看层：适应屏幕、滚轮缩放、拖拽平移、双击切换、触屏双指缩放。 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'
import { createPortal } from 'react-dom'
import type { RenderedDiagram } from './mermaid.ts'
import {
  fitTransform,
  naturalTransform,
  panBy,
  zoomAt,
  type Size,
  type Transform,
} from './viewer-math.ts'
import type { Translate } from './locales.ts'

export interface DiagramViewerProps {
  readonly diagram: RenderedDiagram
  readonly background: string
  readonly dark: boolean
  readonly t: Translate
  readonly onClose: () => void
}

interface PointerPoint {
  readonly x: number
  readonly y: number
}

function localX(event: ReactPointerEvent<HTMLDivElement>, clientX: number): number {
  return clientX - event.currentTarget.getBoundingClientRect().left
}

function localY(event: ReactPointerEvent<HTMLDivElement>, clientY: number): number {
  return clientY - event.currentTarget.getBoundingClientRect().top
}

/** 判断事件目标是否落在图表文字上：文字走原生选区，其余区域走平移。 */
function isSvgText(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('svg text') !== null
}

/** 渲染全屏查看层；通过 portal 挂到 body，避免被消息容器裁剪。 */
export function DiagramViewer({ diagram, background, dark, t, onClose }: DiagramViewerProps) {
  const dialogRef = useRef<HTMLDivElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const [viewport, setViewport] = useState<Size>({ width: 0, height: 0 })
  const [transform, setTransform] = useState<Transform | null>(null)
  const [panning, setPanning] = useState(false)
  const transformRef = useRef<Transform | null>(null)
  const pointers = useRef(new Map<number, PointerPoint>())
  const drag = useRef<{ pointerId: number; x: number; y: number } | null>(null)
  const pinch = useRef<{ distance: number; center: PointerPoint; transform: Transform } | null>(
    null,
  )
  const press = useRef<{
    pointerId: number
    x: number
    y: number
    onBackground: boolean
    moved: boolean
  } | null>(null)

  const commitTransform = useCallback((next: Transform) => {
    transformRef.current = next
    setTransform(next)
  }, [])
  const updateTransform = useCallback((updater: (current: Transform) => Transform) => {
    setTransform((current) => {
      if (current === null) return current
      const next = updater(current)
      transformRef.current = next
      return next
    })
  }, [])

  // 舞台尺寸变化时重新适应屏幕；打开时也由这里完成第一次居中。
  useEffect(() => {
    const stage = stageRef.current
    if (stage === null) return () => {}
    const measure = (): void => {
      const rect = stage.getBoundingClientRect()
      setViewport((prev) =>
        prev.width === rect.width && prev.height === rect.height
          ? prev
          : { width: rect.width, height: rect.height },
      )
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(stage)
    return () => {
      observer.disconnect()
    }
  }, [])

  useEffect(() => {
    if (viewport.width === 0 || viewport.height === 0) return
    commitTransform(fitTransform(diagram, viewport))
  }, [diagram, viewport, commitTransform])

  useEffect(() => {
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    closeRef.current?.focus()
    const handleKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onClose()
        return
      }
      if (event.key !== 'Tab') return
      const buttons = Array.from(dialogRef.current?.querySelectorAll('button') ?? [])
      if (buttons.length === 0) return
      event.preventDefault()
      const focused = document.activeElement
      const index = focused instanceof HTMLButtonElement ? buttons.indexOf(focused) : -1
      const next = event.shiftKey
        ? index <= 0
          ? buttons[buttons.length - 1]
          : buttons[index - 1]
        : index === buttons.length - 1
          ? buttons[0]
          : buttons[index + 1]
      next?.focus()
    }
    window.addEventListener('keydown', handleKey, true)
    return () => {
      window.removeEventListener('keydown', handleKey, true)
      document.body.style.overflow = previousOverflow
      active?.focus()
    }
  }, [onClose])

  useEffect(() => {
    const stage = stageRef.current
    if (stage === null) return () => {}
    const handleWheel = (event: WheelEvent): void => {
      event.preventDefault()
      const current = transformRef.current
      if (current === null) return
      const rect = stage.getBoundingClientRect()
      const factor = Math.exp(-event.deltaY * 0.0015)
      updateTransform((value) =>
        zoomAt(
          value,
          diagram,
          viewport,
          {
            x: event.clientX - rect.left,
            y: event.clientY - rect.top,
          },
          factor,
        ),
      )
    }
    stage.addEventListener('wheel', handleWheel, { passive: false })
    return () => {
      stage.removeEventListener('wheel', handleWheel)
    }
  }, [diagram, viewport, updateTransform])

  const toggleZoom = useCallback(() => {
    if (viewport.width === 0 || viewport.height === 0) return
    const fit = fitTransform(diagram, viewport)
    const current = transformRef.current ?? fit
    const next =
      Math.abs(current.scale - fit.scale) < 0.01 ? naturalTransform(diagram, viewport) : fit
    commitTransform(next)
  }, [diagram, viewport, commitTransform])

  const showFit = useCallback(() => {
    if (viewport.width === 0 || viewport.height === 0) return
    commitTransform(fitTransform(diagram, viewport))
  }, [diagram, viewport, commitTransform])

  const showActual = useCallback(() => {
    if (viewport.width === 0 || viewport.height === 0) return
    commitTransform(naturalTransform(diagram, viewport))
  }, [diagram, viewport, commitTransform])

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.pointerType === 'mouse' && event.button !== 0) return
    // 鼠标从文字上按下时让浏览器处理文字选择，不捕获指针也不平移。
    if (event.pointerType === 'mouse' && isSvgText(event.target)) return
    if (event.pointerType === 'mouse') {
      event.preventDefault()
      window.getSelection()?.removeAllRanges()
    }
    event.currentTarget.setPointerCapture(event.pointerId)
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
    const current = transformRef.current
    if (pointers.current.size === 1) {
      press.current = {
        pointerId: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        onBackground: event.target === event.currentTarget,
        moved: false,
      }
      drag.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY }
    } else {
      // 进入多指手势后不再把任何一次抬手当成点击背景关闭。
      press.current = null
    }
    if (pointers.current.size === 2 && current !== null) {
      const points = Array.from(pointers.current.values())
      const first = points[0]
      const second = points[1]
      if (first !== undefined && second !== undefined) {
        pinch.current = {
          distance: Math.max(1, Math.hypot(first.x - second.x, first.y - second.y)),
          center: {
            x: localX(event, (first.x + second.x) / 2),
            y: localY(event, (first.y + second.y) / 2),
          },
          transform: current,
        }
        drag.current = null
      }
    }
    setPanning(drag.current !== null)
  }

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (!pointers.current.has(event.pointerId)) return
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
    const pressState = press.current
    if (pressState !== null && pressState.pointerId === event.pointerId) {
      if (Math.hypot(event.clientX - pressState.x, event.clientY - pressState.y) > 4)
        pressState.moved = true
    }
    if (pointers.current.size === 2 && pinch.current !== null) {
      const points = Array.from(pointers.current.values())
      const first = points[0]
      const second = points[1]
      if (first !== undefined && second !== undefined) {
        const base = pinch.current
        const center = {
          x: localX(event, (first.x + second.x) / 2),
          y: localY(event, (first.y + second.y) / 2),
        }
        const distance = Math.hypot(first.x - second.x, first.y - second.y)
        const zoomed = zoomAt(
          base.transform,
          diagram,
          viewport,
          base.center,
          distance / base.distance,
        )
        commitTransform(
          panBy(zoomed, diagram, viewport, center.x - base.center.x, center.y - base.center.y),
        )
      }
      return
    }
    const dragState = drag.current
    if (dragState !== null && dragState.pointerId === event.pointerId) {
      const dx = event.clientX - dragState.x
      const dy = event.clientY - dragState.y
      drag.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY }
      updateTransform((current) => panBy(current, diagram, viewport, dx, dy))
    }
  }

  const endPointer = (event: ReactPointerEvent<HTMLDivElement>, cancelled: boolean): void => {
    const wasSingle = pointers.current.size === 1
    pointers.current.delete(event.pointerId)
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId)
    if (pointers.current.size < 2) pinch.current = null
    const remaining = Array.from(pointers.current.entries())[0]
    drag.current =
      remaining === undefined
        ? null
        : { pointerId: remaining[0], x: remaining[1].x, y: remaining[1].y }
    const pressState = press.current
    if (pressState !== null && pressState.pointerId === event.pointerId) {
      press.current = null
      if (!cancelled && pressState.onBackground && !pressState.moved && wasSingle) onClose()
    }
    setPanning(drag.current !== null)
  }

  const content = (
    <div
      ref={stageRef}
      className="dmp-viewerStage"
      data-panning={panning ? 'true' : undefined}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(event) => {
        endPointer(event, false)
      }}
      onPointerCancel={(event) => {
        endPointer(event, true)
      }}
      onDoubleClick={toggleZoom}
      onClick={(event) => {
        // 文字按下时没有指针捕获，链接上的 click（包括拖选后的 click）会触发导航；查看器里图表保持只读。
        if (event.target instanceof Element && event.target.closest('svg a') !== null)
          event.preventDefault()
      }}
      onDragStart={(event) => {
        // 拖动已选文字时阻止浏览器原生拖拽，否则会出现半透明拖影并把选区拖走。
        event.preventDefault()
      }}
    >
      {transform !== null && (
        <div
          className="dmp-viewerCanvas"
          style={{
            width: diagram.width,
            height: diagram.height,
            transform: `translate(${transform.tx}px, ${transform.ty}px) scale(${transform.scale})`,
          }}
          dangerouslySetInnerHTML={{ __html: diagram.svg }}
        />
      )}
    </div>
  )

  return createPortal(
    <div
      ref={dialogRef}
      className="dmp-viewer"
      data-theme={dark ? 'dark' : 'light'}
      style={{ background }}
      role="dialog"
      aria-modal="true"
      aria-label={t('dialog')}
    >
      {content}
      <div className="dmp-viewerBar">
        <button type="button" className="dmp-viewerButton" onClick={showFit}>
          {t('fit')}
        </button>
        <button type="button" className="dmp-viewerButton" onClick={showActual}>
          {t('actual')}
        </button>
        <button
          ref={closeRef}
          type="button"
          className="dmp-viewerButton"
          aria-label={t('close')}
          onClick={onClose}
        >
          {t('close')}
        </button>
      </div>
    </div>,
    document.body,
  )
}
