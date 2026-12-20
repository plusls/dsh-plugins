/** 低频率更新的当前时间；相对时间显示用，每分钟刷新一次。 */

import { useEffect, useState } from 'react'

const REFRESH_MS = 60_000

export function useNow(): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => {
      setNow(Date.now())
    }, REFRESH_MS)
    return () => {
      clearInterval(timer)
    }
  }, [])
  return now
}
