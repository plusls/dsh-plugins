/** 全屏查看层的缩放、居中和平移计算，保持纯函数便于单测。 */

export interface Size {
  readonly width: number
  readonly height: number
}

export interface Point {
  readonly x: number
  readonly y: number
}

export interface Transform {
  readonly scale: number
  readonly tx: number
  readonly ty: number
}

export const MIN_SCALE = 0.05
export const MAX_SCALE = 8

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function centered(scale: number, content: Size, viewport: Size): Transform {
  return {
    scale,
    tx: (viewport.width - content.width * scale) / 2,
    ty: (viewport.height - content.height * scale) / 2,
  }
}

/** 适应屏幕：整张图完整可见并居中；边距避免贴住视口边缘。 */
export function fitTransform(content: Size, viewport: Size, padding = 32): Transform {
  const availableWidth = Math.max(1, viewport.width - padding * 2)
  const availableHeight = Math.max(1, viewport.height - padding * 2)
  // 适应屏幕必须允许缩得比交互下限还小，否则超宽图会被裁掉。
  const scale = Math.min(
    MAX_SCALE,
    availableWidth / content.width,
    availableHeight / content.height,
  )
  return centered(scale, content, viewport)
}

/** 100%：按图表原始像素尺寸显示并居中。 */
export function naturalTransform(content: Size, viewport: Size): Transform {
  return centered(1, content, viewport)
}

/** 限制平移范围：内容小于视口时居中，大于视口时不露出空白。 */
export function clampPan(transform: Transform, content: Size, viewport: Size): Transform {
  const scaledWidth = content.width * transform.scale
  const scaledHeight = content.height * transform.scale
  const tx =
    scaledWidth <= viewport.width
      ? (viewport.width - scaledWidth) / 2
      : clamp(transform.tx, viewport.width - scaledWidth, 0)
  const ty =
    scaledHeight <= viewport.height
      ? (viewport.height - scaledHeight) / 2
      : clamp(transform.ty, viewport.height - scaledHeight, 0)
  return { scale: transform.scale, tx, ty }
}

/** 以视口内某个点为锚缩放，缩放后该点下的图表内容保持不动。 */
export function zoomAt(
  transform: Transform,
  content: Size,
  viewport: Size,
  point: Point,
  factor: number,
): Transform {
  const fitScale = fitTransform(content, viewport).scale
  const scale = clamp(transform.scale * factor, Math.min(MIN_SCALE, fitScale), MAX_SCALE)
  const ratio = scale / transform.scale
  const tx = point.x - (point.x - transform.tx) * ratio
  const ty = point.y - (point.y - transform.ty) * ratio
  return clampPan({ scale, tx, ty }, content, viewport)
}

/** 拖拽平移一段距离。 */
export function panBy(
  transform: Transform,
  content: Size,
  viewport: Size,
  dx: number,
  dy: number,
): Transform {
  return clampPan(
    { scale: transform.scale, tx: transform.tx + dx, ty: transform.ty + dy },
    content,
    viewport,
  )
}
