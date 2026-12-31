# dsh-plugins

本仓库收纳自用的 DeepSeek Harness（DSH）插件。每个插件是 `packages/plugins/<name>` 下独立的 DSH bundle 包，都能用 git 地址单独安装到任意 profile，不需要先把插件发布到 npm。

## 插件

| 包                                    | 作用                                                                                                                                                                                                                                          |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/plugins/dsh-magpie-stats`   | 在会话统计栏只显示 Magpie 今日总 token 消耗（含缓存读写），点击查看订阅额度已用比例、重置时间、近 7 天（可切换到 30 天）的总用量与各 provider 每日图表；只读 magpie 网关接口，插件页配置网关地址与凭证引用，可从 DSH 模型 provider 配置导入。 |
| `packages/plugins/dsh-newapi-stats`   | 在会话统计栏显示 New API 今日总 token 用量，点击查看账户余额、近 7 天（可切换到 30 天）的按日及按模型每日用量图表与管理员视角的渠道订阅余量；插件页填写站点地址与访问令牌并校验权限，令牌由 Host 校验后存入 DSH 凭证服务。                    |
| `packages/plugins/dsh-human-tokens`   | 统计人类实际读入的 AI 文字、自己输入的字数和阅读停留，显示在侧边栏；数据只存本机，测量依赖聊天界面的 DOM 标记。                                                                                                                               |
| `packages/plugins/dsh-hidden-plugins` | 在插件页新增“隐藏插件”标签页，列出默认隐藏与 `HIDDEN_BUNDLES` 中可选的插件，并提供 Host 允许的启停开关。                                                                                                                                      |
| `packages/plugins/dsh-agent-hub`      | 提供 Agent 归属树（session_group）与通用外部 harness 接入框架，将外部 Agent 接入为标准 DSH Session，统一支持模型与权限目录、进程内工具桥接、交互审批、消息级回退与跨会话管理工具。                                                            |
| `packages/plugins/dsh-agent-codex`    | 基于 Agent Hub 与本机 `codex app-server` 的 Codex adapter，把 Codex CLI 接入为普通 DSH Session，提供实例设置页、模型与模式目录、stdio MCP 工具桥、共享 `dsh` skill、权限与用户交互桥接、外部工具时间线、恢复/fork/revert 与原生会话导入。     |
| `packages/plugins/dsh-mermaid-pretty` | 在会话中把 Mermaid 代码块渲染成 ChatGPT 风格图表，提供复制图片、源码切换和全屏缩放；装上即生效，在 Plugins 里启用或停用插件即可开关。                                                                                                         |

| packages/plugins/dsh-compaction-meter | 校正输入框下方的上下文用量，以当前模型的自动压缩阈值作为显示分母，其他组件继续读取原始模型窗口。

## 仓库约定

- 插件 TypeScript 源码放 `src/`，`tsdown` 输出 `lib/index.js`，`exports` 指向构建产物。
- 包的 manifest 声明 `dsh.bundle.patch`、`engines.dsh`、`exports` 的 `locale/*.json` 与 `icon`，安装前完成插件页元数据、多语言标题和图标。
- 需要浏览器界面的插件在 `src/client/` 放 Client 入口，manifest 用 `dsh.client` 声明并导出 `./client`，`tsdown` 把它输出成模块加载器要求的 `lib/client.js`。
- 共享依赖的版本统一写在 `pnpm-workspace.yaml` 的 `catalog`，根 `package.json` 的工具、`@deepseek-ai/*` 类型包和插件包的构建工具都通过 `catalog:` 引用。插件包只声明运行时依赖，以及 git 安装时 `prepare` 需要的构建依赖（例如 `tsdown`、构建时内联的纯数据 DSH 包）；lint、类型检查和单测只在仓库根工具链运行。
- 运行时 import 的 DSH 共享包写进 `peerDependencies`，并在根 `devDependencies` 放固定版本供类型检查和单测；只用于类型的 DSH 包只需在根 `devDependencies` 声明，都从 npm 安装。无共享实例状态、跨副本安全的工具包（例如 `@deepseek-ai/dsh-brand`）可以放 `dependencies`，git 安装时由 pnpm 直接装上。
- 仓库根不保存任何本机绝对路径，CI 与别人克隆后可以直接安装。
- JSON、YAML、Markdown 以及 TypeScript、TSX、MJS 由 Prettier 格式化，YAML 语义规则由 ryl 检查，配置文件分别是 `.prettierrc.json` 和 `.ryl.toml`。
- 插件的构建配置是 `tsdown.config.ts`，`build` 和 `prepare` 通过 `tsdown --config-loader unrun` 加载，避免 Node 拒绝为 `node_modules` 下的 TypeScript 文件剥离类型而影响从 git 安装时的 `prepare`。
- 发布使用 Changesets，各包独立版本；需要发版的改动在 PR 中加入 `.changeset` 文件。合并到 main 后 release workflow 会创建或更新 Version Packages PR，合并该 PR 后构建待发布插件及其 workspace 依赖，再仅对待发布插件运行 lint、类型检查、测试和 git 安装验证，然后发布 npm 并生成对应 GitHub Release；本地也可以运行 `pnpm changeset version` 更新版本和 `CHANGELOG.md`。

## 开发

```sh
pnpm install
pnpm run hooks:install  # 设置 pre-commit，提交前运行 lint、YAML lint、格式检查和 typecheck
pnpm changeset          # 为本次改动选择要发布的包和版本级别
pnpm changeset version  # 按待处理的 changeset 更新版本和 CHANGELOG
pnpm format             # 格式化代码、JSON、YAML 和 Markdown
pnpm check              # lint、YAML lint、格式检查、类型检查、单测、构建
pnpm run verify:install # 按 DSH 的 git 安装方式验证 prepare 和安装产物
```

ryl 的 npm 包不提供 macOS x64 二进制；Intel Mac 需要安装同版本 ryl，并用 `RYL_BINARY_PATH` 指向可执行文件。

CI 按改动的插件运行：插件构建、lint、类型检查、测试和 `verify:install` 只覆盖受影响的插件；根配置等插件目录之外的文件变化时运行全部插件，根目录工具和配置文件单独检查。

## 从 git 安装单个插件

每个插件的 README 给出自己的 git 安装命令；每个插件都能从 git 地址单独安装到 profile。安装机制和首次构建授权的处理以 DSH 插件安装文档为准。

## 新增插件

复制 `packages/plugins/dsh-hidden-plugins` 为 `packages/plugins/<name>`，修改 `package.json` 的 `name`、`description`、`version`、`engines.dsh`，调整 `cordis.patch.yml` 的行 id 与模块名，改写 `locale/*.json`、`icon.svg` 和 README，然后运行 `pnpm install` 与 `pnpm run check`。纯 Host 插件删除 `package.json` 的 `dsh.client`、`./client` 导出与 `src/client`。每个插件单独占一个包，互不依赖。
