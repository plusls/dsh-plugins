/** Hub Session 状态拉取：两个 composer 控件共用首取、取消与一次冷会话重试。 */

import { useCallback, useEffect, useState } from 'react'
import { fetchHubSession, type HubSessionState } from './api.ts'

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export interface HubSessionStateView {
  readonly session: HubSessionState | undefined
  readonly setSession: (session: HubSessionState) => void
  readonly error: string | undefined
  readonly setError: (error: string | undefined) => void
  readonly loading: boolean
}

export function useHubSessionState(sessionId: string): HubSessionStateView {
  const [session, setSessionState] = useState<HubSessionState | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  const [loading, setLoading] = useState(true)
  const [retriedCold, setRetriedCold] = useState(false)

  const setSession = useCallback((next: HubSessionState): void => {
    setSessionState(next)
    setError(undefined)
  }, [])

  const load = useCallback(async (signal?: AbortSignal): Promise<void> => {
    setLoading(true)
    try {
      const next = await fetchHubSession(sessionId, signal)
      if (signal?.aborted === true) return
      setSessionState(next)
      setError(undefined)
    } catch (caught: unknown) {
      if (signal?.aborted === true) return
      setError(errorText(caught))
    } finally {
      if (signal?.aborted !== true) setLoading(false)
    }
  }, [sessionId])

  useEffect(() => {
    const controller = new AbortController()
    setSessionState(undefined)
    setRetriedCold(false)
    setError(undefined)
    void load(controller.signal)
    return () => { controller.abort() }
  }, [load])

  // 打开冷 Hub Session 时首个请求可能早于 Host resume；只重试一次，避免轮询。
  useEffect(() => {
    if (retriedCold || session?.status !== 'cold') return undefined
    const timer = setTimeout(() => {
      setRetriedCold(true)
      void load()
    }, 800)
    return () => { clearTimeout(timer) }
  }, [load, retriedCold, session])

  return { session, setSession, error, setError, loading }
}
