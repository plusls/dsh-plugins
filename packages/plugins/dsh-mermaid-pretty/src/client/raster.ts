/** 把图表 SVG 栅格化成 PNG，并写入剪贴板或触发下载。 */

import type { RenderedDiagram } from './mermaid.ts'

export class ClipboardUnsupportedError extends Error {
  constructor() {
    super('This browser cannot copy images to the clipboard')
    this.name = 'ClipboardUnsupportedError'
  }
}

/** 非 HTTPS/localhost 页面里浏览器禁用异步剪贴板 API。 */
export class ClipboardInsecureContextError extends Error {
  constructor() {
    super('Copying images requires HTTPS or localhost; this page is not a secure context')
    this.name = 'ClipboardInsecureContextError'
  }
}

export type ClipboardImageSupport = 'supported' | 'insecure' | 'unsupported'

/** 判断当前页面能否用异步剪贴板写入图片。 */
export function clipboardImageSupport(
  secure: boolean,
  hasWrite: boolean,
  hasClipboardItem: boolean,
): ClipboardImageSupport {
  if (!secure) return 'insecure'
  if (!hasWrite || !hasClipboardItem) return 'unsupported'
  return 'supported'
}

const RASTER_SCALE = 2
const MAX_RASTER_EDGE = 4096

function rasterScale(diagram: RenderedDiagram): number {
  return Math.min(RASTER_SCALE, MAX_RASTER_EDGE / Math.max(diagram.width, diagram.height))
}

/** 用 2 倍像素密度把图表画到 canvas，再导出 PNG。 */
export async function diagramToPngBlob(
  diagram: RenderedDiagram,
  background: string,
): Promise<Blob> {
  const image = new Image()
  const url = URL.createObjectURL(new Blob([diagram.svg], { type: 'image/svg+xml;charset=utf-8' }))
  try {
    await new Promise<void>((resolve, reject) => {
      image.addEventListener(
        'load',
        () => {
          resolve()
        },
        { once: true },
      )
      image.addEventListener(
        'error',
        () => {
          reject(new Error('Failed to load diagram image'))
        },
        { once: true },
      )
      image.src = url
    })
    const scale = rasterScale(diagram)
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(diagram.width * scale))
    canvas.height = Math.max(1, Math.round(diagram.height * scale))
    const context = canvas.getContext('2d')
    if (context === null) throw new Error('2D canvas is unavailable')
    context.fillStyle = background
    context.fillRect(0, 0, canvas.width, canvas.height)
    context.drawImage(image, 0, 0, canvas.width, canvas.height)
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((blob) => {
        if (blob === null) reject(new Error('PNG encoding failed'))
        else resolve(blob)
      }, 'image/png')
    })
  } finally {
    URL.revokeObjectURL(url)
  }
}

/** 复制图片前先检查浏览器是否提供图片剪贴板 API。 */
export async function copyDiagramImage(
  diagram: RenderedDiagram,
  background: string,
): Promise<void> {
  const support = clipboardImageSupport(
    window.isSecureContext,
    navigator.clipboard?.write !== undefined,
    typeof ClipboardItem !== 'undefined',
  )
  if (support === 'insecure') throw new ClipboardInsecureContextError()
  if (support === 'unsupported') {
    throw new ClipboardUnsupportedError()
  }
  // 直接把 Promise 交给 ClipboardItem：Safari 要求在用户手势内同步调用 write。
  await navigator.clipboard.write([
    new ClipboardItem({ 'image/png': diagramToPngBlob(diagram, background) }),
  ])
}

/** 复制 Mermaid 源码。 */
export async function copyDiagramCode(code: string): Promise<void> {
  if (navigator.clipboard?.writeText !== undefined) {
    await navigator.clipboard.writeText(code)
    return
  }
  // HTTP 非安全上下文没有异步剪贴板 API；选中临时 textarea 走传统 copy 命令，用户点击时可用。
  const textarea = document.createElement('textarea')
  textarea.value = code
  textarea.setAttribute('readonly', '')
  textarea.style.position = 'fixed'
  textarea.style.left = '-9999px'
  textarea.style.top = '0'
  document.body.append(textarea)
  textarea.select()
  let copied = false
  try {
    copied = document.execCommand('copy')
  } finally {
    textarea.remove()
  }
  if (!copied) throw new Error('Clipboard text API is unavailable')
}

/** 下载图表 PNG。 */
export async function downloadDiagramImage(
  diagram: RenderedDiagram,
  background: string,
  filename = 'mermaid-diagram.png',
): Promise<void> {
  const blob = await diagramToPngBlob(diagram, background)
  const url = URL.createObjectURL(blob)
  try {
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = filename
    anchor.click()
  } finally {
    setTimeout(() => {
      URL.revokeObjectURL(url)
    }, 1000)
  }
}
