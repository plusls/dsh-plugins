/**
 * 粘贴跟踪：输入统计只该算自己敲的字，粘贴进来的内容不算。
 *
 * 浏览器在草稿更新之前先派发 paste 或 drop 事件，所以这里记下的量一定先于
 * InputProbe 看到的那次净增长，扣减时不会漏。
 *
 * @module client/paste
 */

/** 输入框的标记，DSH 在 composer 的可编辑元素上写着它。 */
const COMPOSER_INPUT = '[data-composer-input]'

/** 跟踪器需要的文档能力。 */
export interface PasteDocument {
  addEventListener(type: string, listener: (event: unknown) => void, capture: boolean): void
  removeEventListener(type: string, listener: (event: unknown) => void, capture: boolean): void
  getSelection(): { toString(): string } | null
}

let owed = 0
let references = 0
let detach: (() => void) | undefined

function textOf(event: unknown, field: 'clipboardData' | 'dataTransfer'): string {
  if (event === null || typeof event !== 'object') return ''
  const data = Reflect.get(event, field)
  if (data === null || typeof data !== 'object') return ''
  const getData = Reflect.get(data, 'getData')
  if (typeof getData !== 'function') return ''
  const text: unknown = getData.call(data, 'text')
  return typeof text === 'string' ? text : ''
}

/**
 * 判断事件目标是不是聊天输入区里的元素。
 *
 * 必须限定范围：在文档上监听会同时收到搜索框、设置面板等其它输入框的粘贴，
 * 那些内容不该从聊天输入的额度里扣。
 * @param target - 事件目标。
 * @returns 是否属于 composer。
 */
export function isComposerTarget(target: unknown): boolean {
  if (target === null || typeof target !== 'object') return false
  const closest = Reflect.get(target, 'closest')
  if (typeof closest !== 'function') return false
  return closest.call(target, COMPOSER_INPUT) !== null
}

/**
 * 记下一次粘贴带来的净增量。
 *
 * 选中内容会被替换掉，所以净影响是「粘贴长度减去选中长度」；不减的话，
 * 差额会作为额度留在账上，之后自己敲的字会被当成粘贴扣掉。
 * @param document - 文档，用来读取当前选区。
 * @param pastedText - 剪贴板或拖入的文本。
 */
function recordPaste(document: PasteDocument, pastedText: string): void {
  const selected = document.getSelection()?.toString().length ?? 0
  owed += Math.max(0, pastedText.length - selected)
}

/**
 * 开始跟踪粘贴与拖入。用引用计数管理，最后一个使用者释放时撤掉监听。
 * @param document - 文档。
 * @returns 释放函数。
 */
export function attachPasteTracking(document: PasteDocument): () => void {
  if (detach === undefined) {
    const onPaste = (event: unknown): void => {
      if (event === null || typeof event !== 'object') return
      if (!isComposerTarget(Reflect.get(event, 'target'))) return
      recordPaste(document, textOf(event, 'clipboardData'))
    }
    const onDrop = (event: unknown): void => {
      if (event === null || typeof event !== 'object') return
      if (!isComposerTarget(Reflect.get(event, 'target'))) return
      recordPaste(document, textOf(event, 'dataTransfer'))
    }
    // 捕获阶段监听：输入区可能自己阻止冒泡。
    document.addEventListener('paste', onPaste, true)
    document.addEventListener('drop', onDrop, true)
    detach = () => {
      document.removeEventListener('paste', onPaste, true)
      document.removeEventListener('drop', onDrop, true)
    }
  }
  references += 1
  return () => {
    references -= 1
    if (references > 0) return
    detach?.()
    detach = undefined
    owed = 0
  }
}

/**
 * 从净增长里扣掉粘贴的部分。
 *
 * 删除或撤销会让净增长变负，此时同步收回粘贴额度，避免之后手动输入被误扣。
 * @param netGrowth - 草稿这次修订的净增长字符数，可以是负数。
 * @param pending - 尚未扣掉的粘贴字符数。
 * @returns 应计入输入的字符数，以及剩余的粘贴额度。
 */
export function creditTyping(netGrowth: number, pending: number): { credited: number; left: number } {
  if (netGrowth <= 0) return { credited: 0, left: Math.max(0, pending + netGrowth) }
  const used = Math.min(netGrowth, pending)
  return { credited: netGrowth - used, left: pending - used }
}

/**
 * 取走待扣减的粘贴量，并给出这一轮应该计入的输入字符数。
 * @param netGrowth - 草稿这次修订的净增长字符数。
 * @returns 应计入输入的字符数。
 */
export function takeTyped(netGrowth: number): number {
  const result = creditTyping(netGrowth, owed)
  owed = result.left
  return result.credited
}