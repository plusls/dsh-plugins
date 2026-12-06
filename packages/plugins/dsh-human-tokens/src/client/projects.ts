/**
 * 会话到项目的映射。
 *
 * 会话列表由界面侧持有，采样器看不到它，所以由输入区把当前会话的工作目录记下来，
 * 上报时随每个段落带上项目标识，Host 才能按项目聚合。
 *
 * @module client/projects
 */

const projects = new Map<string, string>()

/**
 * 记下某个会话的工作目录。空值不覆盖已有记录，避免界面加载中的空状态冲掉真实路径。
 * @param sessionId - 会话标识。
 * @param cwd - 工作目录。
 */
export function rememberProject(sessionId: string, cwd: string): void {
  if (sessionId === '' || cwd === '') return
  projects.set(sessionId, cwd)
}

/**
 * 查一个会话的项目。
 * @param sessionId - 会话标识。
 * @returns 工作目录；还没记下来时是空字符串。
 */
export function projectOf(sessionId: string): string {
  return projects.get(sessionId) ?? ''
}

/**
 * 从消息标识里取出会话标识。消息标识的格式是「会话:行标识」。
 * @param message - 消息标识。
 * @returns 会话标识。
 */
export function sessionOf(message: string): string {
  const index = message.indexOf(':')
  return index === -1 ? message : message.slice(0, index)
}