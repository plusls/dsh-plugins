/** Agent Hub 原生会话导入使用的 Checkout 选择控件：选已有 Checkout 或填写 cwd 新建。 */

import type { ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import { Input } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { HubTargetLocation } from '../shared/schema/hub.ts'
import type { HubCheckoutView } from './api.ts'
import { checkoutDisplayTitle } from './hub-data.ts'

export type CheckoutSelection =
  | { readonly mode: 'empty' }
  | { readonly mode: 'checkout'; readonly checkoutId: string }
  | { readonly mode: 'create'; readonly cwd: string }

export const EMPTY_CHECKOUT_SELECTION: CheckoutSelection = { mode: 'empty' }

const CHECKOUT_PLACEHOLDER_VALUE = '__placeholder__'
const NEW_CHECKOUT_VALUE = '__new__'
const CHECKOUT_VALUE_PREFIX = 'checkout:'

function selectableCheckouts(checkouts: readonly HubCheckoutView[]): readonly HubCheckoutView[] {
  return checkouts.filter((checkout) => !checkout.archived)
}

/** 把当前选择转换为目标定位；选择无效时返回 null，让调用方禁用提交。 */
export function checkoutSelectionPayload(
  selection: CheckoutSelection,
  checkouts: readonly HubCheckoutView[],
): HubTargetLocation | null {
  if (selection.mode === 'checkout') {
    const usable = selectableCheckouts(checkouts).some(
      (checkout) => checkout.id === selection.checkoutId,
    )
    return usable ? { kind: 'checkout', checkoutId: selection.checkoutId } : null
  }
  if (selection.mode === 'create') {
    const cwd = selection.cwd.trim()
    return cwd.length === 0 ? null : { kind: 'new-checkout', cwd }
  }
  return null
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
  const usable = selectableCheckouts(checkouts)
  const selectedValue =
    selection.mode === 'checkout' && usable.some((checkout) => checkout.id === selection.checkoutId)
      ? CHECKOUT_VALUE_PREFIX + selection.checkoutId
      : selection.mode === 'create'
        ? NEW_CHECKOUT_VALUE
        : CHECKOUT_PLACEHOLDER_VALUE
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
    <div className="ahb-fieldStack">
      <label className="ahb-field">
        <span>{t('checkout')}</span>
        <select
          className="ahb-select"
          value={selectedValue}
          disabled={disabled}
          onChange={(event) => {
            changeFromValue(event.currentTarget.value)
          }}
        >
          <option value={CHECKOUT_PLACEHOLDER_VALUE} disabled>
            {t('selectCheckout')}
          </option>
          {usable.map((checkout) => (
            <option key={checkout.id} value={CHECKOUT_VALUE_PREFIX + checkout.id}>
              {checkoutDisplayTitle(checkout, sessions)} ({checkout.path})
            </option>
          ))}
          <option value={NEW_CHECKOUT_VALUE}>{t('newCheckoutFromCwd')}</option>
        </select>
      </label>
      {selection.mode === 'create' ? (
        <label className="ahb-field">
          <span>{t('cwd')}</span>
          <Input
            className="ahb-cwdInput"
            type="text"
            value={selection.cwd}
            disabled={disabled}
            placeholder={t('cwdPlaceholder')}
            onChange={(event) => {
              onChange({ mode: 'create', cwd: event.currentTarget.value })
            }}
          />
        </label>
      ) : null}
      <span className="ahb-muted">{t('checkoutHint')}</span>
    </div>
  )
}
