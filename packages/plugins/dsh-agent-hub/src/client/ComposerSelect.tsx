/** Composer 下拉 chip 与菜单：模型、权限与运行时共用，菜单交互复用 ui-primitives Menu。 */

import { useState, type ReactNode } from 'react'
import {
  IconChevronDownOutlineRegular,
  Menu,
  type MenuEntry,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { COMPOSER_STYLES } from './styles.ts'

export interface ComposerSelectOption<T = string> {
  readonly value: T
  readonly label: string
  readonly title?: string | undefined
  readonly disabled?: boolean | undefined
}

export interface ComposerMenuSection<T = string> {
  readonly id: string
  readonly label?: string | undefined
  readonly value: T
  readonly options: readonly ComposerSelectOption<T>[]
  readonly onSelect: (value: T) => void
}

export interface ComposerMenuProps<T = string> {
  readonly ariaLabel: string
  readonly title?: string | undefined
  readonly disabled: boolean
  readonly leading?: ReactNode
  readonly trigger: ReactNode
  readonly sections: readonly ComposerMenuSection<T>[]
  /** 选项值相等判定；默认 Object.is，非字符串值应传入结构比较函数。 */
  readonly equals?: ((left: T, right: T) => boolean) | undefined
}

interface ComposerSelectBaseProps<T> {
  readonly ariaLabel: string
  readonly title?: string | undefined
  readonly value: T
  readonly options: readonly ComposerSelectOption<T>[]
  readonly disabled: boolean
  readonly leading?: ReactNode
  readonly onChange: (value: T) => void
  readonly equals?: ((left: T, right: T) => boolean) | undefined
}

type ComposerSelectFallbackProps<T> = [T] extends [string]
  ? { readonly fallbackLabel?: string | undefined; readonly trigger?: ReactNode }
  : | { readonly fallbackLabel: string; readonly trigger?: ReactNode }
    | { readonly fallbackLabel?: string | undefined; readonly trigger: ReactNode }

export type ComposerSelectProps<T = string> = ComposerSelectBaseProps<T> &
  ComposerSelectFallbackProps<T>

/** 解析当前选中项或回退标签；非字符串值未命中且缺少 fallbackLabel 时返回 null，避免把对象拼成字符串。 */
export function composerSelectLabel<T>(
  value: T,
  options: readonly ComposerSelectOption<T>[],
  equals: (left: T, right: T) => boolean = Object.is,
  fallbackLabel?: string,
): string | null {
  const current = options.find((option) => equals(option.value, value))
  if (current !== undefined) return current.label
  if (fallbackLabel !== undefined) return fallbackLabel
  return typeof value === 'string' ? value : null
}

interface MenuOption<T> {
  readonly section: ComposerMenuSection<T>
  readonly option: ComposerSelectOption<T>
  readonly selected: boolean
}

export function ComposerMenu<T = string>(props: ComposerMenuProps<T>): ReactNode {
  const { ariaLabel, title, disabled, leading, trigger, sections, equals = Object.is } = props
  const [open, setOpen] = useState(false)
  const options = new Map<string, MenuOption<T>>()
  const items: MenuEntry[] = []
  const selectedIds: string[] = []
  sections.forEach((section, sectionIndex) => {
    if (sectionIndex > 0) items.push({ type: 'separator', id: 'separator-' + String(sectionIndex) })
    if (section.label !== undefined) {
      items.push({ type: 'label', id: 'label-' + section.id, text: section.label })
    }
    section.options.forEach((option, optionIndex) => {
      const id = String(sectionIndex) + ':' + String(optionIndex)
      const selected = equals(option.value, section.value)
      options.set(id, { section, option, selected })
      if (selected) selectedIds.push(id)
      items.push({
        id,
        label:
          option.title === undefined ? (
            option.label
          ) : (
            <span title={option.title}>{option.label}</span>
          ),
        ...(option.disabled === true ? { disabled: true } : {}),
      })
    })
  })
  const select = (id: string): void => {
    const entry = options.get(id)
    if (entry === undefined) return
    setOpen(false)
    if (!entry.selected) entry.section.onSelect(entry.option.value)
  }
  return (
    <>
      <style>{COMPOSER_STYLES}</style>
      <Menu
        open={open && !disabled}
        onClose={() => {
          setOpen(false)
        }}
        items={items}
        selectedIds={selectedIds}
        onSelect={select}
        portal
        side="top"
        minWidthFromAnchor
        className="ahb-composerSelect"
        anchor={
          <button
            type="button"
            className="ahb-composerSelectTrigger"
            data-leading={leading === undefined ? undefined : ''}
            disabled={disabled}
            aria-label={ariaLabel}
            title={title}
            aria-haspopup="menu"
            aria-expanded={open}
            onClick={() => {
              setOpen((value) => !value)
            }}
          >
            {leading === undefined ? null : (
              <span className="ahb-composerLeading" aria-hidden="true">
                {leading}
              </span>
            )}
            {trigger}
            <span className="ahb-composerChevron" data-open={open || undefined} aria-hidden="true">
              <IconChevronDownOutlineRegular size={12} />
            </span>
          </button>
        }
      />
    </>
  )
}

export function ComposerSelect<T = string>(props: ComposerSelectProps<T>): ReactNode {
  const {
    ariaLabel,
    title,
    value,
    options,
    disabled,
    leading,
    onChange,
    equals = Object.is,
  } = props
  const label = composerSelectLabel(value, options, equals, props.fallbackLabel)
  const triggerNode =
    props.trigger ??
    (label === null ? null : <span className="ahb-composerSelectLabel">{label}</span>)
  return (
    <ComposerMenu<T>
      ariaLabel={ariaLabel}
      title={title}
      disabled={disabled}
      leading={leading}
      trigger={triggerNode}
      sections={[{ id: 'default', value, options, onSelect: onChange }]}
      equals={equals}
    />
  )
}
