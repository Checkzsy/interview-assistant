import { useCallback, useState, useEffect, useRef } from 'react'
import {
  Save,
  Mic,
  Zap,
  Sparkles,
  Volume2,
  Loader2,
  HelpCircle,
  Settings2,
  CheckCircle2,
  XCircle,
} from 'lucide-react'
import { useInterviewStore } from '@/stores/configStore'
import type { AppConfig } from '@/stores/slices/types'
import { api, type SttPrepSnapshot, type SttPrepState, type SttTestRequest, type SttTestResult } from '@/lib/api'
import {
  describeSttPreparation,
  findPreparationState,
} from './sttPreparationDisplay'
import { updateConfigAndRefresh } from '@/lib/configSync'
import {
  Section,
  Field,
  GradientCard,
  SaveStateBadge,
  StatusBadge,
  useDirtySnapshot,
  useSettingsDirtyRegistration,
  useSettingsSearch,
  type SaveState,
} from './shared'
import SttGuideCard from './SttGuideCard'
import { whisperModelOptionLabel, whisperModelPathHint, type WhisperModelState } from './whisperModelOptions'

const KEEP_EXISTING_CREDENTIAL = '__IA_KEEP_EXISTING_API_KEY__'
const CLEAR_EXISTING_CREDENTIAL = '__IA_CLEAR_EXISTING_API_KEY__'
type SpeechCredentialField =
  | 'doubao_stt_app_id'
  | 'doubao_stt_access_token'
  | 'doubao_stt_api_key'
  | 'generic_stt_api_key'
  | 'generic_stt_custom_headers'
type SpeechCredentialFlags = Record<SpeechCredentialField, boolean>

const SPEECH_CREDENTIAL_FIELDS: SpeechCredentialField[] = [
  'doubao_stt_app_id',
  'doubao_stt_access_token',
  'doubao_stt_api_key',
  'generic_stt_api_key',
  'generic_stt_custom_headers',
]

const EMPTY_CREDENTIAL_FLAGS: SpeechCredentialFlags = {
  doubao_stt_app_id: false,
  doubao_stt_access_token: false,
  doubao_stt_api_key: false,
  generic_stt_api_key: false,
  generic_stt_custom_headers: false,
}

function credentialFlagFromConfig(config: AppConfig, field: SpeechCredentialField): boolean {
  const flag = config[`${field}_set` as keyof AppConfig]
  const value = config[field] ?? ''
  return flag === true || value.trim() !== ''
}

function speechCredentialFlagsFromConfig(config: AppConfig): SpeechCredentialFlags {
  return {
    doubao_stt_app_id: credentialFlagFromConfig(config, 'doubao_stt_app_id'),
    doubao_stt_access_token: credentialFlagFromConfig(config, 'doubao_stt_access_token'),
    doubao_stt_api_key: credentialFlagFromConfig(config, 'doubao_stt_api_key'),
    generic_stt_api_key: credentialFlagFromConfig(config, 'generic_stt_api_key'),
    generic_stt_custom_headers: credentialFlagFromConfig(config, 'generic_stt_custom_headers'),
  }
}

function credentialInputValue(value: string): string {
  return value === KEEP_EXISTING_CREDENTIAL || value === CLEAR_EXISTING_CREDENTIAL ? '' : value
}

function credentialValueFromConfig(value: string | undefined): string {
  return credentialInputValue(value ?? '')
}

function credentialPayloadValue(value: string, configured: boolean): string {
  if (value === CLEAR_EXISTING_CREDENTIAL) return CLEAR_EXISTING_CREDENTIAL
  if (value.trim()) return value
  return configured ? KEEP_EXISTING_CREDENTIAL : ''
}

function credentialFieldConfigured(value: string, configured: boolean): boolean {
  return value !== CLEAR_EXISTING_CREDENTIAL && (configured || value.trim() !== '')
}

function credentialFlagAfterSave(value: string, wasConfigured: boolean): boolean {
  if (value === CLEAR_EXISTING_CREDENTIAL) return false
  return Boolean(value.trim()) || wasConfigured
}

function clampNumberInput(value: unknown, min: number, max: number, fallback: number): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.max(min, Math.min(max, parsed))
}

function clampIntegerInput(value: unknown, min: number, max: number, fallback: number): number {
  return Math.floor(clampNumberInput(value, min, max, fallback))
}

type SpeechForm = {
  stt_provider: string
  whisper_model: string
  whisper_language: string
  whisper_preload: boolean
  doubao_stt_app_id: string
  doubao_stt_access_token: string
  doubao_stt_api_key: string
  doubao_stt_resource_id: string
  doubao_stt_boosting_table_id: string
  generic_stt_api_base_url: string
  generic_stt_api_key: string
  generic_stt_model: string
  generic_stt_custom_headers: string
  candidate_asr_enabled: boolean
  candidate_stt_provider: string
  candidate_whisper_model: string
  candidate_whisper_language: string
  candidate_remote_stt_enabled: boolean
  candidate_context_enabled: boolean
  candidate_context_wait_ms: number
  candidate_context_max_chars: number
  candidate_context_min_chars: number
  candidate_streaming_asr_enabled: boolean
  candidate_streaming_asr_interval_ms: number
  candidate_mic_compatibility_mode: boolean
  silence_threshold: number
  silence_duration: number
  transcription_min_sig_chars: number
  assist_transcription_merge_gap_sec: number
  assist_transcription_merge_max_sec: number
  assist_high_churn_short_answer: boolean
  auto_detect: boolean
}

const DEFAULT_SPEECH_FORM: SpeechForm = {
  stt_provider: 'whisper',
  whisper_model: 'base',
  whisper_language: 'auto',
  whisper_preload: false,
  doubao_stt_app_id: '',
  doubao_stt_access_token: '',
  doubao_stt_api_key: '',
  doubao_stt_resource_id: 'volc.seedasr.sauc.duration',
  doubao_stt_boosting_table_id: '',
  generic_stt_api_base_url: '',
  generic_stt_api_key: '',
  generic_stt_model: '',
  generic_stt_custom_headers: '',
  candidate_asr_enabled: false,
  candidate_stt_provider: 'whisper',
  candidate_whisper_model: '',
  candidate_whisper_language: '',
  candidate_remote_stt_enabled: false,
  candidate_context_enabled: true,
  candidate_context_wait_ms: 200,
  candidate_context_max_chars: 900,
  candidate_context_min_chars: 6,
  candidate_streaming_asr_enabled: true,
  candidate_streaming_asr_interval_ms: 1500,
  candidate_mic_compatibility_mode: true,
  silence_threshold: 0.01,
  silence_duration: 1.2,
  transcription_min_sig_chars: 2,
  assist_transcription_merge_gap_sec: 2.0,
  assist_transcription_merge_max_sec: 12.0,
  assist_high_churn_short_answer: false,
  auto_detect: true,
}

function speechFormFromConfig(config: AppConfig): SpeechForm {
  return {
    stt_provider: config.stt_provider ?? DEFAULT_SPEECH_FORM.stt_provider,
    whisper_model: config.whisper_model ?? DEFAULT_SPEECH_FORM.whisper_model,
    whisper_language: config.whisper_language ?? DEFAULT_SPEECH_FORM.whisper_language,
    whisper_preload: config.whisper_preload ?? DEFAULT_SPEECH_FORM.whisper_preload,
    doubao_stt_app_id: credentialValueFromConfig(config.doubao_stt_app_id),
    doubao_stt_access_token: credentialValueFromConfig(config.doubao_stt_access_token),
    doubao_stt_api_key: credentialValueFromConfig(config.doubao_stt_api_key),
    doubao_stt_resource_id: config.doubao_stt_resource_id ?? DEFAULT_SPEECH_FORM.doubao_stt_resource_id,
    doubao_stt_boosting_table_id: config.doubao_stt_boosting_table_id ?? DEFAULT_SPEECH_FORM.doubao_stt_boosting_table_id,
    generic_stt_api_base_url: config.generic_stt_api_base_url ?? DEFAULT_SPEECH_FORM.generic_stt_api_base_url,
    generic_stt_api_key: credentialValueFromConfig(config.generic_stt_api_key),
    generic_stt_model: config.generic_stt_model ?? DEFAULT_SPEECH_FORM.generic_stt_model,
    generic_stt_custom_headers: credentialValueFromConfig(config.generic_stt_custom_headers),
    candidate_asr_enabled: config.candidate_asr_enabled ?? DEFAULT_SPEECH_FORM.candidate_asr_enabled,
    candidate_stt_provider: config.candidate_stt_provider ?? DEFAULT_SPEECH_FORM.candidate_stt_provider,
    candidate_whisper_model: config.candidate_whisper_model ?? DEFAULT_SPEECH_FORM.candidate_whisper_model,
    candidate_whisper_language: config.candidate_whisper_language ?? DEFAULT_SPEECH_FORM.candidate_whisper_language,
    candidate_remote_stt_enabled: config.candidate_remote_stt_enabled ?? DEFAULT_SPEECH_FORM.candidate_remote_stt_enabled,
    candidate_context_enabled: config.candidate_context_enabled ?? DEFAULT_SPEECH_FORM.candidate_context_enabled,
    candidate_context_wait_ms: clampIntegerInput(config.candidate_context_wait_ms, 0, 2000, DEFAULT_SPEECH_FORM.candidate_context_wait_ms),
    candidate_context_max_chars: clampIntegerInput(config.candidate_context_max_chars, 100, 4000, DEFAULT_SPEECH_FORM.candidate_context_max_chars),
    candidate_context_min_chars: clampIntegerInput(config.candidate_context_min_chars, 1, 100, DEFAULT_SPEECH_FORM.candidate_context_min_chars),
    candidate_streaming_asr_enabled: config.candidate_streaming_asr_enabled ?? DEFAULT_SPEECH_FORM.candidate_streaming_asr_enabled,
    candidate_streaming_asr_interval_ms: clampIntegerInput(config.candidate_streaming_asr_interval_ms, 800, 5000, DEFAULT_SPEECH_FORM.candidate_streaming_asr_interval_ms),
    candidate_mic_compatibility_mode: config.candidate_mic_compatibility_mode ?? DEFAULT_SPEECH_FORM.candidate_mic_compatibility_mode,
    silence_threshold: clampNumberInput(config.silence_threshold, 0.001, 0.1, DEFAULT_SPEECH_FORM.silence_threshold),
    silence_duration: clampNumberInput(config.silence_duration, 0.5, 10, DEFAULT_SPEECH_FORM.silence_duration),
    transcription_min_sig_chars: clampIntegerInput(config.transcription_min_sig_chars, 1, 50, DEFAULT_SPEECH_FORM.transcription_min_sig_chars),
    assist_transcription_merge_gap_sec: clampNumberInput(config.assist_transcription_merge_gap_sec, 0, 15, DEFAULT_SPEECH_FORM.assist_transcription_merge_gap_sec),
    assist_transcription_merge_max_sec: clampNumberInput(config.assist_transcription_merge_max_sec, 1, 120, DEFAULT_SPEECH_FORM.assist_transcription_merge_max_sec),
    assist_high_churn_short_answer: config.assist_high_churn_short_answer ?? DEFAULT_SPEECH_FORM.assist_high_churn_short_answer,
    auto_detect: config.auto_detect ?? DEFAULT_SPEECH_FORM.auto_detect,
  }
}

function speechFormSnapshot(value: SpeechForm): string {
  return JSON.stringify(value)
}

function scrubSavedSpeechCredentials(value: SpeechForm): SpeechForm {
  const next = { ...value }
  for (const field of SPEECH_CREDENTIAL_FIELDS) next[field] = ''
  return next
}

function scrubMatchedSpeechCredentials(current: SpeechForm, submitted: SpeechForm): SpeechForm {
  let next = current
  for (const field of SPEECH_CREDENTIAL_FIELDS) {
    if (current[field] === submitted[field] && current[field] !== '') {
      if (next === current) next = { ...current }
      next[field] = ''
    }
  }
  return next
}

export default function SpeechTab() {
  type SttLocalPhase = 'saving' | 'posting' | 'waiting' | 'testing' | 'done'
  type SttLocalOp = {
    id: number
    phase: SttLocalPhase
    key: [string, string]
    attemptId: string | null
    configVersion: string
    savedForm: SpeechForm | null
    rawState: SttPrepState | null
    testStarted: boolean
    /** Attempt + snapshot revision of the last real test, so a stale "ready"
     * snapshot cannot make the panel re-POST the same test in a tight loop. */
    testedAttemptId: string | null
    /** Snapshot revision the last real test ran at (tight-loop guard). */
    testedAtRevision: number | null
    /** Attempts this operation already bound to; adoption only moves forward. */
    attemptHistory: string[]
    invalidated: boolean
    toasted: boolean
    hint: string | null
  }
  type SpeechSaveOutcome =
    | { ok: true; form: SpeechForm; configVersion: string }
    | { ok: false; error: string }

  const STT_ACTIVE_PREP_PHASES: ReadonlyArray<SttPrepState['phase']> = ['queued', 'resolving', 'downloading', 'loading']

  function speechConfigVersion(value: AppConfig | null | undefined): string {
    const raw = (value as { stt_config_version?: unknown } | null | undefined)?.stt_config_version
    return typeof raw === 'string' ? raw : ''
  }

  function preparationHasActiveWork(prep: SttPrepSnapshot | null | undefined): boolean {
    if (!prep) return false
    if (prep.active != null && STT_ACTIVE_PREP_PHASES.includes(prep.active.phase)) return true
    if (prep.pending.some((entry) => STT_ACTIVE_PREP_PHASES.includes(entry.phase))) return true
    return prep.states.some((entry) => STT_ACTIVE_PREP_PHASES.includes(entry.phase))
  }

  const config = useInterviewStore((s) => s.config)
  const options = useInterviewStore((s) => s.options)
  const sttPreparation = useInterviewStore((s) => s.sttPreparation)
  const wsConnected = useInterviewStore((s) => s.wsConnected)
  const [form, setFormState] = useState<SpeechForm>(() => (config ? speechFormFromConfig(config) : DEFAULT_SPEECH_FORM))
  const [credentialFlags, setCredentialFlags] = useState<SpeechCredentialFlags>(() => (
    config ? speechCredentialFlagsFromConfig(config) : EMPTY_CREDENTIAL_FLAGS
  ))
  const credentialFlagsRef = useRef(credentialFlags)
  const [saving, setSaving] = useState(false)
  const [saveState, setSaveState] = useState<SaveState>('idle')
  const [saveError, setSaveError] = useState<string | null>(null)
  const [sttTesting, setSttTesting] = useState(false)
  const [sttTestResult, setSttTestResult] = useState<{ ok: boolean; detail?: string; text?: string } | null>(null)
  const [localOpView, setLocalOpView] = useState<SttLocalOp | null>(null)
  const [stalled, setStalled] = useState(false)
  const [modelStates, setModelStates] = useState<WhisperModelState[] | null>(null)
  const savingRef = useRef(false)
  const sttTestingRef = useRef(false)
  const mountedRef = useRef(true)
  const opRef = useRef<SttLocalOp | null>(null)
  const opSeqRef = useRef(0)
  const formEditSeqRef = useRef(0)
  const formRef = useRef(form)
  const dirtyRef = useRef(false)
  const pollInFlightRef = useRef(false)
  const workActiveRef = useRef(false)
  const visiblePrepStateRef = useRef<SttPrepState | null>(null)
  const lastPrepSignatureRef = useRef('')
  const lastPrepChangeAtRef = useRef(Date.now())
  const { dirty, markSaved, resetBaseline } = useDirtySnapshot(form)
  useSettingsDirtyRegistration('speech', dirty)
  formRef.current = form
  dirtyRef.current = dirty
  credentialFlagsRef.current = credentialFlags

  const updateOp = useCallback((patch: Partial<SttLocalOp>): SttLocalOp | null => {
    const current = opRef.current
    if (!current) return null
    const next = { ...current, ...patch }
    opRef.current = next
    if (mountedRef.current) setLocalOpView(next)
    return next
  }, [])

  const isLiveOpId = useCallback((id: number): boolean => {
    const current = opRef.current
    return current != null && current.id === id && !current.invalidated && mountedRef.current
  }, [])

  const stopTesting = useCallback(() => {
    sttTestingRef.current = false
    if (mountedRef.current) setSttTesting(false)
  }, [])

  const invalidateLocalOperation = useCallback(() => {
    const current = opRef.current
    if (!current || current.invalidated || current.phase === 'done') return
    const next = { ...current, invalidated: true }
    opRef.current = next
    sttTestingRef.current = false
    if (mountedRef.current) {
      setSttTesting(false)
      setLocalOpView(next)
    }
  }, [])

  const setForm = useCallback((updater: SpeechForm | ((prev: SpeechForm) => SpeechForm)) => {
    formEditSeqRef.current += 1
    invalidateLocalOperation()
    setFormState(updater)
  }, [invalidateLocalOperation])

  const normalizeSpeechForm = useCallback((value: SpeechForm): SpeechForm => ({
    ...value,
    candidate_remote_stt_enabled: value.candidate_asr_enabled && value.candidate_stt_provider !== 'whisper',
    candidate_context_wait_ms: clampIntegerInput(value.candidate_context_wait_ms, 0, 2000, 200),
    candidate_context_max_chars: clampIntegerInput(value.candidate_context_max_chars, 100, 4000, 900),
    candidate_context_min_chars: clampIntegerInput(value.candidate_context_min_chars, 1, 100, 6),
    candidate_streaming_asr_interval_ms: clampIntegerInput(value.candidate_streaming_asr_interval_ms, 800, 5000, 1500),
    silence_threshold: clampNumberInput(value.silence_threshold, 0.001, 0.1, 0.01),
    silence_duration: clampNumberInput(value.silence_duration, 0.5, 10, 1.2),
    transcription_min_sig_chars: clampIntegerInput(value.transcription_min_sig_chars, 1, 50, 2),
    assist_transcription_merge_gap_sec: clampNumberInput(value.assist_transcription_merge_gap_sec, 0, 15, 2.0),
    assist_transcription_merge_max_sec: clampNumberInput(value.assist_transcription_merge_max_sec, 1, 120, 12.0),
  }), [])

  const toastOnce = useCallback((opId: number, message: string) => {
    const current = opRef.current
    if (!current || current.id !== opId || current.toasted) return
    updateOp({ toasted: true })
    useInterviewStore.getState().setToastMessage(message)
  }, [updateOp])

  const requestPreparationSnapshot = useCallback(async () => {
    if (pollInFlightRef.current) return
    pollInFlightRef.current = true
    try {
      const status = await api.getSttStatus()
      if (!mountedRef.current) return
      if (status?.preparation) {
        useInterviewStore.getState().applySttPreparation(status.preparation, status.config_version)
        workActiveRef.current = preparationHasActiveWork(status.preparation) || sttTestingRef.current
      }
    } catch {
      // Nonterminal on purpose: keep the last accepted snapshot and poll again.
    } finally {
      pollInFlightRef.current = false
    }
  }, [])

  const refreshModelStates = useCallback(async () => {
    try {
      const result = await api.sttModels()
      if (!mountedRef.current) return
      setModelStates(result?.models ?? [])
    } catch {
      // Best-effort: keep whatever we last knew rather than showing a wrong
      // "需下载" for a model the user already has.
    }
  }, [])

  // Re-read on-disk state whenever a preparation attempt reaches a terminal
  // phase. That is exactly when the files land (or a download fails), and it
  // is also how a manual deletion gets picked up on the next status poll.
  const terminalPrepSignature = (sttPreparation as SttPrepSnapshot | null)?.states
    ?.filter((state) => state.phase === 'ready' || state.phase === 'error')
    .map((state) => `${state.key.join('/')}:${state.phase}:${state.attempt_id}`)
    .join('|') ?? ''

  useEffect(() => {
    void refreshModelStates()
  }, [refreshModelStates, terminalPrepSignature])

  // The user deletes model files in Explorer and comes straight back. Re-read
  // on focus so a stale "已下载" cannot survive the round trip.
  useEffect(() => {
    window.addEventListener('focus', refreshModelStates)
    return () => window.removeEventListener('focus', refreshModelStates)
  }, [refreshModelStates])

  const runActualTest = useCallback(async (opId: number) => {
    const op = opRef.current
    if (!op || op.id !== opId || op.invalidated || !mountedRef.current) return
    if (op.phase !== 'waiting' || op.testStarted || !op.savedForm || !op.attemptId) return
    const revision = (useInterviewStore.getState().sttPreparation as SttPrepSnapshot).revision
    if (op.testedAttemptId === op.attemptId && op.testedAtRevision === revision) return
    updateOp({ testStarted: true, phase: 'testing', testedAttemptId: op.attemptId, testedAtRevision: revision })
    const savedForm = op.savedForm
    const payload: SttTestRequest = {
      provider: savedForm.stt_provider,
      config_version: op.configVersion,
      attempt_id: op.attemptId,
    }
    if (savedForm.stt_provider === 'whisper') {
      payload.model = savedForm.whisper_model
      payload.language = savedForm.whisper_language
    }
    let result: SttTestResult
    try {
      result = await api.sttTest(payload)
    } catch (e: any) {
      if (!isLiveOpId(opId)) return
      stopTesting()
      updateOp({ phase: 'done' })
      setSttTestResult({ ok: false, detail: e?.message ?? 'STT 测试失败' })
      toastOnce(opId, `STT 测试失败: ${e?.message ?? '未知错误'}`)
      return
    }
    if (!isLiveOpId(opId)) return
    const resultVersion = result.config_version ?? ''
    const storedVersion = speechConfigVersion(useInterviewStore.getState().config)
    if (
      result.stale
      || (op.configVersion !== '' && resultVersion !== '' && resultVersion !== op.configVersion)
      || (op.configVersion !== '' && storedVersion !== '' && storedVersion !== op.configVersion)
    ) {
      stopTesting()
      updateOp({ phase: 'done', invalidated: true, hint: '测试结果已过期，请重新测试' })
      return
    }
    if (result.busy) {
      stopTesting()
      updateOp({ phase: 'done', hint: result.reason === 'inference_busy' ? '模型正在处理其他推理任务' : '正在测试其他配置' })
      return
    }
    if (result.pending) {
      // Still preparing (or the attempt was replaced while this test was in
      // flight). Release the in-flight flag and follow the attempt the backend
      // actually owns; otherwise the panel stays on "测试中…" forever.
      const nextAttemptId = result.attempt_id ?? result.state?.attempt_id ?? op.attemptId
      const attemptChanged = nextAttemptId !== op.attemptId
      updateOp({
        phase: 'waiting',
        attemptId: nextAttemptId,
        testStarted: false,
        // Only a new attempt is worth testing again; the same attempt at the
        // same snapshot revision must not re-POST if the snapshot still reads
        // "ready" (that would spin).
        ...(attemptChanged
          ? {
              testedAttemptId: null,
              testedAtRevision: null,
              attemptHistory: op.attemptHistory.includes(nextAttemptId)
                ? op.attemptHistory
                : [...op.attemptHistory, nextAttemptId],
            }
          : {}),
        rawState: result.state ?? op.rawState,
        ...(result.state?.key ? { key: result.state.key } : {}),
      })
      observeBoundPreparation(opId)
      return
    }
    if (result.ok) {
      stopTesting()
      updateOp({ phase: 'done' })
      setSttTestResult({ ok: true, detail: result.detail, text: result.text })
      toastOnce(opId, 'STT 连接成功')
      return
    }
    stopTesting()
    updateOp({ phase: 'done' })
    setSttTestResult({ ok: false, detail: result.detail ?? result.reason ?? 'STT 测试失败', text: result.text })
    toastOnce(opId, `STT 测试失败: ${result.detail ?? result.reason ?? '未知错误'}`)
  }, [isLiveOpId, stopTesting, toastOnce, updateOp])

  const observeBoundPreparation = useCallback((opId: number): boolean => {
    const op = opRef.current
    if (!op || op.id !== opId || op.invalidated || !mountedRef.current) return false
    if (op.phase !== 'waiting' || !op.attemptId || op.testStarted) return false
    const snapshot = useInterviewStore.getState().sttPreparation as SttPrepSnapshot
    let state = findPreparationState(snapshot, op.key, op.attemptId)
    let boundAttemptId = op.attemptId
    if (!state) {
      // The attempt can be replaced without this tab ever seeing a pending
      // response (another tab retried, or the lane promoted a retry). Follow
      // whatever attempt the lane now owns for this key instead of waiting
      // forever for one that no longer exists. Only an attempt this operation
      // has not already bound to is adopted, so a stale snapshot cannot drag
      // the op backwards onto a superseded attempt.
      const replaced = findPreparationState(snapshot, op.key)
      if (replaced?.attempt_id && !op.attemptHistory.includes(replaced.attempt_id)) {
        state = replaced
        boundAttemptId = replaced.attempt_id
        updateOp({
          attemptId: replaced.attempt_id,
          attemptHistory: [...op.attemptHistory, replaced.attempt_id],
          testedAttemptId: null,
          testedAtRevision: null,
          rawState: replaced,
          ...(replaced.key ? { key: replaced.key } : {}),
        })
      }
    }
    if (!state) return false
    if (state.phase === 'ready') {
      updateOp({ rawState: null })
      void runActualTest(opId)
      return true
    }
    if (state.phase === 'error') {
      stopTesting()
      updateOp({
        phase: 'done',
        attemptId: state.attempt_id ?? boundAttemptId,
        rawState: state,
        ...(state.key ? { key: state.key } : {}),
      })
      toastOnce(opId, 'Whisper 模型准备失败，请重试')
      return true
    }
    return false
  }, [runActualTest, stopTesting, toastOnce, updateOp])

  const applyPreparationOutcome = useCallback((opId: number, result: SttTestResult) => {
    const op = opRef.current
    if (!op || op.id !== opId || op.invalidated || !mountedRef.current) return
    const resultVersion = result.config_version ?? ''
    const storedVersion = speechConfigVersion(useInterviewStore.getState().config)
    if (
      result.stale
      || (op.configVersion !== '' && resultVersion !== '' && resultVersion !== op.configVersion)
      || (op.configVersion !== '' && storedVersion !== '' && storedVersion !== op.configVersion)
    ) {
      stopTesting()
      updateOp({ phase: 'done', invalidated: true, hint: '测试结果已过期，请重新测试' })
      return
    }
    if (result.busy) {
      stopTesting()
      updateOp({ phase: 'done', hint: result.reason === 'inference_busy' ? '模型正在处理其他推理任务' : '正在测试其他配置' })
      return
    }
    const state = result.state ?? null
    if (result.pending === true || (state != null && STT_ACTIVE_PREP_PHASES.includes(state.phase))) {
      const nextAttemptId = result.attempt_id ?? state?.attempt_id ?? null
      updateOp({
        phase: 'waiting',
        attemptId: nextAttemptId,
        // Record every attempt this operation binds to, so a later stale
        // snapshot can never drag it back onto one it already left.
        ...(nextAttemptId && !op.attemptHistory.includes(nextAttemptId)
          ? { attemptHistory: [...op.attemptHistory, nextAttemptId] }
          : {}),
        rawState: state,
        ...(state?.key ? { key: state.key } : {}),
        ...(op.configVersion === '' && resultVersion !== '' ? { configVersion: resultVersion } : {}),
      })
      observeBoundPreparation(opId)
      return
    }
    if (state != null && state.phase === 'error') {
      stopTesting()
      updateOp({
        phase: 'done',
        attemptId: state.attempt_id ?? op.attemptId,
        rawState: state,
        ...(state.key ? { key: state.key } : {}),
      })
      toastOnce(opId, 'Whisper 模型准备失败，请重试')
      return
    }
    if (result.ok) {
      stopTesting()
      updateOp({ phase: 'done' })
      setSttTestResult({ ok: true, detail: result.detail, text: result.text })
      toastOnce(opId, 'STT 连接成功')
      return
    }
    stopTesting()
    updateOp({ phase: 'done' })
    setSttTestResult({ ok: false, detail: result.detail ?? result.reason ?? 'STT 测试失败', text: result.text })
    toastOnce(opId, `STT 测试失败: ${result.detail ?? result.reason ?? '未知错误'}`)
  }, [observeBoundPreparation, stopTesting, toastOnce, updateOp])

  const runPreparationPost = useCallback(async (opId: number, wantsRetry: boolean) => {
    const op = opRef.current
    if (!op || op.id !== opId || op.invalidated || !mountedRef.current || !op.savedForm) return
    const payload: SttTestRequest = {
      provider: op.savedForm.stt_provider,
      config_version: op.configVersion,
    }
    if (op.savedForm.stt_provider === 'whisper') {
      payload.model = op.savedForm.whisper_model
      payload.language = op.savedForm.whisper_language
    }
    if (wantsRetry) payload.retry = true
    let result: SttTestResult
    try {
      result = await api.sttTest(payload)
    } catch (e: any) {
      if (!isLiveOpId(opId)) return
      stopTesting()
      updateOp({ phase: 'done' })
      setSttTestResult({ ok: false, detail: e?.message ?? 'STT 测试失败' })
      toastOnce(opId, `STT 测试失败: ${e?.message ?? '未知错误'}`)
      return
    }
    if (!isLiveOpId(opId)) return
    applyPreparationOutcome(opId, result)
  }, [applyPreparationOutcome, isLiveOpId, stopTesting, toastOnce, updateOp])

  const performSave = useCallback(async (silent: boolean): Promise<SpeechSaveOutcome> => {
    if (savingRef.current) return { ok: false, error: '正在保存' }
    const submitted = formRef.current
    const editSeqAtStart = formEditSeqRef.current
    savingRef.current = true
    setSaving(true)
    setSaveState('saving')
    setSaveError(null)
    try {
      const normalized = normalizeSpeechForm(submitted)
      const flagsAtSave = credentialFlagsRef.current
      const payload: SpeechForm = {
        ...normalized,
        doubao_stt_app_id: credentialPayloadValue(normalized.doubao_stt_app_id, flagsAtSave.doubao_stt_app_id),
        doubao_stt_access_token: credentialPayloadValue(normalized.doubao_stt_access_token, flagsAtSave.doubao_stt_access_token),
        doubao_stt_api_key: credentialPayloadValue(normalized.doubao_stt_api_key, flagsAtSave.doubao_stt_api_key),
        generic_stt_api_key: credentialPayloadValue(normalized.generic_stt_api_key, flagsAtSave.generic_stt_api_key),
        generic_stt_custom_headers: credentialPayloadValue(normalized.generic_stt_custom_headers, flagsAtSave.generic_stt_custom_headers),
      }
      const scrubbed = scrubSavedSpeechCredentials(normalized)
      const savedResult: unknown = await updateConfigAndRefresh(payload)
      const savedVersion = speechConfigVersion(savedResult as AppConfig | null | undefined)
        || speechConfigVersion(useInterviewStore.getState().config)
      if (!mountedRef.current) {
        return { ok: true, form: scrubbed, configVersion: savedVersion }
      }
      const savedFlags: SpeechCredentialFlags = {
        doubao_stt_app_id: credentialFlagAfterSave(normalized.doubao_stt_app_id, flagsAtSave.doubao_stt_app_id),
        doubao_stt_access_token: credentialFlagAfterSave(normalized.doubao_stt_access_token, flagsAtSave.doubao_stt_access_token),
        doubao_stt_api_key: credentialFlagAfterSave(normalized.doubao_stt_api_key, flagsAtSave.doubao_stt_api_key),
        generic_stt_api_key: credentialFlagAfterSave(normalized.generic_stt_api_key, flagsAtSave.generic_stt_api_key),
        generic_stt_custom_headers: credentialFlagAfterSave(normalized.generic_stt_custom_headers, flagsAtSave.generic_stt_custom_headers),
      }
      credentialFlagsRef.current = savedFlags
      setCredentialFlags(savedFlags)
      if (formEditSeqRef.current === editSeqAtStart) {
        formRef.current = scrubbed
        setFormState(scrubbed)
      } else {
        const merged = scrubMatchedSpeechCredentials(formRef.current, normalized)
        if (merged !== formRef.current) {
          formRef.current = merged
          setFormState(merged)
        }
      }
      markSaved(scrubbed)
      setSaveState('saved')
      if (!silent) useInterviewStore.getState().setToastMessage('语音配置已保存')
      return { ok: true, form: scrubbed, configVersion: savedVersion }
    } catch (e: any) {
      const message = e?.message ?? '保存失败'
      if (mountedRef.current) {
        setSaveError(message)
        setSaveState('error')
      }
      if (!silent) useInterviewStore.getState().setToastMessage(message)
      return { ok: false, error: message }
    } finally {
      savingRef.current = false
      if (mountedRef.current) setSaving(false)
    }
  }, [markSaved, normalizeSpeechForm])

  const handleSave = useCallback(() => performSave(false), [performSave])

  const handleSttTest = useCallback(async (retryRequested?: boolean) => {
    if (sttTestingRef.current || savingRef.current) return
    const wantsRetry = retryRequested === true
    const id = opSeqRef.current + 1
    opSeqRef.current = id
    const startForm = formRef.current
    const op: SttLocalOp = {
      id,
      phase: 'saving',
      key: [startForm.whisper_model, startForm.whisper_language],
      attemptId: null,
      configVersion: '',
      savedForm: null,
      rawState: null,
      testStarted: false,
      testedAttemptId: null,
      testedAtRevision: null,
      attemptHistory: [],
      invalidated: false,
      toasted: false,
      hint: null,
    }
    opRef.current = op
    sttTestingRef.current = true
    workActiveRef.current = true
    setSttTesting(true)
    setSttTestResult(null)
    setLocalOpView(op)
    setStalled(false)
    lastPrepSignatureRef.current = ''
    lastPrepChangeAtRef.current = Date.now()
    const editSeqAtStart = formEditSeqRef.current

    const outcome = await performSave(true)
    const current = opRef.current
    if (!current || current.id !== id || current.invalidated || !mountedRef.current) return
    if (!outcome.ok) {
      stopTesting()
      updateOp({ phase: 'done' })
      setSttTestResult({ ok: false, detail: '当前语音配置保存失败，请先修复后再测试。' })
      return
    }
    if (formEditSeqRef.current !== editSeqAtStart) return
    updateOp({
      phase: 'posting',
      savedForm: outcome.form,
      key: [outcome.form.whisper_model, outcome.form.whisper_language],
      configVersion: outcome.configVersion,
    })
    await runPreparationPost(id, wantsRetry)
  }, [performSave, runPreparationPost, stopTesting, updateOp])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    if (!config) return
    setCredentialFlags(speechCredentialFlagsFromConfig(config))
    const incomingVersion = speechConfigVersion(config)
    const opVersion = opRef.current?.configVersion ?? ''
    if (opVersion !== '' && incomingVersion !== '' && incomingVersion !== opVersion) {
      invalidateLocalOperation()
    }
    if (dirtyRef.current) return
    const nextForm = speechFormFromConfig(config)
    if (speechFormSnapshot(formRef.current) === speechFormSnapshot(nextForm)) return
    setFormState(nextForm)
    resetBaseline(nextForm)
    setSttTestResult(null)
  }, [config, dirty, resetBaseline, invalidateLocalOperation])

  useEffect(() => {
    let ignore = false
    let timer: ReturnType<typeof setTimeout> | null = null
    function scheduleNext() {
      if (ignore) return
      timer = setTimeout(run, workActiveRef.current ? 2000 : 5000)
    }
    async function run() {
      if (ignore) return
      await requestPreparationSnapshot()
      if (ignore) return
      scheduleNext()
    }
    void requestPreparationSnapshot().then(() => {
      if (!ignore) scheduleNext()
    })
    return () => {
      ignore = true
      if (timer !== null) clearTimeout(timer)
    }
  }, [wsConnected, requestPreparationSnapshot])

  useEffect(() => {
    const op = opRef.current
    if (!op) return
    observeBoundPreparation(op.id)
  }, [sttPreparation, observeBoundPreparation])

  useEffect(() => {
    const timer = setInterval(() => {
      const state = visiblePrepStateRef.current
      if (!state) {
        lastPrepSignatureRef.current = ''
        lastPrepChangeAtRef.current = Date.now()
        setStalled((prev) => (prev ? false : prev))
        return
      }
      const signature = [
        state.attempt_id,
        state.phase,
        state.downloaded_bytes,
        state.total_bytes,
        state.progress,
        state.updated_at,
      ].join('|')
      if (signature !== lastPrepSignatureRef.current) {
        lastPrepSignatureRef.current = signature
        lastPrepChangeAtRef.current = Date.now()
      }
      const next = STT_ACTIVE_PREP_PHASES.includes(state.phase)
        && Date.now() - lastPrepChangeAtRef.current >= 20000
      setStalled((prev) => (prev === next ? prev : next))
    }, 2000)
    return () => clearInterval(timer)
  }, [])

  const hasActiveWork = sttTesting || preparationHasActiveWork(sttPreparation)
  workActiveRef.current = hasActiveWork

  const savedWhisperKey: [string, string] = [
    config?.whisper_model ?? DEFAULT_SPEECH_FORM.whisper_model,
    config?.whisper_language ?? DEFAULT_SPEECH_FORM.whisper_language,
  ]
  const activeOp = localOpView && !localOpView.invalidated ? localOpView : null
  const displayKey: [string, string] = activeOp ? activeOp.key : savedWhisperKey
  const displayAttemptId = activeOp ? activeOp.attemptId : null
  const acceptedPrepState = findPreparationState(sttPreparation as SttPrepSnapshot, displayKey, displayAttemptId)
  const rawOpState = activeOp?.rawState ?? null
  const fallbackPrepState = rawOpState
    && rawOpState.key[0] === displayKey[0]
    && rawOpState.key[1] === displayKey[1]
    && (displayAttemptId == null || rawOpState.attempt_id === displayAttemptId)
    ? rawOpState
    : null
  const visiblePrepState: SttPrepState | null = acceptedPrepState ?? fallbackPrepState
  const prepDisplay = describeSttPreparation(visiblePrepState)
  visiblePrepStateRef.current = visiblePrepState
  const statusHint = localOpView?.hint ?? null
  const fallbackStatusLabel = localOpView && !localOpView.invalidated
    ? localOpView.phase === 'testing'
      ? '正在测试语音连接…'
      : localOpView.phase === 'saving' || localOpView.phase === 'posting' || localOpView.phase === 'waiting'
        ? '正在等待 Whisper 模型准备…'
        : null
    : null
  const prepStatusLabel = statusHint ?? prepDisplay?.label ?? fallbackStatusLabel ?? '暂无模型准备任务'
  const prepStatusDetail = statusHint ? null : (prepDisplay?.detail ?? null)
  const showPrepRetry = !statusHint && prepDisplay?.kind === 'error'
  const showStallHint = stalled && visiblePrepState != null && STT_ACTIVE_PREP_PHASES.includes(visiblePrepState.phase)
  const stallHintText = visiblePrepState?.phase === 'loading'
    ? '仍在加载模型，请稍候'
    : visiblePrepState?.phase === 'queued'
      ? '正在等待其他模型准备完成'
      : '下载较慢，请检查网络连接后继续等待'

  const providers = options?.stt_providers ?? ['whisper', 'doubao', 'generic']
  const providerSupported = providers.includes(form.stt_provider)

  const providerMeta: Record<string, { label: string; desc: string; icon: React.ReactNode; brandClass: string }> = {
    whisper: { label: 'Whisper', desc: '本地运行，免费无限', icon: <Volume2 className="w-5 h-5" />, brandClass: 'sky' },
    doubao: { label: '豆包', desc: '火山引擎云端 API', icon: <Zap className="w-5 h-5" />, brandClass: 'orange' },
    generic: { label: '通用 ASR', desc: 'OpenAI-compatible multipart', icon: <Sparkles className="w-5 h-5" />, brandClass: 'blue' },
  }

  const brandBorder: Record<string, string> = {
    whisper: 'border-sky-400/40',
    doubao: 'border-orange-400/40',
    generic: 'border-blue-400/40',
  }

  const credentialConfigured = (provider: string): boolean => {
    if (provider === 'whisper') return true
    const hasCredential = (field: SpeechCredentialField): boolean => (
      credentialFieldConfigured(form[field], credentialFlags[field])
    )
    if (provider === 'doubao') {
      return hasCredential('doubao_stt_api_key') || (
        hasCredential('doubao_stt_app_id') && hasCredential('doubao_stt_access_token')
      )
    }
    if (provider === 'generic') {
      return !!(
        form.generic_stt_api_base_url
        && form.generic_stt_model
        && hasCredential('generic_stt_api_key')
      )
    }
    return false
  }

  const renderCredentialClear = (field: SpeechCredentialField, label: string) => {
    const pending = form[field] === CLEAR_EXISTING_CREDENTIAL
    if (!pending && !credentialFlags[field]) return null
    return (
      <button
        type="button"
        aria-label={pending ? `撤销清除 ${label}` : `清除已保存的 ${label}`}
        onClick={() => setForm((prev) => ({
          ...prev,
          [field]: prev[field] === CLEAR_EXISTING_CREDENTIAL ? '' : CLEAR_EXISTING_CREDENTIAL,
        }))}
        className="shrink-0 rounded-md border border-border px-2 py-1 text-[11px] text-text-secondary transition-colors hover:border-border-light hover:text-text-primary"
      >
        {pending ? '撤销清除' : '清除已保存'}
      </button>
    )
  }

  const mainSttLabel = providerMeta[form.stt_provider]?.label ?? form.stt_provider
  const candidateSttLabel = form.candidate_stt_provider === 'whisper'
    ? 'Whisper 本地'
    : form.candidate_stt_provider === 'doubao'
      ? '豆包云端'
      : '通用云端'
  const candidateRemoteSelected = form.candidate_asr_enabled && form.candidate_stt_provider !== 'whisper'
  const candidateRemoteCredentialReady = !candidateRemoteSelected || credentialConfigured(form.candidate_stt_provider)
  const candidateRemoteProviderLabel = providerMeta[form.candidate_stt_provider]?.label ?? form.candidate_stt_provider
  const candidateContextActive = form.candidate_asr_enabled && form.candidate_context_enabled
  const candidateUsageLabel = !form.candidate_asr_enabled
    ? '不读取麦克风，不写入复盘，追问按旧逻辑'
    : candidateContextActive
      ? `${candidateSttLabel}，记录复盘，并给追问补真实口述`
      : `${candidateSttLabel}，仅记录复盘，追问按旧逻辑`
  const searchQuery = useSettingsSearch()
  const inSearch = searchQuery.trim().length > 0
  const effectiveSaveState: SaveState = saveState === 'saving' || saveState === 'error'
    ? saveState
    : dirty
      ? 'dirty'
      : saveState === 'saved'
        ? 'saved'
      : 'idle'

  return (
    <div className="p-5 space-y-5 pb-8" data-in-search={inSearch ? '1' : undefined}>
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-bg-hover/60 bg-bg-primary/35 px-4 py-3">
        <div>
          <p className="text-sm font-semibold text-text-primary">语音链路</p>
          <p className="mt-0.5 text-[11px] leading-relaxed text-text-muted">
            STT、麦克风和断句参数需要保存后才会影响运行链路。
          </p>
        </div>
        <SaveStateBadge mode="explicit" state={effectiveSaveState} error={saveError} />
      </div>

      <Section title="实时辅助语音链路" icon={<Mic className="w-3.5 h-3.5" />} keywords="实时辅助 双路 asr 面试官 候选人 麦克风 追问">
        <GradientCard className="p-4 border-accent-blue/25">
          <div className="grid gap-3 md:grid-cols-2">
            <div className="rounded-lg border border-bg-hover bg-bg-tertiary/30 px-3 py-3">
              <div className="flex items-center justify-between gap-3">
                <h3 className="text-sm font-semibold text-text-primary">1. 面试官 / 会议音频 ASR</h3>
                <StatusBadge status="ok" label="主链路" />
              </div>
              <p className="mt-2 text-xs leading-relaxed text-text-secondary">
                识别控制条里的“会议音频”。识别到面试官问题后，会继续走自动判题、追问判断和生成答案链路。
              </p>
              <p className="mt-2 text-[11px] text-text-muted">当前：{mainSttLabel}，这是下面“主链路 ASR”的配置。</p>
            </div>
            <div className="rounded-lg border border-bg-hover bg-bg-tertiary/30 px-3 py-3">
              <div className="flex items-center justify-between gap-3">
                <h3 className="text-sm font-semibold text-text-primary">2. 我的麦克风 ASR</h3>
                <StatusBadge status={form.candidate_asr_enabled ? 'ok' : 'idle'} label={form.candidate_asr_enabled ? '回答记录' : '已关闭'} />
              </div>
              <p className="mt-2 text-xs leading-relaxed text-text-secondary">
                只识别你实际说出口的回答，用于复盘记录；可选写入追问上下文，不会触发自动答题，也不会混入面试官问题流。
              </p>
              <p className="mt-2 text-[11px] text-text-muted">
                当前：{candidateUsageLabel}。
              </p>
            </div>
          </div>
        </GradientCard>
      </Section>

      <Section title="主链路 ASR（面试官 / 会议音频）" icon={<Mic className="w-3.5 h-3.5" />} keywords="stt asr whisper funasr paraformer 识别引擎 model device 转写 sense-voice 面试官 会议音频">
        <div className="grid grid-cols-3 gap-2">
          {providers.map((p) => {
            const meta = providerMeta[p] || { label: p, desc: '', icon: <Mic className="w-5 h-5" />, brandClass: 'blue' }
            const sel = form.stt_provider === p
            const cred = credentialConfigured(p)
            return (
              <button
                key={p}
                type="button"
                onClick={() => {
                  setForm({ ...form, stt_provider: p })
                  setSttTestResult(null)
                }}
                className={`relative flex flex-col items-center gap-1.5 p-3 rounded-xl border text-center transition-all duration-200 ${
                  sel
                    ? `${brandBorder[p] ?? 'border-accent-blue'} bg-accent-blue/10 ring-1 ring-accent-blue/30 shadow-md`
                    : 'border-bg-hover bg-bg-tertiary/30 hover:border-bg-hover hover:bg-bg-tertiary/50'
                }`}
              >
                <span className={sel ? 'text-accent-blue' : 'text-text-muted'}>{meta.icon}</span>
                <span className="text-xs font-semibold text-text-primary">{meta.label}</span>
                <span className="text-[9px] text-text-muted leading-snug">{meta.desc}</span>
                {/* credential status dot */}
                <span className={`absolute top-2 right-2 flex items-center gap-1`}>
                  {cred
                    ? <CheckCircle2 className="w-3 h-3 text-emerald-400" />
                    : p !== 'whisper' ? <XCircle className="w-3 h-3 text-red-400/60" /> : null}
                </span>
              </button>
            )
          })}
        </div>
      </Section>

      {!providerSupported && (
        <div className="rounded-xl border border-amber-400/30 bg-amber-500/10 px-4 py-3 text-xs text-amber-200">
          当前配置中的 STT provider 为 `{form.stt_provider}`，该 provider 已不再受支持。
          请切换到“通用 ASR”或“Whisper”后保存，再重新测试连接。
        </div>
      )}

      <SttGuideCard provider={form.stt_provider} />

      {/* Engine-specific config with brand color border */}
      <GradientCard className={`p-4 space-y-3 transition-all duration-200 ${brandBorder[form.stt_provider] ?? ''}`}>
        <div className="flex items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-text-primary">面试官 ASR 引擎配置</h3>
            <p className="text-[11px] text-text-muted mt-0.5">
              这一路识别面试官声音，识别出的题目会触发自动生成答案。
            </p>
          </div>
          <StatusBadge
            status={credentialConfigured(form.stt_provider) ? 'ok' : 'error'}
            label={credentialConfigured(form.stt_provider) ? '配置完整' : '待补全'}
          />
        </div>

        {form.stt_provider === 'whisper' && (
          <>
            <Field label="Whisper 模型" hint="模型越大越准确但越慢。已内置的模型无需联网，其余模型首次使用会先下载">
              <select data-testid="main-whisper-model" value={form.whisper_model} onChange={(e) => setForm({ ...form, whisper_model: e.target.value })} className="input-field">
                {(options?.whisper_models ?? ['tiny', 'base', 'small', 'medium', 'large-v3']).map((m) => (
                  <option key={m} value={m}>{whisperModelOptionLabel(m, modelStates, options?.bundled_whisper_models)}</option>
                ))}
              </select>
              {whisperModelPathHint(form.whisper_model, modelStates) && (
                <p data-testid="whisper-model-path" className="text-[10px] text-text-muted break-all leading-relaxed">
                  {whisperModelPathHint(form.whisper_model, modelStates)}
                </p>
              )}
            </Field>
            <Field label="识别语言" hint="auto = 自动检测（推荐），适合中英混合面试">
              <select value={form.whisper_language} onChange={(e) => setForm({ ...form, whisper_language: e.target.value })} className="input-field">
                <option value="auto">自动检测 (auto)</option>
                <option value="zh">中文 (zh)</option>
                <option value="en">English (en)</option>
                <option value="ja">日本語 (ja)</option>
              </select>
            </Field>
          </>
        )}

        {form.stt_provider === 'doubao' && (
          <>
            <Field label="API Key（新版控制台）" hint="优先使用；火山引擎新版控制台 API Key 管理中获取">
              <div className="flex items-center gap-2">
                <input type="text" value={credentialInputValue(form.doubao_stt_api_key)} onChange={(e) => setForm({ ...form, doubao_stt_api_key: e.target.value })} placeholder="填入 API Key（UUID 格式）" className="input-field flex-1 min-w-0" />
                {renderCredentialClear('doubao_stt_api_key', 'API Key（新版控制台）')}
              </div>
            </Field>
            <Field label="App ID（旧版控制台）" hint="使用旧版控制台时填写，新版无需填">
              <div className="flex items-center gap-2">
                <input type="text" value={credentialInputValue(form.doubao_stt_app_id)} onChange={(e) => setForm({ ...form, doubao_stt_app_id: e.target.value })} placeholder="如：123456789" className="input-field flex-1 min-w-0" />
                {renderCredentialClear('doubao_stt_app_id', 'App ID（旧版控制台）')}
              </div>
            </Field>
            <Field label="Access Token（旧版控制台）" hint="使用旧版控制台时填写，新版无需填">
              <div className="flex items-center gap-2">
                <input type="text" value={credentialInputValue(form.doubao_stt_access_token)} onChange={(e) => setForm({ ...form, doubao_stt_access_token: e.target.value })} placeholder="填入 Access Token" className="input-field flex-1 min-w-0" />
                {renderCredentialClear('doubao_stt_access_token', 'Access Token（旧版控制台）')}
              </div>
            </Field>
            <Field label="Resource ID" hint="默认为流式语音识别 1.0 小时版">
              <input type="text" value={form.doubao_stt_resource_id} onChange={(e) => setForm({ ...form, doubao_stt_resource_id: e.target.value })} className="input-field" />
            </Field>
            <Field label="热词表 ID（可选）" hint="在自学习平台上传热词文件后获得">
              <input type="text" value={form.doubao_stt_boosting_table_id} onChange={(e) => setForm({ ...form, doubao_stt_boosting_table_id: e.target.value })} placeholder="留空则不使用" className="input-field" />
            </Field>
          </>
        )}

        {form.stt_provider === 'generic' && (
          <>
            <Field label="Base URL" hint="OpenAI-compatible 地址，例如 https://api.example.com/v1">
              <input type="text" value={form.generic_stt_api_base_url} onChange={(e) => setForm({ ...form, generic_stt_api_base_url: e.target.value })} placeholder="https://.../v1" className="input-field" />
            </Field>
            <Field label="API Key" hint="Bearer token">
              <div className="flex items-center gap-2">
                <input type="text" value={credentialInputValue(form.generic_stt_api_key)} onChange={(e) => setForm({ ...form, generic_stt_api_key: e.target.value })} placeholder="填入 API Key" className="input-field flex-1 min-w-0" />
                {renderCredentialClear('generic_stt_api_key', 'API Key')}
              </div>
            </Field>
            <Field label="Model" hint="例如 whisper-1 / qwen-audio-asr / 供应商模型名">
              <input type="text" value={form.generic_stt_model} onChange={(e) => setForm({ ...form, generic_stt_model: e.target.value })} placeholder="模型名" className="input-field" />
            </Field>
            <Field label="自定义 Header（可选）" hint='JSON {"Key":"Value"} 或每行 Key: Value，追加到请求头'>
              <div className="flex items-start gap-2">
                <textarea value={credentialInputValue(form.generic_stt_custom_headers)} onChange={(e) => setForm({ ...form, generic_stt_custom_headers: e.target.value })} placeholder='{"X-Custom-Header": "value"}&#10;或&#10;X-Custom-Header: value' rows={3} className="input-field min-h-[66px] flex-1 min-w-0 resize-y font-mono text-xs" />
                {renderCredentialClear('generic_stt_custom_headers', '自定义 Header')}
              </div>
            </Field>
          </>
        )}

        {form.stt_provider !== 'whisper' && (
          <Field label="Whisper 降级预加载" hint="默认关闭；开启后启动时后台加载 Whisper（约 300MB 内存），远程 ASR 故障时更快降级">
            <label className="inline-flex items-center gap-2 cursor-pointer select-none">
              <input type="checkbox" checked={form.whisper_preload} onChange={(e) => setForm({ ...form, whisper_preload: e.target.checked })} className="rounded border-border text-accent-blue focus:ring-accent-blue/30" />
              <span className="text-xs text-text-secondary">{form.whisper_preload ? '已启用' : '已关闭'}</span>
            </label>
          </Field>
        )}

        <div className='flex flex-col gap-2 pt-1'>
          <div
            role='status'
            aria-label='Whisper 模型准备状态'
            data-testid='stt-preparation-status'
            className='flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-border/50 bg-bg-secondary/30 px-3 py-2'
          >
            <span className='text-xs font-medium text-text-primary'>{prepStatusLabel}</span>
            {prepStatusDetail && (
              <span className='min-w-0 break-all text-[10px] leading-relaxed text-text-muted'>{prepStatusDetail}</span>
            )}
            {showStallHint && (
              <span className='text-[10px] leading-relaxed text-amber-500'>{stallHintText}</span>
            )}
            {showPrepRetry && (
              <button
                type='button'
                onClick={() => { void handleSttTest(true) }}
                disabled={sttTesting || saving}
                className='ml-auto flex items-center gap-1.5 rounded-lg border border-accent-blue/30 bg-accent-blue/15 px-3 py-1.5 text-[11px] font-medium text-accent-blue transition-colors hover:bg-accent-blue/25 disabled:opacity-60'
              >
                重试准备并测试
              </button>
            )}
          </div>
          <div className='flex items-center gap-3'>
            <button
              type='button'
              onClick={() => { void handleSttTest(false) }}
              disabled={sttTesting || saving}
              className='flex items-center gap-1.5 rounded-lg border border-accent-blue/30 bg-accent-blue/15 px-4 py-2 text-xs font-medium text-accent-blue transition-colors hover:bg-accent-blue/25 disabled:opacity-60'
            >
              {sttTesting ? <Loader2 className='w-3.5 h-3.5 animate-spin' /> : <Zap className='w-3.5 h-3.5' />}
              {sttTesting ? '测试中…' : '保存并测试'}
            </button>
            <span className='text-[10px] leading-relaxed text-text-muted'>会先保存当前语音配置，再测试主链路 ASR。</span>
            {sttTestResult && (
              <div className='flex min-w-0 flex-col gap-1'>
                <StatusBadge
                  status={sttTestResult.ok ? 'ok' : 'error'}
                  label={sttTestResult.ok ? '连接成功' : (sttTestResult.detail?.slice(0, 40) || '连接失败')}
                />
                {sttTestResult.ok && (
                  <div className='max-w-[360px] truncate text-[10px] text-text-muted'>
                    返回文本：{sttTestResult.text?.trim() || '空'}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </GradientCard>

      <Section
        title="可选辅助 ASR（我的回答）"
        icon={<Mic className="w-3.5 h-3.5" />}
        keywords="candidate mic microphone asr 候选人 麦克风 真实回答 追问上下文 成本"
      >
        <GradientCard className="p-4 space-y-4">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div className="min-w-0">
              <h3 className="text-sm font-semibold text-text-primary">我的回答记录（麦克风）</h3>
              <p className="text-[11px] leading-relaxed text-text-muted mt-0.5">
                记录你真实说出口的回答，用于面试复盘；也可以给下一轮追问做上下文，不会触发自动答题。
              </p>
            </div>
            <div className="inline-flex shrink-0 items-center gap-2 self-start rounded-lg border border-bg-hover bg-bg-tertiary/45 px-2.5 py-2">
              <span className={`text-xs font-medium ${form.candidate_asr_enabled ? 'text-emerald-400' : 'text-text-muted'}`}>
                {form.candidate_asr_enabled ? '已开启' : '已关闭'}
              </span>
              <button
                type="button"
                role="switch"
                aria-label="我的回答记录（麦克风）"
                aria-checked={form.candidate_asr_enabled}
                onClick={() => {
                  const enabled = !form.candidate_asr_enabled
                  setForm({
                    ...form,
                    candidate_asr_enabled: enabled,
                  })
                }}
                className={`relative h-6 w-11 rounded-full transition-colors focus:outline-none focus:ring-2 focus:ring-accent-blue/30 ${
                  form.candidate_asr_enabled ? 'bg-emerald-500/80' : 'bg-bg-hover'
                }`}
              >
                <span
                  className={`absolute left-0.5 top-0.5 h-5 w-5 rounded-full bg-white shadow-sm transition-transform ${
                    form.candidate_asr_enabled ? 'translate-x-5' : 'translate-x-0'
                  }`}
                />
              </button>
            </div>
          </div>
          {!form.candidate_asr_enabled && (
            <div className="rounded-lg border border-bg-hover bg-bg-tertiary/40 px-3 py-2 text-xs text-text-muted">
              当前已关闭我的麦克风 ASR：启动面试时不会传入“我的麦克风”设备，追问上下文会退回旧的模型答案链路。
            </div>
          )}
          {form.candidate_asr_enabled && (
            <div className="rounded-lg border border-emerald-400/20 bg-emerald-500/10 px-3 py-2 text-xs leading-relaxed text-text-secondary">
              开启后控制条会多选一路“我的麦克风”，用于把你的真实回答写入复盘；开启“下一题使用真实回答上下文”后，追问也会优先参考这一路口述。这一路只用共享方式读取；如果会议软件独占麦克风，会自动关闭我的口述记录，不影响面试录音。
            </div>
          )}

          <Field label="麦克风兼容模式" hint="推荐开启。只使用共享读取；冲突时尝试更保守采样和默认输入设备，失败则关闭候选人口述，不抢会议软件麦克风。">
            <label className="inline-flex items-center gap-2 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={form.candidate_mic_compatibility_mode}
                onChange={(e) => setForm({ ...form, candidate_mic_compatibility_mode: e.target.checked })}
                className="rounded border-border text-accent-blue focus:ring-accent-blue/30"
                disabled={!form.candidate_asr_enabled}
              />
              <span className="text-xs text-text-secondary">
                {form.candidate_mic_compatibility_mode ? '共享兼容优先' : '仅按所选麦克风尝试'}
              </span>
            </label>
          </Field>

          <div className="grid gap-3 md:grid-cols-2">
            <Field label="我的语音识别引擎" hint="默认 Whisper 本地识别，不产生远程 ASR 成本">
              <select
                value={form.candidate_stt_provider}
                onChange={(e) => {
                const nextProvider = e.target.value
                setForm({
                  ...form,
                  candidate_stt_provider: nextProvider,
                  candidate_remote_stt_enabled: nextProvider !== 'whisper',
                })
              }}
                className="input-field"
                disabled={!form.candidate_asr_enabled}
              >
                {providers.map((provider) => (
                  <option key={provider} value={provider}>
                    {provider === 'whisper'
                      ? 'Whisper（本地，免费）'
                      : provider === 'doubao'
                        ? '豆包（云端，会增加成本）'
                        : '通用 ASR（云端，会增加成本）'}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="下一题使用真实回答上下文" hint="开启后下一轮问题会带上你的真实口述；追问时强优先，非追问时只作背景">
              <label className="inline-flex items-center gap-2 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={form.candidate_context_enabled}
                  onChange={(e) => setForm({ ...form, candidate_context_enabled: e.target.checked })}
                  className="rounded border-border text-accent-blue focus:ring-accent-blue/30"
                  disabled={!form.candidate_asr_enabled}
                />
                <span className="text-xs text-text-secondary">{
                  !form.candidate_asr_enabled
                    ? (form.candidate_context_enabled ? '开启麦克风后生效' : '按旧逻辑')
                    : (candidateContextActive ? '下一题携带真实口述' : '仅写入复盘记录')
                }</span>
              </label>
            </Field>
          </div>
          {form.candidate_asr_enabled && form.candidate_stt_provider !== 'whisper' && (
            <div className={`rounded-lg border px-3 py-2 text-xs leading-relaxed ${
              candidateRemoteCredentialReady
                ? 'border-amber-400/25 bg-amber-500/10 text-text-secondary'
                : 'border-red-400/30 bg-red-500/10 text-red-200'
            }`}>
              {candidateRemoteCredentialReady
                ? `已选择 ${candidateRemoteProviderLabel} 麦克风 ASR：我的麦克风转写会复用上方云端 ASR 凭据并产生额外成本。切回 Whisper 即恢复本地免费识别。`
                : `已选择 ${candidateRemoteProviderLabel} 麦克风 ASR，但上方 ${candidateRemoteProviderLabel} 凭据还没补全；启动面试后我的回答记录可能无法转写。请切到对应主链路 ASR 填写凭据并保存，或改回 Whisper。`}
            </div>
          )}

          <details className="group rounded-lg border border-bg-hover bg-bg-tertiary/25 px-3 py-2">
            <summary className="cursor-pointer select-none text-xs font-medium text-text-secondary group-open:text-text-primary">
              高级设置：Whisper 模型与追问上下文
            </summary>
            <div className="mt-3 space-y-3">
              <div className="rounded-lg border border-bg-hover bg-bg-secondary/40 px-3 py-2 text-xs leading-relaxed text-text-secondary">
                上下文流程：先由“会议音频”识别面试官问题；生成下一轮答案时会携带上一轮“我的麦克风”真实转写作为背景。若系统判断这是追问，真实口述会强优先；若不是追问，真实口述只作背景，和当前问题无关时会被忽略。
              </div>

              <Field label="边听边写" hint="开启后会一边听你的麦克风一边预转写；面试官提下一题时，直接使用已经写入的内容。停顿后再用完整结果覆盖。云端 ASR 不做预转写，避免反复计费。">
                <label className="inline-flex items-center gap-2 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={form.candidate_streaming_asr_enabled}
                    onChange={(e) => setForm({ ...form, candidate_streaming_asr_enabled: e.target.checked })}
                    className="rounded border-border text-accent-blue focus:ring-accent-blue/30"
                    disabled={!form.candidate_asr_enabled || form.candidate_stt_provider !== 'whisper'}
                  />
                  <span className="text-xs text-text-secondary">
                    {form.candidate_stt_provider === 'whisper'
                      ? form.candidate_streaming_asr_enabled ? '已开启' : '已关闭'
                      : '云端 ASR 不做预转写'}
                  </span>
                </label>
              </Field>

              <div className="grid gap-3 md:grid-cols-2">
                <Field label="我的 Whisper 模型" hint="留空则沿用主链路 Whisper 模型">
                  <select
                    value={form.candidate_whisper_model}
                    onChange={(e) => setForm({ ...form, candidate_whisper_model: e.target.value })}
                    className="input-field"
                    disabled={!form.candidate_asr_enabled}
                  >
                    <option value="">沿用主配置 ({form.whisper_model})</option>
                    {(options?.whisper_models ?? ['tiny', 'base', 'small', 'medium', 'large-v3']).map((m) => (
                      <option key={m} value={m}>{whisperModelOptionLabel(m, modelStates, options?.bundled_whisper_models)}</option>
                    ))}
                  </select>
                </Field>
                <Field label="我的识别语言" hint="留空则沿用主链路语言">
                  <select
                    value={form.candidate_whisper_language}
                    onChange={(e) => setForm({ ...form, candidate_whisper_language: e.target.value })}
                    className="input-field"
                    disabled={!form.candidate_asr_enabled}
                  >
                    <option value="">沿用主配置 ({form.whisper_language})</option>
                    <option value="auto">自动检测 (auto)</option>
                    <option value="zh">中文 (zh)</option>
                    <option value="en">English (en)</option>
                    <option value="ja">日本語 (ja)</option>
                  </select>
                </Field>
              </div>

              <div className="grid gap-3 md:grid-cols-4">
                <Field label="边写刷新间隔 (ms)" hint="每隔多久尝试把你正在说的话写进上下文。拿不到本地 Whisper 空闲资源时会跳过本次，优先保证面试官 ASR。">
                  <input
                    type="number"
                    min={800}
                    max={5000}
                    step={100}
                    value={form.candidate_streaming_asr_interval_ms}
                    onChange={(e) => setForm({ ...form, candidate_streaming_asr_interval_ms: clampIntegerInput(e.target.value, 800, 5000, 1500) })}
                    className="input-field"
                    disabled={!form.candidate_asr_enabled || !form.candidate_streaming_asr_enabled || form.candidate_stt_provider !== 'whisper'}
                  />
                </Field>
                <Field label="兜底等最后一句 (ms)" hint="边听边写已经会提前写入上下文；这个只是在你刚说完、最后一句还没写进去时，下一题生成前最多再等一下。0=不等。">
                  <input
                    type="number"
                    min={0}
                    max={2000}
                    step={50}
                    value={form.candidate_context_wait_ms}
                    onChange={(e) => setForm({ ...form, candidate_context_wait_ms: clampIntegerInput(e.target.value, 0, 2000, 200) })}
                    className="input-field"
                    disabled={!form.candidate_asr_enabled || !form.candidate_context_enabled}
                  />
                </Field>
                <Field label="上下文字数" hint="注入下一轮 prompt 的真实回答上限">
                  <input
                    type="number"
                    min={100}
                    max={4000}
                    step={100}
                    value={form.candidate_context_max_chars}
                    onChange={(e) => setForm({ ...form, candidate_context_max_chars: clampIntegerInput(e.target.value, 100, 4000, 900) })}
                    className="input-field"
                    disabled={!form.candidate_asr_enabled || !form.candidate_context_enabled}
                  />
                </Field>
                <Field label="最少有效字" hint="太短的候选人转写不作为上下文">
                  <input
                    type="number"
                    min={1}
                    max={100}
                    step={1}
                    value={form.candidate_context_min_chars}
                    onChange={(e) => setForm({ ...form, candidate_context_min_chars: clampIntegerInput(e.target.value, 1, 100, 6) })}
                    className="input-field"
                    disabled={!form.candidate_asr_enabled || !form.candidate_context_enabled}
                  />
                </Field>
              </div>
            </div>
          </details>
        </GradientCard>
      </Section>

      <Section title="语音活动检测 (VAD)" icon={<Settings2 className="w-3.5 h-3.5" />} keywords="vad silence 静音 断句 阈值 silero 语音活动">
        <div className="bg-bg-tertiary/30 rounded-lg p-3 text-xs text-text-muted space-y-1.5 mb-2">
          <div className="flex items-start gap-1.5">
            <HelpCircle className="w-3.5 h-3.5 flex-shrink-0 mt-0.5 text-accent-blue" />
            <span>根据音量与静音时长判断一句是否说完。</span>
          </div>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <Field label="静音阈值" hint="环境吵可调高">
            <input type="number" step="0.005" min="0.001" max="0.1" value={form.silence_threshold}
              onChange={(e) => setForm({ ...form, silence_threshold: clampNumberInput(e.target.value, 0.001, 0.1, 0.01) })} className="input-field" />
          </Field>
          <Field label="静音时长 (秒)" hint="说完判定">
            <input type="number" step="0.1" min="0.5" max="10" value={form.silence_duration}
              onChange={(e) => setForm({ ...form, silence_duration: clampNumberInput(e.target.value, 0.5, 10, 1.2) })} className="input-field" />
          </Field>
        </div>
        <Field label="转写最少有效字" hint="去标点只计汉字/英文/数字；低于则不触发（如过滤「嗯」）">
          <input type="number" min={1} max={50} step={1} value={form.transcription_min_sig_chars}
            onChange={(e) => setForm({ ...form, transcription_min_sig_chars: clampIntegerInput(e.target.value, 1, 50, 2) })} className="input-field" />
        </Field>
      </Section>

      <Section title="转写合并与自动答题" keywords="合并 merge auto answer 自动答题 gap interval seconds 间隔">
        <div className="grid grid-cols-2 gap-3">
          <Field label="合并间隔 (秒)" hint="上一段结束后静默超过该时间送出；0=每段立即发">
            <input type="number" step="0.1" min={0} max={15} value={form.assist_transcription_merge_gap_sec}
              onChange={(e) => setForm({ ...form, assist_transcription_merge_gap_sec: clampNumberInput(e.target.value, 0, 15, 2.0) })}
              className="input-field" />
          </Field>
          <Field label="最长等待 (秒)" hint="从首段起超过该时间强制送出">
            <input type="number" step="0.1" min={1} max={120} value={form.assist_transcription_merge_max_sec}
              onChange={(e) => setForm({ ...form, assist_transcription_merge_max_sec: clampNumberInput(e.target.value, 1, 120, 12.0) })}
              className="input-field" />
          </Field>
        </div>
        <label className="flex items-center gap-2 cursor-pointer mt-2">
          <input type="checkbox" checked={form.auto_detect}
            onChange={(e) => setForm({ ...form, auto_detect: e.target.checked })}
            className="w-4 h-4 rounded bg-bg-tertiary border-bg-hover text-accent-blue focus:ring-accent-blue focus:ring-offset-0" />
          <span className="text-xs text-text-secondary">自动检测问题并生成答案</span>
        </label>
        <Field label="回答长度" hint="和常用页的回答长度设置一致，保存语音配置后生效">
          <div className="grid grid-cols-2 gap-2">
            {([
              { value: false, label: '详细回答', hint: '解释更完整' },
              { value: true, label: '简短回答', hint: '更快跟住问题' },
            ]).map((item) => {
              const selected = form.assist_high_churn_short_answer === item.value
              return (
                <button
                  key={item.label}
                  type="button"
                  onClick={() => setForm({ ...form, assist_high_churn_short_answer: item.value })}
                  className={`rounded-xl border px-3 py-2.5 text-left transition-all ${
                    selected
                      ? 'border-accent-blue bg-accent-blue/10 ring-1 ring-accent-blue/30'
                      : 'border-bg-hover bg-bg-tertiary/25 hover:border-bg-hover'
                  }`}
                >
                  <span className={`text-xs font-semibold ${selected ? 'text-accent-blue' : 'text-text-primary'}`}>
                    {item.label}
                  </span>
                  <span className="block text-[10px] text-text-muted mt-1">{item.hint}</span>
                </button>
              )
            })}
          </div>
        </Field>
      </Section>

      <button
        onClick={handleSave}
        disabled={saving || sttTesting}
        className="w-full flex items-center justify-center gap-2 py-2.5 bg-accent-blue hover:bg-accent-blue/90 text-white text-sm font-medium rounded-xl transition-colors disabled:opacity-50"
      >
        <Save className="w-4 h-4" />
        {saving ? '保存中…' : '保存语音配置'}
      </button>
      <div className="flex justify-center">
        <SaveStateBadge mode="explicit" state={effectiveSaveState} error={saveError} />
      </div>
    </div>
  )
}
