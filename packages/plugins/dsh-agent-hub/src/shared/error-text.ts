/** 捕获值到可读文本的统一转换。 */

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
