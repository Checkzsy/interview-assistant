import {
  attachPreflightWebSocket,
  convergeTerminalSteps,
  formatLatency,
  isRecord,
  normalizeStatusSteps,
  type StepState,
  type StepStatus,
  type TerminalOutcome,
} from '@/lib/preflightSteps'
import { useState, useEffect, useCallback, useRef } from 'react'
import {
  AudioWaveform,
  Mic,
  Brain,
  Monitor,
  Wifi,
  CheckCircle2,
  XCircle,
  AlertTriangle,
  Loader2,
  Star,
  RotateCcw,
  Sparkles,
  ChevronDown,
} from 'lucide-react'
import { api } from '@/lib/api'
import { useInterviewStore } from '@/stores/configStore'
import { buildWsUrl } from '@/lib/backendUrl'

interface Scenario {
  id: string
  label: string
  question: string
  recommended: boolean
}

const STEP_META: { key: string; label: string; icon: typeof Mic }[] = [
  { key: 'playback', label: '播放测试音频', icon: AudioWaveform },
  { key: 'capture', label: '捕获输入音频', icon: Mic },
  { key: 'stt', label: '语音识别', icon: Mic },
  { key: 'match', label: '短句匹配', icon: CheckCircle2 },
  { key: 'llm', label: 'LLM 模型', icon: Brain },
  { key: 'ws', label: '实时推送', icon: Wifi },
]

const STEP_KEYS = STEP_META.map((step) => step.key)
const CANCEL_CONFIRM_TIMEOUT_MS = 4000

interface Attempt {
  id: number
  cancelRequested: boolean
  cancelConfirmed: boolean
  startInFlight: boolean
  finalized: boolean
  preflightId?: string
}

interface HydrateOptions {
  forceOutcome?: TerminalOutcome
}

function StatusIcon({ status }: { status: StepStatus }) {
  switch (status) {
    case 'running':
      return <Loader2 className="w-4 h-4 text-accent-blue animate-spin" />
    case 'pass':
      return <CheckCircle2 className="w-4 h-4 text-accent-green" />
    case 'fail':
      return <XCircle className="w-4 h-4 text-accent-red" />
    case 'warn':
      return <AlertTriangle className="w-4 h-4 text-accent-amber" />
    case 'skip':
      return <div className="w-4 h-4 rounded-full border-2 border-text-muted/30" />
    default:
      return <div className="w-4 h-4 rounded-full border-2 border-bg-hover" />
  }
}

function statusColor(status: StepStatus): string {
  switch (status) {
    case 'running': return 'border-accent-blue/40 bg-accent-blue/5'
    case 'pass': return 'border-accent-green/30 bg-accent-green/5'
    case 'fail': return 'border-accent-red/30 bg-accent-red/5'
    case 'warn': return 'border-accent-amber/30 bg-accent-amber/5'
    default: return 'border-bg-hover/50 bg-transparent'
  }
}

export default function SoundTest() {
  const devices = useInterviewStore((s) => s.devices)
  const config = useInterviewStore((s) => s.config)
  const [scenarios, setScenarios] = useState<Scenario[]>([])
  const [selectedScenario, setSelectedScenario] = useState<string>('')
  const [running, setRunning] = useState(false)
  const [steps, setSteps] = useState<Record<string, StepState>>({})
  const [done, setDone] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [showDropdown, setShowDropdown] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [outcome, setOutcome] = useState<TerminalOutcome | null>(null)
  const dropdownRef = useRef<HTMLDivElement>(null)
  const runRequestRef = useRef(false)
  const cancelRequestRef = useRef(false)
  const generationRef = useRef(0)
  const hydrationRequestRef = useRef(0)
  const appliedHydrationRequestRef = useRef(0)
  const terminalRef = useRef(false)
  const statusControllersRef = useRef(new Set<AbortController>())
  const statusFailuresRef = useRef(0)
  const attemptRef = useRef<Attempt | null>(null)
  const awaitingStartRef = useRef(false)
  const outcomeRef = useRef<TerminalOutcome | null>(null)
  const cancelTimerRef = useRef<number | null>(null)

  const clearCancelTimer = useCallback(() => {
    if (cancelTimerRef.current != null) {
      window.clearTimeout(cancelTimerRef.current)
      cancelTimerRef.current = null
    }
  }, [])

  const hydrateStatus = useCallback(async (
    controller = new AbortController(),
    options: HydrateOptions = {},
  ) => {
    const generation = generationRef.current
    const requestId = ++hydrationRequestRef.current
    const forceCancelled = options.forceOutcome === 'cancelled'
    statusControllersRef.current.add(controller)
    try {
      const status = await api.preflightStatus({ signal: controller.signal, timeoutMs: 20000 })
      if (controller.signal.aborted || generation !== generationRef.current || requestId < appliedHydrationRequestRef.current) return
      if (forceCancelled) {
        appliedHydrationRequestRef.current = requestId
        terminalRef.current = true
        outcomeRef.current = 'cancelled'
        setOutcome('cancelled')
        setRunning(false)
        setDone(true)
        setErrorMsg(null)
        setSteps((prev) => convergeTerminalSteps(prev, 'cancelled', { keys: STEP_KEYS }))
        statusFailuresRef.current = 0
        return
      }
      if (awaitingStartRef.current || outcomeRef.current === 'cancelled') return

      const attempt = attemptRef.current
      const statusPreflightId = typeof status?.preflight_id === 'string' ? status.preflight_id : null
      if (attempt && statusPreflightId) {
        if (attempt.preflightId && attempt.preflightId !== statusPreflightId) return
        attempt.preflightId = statusPreflightId
      }

      const statusSteps = normalizeStatusSteps(status?.steps)
      const statusCancelled = Boolean(status?.cancelled)
      const failure = statusCancelled
        ? null
        : status?.error || (statusSteps.error ? statusSteps.error.detail || '链路检测失败，请重试' : null)
      const statusDone = statusSteps.done?.status === 'done'
      const hasTerminalStatus = statusCancelled || Boolean(failure) || statusDone
      if (terminalRef.current) {
        if (status?.running) return
        if (outcomeRef.current === 'failure') return
      }

      const isRunning = Boolean(status?.running) && !hasTerminalStatus
      const convergeOutcome: TerminalOutcome | null = hasTerminalStatus
        ? statusCancelled ? 'cancelled' : failure ? 'failure' : 'success'
        : terminalRef.current ? outcomeRef.current : null
      appliedHydrationRequestRef.current = requestId
      setSteps((prev) => {
        const next = { ...prev }
        for (const [key, value] of Object.entries(statusSteps)) {
          if (statusCancelled && (key === 'error' || key === 'done')) continue
          next[key] = { ...(prev[key] ?? { status: 'idle', detail: '' }), ...value }
        }
        if (status?.captured_transcript || status?.expected_phrase) {
          next.match = {
            ...(next.match ?? { status: 'idle', detail: '' }),
            transcript: status.captured_transcript ?? next.match?.transcript,
            expected_phrase: status.expected_phrase ?? next.match?.expected_phrase,
          }
        }
        if (convergeOutcome) {
          return convergeTerminalSteps(next, convergeOutcome, {
            keys: STEP_KEYS,
            detail: failure ? String(failure) : undefined,
          })
        }
        return next
      })
      statusFailuresRef.current = 0
      if (hasTerminalStatus) {
        const nextOutcome: TerminalOutcome = statusCancelled ? 'cancelled' : failure ? 'failure' : 'success'
        outcomeRef.current = nextOutcome
        setOutcome(nextOutcome)
        setRunning(false)
        setDone(true)
        setErrorMsg(statusCancelled ? null : failure ? String(failure) : null)
        terminalRef.current = true
        runRequestRef.current = false
        awaitingStartRef.current = false
      } else {
        setRunning(isRunning)
        if (isRunning) {
          outcomeRef.current = null
          setOutcome(null)
        }
        setDone((prev) => !isRunning && prev)
        setErrorMsg(null)
        if (!isRunning) runRequestRef.current = false
      }
    } catch (error) {
      if (controller.signal.aborted || generation !== generationRef.current || requestId < appliedHydrationRequestRef.current || terminalRef.current) return
      appliedHydrationRequestRef.current = requestId
      statusFailuresRef.current += 1
      if (statusFailuresRef.current < 3) return
      runRequestRef.current = false
      terminalRef.current = true
      awaitingStartRef.current = false
      outcomeRef.current = 'failure'
      setOutcome('failure')
      setRunning(false)
      setDone(true)
      const message = isRecord(error) && error.name === 'AbortError'
        ? '链路检测状态请求超时，请重试'
        : '链路检测状态获取失败，请重试'
      setSteps((prev) => convergeTerminalSteps(prev, 'failure', { keys: STEP_KEYS, detail: message }))
      setErrorMsg(message)
    } finally {
      statusControllersRef.current.delete(controller)
    }
  }, [])

  const finalizeCancelled = useCallback((attempt: Attempt) => {
    if (attemptRef.current !== attempt) return
    attempt.finalized = true
    clearCancelTimer()
    terminalRef.current = true
    outcomeRef.current = 'cancelled'
    setOutcome('cancelled')
    setCancelling(false)
    setRunning(false)
    setDone(true)
    setErrorMsg(null)
    setSteps((prev) => convergeTerminalSteps(prev, 'cancelled', { keys: STEP_KEYS }))
    cancelRequestRef.current = false
    runRequestRef.current = false
    awaitingStartRef.current = false
  }, [clearCancelTimer])

  const confirmCancel = useCallback(async (attempt: Attempt) => {
    if (attempt.cancelConfirmed) return
    attempt.cancelConfirmed = true
    try {
      await api.preflightCancel()
    } catch {}
    if (attemptRef.current !== attempt) return
    finalizeCancelled(attempt)
    await hydrateStatus(undefined, { forceOutcome: 'cancelled' })
  }, [finalizeCancelled, hydrateStatus])

  useEffect(() => {
    void hydrateStatus()
    return () => {
      clearCancelTimer()
      generationRef.current += 1
      attemptRef.current = null
      statusControllersRef.current.forEach((controller) => controller.abort())
    }
  }, [clearCancelTimer, hydrateStatus])

  useEffect(() => {
    if (!running) return
    let pending = false
    let controller: AbortController | undefined
    const timer = window.setInterval(() => {
      if (pending || awaitingStartRef.current) return
      pending = true
      controller = new AbortController()
      void hydrateStatus(controller).finally(() => { pending = false })
    }, 1000)
    return () => {
      window.clearInterval(timer)
      controller?.abort()
    }
  }, [hydrateStatus, running])

  useEffect(() => {
    api.preflightScenarios().then((res) => {
      setScenarios(res.scenarios)
      const rec = res.scenarios.find((s) => s.recommended)
      if (rec) setSelectedScenario(rec.id)
      else if (res.scenarios.length) setSelectedScenario(res.scenarios[0].id)
    }).catch(() => {})
  }, [])

  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setShowDropdown(false)
      }
    }
    document.addEventListener('mousedown', onClick)
    return () => document.removeEventListener('mousedown', onClick)
  }, [])

  const handleMessage = useCallback((event: MessageEvent) => {
    try {
      const msg = JSON.parse(event.data)
      if (msg.type !== 'preflight_step') return
      const attempt = attemptRef.current
      if (outcomeRef.current === 'cancelled' || attempt?.cancelRequested) return
      if (terminalRef.current) return
      if (typeof msg.preflight_id === 'string' && attempt) {
        if (attempt.preflightId && attempt.preflightId !== msg.preflight_id) return
        attempt.preflightId = msg.preflight_id
      }
      const { step, status, detail, answer, question, transcript, expected_phrase, first_token_ms, total_ms, model_name } = msg
      if (step === 'done') {
        terminalRef.current = true
        runRequestRef.current = false
        awaitingStartRef.current = false
        outcomeRef.current = 'success'
        setOutcome('success')
        setDone(true)
        setRunning(false)
        setErrorMsg(null)
        setSteps((prev) => convergeTerminalSteps(prev, 'success', { keys: STEP_KEYS }))
        void hydrateStatus()
        return
      }
      if (step === 'error' || step === 'cancelled') {
        const message = detail || '\u8bd5\u97f3\u5931\u8d25\uff0c\u8bf7\u68c0\u67e5\u8bbe\u5907\u548c\u914d\u7f6e'
        const wasCancelled = Boolean(msg.cancelled) || step === 'cancelled' || String(detail).includes('已取消')
        const nextOutcome = wasCancelled ? 'cancelled' : 'failure'
        terminalRef.current = true
        runRequestRef.current = false
        awaitingStartRef.current = false
        outcomeRef.current = nextOutcome
        setOutcome(nextOutcome)
        setRunning(false)
        setDone(true)
        setErrorMsg(wasCancelled ? null : message)
        setSteps((prev) => convergeTerminalSteps(prev, nextOutcome, { keys: STEP_KEYS, detail: message }))
        return
      }
      setSteps((prev) => ({
        ...prev,
        [step]: { status, detail, answer, question, transcript, expected_phrase, first_token_ms, total_ms, model_name },
      }))
    } catch {}
  }, [hydrateStatus])

  useEffect(() => {
    const ws = new WebSocket(buildWsUrl('/ws'))
    attachPreflightWebSocket(ws, handleMessage)
    return () => { ws.close() }
  }, [handleMessage])

  const selectedDevice = (() => {
    const loopback = devices.find((d) => d.is_loopback && d.is_default_output) ?? devices.find((d) => d.is_loopback)
    return loopback?.id ?? devices[0]?.id ?? null
  })()

  const handleRun = async () => {
    if (runRequestRef.current || cancelRequestRef.current || running) return
    const generation = ++generationRef.current
    const attempt: Attempt = {
      id: generation,
      cancelRequested: false,
      cancelConfirmed: false,
      startInFlight: true,
      finalized: false,
    }
    attemptRef.current = attempt
    awaitingStartRef.current = true
    clearCancelTimer()
    statusControllersRef.current.forEach((controller) => controller.abort())
    terminalRef.current = false
    outcomeRef.current = null
    setOutcome(null)
    statusFailuresRef.current = 0
    runRequestRef.current = true
    cancelRequestRef.current = false
    setRunning(true)
    setDone(false)
    setSteps({})
    setErrorMsg(null)
    setCancelling(false)
    try {
      await api.preflightRun(selectedScenario, selectedDevice)
      attempt.startInFlight = false
      if (attemptRef.current !== attempt) return
      awaitingStartRef.current = false
      if (attempt.cancelRequested) {
        await confirmCancel(attempt)
        return
      }
      if (!terminalRef.current && outcomeRef.current == null) setRunning(true)
    } catch (e: any) {
      attempt.startInFlight = false
      if (attemptRef.current !== attempt) return
      awaitingStartRef.current = false
      if (attempt.cancelRequested) {
        finalizeCancelled(attempt)
        return
      }
      if (generation !== generationRef.current || terminalRef.current) return
      runRequestRef.current = false
      terminalRef.current = true
      outcomeRef.current = 'failure'
      setOutcome('failure')
      setRunning(false)
      setDone(true)
      const message = e?.message || '\u8bd5\u97f3\u8bf7\u6c42\u5931\u8d25\uff0c\u8bf7\u68c0\u67e5\u670d\u52a1\u662f\u5426\u542f\u52a8'
      setErrorMsg(message)
      setSteps((prev) => convergeTerminalSteps(prev, 'failure', { keys: STEP_KEYS, detail: message }))
    }
  }

  const handleCancel = () => {
    if (cancelRequestRef.current) return
    let attempt = attemptRef.current
    if (!attempt) {
      attempt = {
        id: generationRef.current,
        cancelRequested: false,
        cancelConfirmed: false,
        startInFlight: false,
        finalized: false,
      }
      attemptRef.current = attempt
    }
    if (attempt.finalized) return
    cancelRequestRef.current = true
    attempt.cancelRequested = true
    generationRef.current += 1
    clearCancelTimer()
    statusControllersRef.current.forEach((controller) => controller.abort())
    terminalRef.current = true
    outcomeRef.current = 'cancelled'
    setOutcome('cancelled')
    setCancelling(true)
    setRunning(false)
    setDone(true)
    setErrorMsg(null)
    setSteps((prev) => convergeTerminalSteps(prev, 'cancelled', { keys: STEP_KEYS }))
    awaitingStartRef.current = attempt.startInFlight
    cancelTimerRef.current = window.setTimeout(() => {
      cancelTimerRef.current = null
      finalizeCancelled(attempt)
    }, CANCEL_CONFIRM_TIMEOUT_MS)
    if (!attempt.startInFlight) void confirmCancel(attempt)
  }

  const cancelled = outcome === 'cancelled'
  const allPassed = done && outcome === 'success' && STEP_META.every((s) => {
    const st = steps[s.key]
    return st && (st.status === 'pass' || st.status === 'skip')
  })

  const llmAnswer = steps['llm']?.answer
  const llmQuestion = steps['llm']?.question
  const llmFirstToken = formatLatency(steps['llm']?.first_token_ms)
  const llmTotal = formatLatency(steps['llm']?.total_ms)
  const llmModelName = steps['llm']?.model_name
  const transcript = steps['match']?.transcript ?? steps['stt']?.transcript
  const expectedPhrase = steps['match']?.expected_phrase
  const selected = scenarios.find((s) => s.id === selectedScenario)

  const hasAnyResult = Object.keys(steps).length > 0

  return (
    <div className="preflight-panel animate-fade-up">
      <div className="flex items-center gap-3 mb-4">
        <div className="flex h-10 w-10 items-center justify-center rounded-2xl bg-gradient-to-br from-accent-blue/20 to-violet-500/15 text-accent-blue ring-1 ring-accent-blue/20">
          <AudioWaveform className="w-5 h-5" strokeWidth={2} />
        </div>
        <div>
          <h3 className="text-sm font-bold text-text-primary tracking-tight flex items-center gap-1.5">
            {'\u94FE\u8DEF\u68C0\u6D4B'}
            <Sparkles className="w-3 h-3 text-accent-amber/80" />
          </h3>
          <p className="text-[10px] text-text-muted mt-0.5">
            {'开始前，播放固定测试短句并检查 播放 → 捕获 → STT → LLM → 实时推送 是否畅通'}
          </p>
        </div>
      </div>

      {/* Scenario selector + Run button */}
      <div className="flex items-center gap-2 mb-4">
        <div className="relative flex-1" ref={dropdownRef}>
          <button
            type="button"
            onClick={() => setShowDropdown(!showDropdown)}
            disabled={running}
            className="w-full flex items-center justify-between gap-2 px-3 py-2 rounded-xl border border-bg-hover/60 bg-bg-tertiary/40 text-xs text-text-primary hover:border-accent-blue/30 transition-colors disabled:opacity-50"
          >
            <span className="flex items-center gap-1.5 truncate">
              {selected?.recommended && <Star className="w-3 h-3 text-accent-amber fill-accent-amber" />}
              {selected?.label ?? '选择 LLM 检测场景'}
            </span>
            <ChevronDown className={`w-3.5 h-3.5 text-text-muted transition-transform ${showDropdown ? 'rotate-180' : ''}`} />
          </button>
          {showDropdown && (
            <div className="absolute top-full left-0 right-0 mt-1 glass border border-bg-hover/50 rounded-2xl shadow-2xl shadow-black/30 backdrop-blur-xl z-50 py-1.5 animate-popover-in">
              {scenarios.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => { setSelectedScenario(s.id); setShowDropdown(false) }}
                  className={`w-full flex items-center gap-2 px-3 py-2 text-xs text-left transition-colors hover:bg-bg-tertiary/50 ${
                    s.id === selectedScenario ? 'text-accent-blue bg-accent-blue/5' : 'text-text-primary'
                  }`}
                >
                  {s.recommended && <Star className="w-3 h-3 text-accent-amber fill-accent-amber flex-shrink-0" />}
                  <span className="flex-1 truncate">{s.label}</span>
                  <span className="text-[10px] text-text-muted truncate max-w-[120px]">{s.question}</span>
                </button>
              ))}
            </div>
          )}
        </div>

        {!hasAnyResult && !done ? (
          <button
            type="button"
            onClick={handleRun}
            disabled={running || cancelling || !selectedScenario}
            className="flex items-center gap-1.5 px-4 py-2 btn-primary text-xs font-semibold rounded-xl disabled:opacity-50 flex-shrink-0 whitespace-nowrap"
          >
            {running ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <AudioWaveform className="w-3.5 h-3.5" />}
            {'\u5F00\u59CB\u68C0\u6D4B'}
          </button>
        ) : (
          <button
            type="button"
            onClick={handleRun}
            disabled={running || cancelling}
            className="flex items-center gap-1.5 px-3 py-2 btn-ghost text-xs font-medium rounded-xl disabled:opacity-50 flex-shrink-0"
          >
            {running ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RotateCcw className="w-3.5 h-3.5" />}
            {'\u91CD\u65B0'}
          </button>
        )}
        {running && (
          <button
            type="button"
            onClick={handleCancel}
            disabled={cancelling}
            className="flex items-center gap-1.5 px-3 py-2 btn-ghost text-xs font-medium rounded-xl disabled:opacity-50 flex-shrink-0 whitespace-nowrap"
          >
            取消检测
          </button>
        )}
      </div>

      {errorMsg && (
        <div className="flex items-center gap-2 text-xs text-accent-red bg-accent-red/10 px-3 py-2 rounded-lg mb-2">
          <XCircle className="w-3.5 h-3.5 flex-shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {cancelling && (
        <div className="flex items-center gap-2 text-xs text-text-muted bg-bg-tertiary/60 border border-bg-hover/60 px-3 py-2 rounded-lg mb-2">
          <Loader2 className="w-3.5 h-3.5 flex-shrink-0 animate-spin" />
          <span>正在取消检测…</span>
        </div>
      )}

      {/* Pipeline steps */}
      <div className="grid grid-cols-2 gap-2">
        {STEP_META.map(({ key, label, icon: Icon }, i) => {
          const step = steps[key]
          const status = step?.status ?? 'idle'
          return (
            <div
              key={key}
              className={`relative rounded-xl border px-3 py-2.5 transition-all duration-300 ${statusColor(status)}`}
              style={{ animationDelay: `${i * 60}ms` }}
            >
              <div className="flex items-center gap-2">
                <div className={`flex h-7 w-7 items-center justify-center rounded-lg transition-colors ${
                  status === 'pass' ? 'bg-accent-green/15' :
                  status === 'fail' ? 'bg-accent-red/15' :
                  status === 'running' ? 'bg-accent-blue/15' :
                  'bg-bg-tertiary/50'
                }`}>
                  <Icon className={`w-3.5 h-3.5 ${
                    status === 'pass' ? 'text-accent-green' :
                    status === 'fail' ? 'text-accent-red' :
                    status === 'running' ? 'text-accent-blue' :
                    'text-text-muted/60'
                  }`} />
                </div>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="text-[11px] font-semibold text-text-primary">{label}</span>
                    <StatusIcon status={status} />
                  </div>
                  {step?.detail && (
                    <p className="text-[10px] text-text-muted mt-0.5 line-clamp-1">{step.detail}</p>
                  )}
                </div>
              </div>
            </div>
          )
        })}
      </div>

      {expectedPhrase && (
        <div className="mt-3 rounded-xl border border-accent-blue/20 bg-accent-blue/5 p-3 animate-fade-up space-y-1">
          <p className="text-[10px] font-semibold text-accent-blue">固定测试短句</p>
          <p className="text-xs text-text-primary leading-relaxed">{expectedPhrase}</p>
          {transcript && (
            <>
              <p className="text-[10px] font-semibold text-text-muted pt-1">识别结果</p>
              <p className="text-xs text-text-primary leading-relaxed">{transcript}</p>
            </>
          )}
        </div>
      )}

      {/* LLM answer preview */}
      {llmAnswer && (
        <div className="mt-3 rounded-xl border border-accent-green/20 bg-accent-green/5 p-3 animate-fade-up">
          <div className="flex items-center justify-between gap-2 mb-1.5">
            <div className="flex items-center gap-1.5">
              <Monitor className="w-3 h-3 text-accent-green" />
              <span className="text-[10px] font-semibold text-accent-green">{'UI \u5C55\u793A\u9A8C\u8BC1'}</span>
            </div>
            {(llmFirstToken || llmTotal) && (
              <div className="flex items-center gap-1.5 text-[10px] text-text-muted whitespace-nowrap">
                {llmFirstToken && <span>首 token {llmFirstToken}</span>}
                {llmFirstToken && llmTotal && <span className="text-text-muted/40">/</span>}
                {llmTotal && <span>完整 {llmTotal}</span>}
              </div>
            )}
          </div>
          {llmQuestion && (
            <p className="text-[11px] text-text-muted mb-1">
              <span className="text-accent-blue font-semibold">Q:</span> {llmQuestion}
            </p>
          )}
          {llmModelName && (
            <p className="text-[10px] text-text-muted/80 mb-1">模型：{llmModelName}</p>
          )}
          <p className="text-xs text-text-primary leading-relaxed line-clamp-3">{llmAnswer}</p>
        </div>
      )}

      {/* Summary */}
      {done && !cancelling && (
        <div className={`mt-3 flex items-center gap-2 rounded-xl px-3 py-2 text-xs font-medium animate-fade-up ${
          cancelled
            ? 'bg-bg-tertiary/60 text-text-muted border border-bg-hover/60'
            : allPassed
            ? 'bg-accent-green/10 text-accent-green border border-accent-green/20'
            : 'bg-accent-amber/10 text-accent-amber border border-accent-amber/20'
        }`}>
          {cancelled ? (
            <>
              <AlertTriangle className="w-4 h-4" />
              检测已取消，可重新检测
            </>
          ) : allPassed ? (
            <>
              <CheckCircle2 className="w-4 h-4" />
              {'链路畅通，可以开始了！'}
            </>
          ) : (
            <>
              <AlertTriangle className="w-4 h-4" />
              {'\u90E8\u5206\u73AF\u8282\u5F02\u5E38\uFF0C\u8BF7\u68C0\u67E5\u914D\u7F6E\u540E\u91CD\u8BD5'}
            </>
          )}
        </div>
      )}

      {/* Model info hint */}
      {!hasAnyResult && config && (
        <div className="mt-3 space-y-1 text-[10px] text-text-muted/70 px-1">
          <div>{'当前: '}{config.stt_provider} + {config.models?.[config.active_model]?.name ?? 'N/A'}</div>
          <div>{selectedDevice != null && devices.find((d) => d.id === selectedDevice)?.is_loopback ? '推荐使用系统音频设备进行真实链路检测' : '当前将使用默认设备进行真实链路检测'}</div>
        </div>
      )}
    </div>
  )
}
