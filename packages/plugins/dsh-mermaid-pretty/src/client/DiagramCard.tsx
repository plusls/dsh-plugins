/** 单张 Mermaid 图表卡片：菜单、复制图片、下载、源码切换和全屏查看。 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { RenderedDiagram } from './mermaid.ts'
import type { MermaidTheme } from './theme.ts'
import {
  ClipboardInsecureContextError,
  ClipboardUnsupportedError,
  copyDiagramCode,
  copyDiagramImage,
  downloadDiagramImage,
} from './raster.ts'
import { IconCode, IconCopy, IconDownload, IconExpand, IconImage, IconMore } from './icons.tsx'
import { DiagramViewer } from './Viewer.tsx'
import type { Translate } from './locales.ts'

export interface DiagramCardProps {
  readonly diagram: RenderedDiagram
  readonly code: string
  readonly theme: MermaidTheme
  readonly dark: boolean
  readonly t: Translate
  readonly onShowSource: () => void
}

interface StatusMessage {
  readonly tone: 'success' | 'error'
  readonly text: string
}

/** 图表卡片。 */
export function DiagramCard({ diagram, code, theme, dark, t, onShowSource }: DiagramCardProps) {
  const menuAnchorRef = useRef<HTMLDivElement>(null)
  const menuButtonRef = useRef<HTMLButtonElement>(null)
  const timerRef = useRef<number | undefined>(undefined)
  const [menuOpen, setMenuOpen] = useState(false)
  const [viewerOpen, setViewerOpen] = useState(false)
  const [message, setMessage] = useState<StatusMessage | undefined>(undefined)
  const closeViewer = useCallback(() => {
    setViewerOpen(false)
  }, [])

  const notify = useCallback((tone: StatusMessage['tone'], text: string): void => {
    if (timerRef.current !== undefined) window.clearTimeout(timerRef.current)
    setMessage({ tone, text })
    timerRef.current = window.setTimeout(() => {
      setMessage(undefined)
      timerRef.current = undefined
    }, 2400)
  }, [])

  useEffect(
    () => () => {
      if (timerRef.current !== undefined) window.clearTimeout(timerRef.current)
    },
    [],
  )

  useEffect(() => {
    if (!menuOpen) return () => {}
    const handlePointerDown = (event: PointerEvent): void => {
      if (!(event.target instanceof Node)) return
      if (menuAnchorRef.current?.contains(event.target)) return
      setMenuOpen(false)
    }
    const handleKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      setMenuOpen(false)
      menuButtonRef.current?.focus()
    }
    document.addEventListener('pointerdown', handlePointerDown, true)
    document.addEventListener('keydown', handleKey)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true)
      document.removeEventListener('keydown', handleKey)
    }
  }, [menuOpen])

  const closeMenu = (): void => {
    setMenuOpen(false)
  }

  const copyCode = async (): Promise<void> => {
    closeMenu()
    try {
      await copyDiagramCode(code)
      notify('success', t('copiedCode'))
    } catch {
      notify('error', t('copyCodeFailed'))
    }
  }

  const copyImage = async (): Promise<void> => {
    closeMenu()
    try {
      await copyDiagramImage(diagram, theme.background)
      notify('success', t('copiedImage'))
    } catch (error) {
      const text =
        error instanceof ClipboardInsecureContextError
          ? t('copyImageInsecure')
          : error instanceof ClipboardUnsupportedError
            ? t('copyImageUnsupported')
            : t('copyImageFailed')
      notify('error', text)
    }
  }

  const downloadImage = async (): Promise<void> => {
    closeMenu()
    try {
      await downloadDiagramImage(diagram, theme.background)
    } catch {
      notify('error', t('downloadImageFailed'))
    }
  }

  return (
    <figure className="dmp-figure">
      <div className="dmp-toolbar">
        <div className="dmp-menuAnchor" ref={menuAnchorRef}>
          <button
            ref={menuButtonRef}
            type="button"
            className="dmp-toolButton"
            aria-label={t('moreActions')}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onClick={() => {
              setMenuOpen((open) => !open)
            }}
          >
            <IconMore />
          </button>
          {menuOpen && (
            <div className="dmp-menu" role="menu" aria-label={t('moreActions')}>
              <button
                type="button"
                className="dmp-menuItem"
                role="menuitem"
                onClick={() => {
                  closeMenu()
                  onShowSource()
                }}
              >
                <IconCode />
                {t('showSource')}
              </button>
              <button
                type="button"
                className="dmp-menuItem"
                role="menuitem"
                onClick={() => {
                  void copyCode()
                }}
              >
                <IconCopy />
                {t('copyCode')}
              </button>
              <button
                type="button"
                className="dmp-menuItem"
                role="menuitem"
                onClick={() => {
                  void copyImage()
                }}
              >
                <IconImage />
                {t('copyImage')}
              </button>
              <button
                type="button"
                className="dmp-menuItem"
                role="menuitem"
                onClick={() => {
                  void downloadImage()
                }}
              >
                <IconDownload />
                {t('downloadImage')}
              </button>
            </div>
          )}
        </div>
        <button
          type="button"
          className="dmp-toolButton"
          aria-label={t('expand')}
          onClick={() => {
            setViewerOpen(true)
          }}
        >
          <IconExpand />
        </button>
      </div>
      {message !== undefined && (
        <div
          className="dmp-status"
          data-tone={message.tone}
          role={message.tone === 'error' ? 'alert' : 'status'}
        >
          {message.text}
        </div>
      )}
      <div className="dmp-diagram" dangerouslySetInnerHTML={{ __html: diagram.svg }} />
      {viewerOpen && (
        <DiagramViewer
          diagram={diagram}
          background={theme.background}
          dark={dark}
          t={t}
          onClose={closeViewer}
        />
      )}
    </figure>
  )
}
