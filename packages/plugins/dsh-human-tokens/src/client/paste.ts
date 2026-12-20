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

/** 扣除粘贴额度后仍达到这个长度的增量视为粘贴、程序化插入或草稿恢复，不计输入。 */
export const PASTE_THRESHOLD = 20

/** 粘贴额度只在粘贴后这么久内的修订里有效，避免陈旧额度被后来的输入消费。 */
export const PASTE_TTL_MS = 2_000

/** 跟踪器需要的文档能力。 */
export interface PasteDocument {
  addEventListener: (type: string, listener: (event: unknown) => void, capture: boolean) => void
  removeEventListener: (type: string, listener: (event: unknown) => void, capture: boolean) => void
  getSelection: () => { toString: () => string } | null
}

let owed = 0
let owedAt = 0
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
  const delta = Math.max(0, pastedText.length - selected)
  if (delta === 0) return
  const now = Date.now()
  // 旧额度过期就该作废，不能借新粘贴重新计时。
  if (owed > 0 && now - owedAt > PASTE_TTL_MS) owed = 0
  owed += delta
  owedAt = now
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
 * 删除、等长替换或撤销会让净增长不大于零，此时清空粘贴额度，避免之后手动输入被误扣。
 * 扣减后仍有大段增量说明不是逐字敲的（程序化插入、草稿恢复，或原生端没有 paste 事件），
 * 按阈值整体忽略。
 * @param netGrowth - 草稿这次修订的净增长字符数，可以是负数。
 * @param pending - 尚未扣掉的粘贴字符数。
 * @returns 应计入输入的字符数，以及剩余的粘贴额度（一次性消费后恒为 0）。
 */
export function creditTyping(
  netGrowth: number,
  pending: number,
): { credited: number; left: number } {
  if (netGrowth <= 0) return { credited: 0, left: 0 }
  const used = Math.min(netGrowth, pending)
  const credited = netGrowth - used
  // 额度只服务紧随粘贴的那一次修订：DSH 的一次粘贴是单个编辑事务，
  // 留着余额会在编辑器清洗占位符或拒收粘贴时吞掉之后的真实输入。
  if (credited >= PASTE_THRESHOLD) return { credited: 0, left: 0 }
  return { credited, left: 0 }
}

/**
 * 取走待扣减的粘贴量，并给出这一轮应该计入的输入字符数。
 * @param netGrowth - 草稿这次修订的净增长字符数。
 * @param now - 当前时刻，默认取系统时间；用于过期判断。
 * @returns 应计入输入的字符数。
 */
export function takeTyped(netGrowth: number, now = Date.now()): number {
  if (owed > 0 && now - owedAt > PASTE_TTL_MS) owed = 0
  const result = creditTyping(netGrowth, owed)
  owed = result.left
  return result.credited
}
