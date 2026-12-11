import { attachPreflightWebSocket, formatLatency, isRecord, normalizeStatusSteps, type StepState, type StepStatus } from '@/lib/preflightSteps'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  AlertTriangle,
  Brain,
  Camera,
  CheckCircle2,
  Code2,
  Loader2,
  Monitor,
  RotateCcw,
  Send,
  Sparkles,
  Wifi,
  XCircle,
} from 'lucide-react'
import { api } from '@/lib/api'
import { buildWsUrl } from '@/lib/backendUrl'
import { useInterviewStore } from '@/stores/configStore'

interface ExamPreflightStatus {
  running?: boolean
  steps?: unknown
  error?: unknown
  finished_at?: unknown
  preflight_id?: unknown
  cancelled?: boolean
  timed_out?: boolean
}

interface ExamPreflightRunResponse {
  ok?: boolean
  preflight_id?: unknown
}

type TerminalOutcome = 'success' | 'failure' | 'cancelled' | 'timeout'

const FIXED_QUESTION = '代码题：给定整数数组 nums 和目标值 target，返回两数之和的下标。'
const STATUS_POLL_INTERVAL_MS = 1000
const STATUS_FAILURE_THRESHOLD = 3
const STATUS_FAILURE_WS_GRACE_MS = 5000
const CANCELLED_MESSAGE = '检测已取消，可重新检测'
const TIMEOUT_MESSAGE = '检测未在限定时间内完成，可重新检测'

const STEP_META: { key: string; label: string; icon: typeof Code2 }[] = [
  { key: 'screenshot', label: '固定截图代码题', icon: Camera },
  { key: 'submit', label: '题目提交', icon: Send },
  { key: 'llm', label: 'LLM 模型', icon: Brain },
  { key: 'ws', label: '实时推送', icon: Wifi },
  { key: 'ui', label: 'UI 展示', icon: Monitor },
]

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

const TERMINAL_STEP_STATUSES = new Set<StepStatus>(['pass', 'fail', 'warn', 'skip', 'done'])

function isTerminalStepStatus(status: unknown): status is StepStatus {
  return typeof status === 'string' && TERMINAL_STEP_STATUSES.has(status as StepStatus)
}

function normalizeStepStatus(status: unknown, fallback: StepStatus = 'idle'): StepStatus {
  if (status === 'idle' || status === 'running' || status === 'pass' || status === 'fail' || status === 'warn' || status === 'skip' || status === 'done') {
    return status
  }
  return fallback
}

/**
 * WebSocket and status hydration can report the same step through different
 * paths.  A completed step is a monotonic state: a late `running` event must
 * never erase its answer or make the panel look unfinished again.
 */
function mergeStepState(
  previous: StepState | undefined,
  incoming: Partial<StepState>,
): StepState {
  const current = previous ?? { status: 'idle' as StepStatus, detail: '' }
  const nextStatus = normalizeStepStatus(incoming.status, current.status)
  if (isTerminalStepStatus(current.status)) {
    if (!isTerminalStepStatus(nextStatus) || nextStatus !== current.status) return current
  }

  const next = { ...current, status: nextStatus }
  for (const [key, value] of Object.entries(incoming)) {
    if (value !== undefined) {
      ;(next as Record<string, unknown>)[key] = value
    }
  }
  return next
}

function mergeStepEntries(
  previous: Record<string, StepState>,
  incoming: Record<string, Partial<StepState>>,
): Record<string, StepState> {
  const next = { ...previous }
  for (const [key, value] of Object.entries(incoming)) {
    next[key] = mergeStepState(previous[key], value)
  }
  return next
}

function convergeTerminalSteps(
  prev: Record<string, StepState>,
  outcome: Exclude<TerminalOutcome, 'success'>,
  message: string,
): Record<string, StepState> {
  const next = { ...prev }
  for (const { key } of STEP_META) {
    const current = next[key]
    if (current && isTerminalStepStatus(current.status)) continue
    if (current?.status === 'running') {
      if (outcome === 'cancelled') {
        next[key] = mergeStepState(current, { status: 'skip', detail: '检测已取消，该步骤已中止' })
      } else if (outcome === 'timeout') {
        next[key] = mergeStepState(current, { status: 'warn', detail: '检测未在限定时间内完成，该步骤已中止' })
      } else {
        next[key] = mergeStepState(current, { status: 'fail', detail: message })
      }
      continue
    }
    const detail = outcome === 'cancelled'
      ? '检测已取消，未执行'
      : outcome === 'timeout'
        ? '检测未在限定时间内完成，未执行'
        : '检测异常，未执行'
    next[key] = mergeStepState(current, { status: 'skip', detail })
  }
  return next
}

function settleSuccessSteps(prev: Record<string, StepState>): Record<string, StepState> {
  const next = { ...prev }
  for (const { key } of STEP_META) {
    if (next[key]?.status === 'running') {
      next[key] = mergeStepState(next[key], {
        status: 'skip',
        detail: '检测已完成，未再等待该步骤',
      })
    }
  }
  return next
}

function applyRequestFailureSteps(prev: Record<string, StepState>, message: string): Record<string, StepState> {
  return convergeTerminalSteps(
    {
      ...prev,
      submit: mergeStepState(prev.submit, {
        status: 'fail',
        detail: message,
        question: FIXED_QUESTION,
      }),
    },
    'failure',
    message,
  )
}

export default function WrittenExamTest() {
  const config = useInterviewStore((s) => s.config)
  const [running, setRunning] = useState(false)
  const [steps, setSteps] = useState<Record<string, StepState>>({})
  const [done, setDone] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [pollWarning, setPollWarning] = useState<string | null>(null)
  const [terminalReason, setTerminalReason] = useState<TerminalOutcome | null>(null)
  const [cancelling, setCancelling] = useState(false)
  const cancelRequestRef = useRef(false)
  const cancelPendingRef = useRef(false)
  const statusControllersRef = useRef(new Set<AbortController>())
  const activePreflightIdRef = useRef<string | null>(null)
  const awaitingPreflightStartRef = useRef(false)
  const runRequestRef = useRef(false)
  const preflightGenerationRef = useRef(0)
  const terminalPreflightIdRef = useRef<string | null>(null)
  const terminalOutcomeRef = useRef<TerminalOutcome | null>(null)
  const terminalMessageRef = useRef<string | null>(null)
  const hydrationRequestRef = useRef(0)
  const appliedHydrationRequestRef = useRef(0)
  const statusFailureCountRef = useRef(0)
  const lastWsActivityRef = useRef(0)
  const lastStatusActivityRef = useRef(0)

  const setCurrentPreflightId = useCallback((preflightId: string | null) => {
    activePreflightIdRef.current = preflightId
  }, [])

  const markTerminal = useCallback((preflightId: string, outcome: TerminalOutcome, message?: string) => {
    const currentId = terminalPreflightIdRef.current
    if (currentId && currentId !== preflightId) return
    if (!terminalOutcomeRef.current) {
      terminalPreflightIdRef.current = preflightId
      terminalOutcomeRef.current = outcome
      terminalMessageRef.current = message ?? null
      setTerminalReason(outcome)
    }
  }, [])

  const isTerminalFor = useCallback((preflightId: string): boolean => (
    terminalPreflightIdRef.current === preflightId && Boolean(terminalOutcomeRef.current)
  ), [])

  const shouldAcceptPreflightEvent = useCallback((preflightId: string): boolean => {
    const currentPreflightId = activePreflightIdRef.current
    if (currentPreflightId) return preflightId === currentPreflightId
    if (awaitingPreflightStartRef.current) return false
    setCurrentPreflightId(preflightId)
    return true
  }, [setCurrentPreflightId])

  const hydrateStatus = useCallback(async (controller = new AbortController()) => {
    const generation = preflightGenerationRef.current
    const requestId = ++hydrationRequestRef.current
    statusControllersRef.current.add(controller)
    try {
      const status = await api.examPreflightStatus({ signal: controller.signal, timeoutMs: 20000 }) as ExamPreflightStatus
      if (
        controller.signal.aborted
        || generation !== preflightGenerationRef.current
        || requestId < appliedHydrationRequestRef.current
      ) return
      const statusSteps = normalizeStatusSteps(status?.steps)
      const statusPreflightId = status?.preflight_id ? String(status.preflight_id) : null
      const currentPreflightId = activePreflightIdRef.current
      if (!currentPreflightId && awaitingPreflightStartRef.current) return
      if (currentPreflightId && statusPreflightId && statusPreflightId !== currentPreflightId) return
      if (currentPreflightId && !statusPreflightId && Object.keys(statusSteps).length === 0 && !status?.error && !status?.cancelled && status?.running !== false) return
      statusFailureCountRef.current = 0
      lastStatusActivityRef.current = Date.now()
      setPollWarning(null)
      const statusError = status?.error ? String(status.error) : null
      const errorStep = isRecord(statusSteps.error) ? statusSteps.error : null
      const statusCancelled = Boolean(status?.cancelled)
      const statusTimedOut = Boolean(status?.timed_out)
      const errorDetail = errorStep ? String(errorStep.detail || '') : null
      const failureMessage = statusError
        || errorDetail
        || (statusCancelled ? CANCELLED_MESSAGE : null)
      const statusIsRunning = Boolean(status?.running)
      const statusIsDone = !statusIsRunning && statusSteps.done?.status === 'done'
      const statusOutcome: TerminalOutcome | null = status?.running === false
        ? statusCancelled
          ? 'cancelled'
          : statusTimedOut
            ? 'timeout'
            : failureMessage
              ? 'failure'
              : statusIsDone
                ? 'success'
                : null
        : null
      const statusOutcomeMessage = statusOutcome === 'cancelled'
        ? CANCELLED_MESSAGE
        : statusOutcome === 'timeout'
          ? (statusError || TIMEOUT_MESSAGE)
          : statusOutcome === 'failure'
            ? failureMessage ?? undefined
            : undefined
      if (statusPreflightId && statusOutcome) {
        markTerminal(statusPreflightId, statusOutcome, statusOutcomeMessage)
      }
      if (statusPreflightId) {
        setCurrentPreflightId(statusPreflightId)
      }
      const terminalId = terminalPreflightIdRef.current
      const terminalOutcome = terminalOutcomeRef.current
      const terminalStatusMatches = Boolean(
        terminalId
        && terminalOutcome
        && (!statusPreflightId || statusPreflightId === terminalId),
      )
      const effectiveOutcome = terminalStatusMatches && terminalOutcome
        ? terminalOutcome
        : statusOutcome
      const isRunning = terminalStatusMatches ? false : statusIsRunning
      const isDone = terminalStatusMatches
        ? true
        : statusIsDone
      const effectiveFailureMessage = effectiveOutcome === 'cancelled'
        ? CANCELLED_MESSAGE
        : effectiveOutcome === 'timeout'
          ? (terminalMessageRef.current || statusError || TIMEOUT_MESSAGE)
          : effectiveOutcome === 'failure'
            ? (terminalMessageRef.current || failureMessage)
            : null
      appliedHydrationRequestRef.current = requestId
      setSteps((prev) => {
        const hydrated = mergeStepEntries(prev, statusSteps)
        if (effectiveOutcome === 'success') return settleSuccessSteps(hydrated)
        return effectiveOutcome
          ? convergeTerminalSteps(hydrated, effectiveOutcome, effectiveFailureMessage ?? '')
          : hydrated
      })
      setRunning(isRunning)
      setDone(isDone || Boolean(effectiveOutcome && effectiveOutcome !== 'success' && !isRunning))
      if (effectiveFailureMessage) setErrorMsg(effectiveFailureMessage)
      else if (!terminalStatusMatches) setErrorMsg(null)
      if (!isRunning) runRequestRef.current = false
    } catch (error) {
      if (controller.signal.aborted || generation !== preflightGenerationRef.current || requestId < appliedHydrationRequestRef.current || terminalOutcomeRef.current) return
      appliedHydrationRequestRef.current = requestId
      const failedPreflightId = activePreflightIdRef.current
      if (!failedPreflightId) return
      statusFailureCountRef.current += 1
      const wsRecentlyActive = lastWsActivityRef.current > 0
        && Date.now() - lastWsActivityRef.current < STATUS_FAILURE_WS_GRACE_MS
      const statusRecentlyActive = lastStatusActivityRef.current > 0
        && Date.now() - lastStatusActivityRef.current < STATUS_POLL_INTERVAL_MS * STATUS_FAILURE_THRESHOLD
      if (statusFailureCountRef.current < STATUS_FAILURE_THRESHOLD || wsRecentlyActive || statusRecentlyActive) return
      const message = isRecord(error) && error.name === 'AbortError'
        ? '笔试链路检测状态请求超时，正在重试，仍等待检测结果'
        : '笔试链路检测状态获取失败，正在重试，仍等待检测结果'
      setPollWarning(message)
    } finally {
      statusControllersRef.current.delete(controller)
    }
  }, [markTerminal, setCurrentPreflightId])

  const handleMessage = useCallback((event: MessageEvent) => {
    try {
      const msg = JSON.parse(event.data)
      if (msg.exam_preflight_id) {
        const eventPreflightId = String(msg.exam_preflight_id)
        if (!shouldAcceptPreflightEvent(eventPreflightId)) return
        lastWsActivityRef.current = Date.now()
        statusFailureCountRef.current = 0
        setPollWarning(null)
        if (msg.type === 'answer_start') {
          if (isTerminalFor(eventPreflightId)) return
          setRunning(true)
          setSteps((prev) => ({
            ...prev,
            submit: mergeStepState(prev.submit, {
              status: 'pass',
              detail: '真实答题 worker 已开始流式回答',
              question: FIXED_QUESTION,
              model_name: msg.model_name,
            }),
            llm: mergeStepState(prev.llm, {
              status: 'running',
              detail: '正在通过真实答题流生成代码答案…',
              question: FIXED_QUESTION,
              model_name: msg.model_name,
            }),
            ws: mergeStepState(prev.ws, {
              status: 'running',
              detail: '已收到答题启动事件，等待模型流式片段…',
            }),
          }))
          return
        }
        if (msg.type === 'answer_think_chunk' || msg.type === 'answer_chunk') {
          if (isTerminalFor(eventPreflightId)) return
          setSteps((prev) => ({
            ...prev,
            ws: mergeStepState(prev.ws, {
              status: 'running',
              detail: '已收到真实答题 WebSocket 流式片段，等待模型生成完成…',
            }),
          }))
          return
        }
        if (msg.type === 'answer_done') {
          const answer = typeof msg.answer === 'string' ? msg.answer : ''
          if (!answer.trim()) {
            if (isTerminalFor(eventPreflightId)) return
            const message = '模型未返回有效答案，请重试或更换模型。'
            markTerminal(eventPreflightId, 'failure', message)
            runRequestRef.current = false
            setRunning(false)
            setDone(true)
            setErrorMsg(message)
            setSteps((prev) => convergeTerminalSteps({
              ...prev,
              ws: mergeStepState(prev.ws, {
                status: 'pass',
                detail: '已收到真实答题结果事件',
              }),
            }, 'failure', message))
            return
          }
          if (terminalOutcomeRef.current && terminalOutcomeRef.current !== 'success') return
          markTerminal(eventPreflightId, 'success')
          runRequestRef.current = false
          setRunning(false)
          setDone(true)
          setErrorMsg(null)
          setSteps((prev) => settleSuccessSteps({
            ...prev,
            llm: mergeStepState(prev.llm, {
              status: 'pass',
              detail: `首 token ${msg.first_token_ms ?? 0}ms · 完整 ${msg.total_ms ?? 0}ms`,
              answer: msg.answer,
              question: FIXED_QUESTION,
              first_token_ms: msg.first_token_ms,
              total_ms: msg.total_ms,
              model_name: msg.model_name,
            }),
            ws: mergeStepState(prev.ws, {
              status: 'pass',
              detail: '真实答题 WebSocket 完整推送正常',
            }),
            ui: mergeStepState(prev.ui, {
              status: 'pass',
              detail: '真实答题结果已在检测面板渲染',
            }),
          }))
          void hydrateStatus()
          return
        }
        if (msg.type === 'answer_error' || msg.type === 'answer_cancelled') {
          if (isTerminalFor(eventPreflightId)) return
          const cancelledEvent = msg.type === 'answer_cancelled'
          const outcome: TerminalOutcome = cancelledEvent ? 'cancelled' : 'failure'
          const message = cancelledEvent
            ? CANCELLED_MESSAGE
            : (msg.message || '笔试链路检测失败，请重试')
          markTerminal(eventPreflightId, outcome, message)
          runRequestRef.current = false
          setRunning(false)
          setDone(true)
          setErrorMsg(message)
          setSteps((prev) => convergeTerminalSteps({
            ...prev,
            ws: mergeStepState(prev.ws, {
              status: 'pass',
              detail: cancelledEvent ? '已收到真实答题取消事件' : '已收到真实答题错误事件',
            }),
          }, outcome === 'cancelled' ? 'cancelled' : 'failure', message))
          return
        }
        return
      }
      if (msg.type !== 'exam_preflight_step') return
      const { step, status, detail, answer, question, first_token_ms, total_ms, model_name } = msg
      const eventPreflightId = msg.preflight_id ? String(msg.preflight_id) : null
      if (msg.preflight_id) {
        if (!shouldAcceptPreflightEvent(eventPreflightId)) return
      }
      lastWsActivityRef.current = Date.now()
      statusFailureCountRef.current = 0
      setPollWarning(null)
      if (step === 'done') {
        if (terminalOutcomeRef.current && terminalOutcomeRef.current !== 'success') return
        if (eventPreflightId) markTerminal(eventPreflightId, 'success')
        runRequestRef.current = false
        setDone(true)
        setRunning(false)
        setSteps(settleSuccessSteps)
        void hydrateStatus()
        return
      }
      if (step === 'error') {
        if (terminalOutcomeRef.current === 'success') return
        const detailText = typeof detail === 'string' ? detail : ''
        const cancelledEvent = Boolean(msg.cancelled)
        const timedOutEvent = Boolean(msg.timed_out)
          || /超时|未在限定时间内完成/.test(detailText)
        const outcome: TerminalOutcome = cancelledEvent
          ? 'cancelled'
          : timedOutEvent
            ? 'timeout'
            : 'failure'
        const message = cancelledEvent
          ? CANCELLED_MESSAGE
          : timedOutEvent
            ? (/未在限定时间内完成/.test(detailText) ? detailText : TIMEOUT_MESSAGE)
            : (detailText || '笔试链路检测失败，请检查模型配置')
        if (eventPreflightId) markTerminal(eventPreflightId, outcome, message)
        runRequestRef.current = false
        setRunning(false)
        setDone(true)
        setErrorMsg(message)
        setSteps((prev) => {
          const converged = msg.steps
            ? mergeStepEntries(prev, normalizeStatusSteps(msg.steps))
            : prev
          return convergeTerminalSteps(
            converged,
            outcome === 'cancelled' ? 'cancelled' : outcome === 'timeout' ? 'timeout' : 'failure',
            message,
          )
        })
        return
      }
      setSteps((prev) => ({
        ...prev,
        [step]: mergeStepState(prev[step], {
          status,
          detail,
          answer,
          question,
          first_token_ms,
          total_ms,
          model_name,
        }),
      }))
    } catch {
      /* ignore malformed WS frames */
    }
  }, [hydrateStatus, isTerminalFor, markTerminal, shouldAcceptPreflightEvent])

  useEffect(() => {
    const ws = new WebSocket(buildWsUrl('/ws'))
    attachPreflightWebSocket(ws, handleMessage)
    return () => { ws.close() }
  }, [handleMessage])

  useEffect(() => {
    void hydrateStatus()
  }, [hydrateStatus])

  useEffect(() => {
    if (!running) return
    let pending = false
    let controller: AbortController | undefined
    const timer = window.setInterval(() => {
      if (pending) return
      pending = true
      controller = new AbortController()
      void hydrateStatus(controller).finally(() => { pending = false })
    }, STATUS_POLL_INTERVAL_MS)
    return () => {
      window.clearInterval(timer)
      controller?.abort()
    }
  }, [hydrateStatus, running])

  useEffect(() => () => {
    preflightGenerationRef.current += 1
    statusControllersRef.current.forEach((controller) => controller.abort())
  }, [])

  const handleRun = async () => {
    if (runRequestRef.current || cancelRequestRef.current || running) return
    const generation = preflightGenerationRef.current + 1
    preflightGenerationRef.current = generation
    statusControllersRef.current.forEach((controller) => controller.abort())
    runRequestRef.current = true
    setRunning(true)
    setDone(false)
    setSteps({})
    setErrorMsg(null)
    setPollWarning(null)
    setTerminalReason(null)
    setCurrentPreflightId(null)
    terminalPreflightIdRef.current = null
    terminalOutcomeRef.current = null
    terminalMessageRef.current = null
    statusFailureCountRef.current = 0
    lastWsActivityRef.current = 0
    lastStatusActivityRef.current = 0
    awaitingPreflightStartRef.current = true
    try {
      const response = await api.examPreflightRun() as ExamPreflightRunResponse
      if (generation !== preflightGenerationRef.current) return
      const preflightId = response?.preflight_id ? String(response.preflight_id) : null
      if (preflightId) setCurrentPreflightId(preflightId)
      awaitingPreflightStartRef.current = false
      if (cancelPendingRef.current) {
        cancelPendingRef.current = false
        runRequestRef.current = false
        try {
          await api.examPreflightCancel()
        } catch (error: any) {
          setErrorMsg(error?.message || '取消检测失败，请重试')
        }
        if (generation !== preflightGenerationRef.current) return
        await hydrateStatus()
        setCancelling(false)
        return
      }
      if (preflightId) void hydrateStatus()
    } catch (error: any) {
      if (cancelPendingRef.current) {
        cancelPendingRef.current = false
        setCancelling(false)
      }
      if (generation !== preflightGenerationRef.current) return
      const message = error?.message || '笔试链路检测请求失败，请确认后端服务已启动'
      runRequestRef.current = false
      awaitingPreflightStartRef.current = false
      setRunning(false)
      setDone(true)
      setErrorMsg(message)
      setTerminalReason('failure')
      terminalMessageRef.current = message
      setSteps((prev) => applyRequestFailureSteps(prev, message))
    }
  }

  const handleCancel = async () => {
    if (cancelRequestRef.current) return
    if (awaitingPreflightStartRef.current) {
      cancelPendingRef.current = true
      setCancelling(true)
      return
    }
    cancelRequestRef.current = true
    setCancelling(true)
    const generation = ++preflightGenerationRef.current
    statusControllersRef.current.forEach((controller) => controller.abort())
    awaitingPreflightStartRef.current = false
    try {
      const result = await api.examPreflightCancel() as { ok?: boolean } | undefined
      if (generation !== preflightGenerationRef.current) return
      const cancelPreflightId = activePreflightIdRef.current
      if (cancelPreflightId && result?.ok !== false && !isTerminalFor(cancelPreflightId)) {
        markTerminal(cancelPreflightId, 'cancelled', CANCELLED_MESSAGE)
        runRequestRef.current = false
        setRunning(false)
        setDone(true)
        setErrorMsg(CANCELLED_MESSAGE)
        setPollWarning(null)
        setSteps((prev) => convergeTerminalSteps(prev, 'cancelled', CANCELLED_MESSAGE))
      }
      await hydrateStatus()
    } catch (error: any) {
      if (generation !== preflightGenerationRef.current) return
      setErrorMsg(error?.message || '取消检测失败，请重试')
    } finally {
      cancelRequestRef.current = false
      setCancelling(false)
    }
  }

  const hasAnyResult = Object.keys(steps).length > 0
  const neutralTerminal = terminalReason === 'cancelled' || terminalReason === 'timeout'
  const allPassed = done
    && terminalReason !== 'failure'
    && terminalReason !== 'cancelled'
    && terminalReason !== 'timeout'
    && STEP_META.every((s) => {
      const step = steps[s.key]
      return step && (step.status === 'pass' || step.status === 'skip')
    })

  const llmStep = steps.llm
  const llmAnswer = llmStep?.answer
  const llmQuestion = llmStep?.question ?? steps.submit?.question ?? FIXED_QUESTION
  const firstToken = formatLatency(llmStep?.first_token_ms)
  const total = formatLatency(llmStep?.total_ms)
  const modelName = llmStep?.model_name ?? steps.submit?.model_name ?? config?.model_name
  const hasVisionModel = Boolean(config?.models?.some((model) => model.enabled !== false && model.supports_vision))

  return (
    <div className="preflight-panel animate-fade-up">
      <div className="flex items-center gap-3 mb-4">
        <div className="flex h-10 w-10 items-center justify-center rounded-2xl bg-gradient-to-br from-accent-green/20 to-sky-500/15 text-accent-green ring-1 ring-accent-green/20">
          <Code2 className="w-5 h-5" strokeWidth={2} />
        </div>
        <div className="min-w-0">
          <h3 className="text-sm font-bold text-text-primary tracking-tight flex items-center gap-1.5">
            链路检测
            <Sparkles className="w-3 h-3 text-accent-amber/80" />
          </h3>
          <p className="text-[10px] text-text-muted mt-0.5">
            开始前，跑固定截图代码题并检查 截图 → 提交 → LLM → 实时推送 → UI 展示
          </p>
        </div>
      </div>

      <div className="flex items-start gap-2 mb-4">
        <div className="flex-1 min-w-0 rounded-xl border border-accent-blue/20 bg-accent-blue/5 px-3 py-2">
          <div className="text-[10px] font-semibold text-accent-blue mb-1">固定截图代码题</div>
          <p className="text-xs text-text-primary leading-relaxed">{FIXED_QUESTION}</p>
        </div>

        {!hasAnyResult ? (
          <button
            type="button"
            onClick={handleRun}
            disabled={running || cancelling}
            className="flex items-center gap-1.5 px-4 py-2 btn-primary text-xs font-semibold rounded-xl disabled:opacity-50 flex-shrink-0 whitespace-nowrap"
          >
            {running ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Code2 className="w-3.5 h-3.5" />}
            开始检测
          </button>
        ) : (
          <button
            type="button"
            onClick={handleRun}
            disabled={running || cancelling}
            className="flex items-center gap-1.5 px-3 py-2 btn-ghost text-xs font-medium rounded-xl disabled:opacity-50 flex-shrink-0"
          >
            {running ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RotateCcw className="w-3.5 h-3.5" />}
            重新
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
        <div className={`flex items-center gap-2 text-xs px-3 py-2 rounded-lg mb-2 ${
          neutralTerminal
            ? 'text-accent-amber bg-accent-amber/10'
            : 'text-accent-red bg-accent-red/10'
        }`}>
          {neutralTerminal
            ? <AlertTriangle className="w-3.5 h-3.5 flex-shrink-0" />
            : <XCircle className="w-3.5 h-3.5 flex-shrink-0" />}
          <span>{errorMsg}</span>
        </div>
      )}

      {pollWarning && running && (
        <div role="status" className="text-xs text-accent-amber bg-accent-amber/10 px-3 py-2 rounded-lg mb-2">
          {pollWarning}
        </div>
      )}

      {!hasVisionModel && !hasAnyResult && (
        <div className="flex items-center gap-2 text-xs text-accent-amber bg-accent-amber/10 px-3 py-2 rounded-lg mb-2">
          <AlertTriangle className="w-3.5 h-3.5 flex-shrink-0" />
          <span>固定截图代码题需要支持视觉的模型。</span>
        </div>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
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

      {llmAnswer && (
        <div className="mt-3 rounded-xl border border-accent-green/20 bg-accent-green/5 p-3 animate-fade-up">
          <div className="flex items-center justify-between gap-2 mb-1.5">
            <div className="flex items-center gap-1.5">
              <Monitor className="w-3 h-3 text-accent-green" />
              <span className="text-[10px] font-semibold text-accent-green">UI 展示验证</span>
            </div>
            {(firstToken || total) && (
              <div className="flex items-center gap-1.5 text-[10px] text-text-muted whitespace-nowrap">
                {firstToken && <span>首 token {firstToken}</span>}
                {firstToken && total && <span className="text-text-muted/40">/</span>}
                {total && <span>完整 {total}</span>}
              </div>
            )}
          </div>
          <p className="text-[11px] text-text-muted mb-1">
            <span className="text-accent-blue font-semibold">Q:</span> {llmQuestion}
          </p>
          {modelName && (
            <p className="text-[10px] text-text-muted/80 mb-1">模型：{modelName}</p>
          )}
          <p className="text-xs text-text-primary leading-relaxed line-clamp-5 whitespace-pre-wrap">{llmAnswer}</p>
        </div>
      )}

      {done && (
        <div className={`mt-3 flex items-center gap-2 rounded-xl px-3 py-2 text-xs font-medium animate-fade-up ${
          allPassed
            ? 'bg-accent-green/10 text-accent-green border border-accent-green/20'
            : 'bg-accent-amber/10 text-accent-amber border border-accent-amber/20'
        }`}>
          {allPassed ? (
            <>
              <CheckCircle2 className="w-4 h-4" />
              笔试链路畅通，可以开始了！
            </>
          ) : (
            <>
              <AlertTriangle className="w-4 h-4" />
              {terminalReason === 'cancelled'
                ? '检测已取消，可重新检测'
                : terminalReason === 'timeout'
                  ? '检测未在限定时间内完成，可重新检测'
                  : '部分环节异常，请检查配置后重试'}
            </>
          )}
        </div>
      )}

      {!hasAnyResult && config && (
        <div className="mt-3 space-y-1 text-[10px] text-text-muted/70 px-1">
          <div>当前模型：{config.models?.[config.active_model]?.name ?? config.model_name ?? 'N/A'}</div>
          <div>检测会走固定截图代码题，不写入正式答题记录</div>
        </div>
      )}
    </div>
  )
}
