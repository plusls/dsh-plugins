/** 图表菜单和工具栏使用的小图标。 */

import type { ReactNode } from 'react'

interface IconProps {
  readonly size?: number | undefined
}

function Icon({ size = 16, children }: IconProps & { readonly children: ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  )
}

export function IconMore({ size }: IconProps) {
  return (
    <Icon size={size}>
      <circle cx="3" cy="8" r="1" fill="currentColor" stroke="none" />
      <circle cx="8" cy="8" r="1" fill="currentColor" stroke="none" />
      <circle cx="13" cy="8" r="1" fill="currentColor" stroke="none" />
    </Icon>
  )
}

export function IconExpand({ size }: IconProps) {
  return (
    <Icon size={size}>
      <path d="M9.5 2.5h4v4M6.5 13.5h-4v-4M13 3 9.2 6.8M3 13l3.8-3.8" />
    </Icon>
  )
}

export function IconCode({ size }: IconProps) {
  return (
    <Icon size={size}>
      <path d="M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5M9 3.5l-2 9" />
    </Icon>
  )
}

export function IconCopy({ size }: IconProps) {
  return (
    <Icon size={size}>
      <rect x="5.5" y="5.5" width="7.5" height="8" rx="1.5" />
      <path d="M10.5 3.5h-6a1 1 0 0 0-1 1v7" />
    </Icon>
  )
}

export function IconImage({ size }: IconProps) {
  return (
    <Icon size={size}>
      <rect x="2" y="3" width="12" height="10" rx="1.5" />
      <circle cx="5.5" cy="6.2" r="0.9" fill="currentColor" stroke="none" />
      <path d="m3 11.5 3-3 2.5 2.5 1.5-1.5 3 2.5" />
    </Icon>
  )
}

export function IconDownload({ size }: IconProps) {
  return (
    <Icon size={size}>
      <path d="M8 2.5v7.5M5 7.5 8 10.5l3-3M3 13.5h10" />
    </Icon>
  )
}
