/** 快照缓存命中判断：配置、时区与过期时间都必须匹配。 */

export interface CacheEntry {
  readonly configKey: string
  readonly expiresAt: number
}

export function cacheHit(entry: CacheEntry | undefined, configKey: string, now: number): boolean {
  return entry !== undefined && entry.configKey === configKey && now < entry.expiresAt
}
