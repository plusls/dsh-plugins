/** Host 使用的可选 Web connection 服务结构类型与前向声明。 */

export interface RouteRegistration {
  readonly path: string
  readonly methods: readonly string[]
  readonly requestBody: 'streaming' | 'buffered'
  fetch: (request: Request) => Promise<Response>
}

export interface ConnectionServiceLike {
  readonly fetch: { register: (route: RouteRegistration) => () => void }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Web Host 的 connection 服务；Headless 组合没有这个属性。 */
    readonly connection: ConnectionServiceLike
  }
}
