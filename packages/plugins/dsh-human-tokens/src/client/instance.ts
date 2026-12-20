import { createHumanTokensStore, type HumanTokensState } from './state.ts'
import type { Uploader } from './upload.ts'

/** 整个插件共用的界面状态；浏览器里一个页面只有一份。 */
export const store = createHumanTokensStore()

/** 供 useSyncExternalStore 使用的绑定订阅函数。 */
export const subscribe = (listener: () => void): (() => void) => store.subscribe(listener)

/** 供 useSyncExternalStore 使用的绑定读取函数。 */
export const getSnapshot = (): HumanTokensState => store.getSnapshot()

let uploaderRef: Uploader | undefined

/**
 * 登记上报器。输入探针在渲染时可能早于插件装配，所以通过这个入口间接访问。
 * @param uploader - 本次装配创建的上报器。
 */
export function attachUploader(uploader: Uploader): void {
  uploaderRef = uploader
}

/**
 * 记一次输入净增长。上报器还没登记时静默忽略。
 * @param chars - 本次新增的字符数。
 */
export function addTyped(chars: number): void {
  uploaderRef?.addTyped(chars)
}
