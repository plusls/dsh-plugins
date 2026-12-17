/** Agent Hub 原生会话导入使用的 Checkout 选择控件：选已有 Checkout 或填写 cwd 新建。 */

import type { ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import { Input } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { HubCheckoutView } from './api.ts'
import { checkoutDisplayTitle } from './hub-data.ts'

export type CheckoutSelection =
  | { readonly mode: 'empty' }
  | { readonly mode: 'checkout'; readonly checkoutId: string }
  | { readonly mode: 'create'; readonly cwd: string }

export const EMPTY_CHECKOUT_SELECTION: CheckoutSelection = { mode: 'empty' }

const NEW_CHECKOUT_VALUE = '__new__'
const CHECKOUT_VALUE_PREFIX = 'checkout:'

function selectable(checkouts: readonly HubCheckoutView[]): readonly HubCheckoutView[] {
  return checkouts.filter(checkout => !checkout.archived)
}

/** 把当前选择转换为请求字段；选择无效时返回 undefined，让调用方禁用提交。 */
export function checkoutSelectionPayload(
  selection: CheckoutSelection,
  checkouts: readonly HubCheckoutView[],
): { readonly checkoutId: string } | { readonly cwd: string } | undefined {
  if (selection.mode === 'checkout') {
    const usable = selectable(checkouts).some(checkout => checkout.id === selection.checkoutId)
    return usable ? { checkoutId: selection.checkoutId } : undefined
  }
  if (selection.mode === 'create') {
    const cwd = selection.cwd.trim()
    return cwd === '' ? undefined : { cwd }
  }
  return undefined
}

interface CheckoutPickerProps {
  readonly checkouts: readonly HubCheckoutView[]
  readonly sessions: SessionListState
  readonly selection: CheckoutSelection
  readonly disabled: boolean
  readonly t: TranslateNS<'agentHub'>
  readonly onChange: (selection: CheckoutSelection) => void
}

export function CheckoutPicker(props: CheckoutPickerProps): ReactNode {
  const { checkouts, sessions, selection, disabled, t, onChange } = props
  const usable = selectable(checkouts)
  const selectedValue = selection.mode === 'checkout'
    && usable.some(checkout => checkout.id === selection.checkoutId)
    ? CHECKOUT_VALUE_PREFIX + selection.checkoutId
    : selection.mode === 'create'
      ? NEW_CHECKOUT_VALUE
      : ''
  const changeFromValue = (value: string): void => {
    if (value === NEW_CHECKOUT_VALUE) {
      onChange({ mode: 'create', cwd: '' })
      return
    }
    if (value.startsWith(CHECKOUT_VALUE_PREFIX)) {
      onChange({ mode: 'checkout', checkoutId: value.slice(CHECKOUT_VALUE_PREFIX.length) })
      return
    }
    onChange(EMPTY_CHECKOUT_SELECTION)
  }
  return (
    <div className='ahb-fieldStack'>
      <label className='ahb-field'>
        <span>{t('checkout')}</span>
        <select className='ahb-select' value={selectedValue} disabled={disabled}
          onChange={(event) => { changeFromValue(event.currentTarget.value) }}>
          <option value='' disabled>{t('selectCheckout')}</option>
          {usable.map(checkout => (
            <option key={checkout.id} value={CHECKOUT_VALUE_PREFIX + checkout.id}>
              {checkoutDisplayTitle(checkout, sessions)} ({checkout.path})
            </option>
          ))}
          <option value={NEW_CHECKOUT_VALUE}>{t('newCheckoutFromCwd')}</option>
        </select>
      </label>
      {selection.mode === 'create'
        ? (
          <label className='ahb-field'>
            <span>{t('cwd')}</span>
            <Input className='ahb-cwdInput' type='text' value={selection.cwd} disabled={disabled}
              placeholder={t('cwdPlaceholder')}
              onChange={(event) => { onChange({ mode: 'create', cwd: event.currentTarget.value }) }} />
          </label>
        )
        : null}
      <span className='ahb-muted'>{t('checkoutHint')}</span>
    </div>
  )
}
