/** 统计栏与弹层里用的小图标，跟随 currentColor。 */

export function GaugeIcon({ size = 14 }: { readonly size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M2.8 11.2a5.6 5.6 0 1 1 10.4 0"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
      <path d="M8 10.4 10.6 6.6" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      <path d="M5.6 12.9h4.8" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  )
}

export function RefreshIcon({ busy }: { readonly busy: boolean }) {
  return (
    <svg
      className="mps-refreshIcon"
      data-busy={busy}
      width="13"
      height="13"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M13 8a5 5 0 1 1-1.6-3.7"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
      <path
        d="M13 2.6v3h-3"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}
