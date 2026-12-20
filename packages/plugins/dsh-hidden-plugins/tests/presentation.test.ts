import { describe, expect, it } from 'vitest'
import { en, zh, type HiddenLocaleKey } from '../src/client/locales.ts'
import {
  errorText,
  noticeText,
  readOnlyText,
  type HiddenTranslate,
} from '../src/client/presentation.ts'

function translateFrom(dict: Readonly<Record<string, string>>): HiddenTranslate {
  return (key, params) => {
    const template = dict[key]
    if (template === undefined) throw new Error(`missing locale key ${key}`)
    let text = template
    for (const [name, value] of Object.entries(params ?? {}))
      text = text.replaceAll(`{${name}}`, value)
    return text
  }
}

const tZh = translateFrom(zh)
const tEn = translateFrom(en)

describe('errorText', () => {
  const codes: ReadonlyArray<readonly [string, HiddenLocaleKey]> = [
    ['management-required', 'managementRequired'],
    ['unaddressable', 'unaddressable'],
    ['unknown-plugin', 'errorUnknownPlugin'],
    ['invalid-spec', 'errorInvalidSpec'],
    ['already-installed', 'errorAlreadyInstalled'],
    ['ambiguous-install', 'errorAmbiguousInstall'],
    ['not-bundle', 'errorNotBundle'],
    ['not-removable', 'errorNotRemovable'],
    ['stop-profile', 'errorStopProfile'],
    ['bundle-in-use', 'errorBundleInUse'],
    ['stale-approval', 'errorStaleApproval'],
    ['unexpected-package', 'errorUnexpectedPackage'],
    ['operation-error', 'errorOperationError'],
  ]
  it.each(codes)('maps %s to its localized sentence', (code, key) => {
    expect(errorText({ code }, tZh)).toBe(tZh(key))
  })

  it('maps platform ids to readable localized labels', () => {
    const text = errorText({ code: 'unsupported-platform', platforms: ['darwin', 'win32'] }, tEn)
    expect(text).toContain('macOS')
    expect(text).toContain('Windows')
    expect(text).not.toContain('darwin')
  })

  it('keeps the incompatibility warning risk sentence', () => {
    const text = errorText(
      { code: 'incompatible-version', incompatible: [{ name: 'pkg', version: '1.0.0' }] },
      tZh,
    )
    expect(text).toContain('pkg@1.0.0')
    expect(text).toContain('崩溃或数据丢失')
  })

  it('falls back to the diagnostic or code for unknown errors', () => {
    expect(errorText({ code: 'future-code' }, tZh)).toBe(
      tZh('problemDetail', { reason: 'future-code' }),
    )
    expect(errorText({ code: 'operation-error', diagnostic: 'boom' }, tZh)).toBe(
      tZh('problemDetail', { reason: 'boom' }),
    )
  })
})

describe('readOnlyText', () => {
  it('maps known read-only reasons and keeps unknown ones', () => {
    expect(readOnlyText('management-required', tZh)).toBe(tZh('managementRequired'))
    expect(readOnlyText('unaddressable', tZh)).toBe(tZh('unaddressable'))
    expect(readOnlyText('other', tZh)).toBe(tZh('problemDetail', { reason: 'other' }))
  })
})

describe('noticeText', () => {
  const reasons: ReadonlyArray<readonly [string, HiddenLocaleKey]> = [
    ['no-hmr', 'restartReasonNoHmr'],
    ['package-moved', 'restartReasonPackageMoved'],
    ['host-module', 'restartReasonHostModule'],
    ['unmanaged-plugin', 'restartReasonUnmanagedPlugin'],
    ['module-comparison', 'restartReasonModuleComparison'],
  ]
  it.each(reasons)('renders the %s restart reason', (reason, key) => {
    expect(noticeText({ kind: 'restart', name: 'x', restartReason: reason }, tZh)).toBe(
      tZh('restartNoticeReason', { name: 'x', reason: tZh(key) }),
    )
  })

  it('renders failure and override notices', () => {
    expect(noticeText({ kind: 'overridden', name: 'x' }, tEn)).toBe(
      tEn('overriddenNotice', { name: 'x' }),
    )
    expect(
      noticeText(
        { kind: 'failed', name: 'x', error: { code: 'not-bundle' }, reason: undefined },
        tEn,
      ),
    ).toBe(tEn('changeFailedReason', { name: 'x', reason: tEn('errorNotBundle') }))
    expect(noticeText({ kind: 'failed', name: 'x', error: undefined, reason: 'lost' }, tEn)).toBe(
      tEn('changeFailedReason', { name: 'x', reason: 'lost' }),
    )
  })

  it('falls back to the generic restart sentence for an unknown reason', () => {
    expect(noticeText({ kind: 'restart', name: 'x', restartReason: 'future' }, tZh)).toBe(
      tZh('restartNotice', { name: 'x' }),
    )
  })
})
