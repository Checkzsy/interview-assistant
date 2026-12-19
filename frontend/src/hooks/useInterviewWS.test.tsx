import { act, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useInterviewWS } from './useInterviewWS'
import { useInterviewStore } from '@/stores/configStore'
import { useUiPrefsStore } from '@/stores/uiPrefsStore'

const buildWsUrlMock = vi.hoisted(() => vi.fn((path: string) => `ws://example.test${path}`))

vi.mock('@/lib/backendUrl', () => ({
  buildWsUrl: buildWsUrlMock,
}))

class FakeWebSocket {
  static instances: FakeWebSocket[] = []
  static OPEN = 1
  static CONNECTING = 0

  readyState = FakeWebSocket.CONNECTING
  onopen: (() => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
  sent: string[] = []
  closed = false

  constructor(public url: string) {
    FakeWebSocket.instances.push(this)
  }

  emitOpen() {
    this.readyState = FakeWebSocket.OPEN
    this.onopen?.()
  }

  emitMessage(data: unknown) {
    this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent)
  }

  emitClose() {
    this.readyState = FakeWebSocket.CONNECTING
    this.onclose?.()
  }

  send(payload: string) {
    this.sent.push(payload)
  }

  close() {
    this.closed = true
    this.onclose?.()
  }
}

function Harness({ active = true }: { active?: boolean }) {
  useInterviewWS(active)
  return null
}

describe('useInterviewWS', () => {
  beforeEach(() => {
    FakeWebSocket.instances = []
    buildWsUrlMock.mockClear()
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', FakeWebSocket as unknown as typeof WebSocket)
    useInterviewStore.setState({
      qaPairs: [],
      streamingIds: [],
      currentStreamingId: null,
      transcriptions: [],
      translations: {},
      translationErrors: [],
      isPaused: false,
      wsConnected: false,
      isRecording: false,
      sttLoaded: false,
      sttLoading: true,
      sttActiveProvider: '',
      sttFallbackLoaded: false,
      candidateSttLoaded: false,
      candidateSttLoading: false,
      candidateSttProvider: '',
      sttPreparation: { runtime_id: null, revision: 0, active: null, pending: [], states: [] },
      sttLastAcceptedPreparation: null,
      sttRetiredRuntimes: [],
      sttConfigVersion: '',
      modelHealth: {},
      modelHealthDetail: {},
      modelHealthLatency: {},
      tokenUsage: { prompt: 0, completion: 0, total: 0, byModel: {} },
      resumeOptLoading: false,
      resumeOptStreaming: '',
      resumeOptResult: '',
      resumeOptJobId: null,
      toastMessage: null,
      toasts: [],
      lastWSError: null,
    } as any)
    useUiPrefsStore.setState({ appMode: 'assist' } as any)
  })

  afterEach(() => {
    vi.runOnlyPendingTimers()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('maps init and answer messages into store state', () => {
    render(<Harness />)
    const ws = FakeWebSocket.instances[0]

    act(() => {
      ws.emitOpen()
      ws.emitMessage({
        type: 'init',
        is_recording: true,
        is_paused: false,
        stt_loaded: true,
        transcriptions: ['hello'],
        qa_pairs: [{ id: 'q1', question: 'Q', answer: 'A', timestamp: 1 }],
      })
      ws.emitMessage({ type: 'answer_start', id: 'q2', question: 'Next', model_name: 'demo' })
      ws.emitMessage({ type: 'answer_chunk', id: 'q2', chunk: 'part' })
    })

    act(() => {
      vi.advanceTimersByTime(80)
    })

    const state = useInterviewStore.getState()
    expect(state.wsConnected).toBe(true)
    expect(state.isRecording).toBe(true)
    expect(state.transcriptions).toEqual(['hello'])
    expect(state.qaPairs[0].question).toBe('Q')
    expect(state.qaPairs[1].answer).toContain('part')
  })

  it('hydrates streaming answers from init and completes them with later frames', () => {
    render(<Harness />)
    const ws = FakeWebSocket.instances[0]

    act(() => {
      ws.emitOpen()
      ws.emitMessage({
        type: 'init',
        transcriptions: [],
        qa_pairs: [{ id: 'q-done', question: '已完成题', answer: '已完成答案', timestamp: 1 }],
        streaming_answers: [
          {
            id: 'q-live',
            question: '流式题',
            answer: '已有片段',
            think: '已有思考',
            source: 'candidate_mic',
            model_name: 'demo-model',
          },
        ],
        transcription_partial: '当前说到一半',
      })
    })

    let state = useInterviewStore.getState()
    const streamingQa = state.qaPairs.find((qa) => qa.id === 'q-live')
    expect(state.transcriptionPartial).toBe('当前说到一半')
    expect(streamingQa).toMatchObject({
      id: 'q-live',
      question: '流式题',
      answer: '已有片段',
      thinkContent: '已有思考',
      questionSource: 'candidate_mic',
      modelLabel: 'demo-model',
      status: 'streaming',
    })
    expect(state.streamingIds).toEqual(['q-live'])
    expect(state.currentStreamingId).toBe('q-live')

    act(() => {
      ws.emitMessage({ type: 'answer_chunk', id: 'q-live', chunk: '+新增' })
    })
    act(() => {
      vi.advanceTimersByTime(80)
    })

    state = useInterviewStore.getState()
    expect(state.qaPairs.find((qa) => qa.id === 'q-live')?.answer).toBe('已有片段+新增')

    act(() => {
      ws.emitMessage({
        type: 'answer_done',
        id: 'q-live',
        question: '流式题',
        answer: '已有片段+新增+完成',
        think: '已有思考+完成',
        model_name: 'demo-model',
      })
    })

    state = useInterviewStore.getState()
    expect(state.qaPairs.find((qa) => qa.id === 'q-live')).toMatchObject({
      status: 'done',
      answer: '已有片段+新增+完成',
      thinkContent: '已有思考+完成',
    })
    expect(state.streamingIds).toEqual([])
    expect(state.currentStreamingId).toBeNull()
  })

  it('deduplicates streaming answers by id and selects the last as currentStreamingId', () => {
    render(<Harness />)
    const ws = FakeWebSocket.instances[0]

    act(() => {
      ws.emitOpen()
      ws.emitMessage({
        type: 'init',
        transcriptions: [],
        qa_pairs: [{ id: 'q-1', question: '旧快照', answer: '旧内容', timestamp: 1 }],
        streaming_answers: [
          { id: 'q-1', question: '第一条流式', answer: 'A1', think: '', source: 'voice', model_name: 'm1' },
          { id: 'q-1', question: '重复条目', answer: 'DUP', think: '', source: 'voice', model_name: 'm1' },
          { id: 'q-2', question: '第二条流式', answer: '', think: '思考中', source: 'manual', model_name: 'm2' },
        ],
      })
    })

    const state = useInterviewStore.getState()
    expect(state.qaPairs.map((qa) => qa.id)).toEqual(['q-1', 'q-2'])
    expect(state.qaPairs[0]).toMatchObject({ status: 'streaming', answer: 'A1', isThinking: false })
    expect(state.qaPairs[1]).toMatchObject({ status: 'streaming', thinkContent: '思考中', isThinking: true })
    expect(state.streamingIds).toEqual(['q-1', 'q-2'])
    expect(state.currentStreamingId).toBe('q-2')
  })

  it('clears stale partial transcription when init reports none', () => {
    useInterviewStore.setState({ transcriptionPartial: '断线前的残留文字' } as any)
    render(<Harness />)
    const ws = FakeWebSocket.instances[0]

    act(() => {
      ws.emitOpen()
      ws.emitMessage({
        type: 'init',
        is_recording: false,
        is_paused: false,
        stt_loaded: true,
        transcriptions: [],
        qa_pairs: [],
        streaming_answers: [],
        transcription_partial: '',
      })
    })

    expect(useInterviewStore.getState().transcriptionPartial).toBe('')
  })

  it('labels generation and persistence answer failures accurately', () => {
    render(<Harness />)
    const ws = FakeWebSocket.instances[0]

    act(() => {
      ws.emitOpen()
      ws.emitMessage({ type: 'answer_start', id: 'q-generation', question: '生成失败题' })
      ws.emitMessage({
        type: 'answer_error',
        id: 'q-generation',
        stage: 'generation',
        message: '大模型响应超时',
      })
      ws.emitMessage({ type: 'answer_start', id: 'q-persistence', question: '保存失败题' })
      ws.emitMessage({
        type: 'answer_error',
        id: 'q-persistence',
        stage: 'persistence',
        message: '答案保存失败',
      })
    })

    const state = useInterviewStore.getState()
    expect(state.qaPairs).toMatchObject([
      { id: 'q-generation', status: 'error', errorMessage: '大模型响应超时' },
      { id: 'q-persistence', status: 'error', errorMessage: '答案保存失败' },
    ])
    expect(state.toasts.slice(-2).map((toast) => toast.message)).toEqual([
      '答案生成失败: 大模型响应超时',
      '答案保存失败',
    ])
  })


  it('maps transcription_translated and transcription_translate_error into store state', () => {
    render(<Harness />)
    const ws = FakeWebSocket.instances[0]

    act(() => {
      ws.emitOpen()
      ws.emitMessage({ type: 'transcription_translated', seq: 12, text: '你好' })
      ws.emitMessage({ type: 'transcription_translate_error', seq: 13 })
    })

    const state = useInterviewStore.getState()
    expect(state.translations).toEqual({ 12: '你好' })
    expect(state.translationErrors).toEqual([13])
  })

  it('orders v2 translation frames by event_seq while keeping the row seq as the store key', () => {
    render(<Harness />)
    const ws = FakeWebSocket.instances[0]

    act(() => {
      ws.emitOpen()
      ws.emitMessage({ type: 'transcription_translate_error', seq: 12, event_seq: 1 })
      ws.emitMessage({ type: 'transcription_translated', seq: 12, text: '你好', event_seq: 2 })
      // 过期/重复 event_seq 必须被丢弃，不能把已成功的第 12 行重新标错。
      ws.emitMessage({ type: 'transcription_translate_error', seq: 12, event_seq: 1 })
      // 业务行号 seq=5 < 12，但传输序号 event_seq=3 递增，必须正常应用。
      ws.emitMessage({ type: 'transcription_translated', seq: 5, text: '前一行', event_seq: 3 })
      ws.emitMessage({ type: 'transcription_translate_error', seq: 5, event_seq: 4 })
    })

    const state = useInterviewStore.getState()
    expect(state.translations).toEqual({ 5: '前一行', 12: '你好' })
    expect(state.translationErrors).toEqual([5])

    act(() => {
      vi.advanceTimersByTime(50)
    })
    const acks = ws.sent
      .map((payload) => JSON.parse(payload))
      .filter((msg) => msg.type === 'ack')
    expect(acks).toEqual([{ type: 'ack', seq: 4 }])
  })

  it('never treats a legacy translation seq as the transport sequence', () => {
    render(<Harness />)
    const ws = FakeWebSocket.instances[0]

    act(() => {
      ws.emitOpen()
      ws.emitMessage({ type: 'transcription', event_seq: 1, text: '一' })
      // 旧帧没有 event_seq，seq 只是翻译行号，不能被累计为传输序号。
      ws.emitMessage({ type: 'transcription_translated', seq: 12, text: '你好' })
      ws.emitMessage({ type: 'transcription', event_seq: 2, text: '二' })
    })

    const state = useInterviewStore.getState()
    expect(state.transcriptions).toEqual(['一', '二'])
    expect(state.translations).toEqual({ 12: '你好' })

    act(() => {
      vi.advanceTimersByTime(50)
    })
    const acks = ws.sent
      .map((payload) => JSON.parse(payload))
      .filter((msg) => msg.type === 'ack')
    expect(acks).toEqual([{ type: 'ack', seq: 2 }])
  })

  it('does not connect while inactive and connects after activation', () => {
    const { rerender } = render(<Harness active={false} />)

    expect(FakeWebSocket.instances).toHaveLength(0)
    expect(useInterviewStore.getState().wsConnected).toBe(false)
    expect(useInterviewStore.getState().wsIsLeader).toBe(false)

    rerender(<Harness active />)

    expect(FakeWebSocket.instances).toHaveLength(1)
  })

  it('closes the websocket when deactivated', () => {
    const { rerender } = render(<Harness active />)
    const ws = FakeWebSocket.instances[0]

    act(() => {
      ws.emitOpen()
    })
    expect(useInterviewStore.getState().wsConnected).toBe(true)

    rerender(<Harness active={false} />)

    expect(ws.closed).toBe(true)
    expect(useInterviewStore.getState().wsConnected).toBe(false)
    expect(useInterviewStore.getState().wsIsLeader).toBe(false)
  })

  it('ignores stale websocket events after deactivation', () => {
    const { rerender } = render(<Harness active />)
    const ws = FakeWebSocket.instances[0]

    rerender(<Harness active={false} />)

    act(() => {
      ws.emitOpen()
      ws.emitMessage({ type: 'answer_start', id: 'stale', question: '旧连接问题' })
    })

    const state = useInterviewStore.getState()
    expect(state.wsConnected).toBe(false)
    expect(state.qaPairs).toEqual([])
  })

  it('reconnects after close', () => {
    render(<Harness />)
    const first = FakeWebSocket.instances[0]

    act(() => {
      first.emitOpen()
      first.emitClose()
      vi.advanceTimersByTime(2000)
    })

    expect(FakeWebSocket.instances.length).toBe(2)
  })

  it('ignores stale messages from a previous websocket after reconnect', () => {
    render(<Harness />)
    const first = FakeWebSocket.instances[0]

    act(() => {
      first.emitOpen()
      first.emitClose()
      vi.advanceTimersByTime(1000)
    })

    const second = FakeWebSocket.instances[1]
    act(() => {
      second.emitOpen()
      first.emitMessage({ type: 'answer_start', id: 'stale', question: '旧连接问题' })
      second.emitMessage({ type: 'answer_start', id: 'fresh', question: '新连接问题' })
    })

    const state = useInterviewStore.getState()
    expect(state.qaPairs.map((qa) => qa.id)).toEqual(['fresh'])
    expect(state.currentStreamingId).toBe('fresh')
  })

  it('warns when candidate microphone degrades safely', () => {
    render(<Harness />)
    const ws = FakeWebSocket.instances[0]

    act(() => {
      ws.emitOpen()
      ws.emitMessage({
        type: 'candidate_asr_status',
        loaded: false,
        loading: false,
        provider: 'off',
        error: 'mic unavailable',
        safe_degraded: true,
      })
    })

    const state = useInterviewStore.getState()
    expect(state.candidateSttLoaded).toBe(false)
    expect(state.toastMessage).toContain('候选人口述记录已关闭，不影响面试录音')
  })

  it('surfaces microphone hotplug watchdog events as toasts', () => {
    render(<Harness />)
    const ws = FakeWebSocket.instances[0]

    act(() => {
      ws.emitOpen()
      ws.emitMessage({ type: 'mic_device_lost', device_id: 1, owner: 'assist' })
    })
    expect(useInterviewStore.getState().toastMessage).toContain('自动恢复')

    act(() => {
      ws.emitMessage({ type: 'mic_device_recovered', device_id: 1, owner: 'assist' })
    })
    expect(useInterviewStore.getState().toastMessage).toContain('已自动恢复')

    act(() => {
      ws.emitMessage({ type: 'mic_device_failed', device_id: 1, owner: 'assist' })
    })
    expect(useInterviewStore.getState().toastMessage).toContain('重新选择设备')
  })

  it('warns immediately when screenshot self-check fails', () => {
    render(<Harness />)
    const ws = FakeWebSocket.instances[0]

    act(() => {
      ws.emitOpen()
      ws.emitMessage({
        type: 'answer_start',
        id: 'qa-screen',
        question: '多图截图代码题',
        source: 'server_screen_multi',
        model_name: 'Lite Ark',
      })
      ws.emitMessage({
        type: 'answer_done',
        id: 'qa-screen',
        question: '多图截图代码题',
        answer: '```python\nprint(0)\n```',
        think: '',
        model_name: 'Lite Ark',
      })
      ws.emitMessage({
        type: 'vision_verify',
        id: 'qa-screen',
        verdict: 'FAIL',
        reason: '截图里的第二个样例不通过',
      })
    })

    const state = useInterviewStore.getState()
    expect(state.qaPairs[0].visionVerify).toEqual({
      verdict: 'FAIL',
      reason: '截图里的第二个样例不通过',
    })
    expect(state.toasts[state.toasts.length - 1]).toMatchObject({
      level: 'warn',
      message: '截图自检不一致，请人工复核：截图里的第二个样例不通过',
      ttlMs: 6000,
    })
  })

  it('keeps successful screenshot self-check quiet', () => {
    render(<Harness />)
    const ws = FakeWebSocket.instances[0]

    act(() => {
      ws.emitOpen()
      ws.emitMessage({
        type: 'answer_start',
        id: 'qa-screen',
        question: '截图代码题',
        source: 'server_screen_left',
        model_name: 'Lite Ark',
      })
      ws.emitMessage({
        type: 'vision_verify',
        id: 'qa-screen',
        verdict: 'PASS',
        reason: '样例与约束匹配',
      })
    })

    const state = useInterviewStore.getState()
    expect(state.qaPairs[0].visionVerify).toEqual({
      verdict: 'PASS',
      reason: '样例与约束匹配',
    })
    expect(state.toasts).toEqual([])
  })

  it('ignores stale resume optimization chunks from older jobs', () => {
    render(<Harness />)
    const ws = FakeWebSocket.instances[0]

    act(() => {
      ws.emitOpen()
      ws.emitMessage({ type: 'resume_opt_start', job_id: 'job-old' })
      ws.emitMessage({ type: 'resume_opt_chunk', job_id: 'job-old', chunk: 'old-1' })
      ws.emitMessage({ type: 'resume_opt_start', job_id: 'job-new' })
      ws.emitMessage({ type: 'resume_opt_chunk', job_id: 'job-old', chunk: 'stale-old' })
      ws.emitMessage({ type: 'resume_opt_chunk', job_id: 'job-new', chunk: 'new-1' })
      ws.emitMessage({ type: 'resume_opt_done', job_id: 'job-new', text: 'new-final' })
      ws.emitMessage({ type: 'resume_opt_done', job_id: 'job-old', text: 'old-final' })
    })

    const state = useInterviewStore.getState()
    expect(state.resumeOptResult).toBe('new-final')
    expect(state.resumeOptStreaming).toBe('')
    expect(state.resumeOptLoading).toBe(false)
  })

  it('keeps scoped module state updates when another app tab is active', () => {
    useUiPrefsStore.setState({ appMode: 'assist' } as any)
    render(<Harness />)
    const ws = FakeWebSocket.instances[0]

    act(() => {
      ws.emitOpen()
      ws.emitMessage({ type: 'resume_opt_start', scope: 'resume-opt', job_id: 'job-bg' })
      ws.emitMessage({ type: 'resume_opt_chunk', scope: 'resume-opt', job_id: 'job-bg', chunk: '后台分析' })
      ws.emitMessage({ type: 'resume_opt_done', scope: 'resume-opt', job_id: 'job-bg', text: '后台分析完成' })
    })

    const state = useInterviewStore.getState()
    expect(state.resumeOptResult).toBe('后台分析完成')
    expect(state.resumeOptLoading).toBe(false)
  })

  it('applies the preparation snapshot from init and later increments', () => {
    render(<Harness />)
    const ws = FakeWebSocket.instances[0]
    const preparation = {
      runtime_id: 'rt-1',
      revision: 2,
      active: null,
      pending: [],
      states: [{ key: ['medium', 'zh'], attempt_id: 'a1', phase: 'resolving', downloaded_bytes: null, total_bytes: null, progress: null, started_at: 1, updated_at: 2, error: null, roles: ['main'] }],
    }

    act(() => {
      ws.emitOpen()
      ws.emitMessage({ type: 'init', stt_loaded: false, stt_config_version: 'v-1', stt_preparation: preparation })
    })

    expect(useInterviewStore.getState().sttPreparation.states[0].phase).toBe('resolving')
    expect(useInterviewStore.getState().sttConfigVersion).toBe('v-1')

    act(() => {
      ws.emitMessage({
        type: 'stt_preparation',
        config_version: 'v-2',
        preparation: {
          ...preparation,
          revision: 3,
          states: [{ ...preparation.states[0], phase: 'downloading', downloaded_bytes: 30, total_bytes: 100, progress: 30 }],
        },
      })
    })

    const applied = useInterviewStore.getState().sttPreparation
    expect(applied.revision).toBe(3)
    expect(applied.states[0].progress).toBe(30)
    expect(useInterviewStore.getState().sttConfigVersion).toBe('v-2')
  })

  it('drops legacy STT status frames with stale preparation or config metadata', () => {
    render(<Harness />)
    const ws = FakeWebSocket.instances[0]
    const preparation = (runtime_id: string | null, revision: number) => ({
      runtime_id,
      revision,
      active: null,
      pending: [],
      states: [],
    })

    act(() => {
      ws.emitOpen()
      ws.emitMessage({ type: 'stt_preparation', config_version: 'v2', preparation: preparation('rt-1', 2) })
      ws.emitMessage({
        type: 'stt_status', loaded: true, loading: false, provider: 'whisper',
        runtime_id: 'rt-1', preparation_revision: 1, config_version: 'v1',
      })
      ws.emitMessage({
        type: 'candidate_asr_status', loaded: true, loading: false, provider: 'whisper',
        runtime_id: 'rt-1', preparation_revision: 1, config_version: 'v1', error: 'stale error',
      })
    })

    let state = useInterviewStore.getState()
    expect(state.sttLoaded).toBe(false)
    expect(state.sttLoading).toBe(true)
    expect(state.candidateSttLoaded).toBe(false)
    expect(state.candidateSttLoading).toBe(false)
    expect(state.toastMessage).toBeNull()

    act(() => {
      ws.emitMessage({
        type: 'stt_status', loaded: true, loading: false, provider: 'whisper',
        runtime_id: 'rt-1', preparation_revision: 2, config_version: 'v2',
      })
      ws.emitMessage({
        type: 'candidate_asr_status', loaded: true, loading: true, provider: 'whisper',
        runtime_id: 'rt-1', preparation_revision: 2, config_version: 'v2',
      })
    })

    state = useInterviewStore.getState()
    expect(state.sttLoaded).toBe(true)
    expect(state.sttLoading).toBe(false)
    expect(state.candidateSttLoaded).toBe(true)
    expect(state.candidateSttLoading).toBe(true)

    act(() => {
      ws.emitMessage({ type: 'stt_preparation', config_version: 'v3', preparation: preparation('rt-1', 3) })
      ws.emitMessage({
        type: 'stt_status', loaded: false, loading: true, provider: 'whisper',
        runtime_id: 'rt-1', preparation_revision: 3, config_version: 'v2',
      })
      ws.emitMessage({
        type: 'candidate_asr_status', loaded: false, loading: false, provider: 'whisper',
        runtime_id: 'rt-1', preparation_revision: 3, config_version: 'v2',
      })
    })

    state = useInterviewStore.getState()
    expect(state.sttConfigVersion).toBe('v3')
    expect(state.sttLoaded).toBe(true)
    expect(state.sttLoading).toBe(false)
    expect(state.candidateSttLoaded).toBe(true)
    expect(state.candidateSttLoading).toBe(true)

    act(() => {
      ws.emitMessage({ type: 'stt_status', loaded: false, loading: false, provider: 'whisper' })
    })

    state = useInterviewStore.getState()
    expect(state.sttLoaded).toBe(false)
    expect(state.sttLoading).toBe(false)
  })

  it('applies a versioned legacy status frame when sttConfigVersion is not yet set', () => {
    render(<Harness />)
    const ws = FakeWebSocket.instances[0]

    act(() => {
      ws.emitOpen()
      ws.emitMessage({
        type: 'stt_status', loaded: true, loading: false, provider: 'whisper', config_version: 'v1',
      })
    })

    const state = useInterviewStore.getState()
    expect(state.sttConfigVersion).toBe('')
    expect(state.sttLoaded).toBe(true)
    expect(state.sttLoading).toBe(false)
  })

  it('drops legacy status frames from a retired runtime', () => {
    render(<Harness />)
    const ws = FakeWebSocket.instances[0]
    const preparation = (runtime_id: string, revision: number) => ({
      runtime_id,
      revision,
      active: null,
      pending: [],
      states: [],
    })

    act(() => {
      ws.emitOpen()
      ws.emitMessage({ type: 'stt_preparation', config_version: 'v2', preparation: preparation('rt-1', 2) })
      ws.emitMessage({ type: 'stt_preparation', config_version: 'v2', preparation: preparation('rt-2', 1) })
      ws.emitMessage({
        type: 'stt_status', loaded: true, loading: false, provider: 'whisper',
        runtime_id: 'rt-1', preparation_revision: 9, config_version: 'v2',
      })
      ws.emitMessage({
        type: 'candidate_asr_status', loaded: true, loading: false, provider: 'whisper',
        runtime_id: 'rt-1', preparation_revision: 9, config_version: 'v2',
      })
    })

    const state = useInterviewStore.getState()
    expect(state.sttRetiredRuntimes).toContain('rt-1')
    expect(state.sttLoaded).toBe(false)
    expect(state.sttLoading).toBe(true)
    expect(state.candidateSttLoaded).toBe(false)
    expect(state.candidateSttLoading).toBe(false)
  })

  it('uses the last accepted runtime after a null preparation snapshot', () => {
    render(<Harness />)
    const ws = FakeWebSocket.instances[0]
    const preparation = (runtime_id: string | null, revision: number) => ({
      runtime_id,
      revision,
      active: null,
      pending: [],
      states: [],
    })

    act(() => {
      ws.emitOpen()
      ws.emitMessage({ type: 'stt_preparation', config_version: 'v2', preparation: preparation('rt-1', 2) })
      ws.emitMessage({ type: 'stt_status', loaded: true, loading: false, runtime_id: 'rt-1', preparation_revision: 2, config_version: 'v2' })
      ws.emitMessage({ type: 'stt_preparation', config_version: 'v2', preparation: preparation(null, 0) })
    })
    expect(useInterviewStore.getState().sttPreparation.runtime_id).toBeNull()

    act(() => {
      ws.emitMessage({ type: 'stt_status', loaded: false, loading: true, runtime_id: 'rt-0', preparation_revision: 1, config_version: 'v2' })
      ws.emitMessage({ type: 'candidate_asr_status', loaded: true, loading: true, runtime_id: 'rt-1', preparation_revision: 1, config_version: 'v2' })
    })
    expect(useInterviewStore.getState().sttLoaded).toBe(true)
    expect(useInterviewStore.getState().sttLoading).toBe(false)
    expect(useInterviewStore.getState().candidateSttLoaded).toBe(false)
    expect(useInterviewStore.getState().candidateSttLoading).toBe(false)

    act(() => {
      ws.emitMessage({ type: 'stt_status', loaded: false, loading: true, runtime_id: 'rt-1', preparation_revision: 2, config_version: 'v2' })
    })
    expect(useInterviewStore.getState().sttLoaded).toBe(false)
    expect(useInterviewStore.getState().sttLoading).toBe(true)
  })

  it('keeps the config version in step with the snapshot it arrived with', () => {
    render(<Harness />)
    const ws = FakeWebSocket.instances[0]
    const prep = (revision: number) => ({
      runtime_id: 'rt-1',
      revision,
      active: null,
      pending: [],
      states: [],
    })

    act(() => {
      ws.emitOpen()
      ws.emitMessage({ type: 'stt_preparation', config_version: 'v-9', preparation: prep(9) })
      // An out-of-order older frame must not roll the accepted version back.
      ws.emitMessage({ type: 'stt_preparation', config_version: 'v-4', preparation: prep(4) })
    })

    expect(useInterviewStore.getState().sttPreparation.revision).toBe(9)
    expect(useInterviewStore.getState().sttConfigVersion).toBe('v-9')
  })

  it('ignores a preparation snapshot older than the one already rendered', () => {    render(<Harness />)
    const ws = FakeWebSocket.instances[0]
    const newer = {
      runtime_id: 'rt-1',
      revision: 9,
      active: null,
      pending: [],
      states: [{ key: ['medium', 'zh'], attempt_id: 'a1', phase: 'downloading', downloaded_bytes: 90, total_bytes: 100, progress: 90, started_at: 1, updated_at: 2, error: null, roles: ['main'] }],
    }

    act(() => {
      ws.emitOpen()
      ws.emitMessage({ type: 'stt_preparation', config_version: 'v-1', preparation: newer })
      ws.emitMessage({
        type: 'stt_preparation',
        config_version: 'v-1',
        preparation: { ...newer, revision: 4, states: [{ ...newer.states[0], progress: 10 }] },
      })
    })

    const applied = useInterviewStore.getState().sttPreparation
    expect(applied.revision).toBe(9)
    expect(applied.states[0].progress).toBe(90)
  })

  it('surfaces rectangle-gesture results as toasts', () => {
    render(<Harness />)
    const ws = FakeWebSocket.instances[0]

    act(() => {
      ws.emitOpen()
      ws.emitMessage({ type: 'gesture_rect', ok: false, message: '没有可用的识图模型' })
    })

    const toasts = useInterviewStore.getState().toasts
    expect(toasts.some((t) => t.message === '没有可用的识图模型' && t.level === 'error')).toBe(true)
  })

  it('negotiates protocol v2 on connect', () => {
    render(<Harness />)

    expect(FakeWebSocket.instances[0].url).toBe('ws://example.test/ws?protocol=2')
  })

  it('drops duplicate and out-of-order event_seq events and acks cumulatively', () => {
    render(<Harness />)
    const ws = FakeWebSocket.instances[0]

    act(() => {
      ws.emitOpen()
      ws.emitMessage({ type: 'transcription', event_seq: 5, text: '一' })
      ws.emitMessage({ type: 'transcription', event_seq: 5, text: '一' })
      ws.emitMessage({ type: 'transcription', event_seq: 4, text: '旧' })
      ws.emitMessage({ type: 'transcription', event_seq: 6, text: '二' })
    })

    expect(useInterviewStore.getState().transcriptions).toEqual(['一', '二'])

    act(() => {
      vi.advanceTimersByTime(50)
    })

    const acks = ws.sent
      .map((payload) => JSON.parse(payload))
      .filter((msg) => msg.type === 'ack')
    expect(acks).toEqual([{ type: 'ack', seq: 6 }])
  })

  it('reconnects with last_seq and keeps it across the init snapshot', () => {
    render(<Harness />)
    const first = FakeWebSocket.instances[0]

    act(() => {
      first.emitOpen()
      first.emitMessage({ type: 'transcription', event_seq: 7, text: '七' })
      vi.advanceTimersByTime(50)
      first.emitClose()
    })

    act(() => {
      vi.advanceTimersByTime(1000)
    })

    const second = FakeWebSocket.instances[1]
    expect(second.url).toBe('ws://example.test/ws?protocol=2&last_seq=7')

    act(() => {
      second.emitOpen()
      // A reconnect can still be answered with an init snapshot; it must not
      // reset the in-memory sequence, so an already-applied event stays dropped.
      second.emitMessage({ type: 'init', transcriptions: [] })
      second.emitMessage({ type: 'transcription', event_seq: 7, text: '七' })
      second.emitMessage({ type: 'transcription', event_seq: 8, text: '八' })
    })

    expect(useInterviewStore.getState().transcriptions).toEqual(['八'])
  })

  it('reconnects with last_seq when a seq gap is detected', () => {
    render(<Harness />)
    const first = FakeWebSocket.instances[0]

    act(() => {
      first.emitOpen()
      first.emitMessage({ type: 'transcription', event_seq: 3, text: '三' })
      first.emitMessage({ type: 'transcription', event_seq: 5, text: '五' })
    })

    expect(first.closed).toBe(true)
    expect(useInterviewStore.getState().transcriptions).toEqual(['三'])

    act(() => {
      vi.advanceTimersByTime(1000)
    })

    const second = FakeWebSocket.instances[1]
    expect(second.url).toBe('ws://example.test/ws?protocol=2&last_seq=3')

    act(() => {
      second.emitOpen()
      second.emitMessage({ type: 'transcription', event_seq: 4, text: '四' })
      second.emitMessage({ type: 'transcription', event_seq: 5, text: '五' })
    })

    expect(useInterviewStore.getState().transcriptions).toEqual(['三', '四', '五'])
  })

  it('does not let hello_ack skip events that still need replay', () => {
    render(<Harness />)
    const ws = FakeWebSocket.instances[0]

    act(() => {
      ws.emitOpen()
      ws.emitMessage({ type: 'transcription', event_seq: 10, text: '十' })
      ws.emitMessage({ type: 'hello_ack', protocol: 2, event_seq: 12 })
      ws.emitMessage({ type: 'transcription', event_seq: 11, text: '十一' })
    })

    expect(useInterviewStore.getState().transcriptions).toEqual(['十', '十一'])
  })

  it('rebuilds state from a resync snapshot', () => {
    render(<Harness />)
    const ws = FakeWebSocket.instances[0]

    act(() => {
      ws.emitOpen()
      ws.emitMessage({ type: 'transcription', event_seq: 20, text: '旧' })
      ws.emitMessage({
        type: 'resync',
        event_seq: 40,
        snapshot: {
          transcriptions: ['快照'],
          qa_pairs: [{ id: 'q-snap', question: '快照问题', answer: '快照答案', timestamp: 1 }],
        },
      })
    })

    const state = useInterviewStore.getState()
    expect(state.transcriptions).toEqual(['快照'])
    expect(state.qaPairs.map((qa) => qa.id)).toEqual(['q-snap'])

    act(() => {
      vi.advanceTimersByTime(50)
    })
    const acks = ws.sent
      .map((payload) => JSON.parse(payload))
      .filter((msg) => msg.type === 'ack')
    expect(acks).toEqual([{ type: 'ack', seq: 40 }])

    act(() => {
      ws.emitMessage({ type: 'transcription', event_seq: 41, text: '新' })
    })
    expect(useInterviewStore.getState().transcriptions).toEqual(['快照', '新'])
  })

  it('accepts events after a resync that rolls the server seq back to zero', () => {
    render(<Harness />)
    const ws = FakeWebSocket.instances[0]

    act(() => {
      ws.emitOpen()
      ws.emitMessage({ type: 'transcription', event_seq: 500, text: '旧' })
      vi.advanceTimersByTime(50)
      ws.emitMessage({
        type: 'resync',
        event_seq: 0,
        snapshot: { transcriptions: ['快照'], qa_pairs: [] },
      })
    })

    act(() => {
      ws.emitMessage({ type: 'transcription', event_seq: 1, text: '重启后' })
    })

    expect(useInterviewStore.getState().transcriptions).toEqual(['快照', '重启后'])

    act(() => {
      vi.advanceTimersByTime(50)
    })
    const acks = ws.sent
      .map((payload) => JSON.parse(payload))
      .filter((msg) => msg.type === 'ack')
    expect(acks[acks.length - 1]).toEqual({ type: 'ack', seq: 1 })
  })
})
