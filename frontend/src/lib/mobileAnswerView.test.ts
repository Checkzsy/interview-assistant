import { describe, expect, it } from 'vitest'
import { buildMobileAnswerViewUrl, isMobileAnswerView } from './mobileAnswerView'

describe('mobile answer view routing', () => {
  it('detects the answer view query parameter', () => {
    expect(isMobileAnswerView('?view=answer')).toBe(true)
    expect(isMobileAnswerView('?t=secret&view=answer')).toBe(true)
    expect(isMobileAnswerView('?view=other')).toBe(false)
    expect(isMobileAnswerView('?overlay=1')).toBe(false)
    expect(isMobileAnswerView('')).toBe(false)
  })

  it('builds a view URL without dropping the auth token', () => {
    expect(buildMobileAnswerViewUrl('http://192.168.31.99:18080/?t=abc')).toBe(
      'http://192.168.31.99:18080/?t=abc&view=answer',
    )
    expect(buildMobileAnswerViewUrl('http://192.168.31.99:18080/')).toBe(
      'http://192.168.31.99:18080/?view=answer',
    )
  })

  it('is idempotent when the URL already targets the answer view', () => {
    const url = 'http://192.168.31.99:18080/?view=answer'
    expect(buildMobileAnswerViewUrl(url)).toBe(url)
    expect(buildMobileAnswerViewUrl(buildMobileAnswerViewUrl('http://x:1/?t=a'))).toBe(
      'http://x:1/?t=a&view=answer',
    )
  })
})
