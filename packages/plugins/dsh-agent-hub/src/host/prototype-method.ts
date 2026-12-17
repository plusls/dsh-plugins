/** 沿原型链读取原始方法描述符，跳过实例上后来安装的包装方法。 */

export function methodOf(target: object, key: PropertyKey): unknown {
  let cursor: object | null = target
  while (cursor !== null) {
    const descriptor = Object.getOwnPropertyDescriptor(cursor, key)
    if (descriptor !== undefined) return descriptor.value
    cursor = Object.getPrototypeOf(cursor)
  }
  return undefined
}

/**
 * 在实例上安装包装方法并返回按原属性描述符恢复的清理函数。
 * Cordis 服务访问层会把读取到的方法包成 traceable Proxy，不能用属性读取结果和原函数做身份比较。
 */
export function replaceInstanceMethod(
  target: object,
  key: PropertyKey,
  replacement: unknown,
): () => void {
  const previous = Object.getOwnPropertyDescriptor(target, key)
  Reflect.set(target, key, replacement)
  return () => {
    const current = Object.getOwnPropertyDescriptor(target, key)
    if (current?.value !== replacement) return
    if (previous === undefined) Reflect.deleteProperty(target, key)
    else Object.defineProperty(target, key, previous)
  }
}
