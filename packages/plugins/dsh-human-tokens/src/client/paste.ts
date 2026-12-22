/**
 * 粘贴跟踪：输入统计只该算自己敲的字，粘贴进来的内容不算。
 *
 * 浏览器在草稿更新之前先派发 paste 或 drop 事件，所以这里记下粘贴发生在
 * 哪一次修订之前，InputProbe 下一次看到草稿更新时整笔不记为手动输入。
 *
 * @module client/paste
 */

/** 输入框的标记，DSH 在 composer 的可编辑元素上写着它。 */
const COMPOSER_INPUT = '[data-composer-input]'

/** 非粘贴的大段增量达到这个 huk 数就视为粘贴、程序化插入或草稿恢复，不计输入。 */
export const PASTE_THRESHOLD = 20

/** 粘贴标记只在粘贴后这么久内的修订里有效，避免陈旧标记吞掉后来的输入。 */
export const PASTE_TTL_MS = 2_000

/** 跟踪器需要的文档能力。 */
export interface PasteDocument {
  addEventListener: (type: string, listener: (event: unknown) => void, capture: boolean) => void
  removeEventListener: (type: string, listener: (event: unknown) => void, capture: boolean) => void
  getSelection: () => { toString: () => string } | null
}

let pastePending = false
let pasteAt = 0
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

function normalizeNewlines(text: string): string {
  return text.replaceAll('\r\n', '\n')
}

/**
 * 记下一次会改变草稿的粘贴或拖入。
 *
 * 不按粘贴文本单独换算 huk 再扣减：粘贴会改变上下文分词（例如在 foobar 中间贴入空格得到 foo bar），
 * 单独换算粘贴片段会算出 0 huk，而整个草稿的净增长却是 1。把整次粘贴修订标记为粘贴事务，
 * 下一次草稿修订的净增长全部不计入手动输入，就不依赖上下文分词。
 * 选中内容与粘贴内容完全相同时编辑器不会产生新修订，不设置标记，避免吞掉紧随其后的手动输入。
 * @param document - 文档，用来读取当前选区。
 * @param pastedText - 剪贴板或拖入的文本。
 */
function recordPaste(document: PasteDocument, pastedText: string): void {
  if (pastedText.length === 0) return
  const selected = document.getSelection()?.toString() ?? ''
  if (normalizeNewlines(selected) === normalizeNewlines(pastedText)) return
  pastePending = true
  pasteAt = Date.now()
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
    pastePending = false
  }
}

/**
 * 把一次草稿修订的净增长换算成应计入输入的 huk 数。
 *
 * 删除、等长替换或撤销会让净增长不大于零，此时不计输入。
 * 仍有大段增量说明不是逐字敲的（程序化插入、草稿恢复，或原生端没有 paste 事件），
 * 按阈值整体忽略。
 * @param netGrowth - 草稿这次修订的净增长 huk 数，可以是负数。
 * @returns 应计入输入的 huk 数。
 */
export function creditTyping(netGrowth: number): number {
  if (netGrowth <= 0 || netGrowth >= PASTE_THRESHOLD) return 0
  return netGrowth
}

/**
 * 消费待处理的粘贴事务，并给出这一轮应该计入的输入 huk 数。
 * @param netGrowth - 草稿这次修订的净增长 huk 数。
 * @param now - 当前时刻，默认取系统时间；用于过期判断。
 * @returns 应计入输入的 huk 数。
 */
export function takeTyped(netGrowth: number, now = Date.now()): number {
  if (pastePending) {
    const fresh = now - pasteAt <= PASTE_TTL_MS
    pastePending = false
    if (fresh) return 0
  }
  return creditTyping(netGrowth)
}
