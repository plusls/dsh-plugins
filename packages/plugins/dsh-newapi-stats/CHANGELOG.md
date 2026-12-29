# @plusls/dsh-newapi-stats

## 0.3.0

### Minor Changes

- a9a497b: 新增管理员视角的渠道订阅余量：接入可选的 channel:read 权限，在弹层展示所有渠道的 Codex 订阅窗口和缓存余额窗口，缺少权限时不渲染该区域。
- 7eb3472: 新增访问令牌权限检查：保存令牌时同时检查 profile:read 与 usage:read，两项都必须通过；并在配置页增加“验证权限”按钮与结果提示。

## 0.2.0

### Minor Changes

- a093f79: 新增 New API 用量统计插件：在会话统计栏显示今日总 token 用量，弹层展示账户余额、近 7 天与 30 天的每日及按模型用量图表；配置页由用户填写站点地址与访问令牌，Host 校验后按站点把令牌写入 DSH 凭证服务。
