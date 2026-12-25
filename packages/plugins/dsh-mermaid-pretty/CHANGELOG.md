# @plusls/dsh-mermaid-pretty

## 0.2.1

### Patch Changes

- c792b57: 修复全屏查看器的文字选择与拖拽交互：鼠标移到图表文字上显示工字光标并可拖选复制多行文字，从非文字区域拖动只平移图表并清除选区，点击或拖选链接文字不再跳转，步骤编号文字也可以正常选中；拖动已选文字时阻止浏览器原生拖拽，消除半透明拖影。

## 0.2.0

### Minor Changes

- 3ef8393: 适配 DSH 0.4.0-alpha.1：`engines.dsh` 与 `@deepseek-ai/dsh-*` 依赖范围改为 `^0.4.0-0`（不再支持 0.3），cordis 改为 `~4.2.2-alpha.3`，schemastery 改为 `~3.20.2-alpha.3`。

## 0.1.1

### Patch Changes

- f184ab9: 补齐 npm 包的 `repository` 元数据，使插件市场可以把包关联到 `plusls/dsh-plugins` 的 `packages/plugins/dsh-mermaid-pretty`。
