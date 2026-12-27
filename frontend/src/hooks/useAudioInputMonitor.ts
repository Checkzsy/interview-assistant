import { useCallback, useEffect, useRef, useState } from 'react'
import { api, getErrorMessage } from '@/lib/api'

type AudioInputLevel = {
  level_pct: number
  rms: number
  peak: number
  has_signal: boolean
  error?: string | null
}

type UseAudioInputMonitorOptions = {
  selectedCandidateMic: number | null
  isRecording: boolean
  isPaused: boolean
  setError: (error: string | null) => void
}

/** 管理候选麦克风输入测试的启动、轮询与停止。 */
export function useAudioInputMonitor({
  selectedCandidateMic,
  isRecording,
  isPaused,
  setError,
}: UseAudioInputMonitorOptions) {
  const [testingInput, setTestingInput] = useState(false)
  const [inputMeterOpen, setInputMeterOpen] = useState(false)
  const [inputLevel, setInputLevel] = useState<AudioInputLevel | null>(null)
  const testingInputRef = useRef(false)
  const inputMonitorStartSeqRef = useRef(0)
  const selectedCandidateMicRef = useRef<number | null>(selectedCandidateMic)
  selectedCandidateMicRef.current = selectedCandidateMic
  const meterDeviceIdRef = useRef<number | null>(null)

  useEffect(() => {
    setInputLevel(null)
  }, [selectedCandidateMic])

  useEffect(() => {
    if (!inputMeterOpen) return
    const meterDeviceId = meterDeviceIdRef.current
    if (
      selectedCandidateMic === null ||
      selectedCandidateMic !== meterDeviceId ||
      (isRecording && !isPaused)
    ) {
      setInputMeterOpen(false)
      setInputLevel(null)
    }
  }, [inputMeterOpen, selectedCandidateMic, isRecording, isPaused])

  useEffect(() => {
    if (!inputMeterOpen) return
    let cancelled = false
    const poll = async () => {
      try {
        const status = await api.audioInputMonitorStatus()
        if (cancelled) return
        setInputLevel({
          level_pct: status.level_pct ?? 0,
          rms: status.rms ?? 0,
          peak: status.peak ?? 0,
          has_signal: Boolean(status.has_signal),
          error: status.error,
        })
      } catch (e: unknown) {
        if (!cancelled) {
          setInputLevel((prev) => ({ ...(prev ?? { level_pct: 0, rms: 0, peak: 0, has_signal: false }), error: getErrorMessage(e, '读取麦克风音量失败') }))
        }
      }
    }
    void poll()
    const timer = window.setInterval(poll, 120)
    return () => {
      cancelled = true
      window.clearInterval(timer)
      meterDeviceIdRef.current = null
      void api.audioInputMonitorStop().catch(() => undefined)
    }
  }, [inputMeterOpen])

  const handleOpenInputMeter = useCallback(async () => {
    if (testingInputRef.current) return
    if (selectedCandidateMic === null) {
      setError('请先选择麦克风')
      return
    }
    if (isRecording && !isPaused) {
      setError('请先暂停或结束面试，再测试麦克风输入')
      return
    }
    const targetDeviceId = selectedCandidateMic
    const startSeq = inputMonitorStartSeqRef.current + 1
    inputMonitorStartSeqRef.current = startSeq
    const isCurrentStart = () =>
      inputMonitorStartSeqRef.current === startSeq &&
      selectedCandidateMicRef.current === targetDeviceId
    testingInputRef.current = true
    setTestingInput(true)
    setError(null)
    setInputLevel({ level_pct: 0, rms: 0, peak: 0, has_signal: false })
    try {
      const status = await api.audioInputMonitorStart(targetDeviceId)
      if (!isCurrentStart()) {
        void api.audioInputMonitorStop().catch(() => undefined)
        return
      }
      setInputLevel({
        level_pct: status.level_pct ?? 0,
        rms: status.rms ?? 0,
        peak: status.peak ?? 0,
        has_signal: Boolean(status.has_signal),
        error: status.error,
      })
      meterDeviceIdRef.current = targetDeviceId
      setInputMeterOpen(true)
    } catch (e: unknown) {
      if (isCurrentStart()) {
        setError(getErrorMessage(e, '测试麦克风输入失败'))
      }
    } finally {
      if (inputMonitorStartSeqRef.current === startSeq) {
        testingInputRef.current = false
        setTestingInput(false)
      }
    }
  }, [selectedCandidateMic, isRecording, isPaused, setError])

  const handleCloseInputMeter = useCallback(() => {
    setInputMeterOpen(false)
  }, [])

  const inputLevelPct = inputLevel ? Math.max(0, Math.min(100, Math.round(inputLevel.level_pct ?? 0))) : 0

  return {
    testingInput,
    inputMeterOpen,
    inputLevel,
    inputLevelPct,
    handleOpenInputMeter,
    handleCloseInputMeter,
  }
}
