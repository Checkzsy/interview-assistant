import { buildApiUrl } from './backendUrl'
import { getAuthToken } from './auth'

const BACKEND_UNREACHABLE_MESSAGE = '无法连接后端服务，请确认应用服务已启动后重试'

export interface SttTestRequest {
  provider?: string
  model?: string
  language?: string
  config_version?: string
  attempt_id?: string
  retry?: boolean
}

export interface SttPrepState {
  key: [string, string]
  attempt_id: string
  phase: 'queued' | 'resolving' | 'downloading' | 'loading' | 'ready' | 'error' | 'uninitialized'
  downloaded_bytes: number | null
  total_bytes: number | null
  progress: number | null
  started_at: number | null
  updated_at: number
  error: string | null
  roles: string[]
}

export interface SttPrepSnapshot {
  runtime_id: string | null
  revision: number
  active: SttPrepState | null
  pending: SttPrepState[]
  states: SttPrepState[]
}

export interface SttStatusPayload {
  loaded: boolean
  loading: boolean
  model: string
  provider: string
  config_version: string
  preparation: SttPrepSnapshot
  detail?: string
}

/** Where a Whisper model lives right now, as reported by the backend. */
export interface SttModelState {
  model: string
  /** bundled = shipped in the installer, downloaded = ready in cache, missing = not present */
  status: 'bundled' | 'downloaded' | 'missing'
  path: string
  /** Bundled files sit inside the install directory; deleting them breaks the app. */
  deletable: boolean
}

export interface SttTestResult {
  ok: boolean
  detail?: string
  text?: string
  config_version?: string
  pending?: boolean
  busy?: boolean
  stale?: boolean
  reason?: string
  attempt_id?: string
  state?: SttPrepState
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function formatDetailValue(value: unknown): string | null {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) {
    const parts = value
      .map((item) => {
        if (!isRecord(item)) return formatDetailValue(item)
        const msg = formatDetailValue(item.msg ?? item.message ?? item.detail)
        const loc = Array.isArray(item.loc) ? item.loc.map(String).join('.') : null
        if (loc && msg) return `${loc}: ${msg}`
        return msg ?? formatDetailValue(item)
      })
      .filter(Boolean)
    return parts.length ? parts.join('; ') : null
  }
  if (isRecord(value)) {
    const direct = formatDetailValue(value.detail ?? value.message ?? value.error)
    if (direct) return direct
    try {
      return JSON.stringify(value)
    } catch {
      return null
    }
  }
  return null
}

async function parseResponseBody(res: Response): Promise<unknown> {
  const text = await res.text().catch(() => '')
  if (!text) return null
  const contentType = res.headers.get('content-type') ?? ''
  if (contentType.includes('json')) {
    try {
      return JSON.parse(text)
    } catch {
      return text
    }
  }
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

async function buildResponseErrorMessage(res: Response, fallback?: string): Promise<string> {
  const body = await parseResponseBody(res)
  const detail = isRecord(body) ? body.detail ?? body.message ?? body.error : body
  const detailText = formatDetailValue(detail) ?? fallback ?? res.statusText ?? '请求失败'
  return `请求失败 (${res.status}): ${detailText}`
}

export interface RequestOptions extends RequestInit {
  timeoutMs?: number
}

async function withRequestTimeout<T>(
  options: RequestOptions | undefined,
  operation: (init: RequestInit) => Promise<T>,
): Promise<T> {
  const { signal, timeoutMs = 0, ...init } = options ?? {}
  if (signal?.aborted) throw new DOMException('请求已取消', 'AbortError')
  const controller = new AbortController()
  let rejectAbort!: (reason: DOMException) => void
  const aborted = new Promise<never>((_resolve, reject) => { rejectAbort = reject })
  const abort = (message: string) => {
    const error = new DOMException(message, 'AbortError')
    controller.abort(error)
    rejectAbort(error)
  }
  const onAbort = () => abort('请求已取消')
  signal?.addEventListener('abort', onAbort, { once: true })
  const timer = timeoutMs > 0 ? setTimeout(() => abort('请求超时，请重试'), timeoutMs) : undefined
  try {
    return await Promise.race([operation({ ...init, signal: controller.signal }), aborted])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

async function fetchResponse(input: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(input, init)
  } catch (error) {
    if (isRecord(error) && error.name === 'AbortError') throw error
    throw new Error(BACKEND_UNREACHABLE_MESSAGE)
  }
}

export async function fetchBackend(input: string, init?: RequestOptions): Promise<Response> {
  return withRequestTimeout(init, (options) => fetchResponse(input, options))
}

export function getErrorMessage(error: unknown, fallback = '操作失败'): string {
  if (error instanceof Error && error.message) return error.message
  if (typeof error === 'string' && error.trim()) return error
  if (isRecord(error)) return formatDetailValue(error) ?? fallback
  return fallback
}

function buildHeaders(extra?: HeadersInit): HeadersInit {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  const token = getAuthToken()
  if (token) headers.Authorization = `Bearer ${token}`
  return { ...headers, ...(extra as Record<string, string> | undefined) }
}

export async function request<T = any>(url: string, opts?: RequestOptions): Promise<T> {
  return withRequestTimeout(opts, async (options) => {
    const res = await fetchResponse(buildApiUrl(url), {
      ...options,
      headers: buildHeaders(options.headers),
    })
    if (!res.ok) {
      throw new Error(await buildResponseErrorMessage(res))
    }
    if (res.status === 204) return undefined as T
    const body = await parseResponseBody(res)
    return body as T
  })
}

export interface ResumeHistoryItem {
  id: number
  original_filename: string
  file_size: number
  created_at: number
  last_used_at: number
  parsed_ok: boolean
  preview: string
  parse_error: string | null
  is_active: boolean
}

/** GET /resume/history/:id 返回在列表项基础上增加 summary */
export type ResumeHistoryDetail = ResumeHistoryItem & {
  summary: string
  /** false 表示仅展示入库时的节选，点「选用」成功后会写入全文摘要 */
  summary_is_full?: boolean
}

// --- Knowledge Base ---
export type KBOrigin = 'text' | 'ocr' | 'vision' | 'mixed'

export interface KBHit {
  path: string
  section_path: string
  page?: number | null
  origin: KBOrigin
  score: number
  excerpt: string
}

export interface KBDoc {
  id: number
  path: string
  mtime: number
  size: number
  loader: string
  title: string | null
  status: 'ok' | 'failed' | 'pending'
  error: string | null
  chunk_count: number
}

export interface KBStatus {
  enabled: boolean
  trigger_modes: string[]
  top_k: number
  deadline_ms: number
  asr_deadline_ms: number
  total_docs: number
  total_chunks: number
  last_mtime: number
  deps: { docx: boolean; pdf: boolean; ocr: boolean; vision: boolean }
  semantic_enabled: boolean
  semantic_top_k: number
}

export interface KBRecentHit {
  ts: number
  query: string
  mode: string
  hit_count: number
  latency_ms: number
  timed_out?: boolean
  error?: string | null
  top_section_paths: string[]
}

export interface ResumeUploadResult {
  ok: boolean
  history_id: number
  parsed: boolean
  length?: number | null
  preview?: string | null
  parse_error?: string | null
}

export interface MockInterviewSession {
  id: number
  status: string
  company: string
  role: string
  language: string
  jd_snapshot?: string
  resume_snapshot?: string
  planned_question_count: number
  parent_session_id?: number | null
  focus_areas?: string[]
  question_count?: number
  answered_question_count?: number
  reviewed_question_count?: number
  average_score?: number | null
  report_markdown?: string | null
  report_strengths?: string[]
  report_weaknesses?: string[]
  report_focus_areas?: string[]
  report_generated_at?: number | null
  questions?: MockInterviewQuestion[]
  parent_summary?: {
    id: number
    average_score?: number | null
    focus_areas: string[]
  } | null
}

export interface MockInterviewFeedback {
  overall_score: number | null
  dimensions: { name: string; score: number; comment: string }[]
  strengths: string[]
  improvements: string[]
  evidence: string[]
  reference_answer: string | null
}

export interface MockInterviewQuestion {
  id: number
  session_id: number
  seq: number
  question_text: string
  question_type: string
  status: string
  skill_tags: string[]
  answer_text?: string | null
  overall_score?: number | null
  feedback?: MockInterviewFeedback | null
}

export interface MockInterviewCreateSessionInput {
  company: string
  role: string
  language: string
  jd_snapshot: string
  resume_snapshot: string
  planned_question_count: number
}

export interface PredictionQuestion {
  ord: number
  question: string
  points: string[]
  category: string
  difficulty: 'easy' | 'medium' | 'hard'
}

export interface PredictionReportSummary {
  id: string
  created_at: number
  model: string
  title: string
  summary: string
  question_count: number
}

export interface PredictionReportDetail {
  id: string
  created_at: number
  jd_text: string
  resume_summary: string
  model: string
  title: string
  summary: string
  questions: PredictionQuestion[]
}

export type PromptMode = 'asr_realtime' | 'manual_text' | 'server_screen_code' | 'written_exam'

export type AnswerStylePreset =
  | 'default'
  | 'concise_conversational'
  | 'structured_star'
  | 'technical_deep_dive'

export type StyleSuppressionReason =
  | 'written_exam_override'
  | 'written_exam'
  | 'server_screen_code'
  | 'unsupported_mode'
  | 'source_auto_screen'
  | 'source_manual_image'
  | 'high_churn'
  | 'default_preset'

export interface PromptPreviewResponse {
  preview_kind: 'template_for_next_answers'
  mode: PromptMode
  requested_mode: PromptMode
  effective_mode: PromptMode
  global_written_exam_override: boolean
  style_preset: AnswerStylePreset
  effective_style_preset: AnswerStylePreset
  style_applied: boolean
  suppression_reasons: StyleSuppressionReason[]
  prompt: string
  resume_redacted: boolean
  kb_redacted: boolean
}

export const api = {
  predictionGenerate: (jd_text: string) =>
    request<PredictionReportDetail>('/api/prediction/reports', {
      method: 'POST', body: JSON.stringify({ jd_text }),
    }),
  predictionList: (limit = 20) =>
    request<{ items: PredictionReportSummary[] }>(`/api/prediction/reports?limit=${limit}`),
  predictionGet: (id: string) =>
    request<PredictionReportDetail>(`/api/prediction/reports/${encodeURIComponent(id)}`),
  predictionDelete: (id: string) =>
    request<void>(`/api/prediction/reports/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  getConfig: () => request('/api/config'),
  updateConfig: (data: Record<string, any>) =>
    request('/api/config', { method: 'POST', body: JSON.stringify(data) }),
  getPromptPreview: (mode: PromptMode) =>
    request<PromptPreviewResponse>(`/api/assist/prompt-preview?mode=${encodeURIComponent(mode)}`),
  modelsLayout: (data: {
    order?: number[]
    enabled?: boolean[]
    max_parallel_answers?: number
    active_model?: number
  }) => request('/api/config/models-layout', { method: 'POST', body: JSON.stringify(data) }),
  getModelsFull: () => request<{ models: import('@/stores/configStore').ModelFullInfo[] }>('/api/config/models-full'),
  getOptions: () => request('/api/options'),
  getDevices: () => request('/api/devices'),
  uploadResume: async (file: File): Promise<ResumeUploadResult> => {
    const fd = new FormData()
    fd.append('file', file)
    const token = getAuthToken()
    const headers: Record<string, string> = {}
    if (token) headers.Authorization = `Bearer ${token}`
    const res = await fetchBackend(buildApiUrl('/api/resume'), {
      method: 'POST',
      body: fd,
      headers,
    })
    if (!res.ok) {
      throw new Error(await buildResponseErrorMessage(res, '上传失败'))
    }
    return res.json()
  },
  deleteResume: () => request('/api/resume', { method: 'DELETE' }),
  resumeHistory: () => request<{ items: ResumeHistoryItem[]; max: number }>('/api/resume/history'),
  resumeHistoryApply: (id: number) =>
    request<{ ok: boolean; history_id: number; length: number; preview: string }>(
      `/api/resume/history/${id}/apply`,
      { method: 'POST' },
    ),
  resumeHistoryDelete: (id: number) =>
    request<{ ok: boolean }>(`/api/resume/history/${id}`, { method: 'DELETE' }),
  resumeHistoryDetail: (id: number) => request<ResumeHistoryDetail>(`/api/resume/history/${id}`),
  resumeHistoryUpdate: (id: number, summary: string) =>
    request<{ ok: boolean; length: number }>(`/api/resume/history/${id}`, {
      method: 'PUT',
      body: JSON.stringify({ summary }),
    }),
  start: (device_id?: number | null, candidate_mic_device_id?: number | null) =>
    request('/api/start', {
      method: 'POST',
      body: JSON.stringify({
        ...(device_id != null ? { device_id } : {}),
        ...(candidate_mic_device_id != null ? { candidate_mic_device_id } : {}),
      }),
    }),
  stop: () => request('/api/stop', { method: 'POST' }),
  pause: () => request('/api/pause', { method: 'POST' }),
  resume: (device_id?: number, candidate_mic_device_id?: number | null) => request('/api/unpause', {
    method: 'POST',
    body: JSON.stringify({
      ...(device_id != null ? { device_id } : {}),
      ...(candidate_mic_device_id != null ? { candidate_mic_device_id } : {}),
    }),
  }),
  clear: () => request('/api/clear', { method: 'POST' }),
  ask: (text: string, image?: string) =>
    request('/api/ask', { method: 'POST', body: JSON.stringify({ text, image }) }),
  refineAnswer: (qaId: string, action: 'shorter' | 'conversational' | 'structured' | 'regenerate') =>
    request('/api/assist/refine', { method: 'POST', body: JSON.stringify({ qa_id: qaId, action }) }),
  cancelAsk: () => request('/api/ask/cancel', { method: 'POST' }),
  preflightScenarios: () => request<{ scenarios: { id: string; label: string; question: string; recommended: boolean }[] }>('/api/preflight/scenarios'),
  preflightRun: (scenario_id: string, device_id?: number | null) =>
    request('/api/preflight/run', { method: 'POST', body: JSON.stringify({ scenario_id, device_id: device_id ?? undefined }) }),
  preflightStatus: (options?: RequestOptions) => request('/api/preflight/status', options),
  preflightCancel: () => request<{ ok: boolean }>('/api/assist/preflight/cancel', { method: 'POST' }),
  examPreflightRun: () =>
    request<{ ok: boolean; preflight_id: string }>('/api/exam-preflight/run', { method: 'POST', body: '{}' }),
  examPreflightStatus: (options?: RequestOptions) => request('/api/exam-preflight/status', options),
  examPreflightCancel: () => request<{ ok: boolean }>('/api/assist/exam-preflight/cancel', { method: 'POST' }),
  audioOutputTest: () =>
    request<{ ok: boolean; elapsed_sec: number }>('/api/audio-test/output', { method: 'POST', body: '{}' }),
  audioInputTest: (device_id: number, duration_sec = 1.2) =>
    request<{
      ok: boolean
      device_id: number
      elapsed_sec: number
      samples?: number
      rms: number
      peak: number
      has_signal: boolean
      detail: string
    }>('/api/audio-test/input', { method: 'POST', body: JSON.stringify({ device_id, duration_sec }) }),
  audioInputMonitorStart: (device_id: number) =>
    request<{
      running: boolean
      device_id: number
      rms: number
      peak: number
      level_pct: number
      has_signal: boolean
      error?: string | null
    }>('/api/audio-test/input/start', { method: 'POST', body: JSON.stringify({ device_id }) }),
  audioInputMonitorStatus: () =>
    request<{
      running: boolean
      device_id: number | null
      rms: number
      peak: number
      level_pct: number
      has_signal: boolean
      error?: string | null
    }>('/api/audio-test/input/status'),
  audioInputMonitorStop: () =>
    request<{ running: boolean }>('/api/audio-test/input/stop', { method: 'POST', body: '{}' }),
  /** 服务端截取本机主屏左半幅 + VL 写码（手机端用，不经过手机截图 API） */
  askFromServerScreen: () =>
    request('/api/ask-from-server-screen', { method: 'POST', body: '{}' }),
  captureServerScreen: () =>
    request<{ ok: boolean; image: string }>('/api/capture-server-screen', { method: 'POST', body: '{}' }),
  askFromServerScreens: (images: string[]) =>
    request('/api/ask-from-server-screens', { method: 'POST', body: JSON.stringify({ images }) }),
  /** 桌面端开关：两次三击后框选区域自动截图提问（仅 Windows 生效） */
  setGestureRectEnabled: (enabled: boolean) =>
    request<{ ok: boolean; enabled: boolean }>('/api/gesture', {
      method: 'POST',
      body: JSON.stringify({ enabled }),
    }),
  /** 开关：屏幕文本感知（本地 OCR + 视觉兜底，稳定题目自动作答） */
  getScreenPerceptionStatus: () => request<{
    ok: boolean
    enabled: boolean
    running: boolean
    pending_restart: boolean
    error: string
  }>('/api/screen-perception'),
  setScreenPerceptionEnabled: (enabled: boolean) =>
    request<{ ok: boolean; enabled: boolean }>('/api/screen-perception', {
      method: 'POST',
      body: JSON.stringify({ enabled }),
    }),
  getSttStatus: () => request<SttStatusPayload>('/api/stt/status'),
  checkModelsHealth: () => request('/api/models/health', { method: 'POST' }),
  /** 当前各模型健康状态（检测中/可用/不可用） */
  getModelsHealth: () => request<{
    health: Record<string, string>
    detail?: Record<string, string>
    latency?: Record<string, number>
    fingerprint?: Record<string, string>
  }>('/api/models/health'),
  listRemoteModels: (payload: { api_base_url: string; api_key: string; model_index?: number }) =>
    request<{ models: { id: string; owned_by?: string | null }[] }>('/api/models/list', { method: 'POST', body: JSON.stringify(payload) }),
  checkSingleModelHealth: (index: number) => request('/api/models/health/' + index, { method: 'POST' }),
  probeModelCapabilities: (index: number) =>
    request<{
      ok: boolean
      detail?: string
      latency_ms?: number
      supports_vision: boolean
      supports_think: boolean
      think_style: string
      think_params: Record<string, unknown>
      think_disabled_params: Record<string, unknown>
      vision_detail?: string
      think_detail?: string
      think_disabled_detail?: string
    }>('/api/models/probe/' + index, { method: 'POST' }),
  sttTest: (body?: SttTestRequest) =>
    request<SttTestResult>('/api/stt/test', {
      method: 'POST',
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
  /** On-disk state of each Whisper model (bundled / downloaded / missing). */
  sttModels: () => request<{ models: SttModelState[] }>('/api/stt/models'),

  // Knowledge
  knowledgeSummary: () => request('/api/knowledge/summary'),
  knowledgeHistory: (page: number = 1, pageSize: number = 20) =>
    request(`/api/knowledge/history?page=${page}&page_size=${pageSize}`),
  knowledgeReset: () => request('/api/knowledge/reset', { method: 'DELETE' }),

  // Review (面试复盘)
  reviewSessions: (page: number = 1, pageSize: number = 20) =>
    request(`/api/review/sessions?page=${page}&page_size=${pageSize}`),
  reviewSessionDetail: (sessionId: number) =>
    request(`/api/review/sessions/${sessionId}`),
  reviewUpdateSession: (sessionId: number, data: { title?: string; company?: string; role?: string; application_id?: number | null }) =>
    request(`/api/review/sessions/${sessionId}`, { method: 'PATCH', body: JSON.stringify(data) }),
  reviewDeleteSession: (sessionId: number) =>
    request<{ ok: boolean; session_id: number }>(`/api/review/sessions/${sessionId}`, { method: 'DELETE' }),
  reviewTriggerAnalysis: (sessionId: number) =>
    request<{ status: string; message: string }>(`/api/review/sessions/${sessionId}/generate`, { method: 'POST', body: '{}' }),
  reviewCreateManual: (data: { transcript: string; title?: string; company?: string; role?: string; analyze?: boolean }) =>
    request<{ session_id: number; turn_count: number; status: string }>('/api/review/sessions/manual', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  reviewAsrCorrectionTest: (data?: { question?: string; answer?: string }) =>
    request<{
      ok: boolean
      model_name: string
      model: string
      original: string
      corrected: string
      changed: boolean
      detail?: string
    }>('/api/review/asr-correction-test', {
      method: 'POST',
      body: JSON.stringify(data ?? {}),
    }),
  reviewCurrent: () =>
    request('/api/review/current'),
  reviewProfile: () =>
    request('/api/review/profile'),

  // Mock interview
  mockInterviewSessions: () =>
    request<{ items: MockInterviewSession[]; total: number; page: number; page_size: number }>('/api/mock-interview/sessions'),
  mockInterviewSession: (sessionId: number) =>
    request<MockInterviewSession>(`/api/mock-interview/sessions/${sessionId}`),
  mockInterviewCreateSession: (data: MockInterviewCreateSessionInput) =>
    request<MockInterviewSession>('/api/mock-interview/sessions', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  mockInterviewGenerateQuestion: (sessionId: number) =>
    request<MockInterviewQuestion>(`/api/mock-interview/sessions/${sessionId}/questions`, {
      method: 'POST',
      body: '{}',
    }),
  mockInterviewSubmitAnswer: (questionId: number, answerText: string) =>
    request<MockInterviewQuestion>(`/api/mock-interview/questions/${questionId}/answer`, {
      method: 'POST',
      body: JSON.stringify({ answer_text: answerText }),
    }),
  mockInterviewSubmitAudioAnswer: async (questionId: number, file: File, durationMs = 0) => {
    const fd = new FormData()
    fd.append('file', file)
    fd.append('duration_ms', String(durationMs))
    const token = getAuthToken()
    const headers: Record<string, string> = {}
    if (token) headers.Authorization = `Bearer ${token}`
    const res = await fetchBackend(buildApiUrl(`/api/mock-interview/questions/${questionId}/answer/audio`), {
      method: 'POST',
      body: fd,
      headers,
    })
    if (!res.ok) {
      throw new Error(await buildResponseErrorMessage(res, '语音回答上传失败'))
    }
    return res.json() as Promise<MockInterviewQuestion>
  },
  mockInterviewGenerateFeedback: (questionId: number) =>
    request<MockInterviewQuestion>(`/api/mock-interview/questions/${questionId}/feedback`, {
      method: 'POST',
      body: '{}',
    }),
  mockInterviewFinishSession: (sessionId: number) =>
    request<{ ok: boolean; status: string }>(`/api/mock-interview/sessions/${sessionId}/finish`, {
      method: 'POST',
      body: '{}',
    }),
  mockInterviewGenerateReport: (sessionId: number) =>
    request<MockInterviewSession>(`/api/mock-interview/sessions/${sessionId}/report`, {
      method: 'POST',
      body: '{}',
    }),
  mockInterviewCreatePracticeSession: (sessionId: number) =>
    request<MockInterviewSession>(`/api/mock-interview/sessions/${sessionId}/practice`, {
      method: 'POST',
      body: '{}',
    }),
  mockInterviewExportReportUrl: (sessionId: number) =>
    buildApiUrl(`/api/mock-interview/sessions/${sessionId}/report/export`),
  mockInterviewDeleteSession: (sessionId: number) =>
    request<{ ok: boolean }>(`/api/mock-interview/sessions/${sessionId}`, { method: 'DELETE' }),

  // Resume optimizer
  resumeOptimize: (jd: string) =>
    request('/api/resume/optimize', { method: 'POST', body: JSON.stringify({ jd }) }),

  // Token
  tokenStats: () => request('/api/token/stats'),

  // Job tracker (desktop / local SQLite)
  jobTrackerStages: () => request<{ stages: string[] }>('/api/job-tracker/stages'),
  jobTrackerApplications: (params?: { stage?: string; q?: string; sort_by?: string; sort_dir?: string }) => {
    const sp = new URLSearchParams()
    if (params?.stage) sp.set('stage', params.stage)
    if (params?.q) sp.set('q', params.q)
    if (params?.sort_by) sp.set('sort_by', params.sort_by)
    if (params?.sort_dir) sp.set('sort_dir', params.sort_dir)
    const qs = sp.toString()
    return request<{ items: Record<string, unknown>[] }>(`/api/job-tracker/applications${qs ? `?${qs}` : ''}`)
  },
  jobTrackerCreateApplication: (body: Record<string, unknown>) =>
    request('/api/job-tracker/applications', { method: 'POST', body: JSON.stringify(body) }),
  jobTrackerPatchApplication: (id: number, body: Record<string, unknown>) =>
    request(`/api/job-tracker/applications/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  jobTrackerDeleteApplication: (id: number) =>
    request(`/api/job-tracker/applications/${id}`, { method: 'DELETE' }),
  jobTrackerApplicationReviews: (id: number) =>
    request<{ items: Record<string, unknown>[] }>(`/api/job-tracker/applications/${id}/reviews`),
  jobTrackerBatchStage: (ids: number[], stage: string) =>
    request('/api/job-tracker/applications/batch-stage', {
      method: 'PATCH',
      body: JSON.stringify({ ids, stage }),
    }),
  jobTrackerReorderStage: (stage: string, orderedIds: number[]) =>
    request<{ updated: number }>('/api/job-tracker/applications/reorder-stage', {
      method: 'PATCH',
      body: JSON.stringify({ stage, ordered_ids: orderedIds }),
    }),
  jobTrackerListOffers: () => request<{ items: Record<string, unknown>[] }>('/api/job-tracker/offers'),
  jobTrackerUpsertOffer: (body: Record<string, unknown>) =>
    request('/api/job-tracker/offers', { method: 'POST', body: JSON.stringify(body) }),
  jobTrackerPatchOffer: (id: number, body: Record<string, unknown>) =>
    request(`/api/job-tracker/offers/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  jobTrackerDeleteOffer: (id: number) =>
    request(`/api/job-tracker/offers/${id}`, { method: 'DELETE' }),
  jobTrackerCompare: (offer_ids: number[]) =>
    request<{ items: Record<string, unknown>[] }>('/api/job-tracker/compare', {
      method: 'POST',
      body: JSON.stringify({ offer_ids }),
    }),

  // Knowledge Base
  kbStatus: () => request<KBStatus>('/api/kb/status'),
  kbDocs: (limit?: number) =>
    request<{ items: KBDoc[] }>(`/api/kb/docs${limit ? `?limit=${limit}` : ''}`),
  kbSearch: (query: string, k = 4, min_score = 0) =>
    request<{ hits: KBHit[] }>('/api/kb/search', {
      method: 'POST',
      body: JSON.stringify({ query, k, min_score }),
    }),
  kbHitsRecent: (limit = 50) =>
    request<{ items: KBRecentHit[] }>(`/api/kb/hits/recent?limit=${limit}`),
  kbReindex: (force = false) =>
    request<Record<string, unknown>>('/api/kb/reindex', {
      method: 'POST',
      body: JSON.stringify({ force }),
    }),
  kbDelete: (path: string) =>
    request<{ ok: boolean }>(`/api/kb/docs?path=${encodeURIComponent(path)}`, { method: 'DELETE' }),
  kbUpload: async (file: File, subdir = ''): Promise<{ path: string; size: number }> => {
    const fd = new FormData()
    fd.append('file', file)
    if (subdir) fd.append('subdir', subdir)
    const token = getAuthToken()
    const headers: Record<string, string> = {}
    if (token) headers.Authorization = `Bearer ${token}`
    const res = await fetchBackend(buildApiUrl('/api/kb/upload'), { method: 'POST', body: fd, headers })
    if (!res.ok) {
      throw new Error(await buildResponseErrorMessage(res, '上传失败'))
    }
    return res.json()
  },
}
