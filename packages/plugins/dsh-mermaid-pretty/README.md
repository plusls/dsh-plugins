# Mermaid 图表

在 DSH 会话里把 ```mermaid 代码块画成图表，装上就生效。

## 能做什么

- 回复生成结束后，Mermaid 代码块会直接显示成图表；模型还在输出或 Mermaid 语法有错时保留原来的代码块。
- 图表跟随 DSH 的亮色、暗色主题切换配色。
- 鼠标移到图表右上角会显示两个按钮：
  - `...` 菜单：显示源代码、复制为代码、复制为图像、下载图像。
  - 放大按钮：全屏查看图表。
- 点「显示源代码」会切回 DSH 原生代码块，再点「显示图表」切回图表。
- 全屏查看默认适应屏幕，滚轮缩放、按住拖动平移；鼠标移到图表文字上会变成工字光标，可直接拖选复制多行文字。双击图表在适应屏幕和 100% 之间切换，按 `Esc` 或点空白处关闭。触屏支持双指缩放和单指拖动。
- 不需要额外设置，安装即开启；在 Plugins 里停用或卸载本插件即可关闭。

## 效果

会话中渲染的流程图：

![Mermaid 流程图](docs/flowchart.svg)

组件嵌套框图：

![Mermaid 组件嵌套框图](docs/nested.svg)

## 安装

从仓库安装：

```sh
dsh plugin --profile web add 'github:plusls/dsh-plugins#<commit>&path:/packages/plugins/dsh-mermaid-pretty'
```

首次安装会被 pnpm 的构建脚本保护拒绝，按 DSH 插件安装文档和报错给出的 `allowBuilds` 键完成当前 profile 的授权后重试。

本地开发时也可以先构建，再把目录链接进 profile：

```sh
pnpm install
pnpm check
dsh plugin --profile web add ./packages/plugins/dsh-mermaid-pretty
```

## 复制图片的提示

「复制为图像」使用浏览器的剪贴板接口，要求页面通过 HTTPS 或 localhost 打开。通过 `http://<局域网 IP>` 打开 DSH 时，Chrome 会禁用这个接口，卡片上会提示需要 HTTPS 或 localhost；此时可以改用「下载图像」，或者用 HTTPS、localhost 访问 DSH。

「复制为代码」在普通 HTTP 页面下也能用。

实现原理和开发说明见 [docs/implementation.md](docs/implementation.md)。
