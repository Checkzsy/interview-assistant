import { useEffect, useRef } from 'react'
import { buildOverlayStatePayload, getNextOverlayOpacity } from '@/lib/interviewOverlay'
import { useUiPrefsStore } from '@/stores/uiPrefsStore'

export function useOverlayWindowSync(_isRecording: boolean, _appMode: string) {
  void _isRecording
  void _appMode
  const interviewOverlayEnabled = useUiPrefsStore((s) => s.interviewOverlayEnabled)
  const interviewOverlayOpacity = useUiPrefsStore((s) => s.interviewOverlayOpacity)
  const interviewOverlayFontSize = useUiPrefsStore((s) => s.interviewOverlayFontSize)
  const interviewOverlayFontColor = useUiPrefsStore((s) => s.interviewOverlayFontColor)
  const interviewOverlayShowBg = useUiPrefsStore((s) => s.interviewOverlayShowBg)
  const interviewOverlayMode = useUiPrefsStore((s) => s.interviewOverlayMode)
  const interviewOverlayFocusWidthPct = useUiPrefsStore((s) => s.interviewOverlayFocusWidthPct)
  const interviewOverlayFocusHeightPct = useUiPrefsStore((s) => s.interviewOverlayFocusHeightPct)
  const interviewOverlayPromptMaxWidth = useUiPrefsStore((s) => s.interviewOverlayPromptMaxWidth)
  const interviewOverlayPromptAutoFollow = useUiPrefsStore((s) => s.interviewOverlayPromptAutoFollow)
  const interviewOverlayMaxLines = useUiPrefsStore((s) => s.interviewOverlayMaxLines)
  const applyInterviewOverlayState = useUiPrefsStore((s) => s.applyInterviewOverlayState)

  const overlaySyncUntilRef = useRef(0)
  const prevEnabledRef = useRef(interviewOverlayEnabled)

  useEffect(() => {
    const removeListener = window.electronAPI?.onCycleOverlayOpacity?.(() => {
      const state = useUiPrefsStore.getState()
      state.setInterviewOverlayOpacity(getNextOverlayOpacity(state.interviewOverlayOpacity))
    })
    return removeListener
  }, [])

  useEffect(() => {
    if (!window.electronAPI?.syncOverlayWindow) return
    overlaySyncUntilRef.current = Date.now() + 500

    const payload: Record<string, unknown> = {
      ...buildOverlayStatePayload({
        interviewOverlayOpacity,
        interviewOverlayFontSize,
        interviewOverlayFontColor,
        interviewOverlayShowBg,
        interviewOverlayMode,
        interviewOverlayFocusWidthPct,
        interviewOverlayFocusHeightPct,
        interviewOverlayPromptMaxWidth,
        interviewOverlayPromptAutoFollow,
        interviewOverlayMaxLines,
      }),
      enabled: interviewOverlayEnabled,
    }

    // enabled OFF → force hide overlay + show main window
    if (prevEnabledRef.current && !interviewOverlayEnabled) {
      payload.visible = false
    }
    prevEnabledRef.current = interviewOverlayEnabled

    window.electronAPI.syncOverlayWindow(payload).catch(() => {})
  }, [
    interviewOverlayEnabled,
    interviewOverlayOpacity,
    interviewOverlayFontSize,
    interviewOverlayFontColor,
    interviewOverlayShowBg,
    interviewOverlayMode,
    interviewOverlayFocusWidthPct,
    interviewOverlayFocusHeightPct,
    interviewOverlayPromptMaxWidth,
    interviewOverlayPromptAutoFollow,
    interviewOverlayMaxLines,
  ])

  useEffect(() => {
    return () => {
      const destroyOverlay = window.electronAPI?.destroyOverlay
      if (destroyOverlay) {
        destroyOverlay().catch(() => {})
      }
    }
  }, [])

  useEffect(() => {
    if (!window.electronAPI?.onOverlayState) return
    const removeOverlayListener = window.electronAPI.onOverlayState((payload) => {
      if (Date.now() < overlaySyncUntilRef.current) return
      applyInterviewOverlayState(payload, { persistStyle: true })
    })
    return () => removeOverlayListener?.()
  }, [applyInterviewOverlayState])
}
