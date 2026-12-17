# 实现说明

这篇文档记录插件的结构和实现取舍，面向维护者；日常使用看仓库根目录的 [README](../README.md)。

## 结构

- Host 半（`src/index.ts`）：只通过 `connection.fetch.register` 注册一条只读路由 `/api/mermaid-pretty/runtime`，按需返回 `mermaid` 包里的 `dist/mermaid.min.js`，不访问外网，也不把 5.7 MB 运行时打进 Client 包。路由带内容 ETag，浏览器再次请求时匹配 `If-None-Match` 返回 304。
- Client 半（`src/client/`）：通过官方 `conversation.chat.markdown.fence` 的 `mermaid` key 接管 Mermaid 代码块；流式阶段和解析失败返回原生 `children`，不替换 Markdown 渲染链路，也不用 DOM observer。
- 打包依赖：`mermaid` 固定为 12.4.1；运行时由 `createRequire(import.meta.url).resolve('mermaid/dist/mermaid.min.js')` 在 Host 侧定位。

## Mermaid 配置

- `theme: 'base'`、`look: 'classic'`、`htmlLabels: false`、`securityLevel: 'strict'`、`suppressErrorRendering: true`。
- `themeVariables` 和 `themeCSS` 复刻 ChatGPT 前端渲染 Mermaid 时注入的样式：系统字体、16px 圆角节点、浅蓝节点底、14px 600 字重文字、13px 圆角边标签胶囊、灰色 1px 连线；亮暗各一份颜色。
- 布局保持 Mermaid 12.4.1 默认，不使用 `elk.preset: 'legacy'`；开启 `inheritDir: true`，让嵌套 `subgraph` 继承全局 TB 方向，避免无连线的组件框图被排成超宽横条。节点宽度不强制最小值（`minNodeWidth: 0`），文本不按 120px 强制折行（`wrappingWidth: 1000`）。
- `secure: ['htmlLabels']` 防止图内 `%%{init: ...}%%` 或 frontmatter 把标签改回 `foreignObject`；清理器会移除 `foreignObject`，不拦住的话节点文字会消失。
- SVG 清理按元素和属性做：移除 `script`、`foreignObject`、`iframe`、`object`、`embed`，去掉 `on*` 事件属性和 `javascript:`、`vbscript:`、`data:` URL。不要对整段序列化文本做关键词正则，那会误伤普通标签文字。

## 客户端渲染

- 运行时在第一次需要图表时才通过 `<script>` 注入，加载失败会清掉 pending 以便重试。
- 渲染器按「源码 + 明暗主题」缓存最近 32 份 SVG，并用 Promise 队列串行化 `initialize` 和 `render`，避免并发修改 Mermaid 全局配置。
- 明暗主题通过 DSH 提供的 `useTheme` 标准 prop 读取 `snapshot.active.colorScheme`，Client 插件注入 `theme` 服务和 `@deepseek-ai/dsh-client-ui-theme`，不直接读写 `body[data-ds-dark-theme]`。
- 图表明暗主题的亮暗两套 CSS 与 `themeVariables` 都写在 `src/client/theme.ts`。

## 全屏查看

- 点击右上角放大按钮会打开全屏查看层；层通过 portal 挂到 `body`，关闭时恢复焦点和页面滚动。
- 缩放和平移计算在 `src/client/viewer-math.ts`，有单测覆盖：适应屏幕、100%、以鼠标点为锚缩放、边界限制、超宽图低于 5% 的适应、拖拽平移。
- 交互缩放下限是 `min(5%, 适应屏幕缩放比例)`，所以超宽图不会被最小缩放限制裁切。
- 多指手势期间清空点击背景关闭的候选，避免双指缩放抬手时误关查看器。
- 打开时 Tab 焦点循环在查看层按钮内。

## 复制与下载

- 复制图像把 SVG 按 2 倍像素密度栅格化成 PNG（长边上限 4096），通过 `navigator.clipboard.write` 写入系统剪贴板。
- `ClipboardItem` 直接接收 `diagramToPngBlob` 返回的 Promise，保证 Safari 在用户手势内调用剪贴板 API。
- 浏览器禁用图片剪贴板时区分两种原因：非安全上下文提示需要 HTTPS 或 localhost，浏览器不支持才提示不支持；不会自动改成下载。
- 复制代码优先用 `navigator.clipboard.writeText`，非安全上下文下回退到临时 textarea 加 `document.execCommand('copy')`。

## 验证

```sh
pnpm install
pnpm check # lint、typecheck、单测、构建
pnpm run verify:install # 按 DSH 的 git 安装方式验证 prepare 和安装产物
```

测试覆盖 Host 路由（ETag/304、404）、主题配置（`secure`、默认布局）、查看器数学（缩放、平移、超宽图）和剪贴板能力判断。浏览器端视觉和交互用仓库中的实际 Mermaid 运行时做过无头 Chromium 冒烟渲染。

## 没做什么

- 没有内联编辑器、自定义主题面板、ELK/dagre 切换界面和 PNG/PDF 导出。
- 不处理文档预览面板中的 Mermaid 代码块。
- 没有插件内部开关；关闭功能直接停用插件。
