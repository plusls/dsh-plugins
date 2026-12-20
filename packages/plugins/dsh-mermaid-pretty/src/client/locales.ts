/** Mermaid 图表插件的界面文案。 */

export const LOCALE_NS = 'dsh-mermaid-pretty'

export interface Messages {
  showSource: string
  showDiagram: string
  copyCode: string
  copyImage: string
  downloadImage: string
  moreActions: string
  expand: string
  dialog: string
  close: string
  fit: string
  actual: string
  copiedCode: string
  copiedImage: string
  copyCodeFailed: string
  copyImageFailed: string
  copyImageUnsupported: string
  copyImageInsecure: string
  downloadImageFailed: string
}

export type LocaleKey = keyof Messages
export type Translate = (key: LocaleKey) => string

export const zh: Messages = {
  showSource: '显示源代码',
  showDiagram: '显示图表',
  copyCode: '复制为代码',
  copyImage: '复制为图像',
  downloadImage: '下载图像',
  moreActions: '更多操作',
  expand: '放大查看',
  dialog: 'Mermaid 图表预览',
  close: '关闭',
  fit: '适应屏幕',
  actual: '100%',
  copiedCode: '已复制代码',
  copiedImage: '已复制图像',
  copyCodeFailed: '复制代码失败',
  copyImageFailed: '复制图像失败',
  copyImageUnsupported: '当前浏览器不支持复制图片',
  copyImageInsecure: '复制图片需要 HTTPS 或 localhost 访问，当前页面不是安全上下文',
  downloadImageFailed: '下载图像失败',
}

export const en: Messages = {
  showSource: 'Show source code',
  showDiagram: 'Show diagram',
  copyCode: 'Copy as code',
  copyImage: 'Copy as image',
  downloadImage: 'Download image',
  moreActions: 'More actions',
  expand: 'Expand diagram',
  dialog: 'Mermaid diagram preview',
  close: 'Close',
  fit: 'Fit to screen',
  actual: '100%',
  copiedCode: 'Code copied',
  copiedImage: 'Image copied',
  copyCodeFailed: 'Failed to copy code',
  copyImageFailed: 'Failed to copy image',
  copyImageUnsupported: 'This browser cannot copy images',
  copyImageInsecure:
    'Copying images requires HTTPS or localhost; this page is not a secure context',
  downloadImageFailed: 'Failed to download image',
}
