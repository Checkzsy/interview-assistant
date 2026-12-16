import { describe, expect, it } from 'vitest'
import { getNextOverlayOpacity, OVERLAY_OPACITY_LEVELS } from './interviewOverlay'

describe('getNextOverlayOpacity', () => {
  it('cycles through 100%, 75%, 50%, 25% and wraps back to 100%', () => {
    expect(OVERLAY_OPACITY_LEVELS).toEqual([1, 0.75, 0.5, 0.25])
    expect(getNextOverlayOpacity(1)).toBe(0.75)
    expect(getNextOverlayOpacity(0.75)).toBe(0.5)
    expect(getNextOverlayOpacity(0.5)).toBe(0.25)
    expect(getNextOverlayOpacity(0.25)).toBe(1)
  })

  it('snaps arbitrary sliders to the next lower preset and recovers from invalid values', () => {
    expect(getNextOverlayOpacity(0.88)).toBe(0.75)
    expect(getNextOverlayOpacity(0.3)).toBe(0.25)
    expect(getNextOverlayOpacity(Number.NaN)).toBe(0.75)
  })
})
