import { describe, expect, it } from 'vitest'
import {
  isBaseUrlSetting,
  newApiRootOf,
  normalizePat,
  parsePatSaveBody,
  patCredentialRef,
  resolveSiteUrl,
} from '../src/index.ts'

describe('resolveSiteUrl', () => {
  it('rejects an unset or invalid site address', () => {
    expect(() => resolveSiteUrl('')).toThrow('未配置')
    expect(() => resolveSiteUrl('not a url')).toThrow('站点地址')
    expect(() => resolveSiteUrl('ftp://newapi.example.com')).toThrow('站点地址')
    expect(() => resolveSiteUrl('https://user:secret@newapi.example.com')).toThrow('站点地址')
    expect(() => resolveSiteUrl('https://newapi.example.com?x=1')).toThrow('站点地址')
  })

  it('trims and normalizes protocol suffixes', () => {
    expect(resolveSiteUrl('  https://newapi.example.com:10443/v1/  ')).toEqual({
      baseUrl: 'https://newapi.example.com:10443',
    })
    expect(resolveSiteUrl('https://newapi.example.com/sub/v1beta')).toEqual({
      baseUrl: 'https://newapi.example.com/sub',
    })
  })
})

describe('address helpers', () => {
  it('accepts empty or root addresses and rejects user info, queries and fragments', () => {
    expect(isBaseUrlSetting('')).toBe(true)
    expect(isBaseUrlSetting('https://newapi.example.com:10443')).toBe(true)
    expect(isBaseUrlSetting('https://newapi.example.com/a/b')).toBe(true)
    expect(isBaseUrlSetting('https://user:pass@newapi.example.com')).toBe(false)
    expect(isBaseUrlSetting('https://newapi.example.com?x=1')).toBe(false)
    expect(isBaseUrlSetting('https://newapi.example.com#x')).toBe(false)
    expect(isBaseUrlSetting('file:///etc/passwd')).toBe(false)
    expect(newApiRootOf('https://newapi.example.com/v1')).toBe('https://newapi.example.com')
    expect(newApiRootOf('nope')).toBeNull()
  })
})

describe('normalizePat', () => {
  it('trims printable bearer tokens and rejects blank or unsafe values', () => {
    expect(normalizePat('  pat-123_abc=  ')).toBe('pat-123_abc=')
    expect(() => normalizePat('')).toThrow('访问令牌不能为空')
    expect(() => normalizePat('pat with space')).toThrow('访问令牌包含空白或控制字符')
    expect(() => normalizePat('pat\nline')).toThrow('访问令牌包含空白或控制字符')
  })
})

describe('parsePatSaveBody', () => {
  it('accepts an object with optional token and rejects malformed bodies', () => {
    expect(parsePatSaveBody({ baseUrl: 'https://newapi.example.com', token: 'pat' })).toEqual({
      baseUrl: 'https://newapi.example.com',
      token: 'pat',
    })
    expect(parsePatSaveBody({ baseUrl: 'https://newapi.example.com' })).toEqual({
      baseUrl: 'https://newapi.example.com',
    })
    expect(() => parsePatSaveBody(null)).toThrow()
    expect(() => parsePatSaveBody([])).toThrow()
    expect(() => parsePatSaveBody({ baseUrl: 'https://newapi.example.com', token: 1 })).toThrow()
  })
})

describe('patCredentialRef', () => {
  it('derives a stable POSIX reference per site', () => {
    const first = patCredentialRef('https://newapi.example.com')
    const second = patCredentialRef('https://other.example.com')
    expect(first).toMatch(/^NEWAPI_ACCESS_TOKEN_[0-9a-f]{16}$/u)
    expect(first).toBe(patCredentialRef('https://newapi.example.com'))
    expect(first).not.toBe(second)
  })
})
