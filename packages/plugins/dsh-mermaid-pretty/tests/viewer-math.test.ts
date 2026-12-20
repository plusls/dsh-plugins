import { describe, expect, it } from 'vitest'
import {
  MIN_SCALE,
  fitTransform,
  naturalTransform,
  panBy,
  zoomAt,
} from '../src/client/viewer-math.ts'
import { clipboardImageSupport } from '../src/client/raster.ts'

const content = { width: 600, height: 400 }
const viewport = { width: 800, height: 600 }

describe('Mermaid 全屏查看数学', () => {
  it('适应屏幕时完整放下内容并居中', () => {
    const fit = fitTransform(content, viewport, 32)
    expect(fit.scale).toBeCloseTo((viewport.width - 64) / content.width)
    expect(fit.tx).toBeCloseTo(32)
    expect(fit.scale * content.height).toBeLessThanOrEqual(viewport.height - 64)

    const large = fitTransform({ width: 1200, height: 800 }, viewport, 32)
    expect(large.scale * 1200).toBeLessThanOrEqual(viewport.width - 64)
    expect(large.scale * 800).toBeLessThanOrEqual(viewport.height - 64)
    expect(large.tx).toBeGreaterThanOrEqual(0)
  })

  it('100% 按原始尺寸居中', () => {
    const natural = naturalTransform(content, viewport)
    expect(natural).toEqual({ scale: 1, tx: 100, ty: 100 })
  })

  it('滚轮缩放保持鼠标下的内容点不动', () => {
    const before = { scale: 2, tx: -100, ty: -100 }
    const point = { x: 300, y: 300 }
    const after = zoomAt(
      before,
      { width: 1000, height: 1000 },
      { width: 800, height: 800 },
      point,
      2,
    )
    expect(after.scale).toBe(4)
    const contentXBefore = (point.x - before.tx) / before.scale
    const contentXAfter = (point.x - after.tx) / after.scale
    const contentYBefore = (point.y - before.ty) / before.scale
    const contentYAfter = (point.y - after.ty) / after.scale
    expect(contentXAfter).toBeCloseTo(contentXBefore)
    expect(contentYAfter).toBeCloseTo(contentYBefore)
  })

  it('超宽图适应屏幕可以低于交互下限，不被裁切', () => {
    const wide = { width: 9000, height: 200 }
    const narrow = { width: 390, height: 844 }
    const fit = fitTransform(wide, narrow)
    expect(fit.scale).toBeCloseTo((390 - 64) / 9000)
    expect(fit.scale).toBeLessThan(MIN_SCALE)
    expect(fit.tx).toBeGreaterThanOrEqual(0)
    expect(fit.tx + wide.width * fit.scale).toBeLessThanOrEqual(narrow.width)

    const zoomedOut = zoomAt(fit, wide, narrow, { x: 195, y: 422 }, 0.1)
    expect(zoomedOut.scale).toBeCloseTo(fit.scale)
  })

  it('缩放和平移都被限制在有效范围内', () => {
    const huge = zoomAt({ scale: 4, tx: 0, ty: 0 }, content, viewport, { x: 400, y: 300 }, 1000)
    expect(huge.scale).toBe(8)

    const panned = panBy(
      { scale: 2, tx: -100, ty: -100 },
      { width: 1000, height: 1000 },
      viewport,
      -5000,
      -5000,
    )
    expect(panned.tx).toBe(viewport.width - 2000)
    expect(panned.ty).toBe(viewport.height - 2000)

    const centered = panBy({ scale: 1, tx: 0, ty: 0 }, content, viewport, 500, 500)
    expect(centered.tx).toBe(100)
    expect(centered.ty).toBe(100)
  })
})

describe('复制图片能力判断', () => {
  it('非安全上下文单独报告，不误报成浏览器不支持', () => {
    expect(clipboardImageSupport(false, false, false)).toBe('insecure')
    expect(clipboardImageSupport(true, false, true)).toBe('unsupported')
    expect(clipboardImageSupport(true, true, true)).toBe('supported')
  })
})
