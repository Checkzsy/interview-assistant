import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useInterviewStore } from './configStore'


describe('configStore answer streaming', () => {
  beforeEach(() => {
    useInterviewStore.setState({
      qaPairs: [],
      streamingIds: [],
      currentStreamingId: null,
      transcriptions: [],
      isPaused: false,
    } as any)
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.runOnlyPendingTimers()
    vi.useRealTimers()
  })

  it('does not append buffered chunks after finalizeAnswer', async () => {
    const store = useInterviewStore.getState()

    store.startAnswer('qa-1', 'Redis 持久化讲一下')
    store.appendAnswerChunk('qa-1', '旧的流式片段')
    store.finalizeAnswer('qa-1', 'Redis 持久化讲一下', '最终答案')

    await vi.advanceTimersByTimeAsync(80)

    const qa = useInterviewStore.getState().qaPairs[0]
    expect(qa.answer).toBe('最终答案')
  })

  it('ignores late chunks after an answer reaches a terminal state', async () => {
    const store = useInterviewStore.getState()

    store.startAnswer('qa-done', '介绍 Redis')
    store.finalizeAnswer('qa-done', '介绍 Redis', '最终答案', '最终思考')
    store.appendThinkChunk('qa-done', '迟到思考')
    store.appendAnswerChunk('qa-done', '迟到答案')

    store.startAnswer('qa-cancelled', '介绍索引')
    store.cancelAnswer('qa-cancelled')
    store.appendThinkChunk('qa-cancelled', '迟到思考')
    store.appendAnswerChunk('qa-cancelled', '迟到答案')

    store.startAnswer('qa-error', '介绍事务')
    store.errorAnswer('qa-error', '生成失败')
    store.appendThinkChunk('qa-error', '迟到思考')
    store.appendAnswerChunk('qa-error', '迟到答案')

    await vi.advanceTimersByTimeAsync(80)

    const state = useInterviewStore.getState()
    expect(state.streamingIds).toEqual([])
    expect(state.qaPairs).toMatchObject([
      {
        id: 'qa-done',
        answer: '最终答案',
        thinkContent: '最终思考',
        isThinking: false,
        status: 'done',
      },
      {
        id: 'qa-cancelled',
        answer: '',
        thinkContent: '',
        isThinking: false,
        status: 'cancelled',
      },
      {
        id: 'qa-error',
        answer: '',
        thinkContent: '',
        isThinking: false,
        status: 'error',
        errorMessage: '生成失败',
      },
    ])
  })

  it('keeps duplicate answer_start events idempotent', async () => {
    const store = useInterviewStore.getState()

    store.startAnswer('qa-dup', '介绍 Redis', { source: 'interviewer', modelName: 'Lite' })
    store.appendAnswerChunk('qa-dup', '已经生成')
    await vi.advanceTimersByTimeAsync(80)

    store.startAnswer('qa-dup', '介绍 Redis 持久化', { modelName: 'Pro' })

    const state = useInterviewStore.getState()
    expect(state.currentStreamingId).toBe('qa-dup')
    expect(state.streamingIds).toEqual(['qa-dup'])
    expect(state.qaPairs).toHaveLength(1)
    expect(state.qaPairs[0]).toMatchObject({
      id: 'qa-dup',
      question: '介绍 Redis 持久化',
      answer: '已经生成',
      questionSource: 'interviewer',
      modelLabel: 'Pro',
      status: 'streaming',
    })
  })

  it('reconstructs a completed answer when answer_start was missed during reconnect', () => {
    const store = useInterviewStore.getState()

    store.finalizeAnswer('qa-lost-start', '重连后的问题', '重连后的完整答案', '思考', '模型', 120, 800)

    const state = useInterviewStore.getState()
    expect(state.qaPairs).toMatchObject([{
      id: 'qa-lost-start',
      question: '重连后的问题',
      answer: '重连后的完整答案',
      thinkContent: '思考',
      modelLabel: '模型',
      firstTokenMs: 120,
      totalMs: 800,
      status: 'done',
    }])
    expect(state.streamingIds).toEqual([])
  })

  it('ignores duplicate answer_start events after completion', () => {
    const store = useInterviewStore.getState()

    store.startAnswer('qa-done', '介绍 Redis')
    store.finalizeAnswer('qa-done', '介绍 Redis', '最终答案')
    store.startAnswer('qa-done', '迟到 start', { source: 'stale', modelName: 'Stale' })

    const state = useInterviewStore.getState()
    expect(state.currentStreamingId).toBeNull()
    expect(state.streamingIds).toEqual([])
    expect(state.qaPairs).toHaveLength(1)
    expect(state.qaPairs[0]).toMatchObject({
      id: 'qa-done',
      question: '介绍 Redis',
      answer: '最终答案',
      modelLabel: undefined,
      status: 'done',
    })
  })
})

describe('configStore toast queue', () => {
  beforeEach(() => {
    useInterviewStore.setState({ toastMessage: null, toasts: [] } as any)
  })

  it('clearing the legacy toast message does not clear stacked toasts', () => {
    const store = useInterviewStore.getState()

    store.setToastMessage('旧提示')
    store.pushToast('新提示', 'success')
    store.setToastMessage(null)

    const state = useInterviewStore.getState()
    expect(state.toastMessage).toBeNull()
    expect(state.toasts.map((toast) => toast.message)).toEqual(['旧提示', '新提示'])
  })
})


describe('configStore translation state', () => {
  // 契约：translations 的 key 是后端 transcription_translated 消息携带的 seq，
  // 值为译文文本；translationErrors 记录翻译失败的 seq。
  beforeEach(() => {
    useInterviewStore.setState({
      translations: {},
      translationErrors: [],
    } as any)
  })

  it('maps seq -> text and drops the seq from translation errors on success', () => {
    const store = useInterviewStore.getState()

    store.markTranslationError(3)
    store.markTranslationError(7)
    store.setTranslation(3, '你好')
    store.setTranslation(7, '世界')

    let state = useInterviewStore.getState()
    expect(state.translations).toEqual({ 3: '你好', 7: '世界' })
    expect(state.translationErrors).toEqual([])

    store.markTranslationError(9)
    state = useInterviewStore.getState()
    expect(state.translationErrors).toEqual([9])
    expect(state.translations).toEqual({ 3: '你好', 7: '世界' })
  })

  it('keeps translation errors bounded and idempotent', () => {
    const store = useInterviewStore.getState()

    for (let i = 0; i < 105; i += 1) {
      store.markTranslationError(i)
    }
    store.markTranslationError(104)

    const state = useInterviewStore.getState()
    expect(state.translationErrors).toHaveLength(100)
    expect(state.translationErrors[0]).toBe(5)
    expect(state.translationErrors[99]).toBe(104)
    expect(state.translationErrors.filter((x) => x === 104)).toHaveLength(1)
  })

  it('keeps only the most recent 100 translations and clears them with the session', () => {
    const store = useInterviewStore.getState()

    for (let i = 0; i < 105; i += 1) {
      store.setTranslation(i, `text-${i}`)
    }

    let state = useInterviewStore.getState()
    expect(Object.keys(state.translations)).toHaveLength(100)
    expect(state.translations[5]).toBe('text-5')
    expect(state.translations[104]).toBe('text-104')
    expect(state.translations[4]).toBeUndefined()

    state.clearSession()
    state = useInterviewStore.getState()
    expect(state.translations).toEqual({})
    expect(state.translationErrors).toEqual([])
  })
})
describe('configStore model health identity', () => {
  beforeEach(() => {
    useInterviewStore.setState({
      config: {
        models: [
          { name: 'A', supports_think: false, supports_vision: false, health_fingerprint: 'fp-a' },
          { name: 'B', supports_think: false, supports_vision: false, health_fingerprint: 'fp-b' },
        ],
        active_model: 0,
      },
      modelHealth: { 0: 'error', 1: 'ok' },
      modelHealthDetail: { 0: 'old failure' },
      modelHealthLatency: { 1: 120 },
    } as any)
  })

  it('clears index-based health state when model ownership changes', () => {
    useInterviewStore.getState().setConfig({
      models: [
        { name: 'B', supports_think: false, supports_vision: false, health_fingerprint: 'fp-b' },
        { name: 'A', supports_think: false, supports_vision: false, health_fingerprint: 'fp-a' },
      ],
      active_model: 0,
    } as any)

    const state = useInterviewStore.getState()
    expect(state.modelHealth).toEqual({})
    expect(state.modelHealthDetail).toEqual({})
    expect(state.modelHealthLatency).toEqual({})
  })

  it('ignores a late websocket health event for the previous model', () => {
    useInterviewStore.getState().setModelHealth(0, 'ok', '', 88, 'fp-old')
    expect(useInterviewStore.getState().modelHealth[0]).toBe('error')

    useInterviewStore.getState().setModelHealth(0, 'ok', '', 88, 'fp-a')
    expect(useInterviewStore.getState().modelHealth[0]).toBe('ok')
    expect(useInterviewStore.getState().modelHealthLatency[0]).toBe(88)
  })
})

describe('configStore transcription windows', () => {
  beforeEach(() => {
    useInterviewStore.setState({
      transcriptions: [],
      candidateTranscriptions: [],
    } as any)
  })

  it('keeps interviewer transcriptions bounded for long sessions', () => {
    const store = useInterviewStore.getState()

    for (let i = 0; i < 205; i += 1) {
      store.addTranscription(`question ${i}`)
    }

    const state = useInterviewStore.getState()
    expect(state.transcriptions).toHaveLength(200)
    expect(state.transcriptions[0]).toBe('question 5')
    expect(state.transcriptions[199]).toBe('question 204')
  })

  it('keeps candidate transcriptions bounded while preserving segment replacement', () => {
    const store = useInterviewStore.getState()

    for (let i = 0; i < 205; i += 1) {
      store.addCandidateTranscription(`candidate ${i}`, { segmentId: `seg-${i}` })
    }

    let state = useInterviewStore.getState()
    expect(state.candidateTranscriptions).toHaveLength(200)
    expect(state.candidateTranscriptions[0]).toBe('candidate 5')

    store.addCandidateTranscription('candidate 5 revised', { segmentId: 'seg-5' })

    state = useInterviewStore.getState()
    expect(state.candidateTranscriptions).toHaveLength(200)
    expect(state.candidateTranscriptions[0]).toBe('candidate 5 revised')
    expect(state.candidateTranscriptions[199]).toBe('candidate 204')
  })

  it('caps restored session transcriptions on init', () => {
    const store = useInterviewStore.getState()

    store.setInitData({
      transcriptions: Array.from({ length: 205 }, (_, i) => `question ${i}`),
      candidate_answer_segments: Array.from({ length: 205 }, (_, i) => ({
        text: `candidate ${i}`,
        segment_id: `seg-${i}`,
      })),
      qa_pairs: [],
    })

    const state = useInterviewStore.getState()
    expect(state.transcriptions).toHaveLength(200)
    expect(state.transcriptions[0]).toBe('question 5')
    expect(state.candidateTranscriptions).toHaveLength(200)
    expect(state.candidateTranscriptions[0]).toBe('candidate 5')
  })

  it('restores screenshot self-check results from session init data', () => {
    const store = useInterviewStore.getState()

    store.setInitData({
      transcriptions: [],
      candidate_answer_segments: [],
      qa_pairs: [{
        id: 'qa-screen',
        question: '截图题',
        answer: '答案',
        timestamp: 1710000000,
        source: 'server_screen_multi',
        model_name: 'Lite Ark',
        vision_verify: {
          verdict: 'FAIL',
          reason: '第二张截图里的样例不通过',
        },
      }],
    })

    const qa = useInterviewStore.getState().qaPairs[0]
    expect(qa.questionSource).toBe('server_screen_multi')
    expect(qa.modelLabel).toBe('Lite Ark')
    expect(qa.visionVerify).toEqual({
      verdict: 'FAIL',
      reason: '第二张截图里的样例不通过',
    })
  })
})

describe('configStore qaPairs cap', () => {
  const completedPair = (index: number) => ({
    id: `qa-${index}`,
    question: `问题 ${index}`,
    answer: `答案 ${index}`,
    thinkContent: '',
    isThinking: false,
    timestamp: 1710000000 + index,
    status: 'done' as const,
  })

  const streamingPayload = (index: number) => ({
    id: `stream-${index}`,
    question: `流式问题 ${index}`,
    answer: '',
    think: '',
  })

  beforeEach(() => {
    useInterviewStore.setState({
      qaPairs: [],
      streamingIds: [],
      currentStreamingId: null,
    } as any)
  })

  it('caps completed pairs on startAnswer while preserving the new active pair in order', () => {
    const store = useInterviewStore.getState()
    for (let i = 1; i <= 200; i += 1) store.startAnswer(`qa-${i}`, `问题 ${i}`)
    for (let i = 1; i <= 200; i += 1) store.finalizeAnswer(`qa-${i}`, `问题 ${i}`, `答案 ${i}`)

    store.startAnswer('qa-201', '问题 201')

    const state = useInterviewStore.getState()
    expect(state.qaPairs).toHaveLength(200)
    expect(state.qaPairs[0].id).toBe('qa-2')
    expect(state.qaPairs[198].id).toBe('qa-200')
    expect(state.qaPairs[199]).toMatchObject({ id: 'qa-201', status: 'streaming' })
    expect(state.currentStreamingId).toBe('qa-201')
  })

  it('caps completed pairs on finalizeAnswer at the 200 boundary', () => {
    const store = useInterviewStore.getState()
    store.setInitData({
      transcriptions: [],
      candidate_answer_segments: [],
      qa_pairs: Array.from({ length: 200 }, (_, i) => completedPair(i + 1)),
      streaming_answers: [{ id: 'qa-201', question: '问题 201', answer: '', think: '' }],
    })
    store.finalizeAnswer('qa-201', '问题 201', '答案 201')

    const state = useInterviewStore.getState()
    expect(state.qaPairs).toHaveLength(200)
    expect(state.qaPairs[0].id).toBe('qa-2')
    expect(state.qaPairs[199].id).toBe('qa-201')
    expect(state.qaPairs[199].status).toBe('done')
    expect(state.currentStreamingId).toBeNull()
  })

  it('keeps hydration ordered and capped for 0, 199, 200 and 205 completed pairs', () => {
    const store = useInterviewStore.getState()

    for (const count of [0, 199, 200, 205]) {
      store.setInitData({
        transcriptions: [],
        candidate_answer_segments: [],
        qa_pairs: Array.from({ length: count }, (_, i) => completedPair(i + 1)),
      })
      const state = useInterviewStore.getState()
      expect(state.qaPairs).toHaveLength(Math.min(count, 200))
      if (count > 0) {
        expect(state.qaPairs[0].id).toBe(count > 200 ? 'qa-6' : 'qa-1')
        expect(state.qaPairs[state.qaPairs.length - 1].id).toBe(`qa-${count}`)
      }
    }
  })

  it('preserves every active pair and newest completed pairs during hydration', () => {
    const store = useInterviewStore.getState()

    store.setInitData({
      transcriptions: [],
      candidate_answer_segments: [],
      qa_pairs: Array.from({ length: 205 }, (_, i) => completedPair(i + 1)),
      streaming_answers: [streamingPayload(1), streamingPayload(2)],
    })

    const state = useInterviewStore.getState()
    expect(state.qaPairs).toHaveLength(200)
    expect(state.qaPairs.filter((qa) => qa.status === 'streaming').map((qa) => qa.id)).toEqual(['stream-1', 'stream-2'])
    expect(state.qaPairs[0].id).toBe('qa-8')
    expect(state.qaPairs[197].id).toBe('qa-205')
    expect(state.currentStreamingId).toBe('stream-2')
  })

  it('preserves all 205 active pairs even when active pairs exceed the cap', () => {
    const store = useInterviewStore.getState()

    store.setInitData({
      transcriptions: [],
      candidate_answer_segments: [],
      qa_pairs: Array.from({ length: 205 }, (_, i) => completedPair(i + 1)),
      streaming_answers: Array.from({ length: 205 }, (_, i) => streamingPayload(i + 1)),
    })

    const state = useInterviewStore.getState()
    expect(state.qaPairs).toHaveLength(205)
    expect(state.qaPairs.every((qa) => qa.status === 'streaming')).toBe(true)
    expect(state.qaPairs[0].id).toBe('stream-1')
    expect(state.qaPairs[204].id).toBe('stream-205')
    expect(state.currentStreamingId).toBe('stream-205')
  })

  it('retains active pairs plus the remaining completed budget on startAnswer', () => {
    useInterviewStore.setState({
      qaPairs: [
        ...Array.from({ length: 199 }, (_, i) => completedPair(i + 1)),
        { ...completedPair(200), id: 'active-1', status: 'streaming' as const },
      ],
      streamingIds: ['active-1'],
      currentStreamingId: 'active-1',
    })

    useInterviewStore.getState().startAnswer('active-2', '问题 202')

    const state = useInterviewStore.getState()
    expect(state.qaPairs).toHaveLength(200)
    expect(state.qaPairs[0].id).toBe('qa-2')
    expect(state.qaPairs.filter((qa) => qa.status === 'streaming').map((qa) => qa.id)).toEqual(['active-1', 'active-2'])
    expect(state.currentStreamingId).toBe('active-2')
  })

  it('keeps the 199 active plus one completed and 200 active plus zero completed boundaries', () => {
    const store = useInterviewStore.getState()
    store.setInitData({
      transcriptions: [],
      candidate_answer_segments: [],
      qa_pairs: Array.from({ length: 50 }, (_, i) => completedPair(i + 1)),
      streaming_answers: Array.from({ length: 199 }, (_, i) => streamingPayload(i + 1)),
    })
    let state = useInterviewStore.getState()
    expect(state.qaPairs).toHaveLength(200)
    expect(state.qaPairs.filter((qa) => qa.status === 'streaming')).toHaveLength(199)
    expect(state.qaPairs.filter((qa) => qa.status === 'done').map((qa) => qa.id)).toEqual(['qa-50'])
    expect(state.streamingIds).toHaveLength(199)
    expect(state.currentStreamingId).toBe('stream-199')

    store.setInitData({
      transcriptions: [],
      candidate_answer_segments: [],
      qa_pairs: Array.from({ length: 50 }, (_, i) => completedPair(i + 1)),
      streaming_answers: Array.from({ length: 200 }, (_, i) => streamingPayload(i + 1)),
    })
    state = useInterviewStore.getState()
    expect(state.qaPairs).toHaveLength(200)
    expect(state.qaPairs.every((qa) => qa.status === 'streaming')).toBe(true)
    expect(state.streamingIds).toHaveLength(200)
    expect(state.currentStreamingId).toBe('stream-200')
  })

  it('rejects a hydrated currentStreamingId that points to a completed retained pair', () => {
    useInterviewStore.setState({
      qaPairs: [
        completedPair(1),
        { ...completedPair(2), id: 'stream-1', status: 'streaming' as const },
      ],
      streamingIds: ['stream-1'],
      currentStreamingId: 'qa-1',
    })

    useInterviewStore.getState().startAnswer('qa-1', '问题 1')

    const state = useInterviewStore.getState()
    expect(state.qaPairs.map((qa) => qa.id)).toEqual(['qa-1', 'stream-1'])
    expect(state.qaPairs.find((qa) => qa.id === 'qa-1')?.status).toBe('done')
    expect(state.qaPairs.find((qa) => qa.id === 'stream-1')?.status).toBe('streaming')
    expect(state.streamingIds).toEqual(['stream-1'])
    expect(state.currentStreamingId).toBe('stream-1')
  })

  it('clears a hydrated currentStreamingId pointing to a completed pair when no streaming pair is active', () => {
    useInterviewStore.setState({
      qaPairs: [completedPair(1)],
      streamingIds: [],
      currentStreamingId: 'qa-1',
    })

    useInterviewStore.getState().startAnswer('qa-1', '问题 1')

    const state = useInterviewStore.getState()
    expect(state.qaPairs.map((qa) => qa.id)).toEqual(['qa-1'])
    expect(state.streamingIds).toEqual([])
    expect(state.currentStreamingId).toBeNull()
  })

  it('keeps a currentStreamingId that is active by status even when absent from streamingIds', () => {
    useInterviewStore.setState({
      qaPairs: [
        completedPair(1),
        { ...completedPair(2), id: 'active-status', status: 'streaming' as const },
        { ...completedPair(3), id: 'stream-1', status: 'streaming' as const },
      ],
      streamingIds: ['stream-1'],
      currentStreamingId: 'active-status',
    })

    useInterviewStore.getState().startAnswer('qa-1', '问题 1')

    const state = useInterviewStore.getState()
    expect(state.qaPairs.map((qa) => qa.id)).toEqual(['qa-1', 'active-status', 'stream-1'])
    expect(state.currentStreamingId).toBe('active-status')
  })
})
