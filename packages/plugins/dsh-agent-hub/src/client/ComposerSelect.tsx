/** Composer 下拉 chip 与菜单：模型、权限与运行时共用，菜单交互复用 ui-primitives Menu。 */

import { useState, type ReactNode } from 'react'
import {
  IconChevronDownOutlineRegular,
  Menu,
  type MenuEntry,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { COMPOSER_STYLES } from './styles.ts'

export interface ComposerSelectOption {
  readonly value: string
  readonly label: string
  readonly title?: string | undefined
  readonly disabled?: boolean | undefined
}

export interface ComposerMenuSection {
  readonly id: string
  readonly label?: string | undefined
  readonly value: string
  readonly options: readonly ComposerSelectOption[]
  readonly onSelect: (value: string) => void
}

export interface ComposerMenuProps {
  readonly ariaLabel: string
  readonly title?: string | undefined
  readonly disabled: boolean
  readonly leading?: ReactNode
  readonly trigger: ReactNode
  readonly sections: readonly ComposerMenuSection[]
}

export interface ComposerSelectProps {
  readonly ariaLabel: string
  readonly title?: string | undefined
  readonly value: string
  readonly options: readonly ComposerSelectOption[]
  readonly disabled: boolean
  readonly leading?: ReactNode
  readonly onChange: (value: string) => void
}

interface MenuOption {
  readonly section: ComposerMenuSection
  readonly option: ComposerSelectOption
  readonly selected: boolean
}

export function ComposerMenu(props: ComposerMenuProps): ReactNode {
  const { ariaLabel, title, disabled, leading, trigger, sections } = props
  const [open, setOpen] = useState(false)
  const options = new Map<string, MenuOption>()
  const items: MenuEntry[] = []
  const selectedIds: string[] = []
  sections.forEach((section, sectionIndex) => {
    if (sectionIndex > 0) items.push({ type: 'separator', id: 'separator-' + String(sectionIndex) })
    if (section.label !== undefined) {
      items.push({ type: 'label', id: 'label-' + section.id, text: section.label })
    }
    section.options.forEach((option, optionIndex) => {
      const id = String(sectionIndex) + ':' + String(optionIndex)
      const selected = option.value === section.value
      options.set(id, { section, option, selected })
      if (selected) selectedIds.push(id)
      items.push({
        id,
        label: option.title === undefined
          ? option.label
          : <span title={option.title}>{option.label}</span>,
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
        onClose={() => { setOpen(false) }}
        items={items}
        selectedIds={selectedIds}
        onSelect={select}
        portal
        side='top'
        minWidthFromAnchor
        className='ahb-composerSelect'
        anchor={(
          <button type='button' className='ahb-composerSelectTrigger'
            data-leading={leading === undefined ? undefined : ''}
            disabled={disabled} aria-label={ariaLabel} title={title}
            aria-haspopup='menu' aria-expanded={open}
            onClick={() => { setOpen(value => !value) }}>
            {leading === undefined ? null : <span className='ahb-composerLeading' aria-hidden='true'>{leading}</span>}
            {trigger}
            <span className='ahb-composerChevron' data-open={open || undefined} aria-hidden='true'>
              <IconChevronDownOutlineRegular size={12} />
            </span>
          </button>
        )}
      />
    </>
  )
}

export function ComposerSelect(props: ComposerSelectProps): ReactNode {
  const { ariaLabel, title, value, options, disabled, leading, onChange } = props
  const current = options.find(option => option.value === value)
  const label = current?.label ?? value
  return (
    <ComposerMenu
      ariaLabel={ariaLabel}
      title={title}
      disabled={disabled}
      leading={leading}
      trigger={<span className='ahb-composerSelectLabel'>{label}</span>}
      sections={[{ id: 'default', value, options, onSelect: onChange }]}
    />
  )
}
