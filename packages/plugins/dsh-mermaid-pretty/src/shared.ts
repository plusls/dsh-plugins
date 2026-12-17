/** Host 与 Client 共用的路由。 */

/** Host 注册的 Mermaid 运行时 Fetch 路由。 */
export const RUNTIME_ROUTE = '/api/mermaid-pretty/runtime'

/** 浏览器按文档相对路径访问运行时，Web 壳挂在子路径下时不会跳出挂载点。 */
export const RUNTIME_REQUEST_PATH = RUNTIME_ROUTE.slice(1)
