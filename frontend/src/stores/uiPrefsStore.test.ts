import { beforeEach, describe, expect, it, vi } from 'vitest'
import { __UI_PREFS_TEST_KEYS, useUiPrefsStore } from './uiPrefsStore'

describe('prediction app mode', () => {
  it('persists and restores prediction mode while rejecting unknown modes', async () => {
    localStorage.setItem('ia_app_mode', 'prediction')
    vi.resetModules()
    const { useUiPrefsStore: restored } = await import('./uiPrefsStore')
    expect(restored.getState().appMode).toBe('prediction')
    restored.getState().setAppMode('assist')
    restored.getState().setAppMode('prediction')
    expect(localStorage.getItem('ia_app_mode')).toBe('prediction')
    localStorage.setItem('ia_app_mode', 'invalid-mode')
    vi.resetModules()
    const { useUiPrefsStore: fallback } = await import('./uiPrefsStore')
    expect(fallback.getState().appMode).toBe('assist')
    localStorage.clear()
  })
})

describe('uiPrefsStore overlay state sync', () => {
  beforeEach(() => {
    localStorage.clear()
    useUiPrefsStore.setState({
      interviewOverlayEnabled: false,
      interviewOverlayOpacity: 0.88,
      interviewOverlayFontSize: 14,
      interviewOverlayFontColor: '#e2e8f0',
      interviewOverlayShowBg: true,
      interviewOverlayMode: 'glass',
      interviewOverlayFocusWidthPct: 96,
      interviewOverlayFocusHeightPct: 90,
      interviewOverlayPromptMaxWidth: 820,
      interviewOverlayPromptAutoFollow: false,
      interviewOverlayMaxLines: 0,
      interviewOverlayVisible: false,
    })
  })

  it('does not overwrite local style preferences from uninitialized main-process defaults', () => {
    localStorage.setItem(__UI_PREFS_TEST_KEYS.overlayOpacity, '0.42')
    localStorage.setItem(__UI_PREFS_TEST_KEYS.overlayEnabled, '1')
    localStorage.setItem(__UI_PREFS_TEST_KEYS.overlayFontSize, '22')
    localStorage.setItem(__UI_PREFS_TEST_KEYS.overlayFontColor, '#abcdef')
    localStorage.setItem(__UI_PREFS_TEST_KEYS.overlayShowBg, '0')
    localStorage.removeItem(__UI_PREFS_TEST_KEYS.overlayMode)
    localStorage.setItem(__UI_PREFS_TEST_KEYS.overlayPromptAutoFollow, '1')
    localStorage.setItem(__UI_PREFS_TEST_KEYS.overlayMaxLines, '7')
    useUiPrefsStore.getState().syncInterviewOverlayPrefs()

    useUiPrefsStore.getState().applyInterviewOverlayState({
      initialized: false,
      enabled: false,
      opacity: 0.88,
      fontSize: 14,
      fontColor: '#e2e8f0',
      showBg: true,
      maxLines: 0,
    })

    const state = useUiPrefsStore.getState()
    expect(state.interviewOverlayEnabled).toBe(true)
    expect(state.interviewOverlayOpacity).toBe(0.42)
    expect(state.interviewOverlayFontSize).toBe(22)
    expect(state.interviewOverlayFontColor).toBe('#abcdef')
    expect(state.interviewOverlayShowBg).toBe(false)
    expect(state.interviewOverlayMode).toBe('prompt')
    expect(state.interviewOverlayPromptAutoFollow).toBe(true)
    expect(state.interviewOverlayMaxLines).toBe(7)
    expect(localStorage.getItem(__UI_PREFS_TEST_KEYS.overlayOpacity)).toBe('0.42')
    expect(localStorage.getItem(__UI_PREFS_TEST_KEYS.overlayEnabled)).toBe('1')
    expect(localStorage.getItem(__UI_PREFS_TEST_KEYS.overlayFontSize)).toBe('22')
  })

  it('persists initialized main-process style after explicit sync', () => {
    localStorage.setItem(__UI_PREFS_TEST_KEYS.overlayOpacity, '0.42')
    useUiPrefsStore.getState().syncInterviewOverlayPrefs()

    useUiPrefsStore.getState().applyInterviewOverlayState({
      initialized: true,
      enabled: true,
      opacity: 0.7,
      fontSize: 18,
      fontColor: '#123456',
      mode: 'focus',
      focusWidthPct: 88,
      focusHeightPct: 76,
      promptAutoFollow: true,
      showBg: true,
      maxLines: 4,
    })

    const state = useUiPrefsStore.getState()
    expect(state.interviewOverlayEnabled).toBe(true)
    expect(state.interviewOverlayOpacity).toBe(0.7)
    expect(state.interviewOverlayFontSize).toBe(18)
    expect(state.interviewOverlayFontColor).toBe('#123456')
    expect(state.interviewOverlayMode).toBe('focus')
    expect(state.interviewOverlayShowBg).toBe(true)
    expect(state.interviewOverlayFocusWidthPct).toBe(88)
    expect(state.interviewOverlayFocusHeightPct).toBe(76)
    expect(state.interviewOverlayPromptAutoFollow).toBe(true)
    expect(state.interviewOverlayMaxLines).toBe(4)
    expect(localStorage.getItem(__UI_PREFS_TEST_KEYS.overlayOpacity)).toBe('0.7')
    expect(localStorage.getItem(__UI_PREFS_TEST_KEYS.overlayFontColor)).toBe('#123456')
    expect(localStorage.getItem(__UI_PREFS_TEST_KEYS.overlayMode)).toBe('focus')
    expect(localStorage.getItem(__UI_PREFS_TEST_KEYS.overlayShowBg)).toBe('1')
    expect(localStorage.getItem(__UI_PREFS_TEST_KEYS.overlayFocusWidthPct)).toBe('88')
    expect(localStorage.getItem(__UI_PREFS_TEST_KEYS.overlayFocusHeightPct)).toBe('76')
    expect(localStorage.getItem(__UI_PREFS_TEST_KEYS.overlayPromptAutoFollow)).toBe('1')
  })

  it('setInterviewOverlayMode persists focus mode and compatibility showBg', () => {
    useUiPrefsStore.getState().setInterviewOverlayMode('focus')

    expect(useUiPrefsStore.getState()).toMatchObject({
      interviewOverlayMode: 'focus',
      interviewOverlayShowBg: true,
    })
    expect(localStorage.getItem(__UI_PREFS_TEST_KEYS.overlayMode)).toBe('focus')
    expect(localStorage.getItem(__UI_PREFS_TEST_KEYS.overlayShowBg)).toBe('1')
  })

  it('persists custom focus panel dimensions', () => {
    useUiPrefsStore.getState().setInterviewOverlayFocusWidthPct(82)
    useUiPrefsStore.getState().setInterviewOverlayFocusHeightPct(64)

    expect(useUiPrefsStore.getState()).toMatchObject({
      interviewOverlayFocusWidthPct: 82,
      interviewOverlayFocusHeightPct: 64,
    })
    expect(localStorage.getItem(__UI_PREFS_TEST_KEYS.overlayFocusWidthPct)).toBe('82')
    expect(localStorage.getItem(__UI_PREFS_TEST_KEYS.overlayFocusHeightPct)).toBe('64')
  })

  it('defaults prompt auto-follow off and persists opt-in', () => {
    expect(useUiPrefsStore.getState().interviewOverlayPromptAutoFollow).toBe(false)

    useUiPrefsStore.getState().setInterviewOverlayPromptAutoFollow(true)

    expect(useUiPrefsStore.getState().interviewOverlayPromptAutoFollow).toBe(true)
    expect(localStorage.getItem(__UI_PREFS_TEST_KEYS.overlayPromptAutoFollow)).toBe('1')
  })

  it('caps persisted and newly selected prompt widths at 820px', () => {
    localStorage.setItem(__UI_PREFS_TEST_KEYS.overlayPromptMaxWidth, '1500')
    useUiPrefsStore.getState().syncInterviewOverlayPrefs()

    expect(useUiPrefsStore.getState().interviewOverlayPromptMaxWidth).toBe(820)

    useUiPrefsStore.getState().setInterviewOverlayPromptMaxWidth(1200)
    expect(useUiPrefsStore.getState().interviewOverlayPromptMaxWidth).toBe(820)
    expect(localStorage.getItem(__UI_PREFS_TEST_KEYS.overlayPromptMaxWidth)).toBe('820')
  })

  it('tracks overlay window visibility without persisting it as a style preference', () => {
    useUiPrefsStore.getState().applyInterviewOverlayState({
      initialized: false,
      enabled: false,
      visible: true,
      opacity: 0.88,
      fontSize: 14,
      fontColor: '#e2e8f0',
      showBg: true,
      maxLines: 0,
    })

    expect(useUiPrefsStore.getState().interviewOverlayVisible).toBe(true)
    expect(localStorage.getItem(__UI_PREFS_TEST_KEYS.overlayEnabled)).toBeNull()
    expect(localStorage.getItem(__UI_PREFS_TEST_KEYS.overlayOpacity)).toBeNull()
  })
})

describe('uiPrefsStore clipboard question preference', () => {
  beforeEach(() => {
    localStorage.clear()
    useUiPrefsStore.setState({ clipboardAskEnabled: false })
  })

  it('is off by default', () => {
    expect(useUiPrefsStore.getState().clipboardAskEnabled).toBe(false)
  })

  it('persists the opt-in and the opt-out', () => {
    useUiPrefsStore.getState().setClipboardAskEnabled(true)
    expect(useUiPrefsStore.getState().clipboardAskEnabled).toBe(true)
    expect(localStorage.getItem(__UI_PREFS_TEST_KEYS.clipboardAskEnabled)).toBe('1')

    useUiPrefsStore.getState().setClipboardAskEnabled(false)
    expect(useUiPrefsStore.getState().clipboardAskEnabled).toBe(false)
    expect(localStorage.getItem(__UI_PREFS_TEST_KEYS.clipboardAskEnabled)).toBe('0')
  })
})

describe('uiPrefsStore gesture rect preference', () => {
  beforeEach(() => {
    localStorage.clear()
    useUiPrefsStore.setState({ gestureRectEnabled: false })
  })

  it('is off by default', () => {
    expect(useUiPrefsStore.getState().gestureRectEnabled).toBe(false)
  })

  it('persists the opt-in and the opt-out', () => {
    useUiPrefsStore.getState().setGestureRectEnabled(true)
    expect(useUiPrefsStore.getState().gestureRectEnabled).toBe(true)
    expect(localStorage.getItem(__UI_PREFS_TEST_KEYS.gestureRectEnabled)).toBe('1')

    useUiPrefsStore.getState().setGestureRectEnabled(false)
    expect(useUiPrefsStore.getState().gestureRectEnabled).toBe(false)
    expect(localStorage.getItem(__UI_PREFS_TEST_KEYS.gestureRectEnabled)).toBe('0')
  })
})

describe('uiPrefsStore screen perception preference', () => {
  beforeEach(() => {
    localStorage.clear()
    useUiPrefsStore.setState({ screenPerceptionEnabled: false })
  })

  it('is off by default', () => {
    expect(useUiPrefsStore.getState().screenPerceptionEnabled).toBe(false)
  })

  it('persists the opt-in and the opt-out', () => {
    useUiPrefsStore.getState().setScreenPerceptionEnabled(true)
    expect(useUiPrefsStore.getState().screenPerceptionEnabled).toBe(true)
    expect(localStorage.getItem(__UI_PREFS_TEST_KEYS.screenPerceptionEnabled)).toBe('1')

    useUiPrefsStore.getState().setScreenPerceptionEnabled(false)
    expect(useUiPrefsStore.getState().screenPerceptionEnabled).toBe(false)
    expect(localStorage.getItem(__UI_PREFS_TEST_KEYS.screenPerceptionEnabled)).toBe('0')
  })
})

describe('uiPrefsStore mobile answer font size', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('defaults to 16px', () => {
    expect(useUiPrefsStore.getState().mobileAnswerFontSize).toBe(16)
  })

  it('persists the three allowed sizes and restores them', async () => {
    useUiPrefsStore.getState().setMobileAnswerFontSize(18)
    expect(useUiPrefsStore.getState().mobileAnswerFontSize).toBe(18)
    expect(localStorage.getItem(__UI_PREFS_TEST_KEYS.mobileAnswerFontSize)).toBe('18')

    vi.resetModules()
    const { useUiPrefsStore: restored } = await import('./uiPrefsStore')
    expect(restored.getState().mobileAnswerFontSize).toBe(18)

    restored.getState().setMobileAnswerFontSize(15)
    expect(localStorage.getItem(__UI_PREFS_TEST_KEYS.mobileAnswerFontSize)).toBe('15')
  })

  it('normalizes unsupported or corrupted stored values back to 16px', async () => {
    localStorage.setItem(__UI_PREFS_TEST_KEYS.mobileAnswerFontSize, '99')
    vi.resetModules()
    const { useUiPrefsStore: corrupted } = await import('./uiPrefsStore')
    expect(corrupted.getState().mobileAnswerFontSize).toBe(16)

    localStorage.setItem(__UI_PREFS_TEST_KEYS.mobileAnswerFontSize, 'abc')
    vi.resetModules()
    const { useUiPrefsStore: garbage } = await import('./uiPrefsStore')
    expect(garbage.getState().mobileAnswerFontSize).toBe(16)
  })
})
