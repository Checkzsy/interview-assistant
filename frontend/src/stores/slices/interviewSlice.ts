import type { StateCreator } from 'zustand'
import type { RootState } from './rootState'
import type { InitPayload, QAPair, QAStatus } from './types'

const CHUNK_THROTTLE_MS = 50
const MAX_QA_PAIRS = 200
const MAX_TRANSCRIPTIONS = 200
const MAX_CANDIDATE_TRANSCRIPTIONS = 200
const MAX_TRANSLATIONS = 100

const _chunkBuffer: Map<string, { answer: string; think: string }> = new Map()
let _chunkFlushTimer: ReturnType<typeof setTimeout> | null = null
let _candidateSegmentIds: Array<string | null> = []

function takeTail<T>(items: T[], maxItems: number): T[] {
  return items.length > maxItems ? items.slice(-maxItems) : items
}

function capQaPairs(
  qaPairs: QAPair[],
  streamingIds: string[],
  currentStreamingId: string | null,
): Pick<RootState, 'qaPairs' | 'streamingIds' | 'currentStreamingId'> {
  const streamingIdSet = new Set(streamingIds)
  const activeIds = new Set<string>()
  for (const qa of qaPairs) {
    if (qa.status === 'streaming' || streamingIdSet.has(qa.id)) activeIds.add(qa.id)
  }
  let completedToKeep = Math.max(0, MAX_QA_PAIRS - activeIds.size)
  const keep = new Array<boolean>(qaPairs.length).fill(false)
  for (let i = qaPairs.length - 1; i >= 0; i -= 1) {
    if (activeIds.has(qaPairs[i].id)) {
      keep[i] = true
    } else if (completedToKeep > 0) {
      keep[i] = true
      completedToKeep -= 1
    }
  }
  const cappedPairs = qaPairs.length > MAX_QA_PAIRS || activeIds.size > 0
    ? qaPairs.filter((_, index) => keep[index])
    : qaPairs
  const retainedIds = new Set(cappedPairs.map((qa) => qa.id))
  const cappedStreamingIds = Array.from(new Set(streamingIds)).filter((id) => retainedIds.has(id))
  const cappedCurrent = currentStreamingId && retainedIds.has(currentStreamingId)
    ? currentStreamingId
    : cappedStreamingIds.length > 0 ? cappedStreamingIds[cappedStreamingIds.length - 1] : null
  return {
    qaPairs: cappedPairs,
    streamingIds: cappedStreamingIds,
    currentStreamingId: cappedCurrent,
  }
}

function removeOldestTail(map: Record<number, string>, maxEntries: number): Record<number, string> {
  const keys = Object.keys(map)
  const overflow = keys.length - maxEntries
  if (overflow <= 0) return map
  const dropped = new Set(keys.slice(0, overflow))
  const next: Record<number, string> = {}
  for (const k of keys.slice(overflow)) {
    if (!dropped.has(k)) next[Number(k)] = map[Number(k)]
  }
  return next
}

function normalizeVisionVerify(raw: unknown): QAPair['visionVerify'] | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const data = raw as { verdict?: unknown; reason?: unknown }
  const verdict = String(data.verdict || '').toUpperCase()
  if (verdict !== 'PASS' && verdict !== 'FAIL' && verdict !== 'UNKNOWN') return undefined
  return {
    verdict,
    reason: String(data.reason ?? ''),
  }
}

function _scheduleChunkFlush(set: (fn: (s: RootState) => Partial<RootState>) => void) {
  if (_chunkFlushTimer !== null) return
  _chunkFlushTimer = setTimeout(() => {
    _chunkFlushTimer = null
    const pending = new Map(_chunkBuffer)
    _chunkBuffer.clear()
    if (pending.size === 0) return
    set((s) => {
      const activeStreamingIds = new Set(s.streamingIds)
      return {
        qaPairs: s.qaPairs.map((qa) => {
          const buf = pending.get(qa.id)
          if (!buf || qa.status !== 'streaming' || !activeStreamingIds.has(qa.id)) return qa
          return {
            ...qa,
            thinkContent: buf.think ? qa.thinkContent + buf.think : qa.thinkContent,
            answer: buf.answer ? qa.answer + buf.answer : qa.answer,
            isThinking: buf.answer ? false : buf.think ? true : qa.isThinking,
          }
        }),
      }
    })
  }, CHUNK_THROTTLE_MS)
}

export interface InterviewSliceState {
  isRecording: boolean
  isPaused: boolean
  audioLevel: number
  isTranscribing: boolean
  transcriptions: string[]
  transcriptionPartial: string
  candidateTranscriptions: string[]
  qaPairs: QAPair[]
  translations: Record<number, string>
  translationErrors: number[]
  streamingIds: string[]
  currentStreamingId: string | null
}

export interface InterviewSliceActions {
  setRecording: (v: boolean) => void
  setPaused: (v: boolean) => void
  setAudioLevel: (v: number) => void
  setTranscribing: (v: boolean) => void
  addTranscription: (text: string) => void
  setTranscriptionPartial: (text: string | null) => void
  addCandidateTranscription: (text: string, meta?: { segmentId?: string; isFinal?: boolean }) => void
  setTranslation: (seq: number, text: string) => void
  markTranslationError: (seq: number) => void
  startAnswer: (
    id: string,
    question: string,
    meta?: { source?: string; modelName?: string },
  ) => void
  appendThinkChunk: (id: string, chunk: string) => void
  appendAnswerChunk: (id: string, chunk: string) => void
  finalizeAnswer: (
    id: string,
    question: string,
    answer: string,
    thinkContent?: string,
    modelName?: string,
    firstTokenMs?: number,
    totalMs?: number,
  ) => void
  cancelAnswer: (id: string) => void
  errorAnswer: (id: string, message: string) => void
  setVisionVerify: (id: string, verdict: 'PASS' | 'FAIL' | 'UNKNOWN', reason: string) => void
  setInitData: (data: InitPayload) => void
  clearSession: () => void
}

export type InterviewSlice = InterviewSliceState & InterviewSliceActions

export const createInterviewSlice: StateCreator<RootState, [], [], InterviewSlice> = (set) => ({
  isRecording: false,
  isPaused: false,
  audioLevel: 0,
  isTranscribing: false,
  transcriptions: [],
  transcriptionPartial: '',
  candidateTranscriptions: [],
  qaPairs: [],
  translations: {},
  translationErrors: [],
  streamingIds: [],
  currentStreamingId: null,

  setRecording: (v) => set({ isRecording: v }),
  setPaused: (v) => set({ isPaused: v }),
  setAudioLevel: (v) => set({ audioLevel: v }),
  setTranscribing: (v) => set({ isTranscribing: v }),
  addTranscription: (text) => set((s) => ({
    transcriptions: takeTail([...s.transcriptions, text], MAX_TRANSCRIPTIONS),
  })),
  // 豆包流式部分结果：null/空清空（段结束/取消），否则覆盖显示当前正在说的话。
  setTranscriptionPartial: (text) => set({ transcriptionPartial: text || '' }),
  addCandidateTranscription: (text, meta) => set((s) => {
    const segmentId = meta?.segmentId || null
    if (segmentId) {
      const existingIndex = _candidateSegmentIds.lastIndexOf(segmentId)
      if (existingIndex >= 0 && existingIndex < s.candidateTranscriptions.length) {
        const next = [...s.candidateTranscriptions]
        next[existingIndex] = text
        return { candidateTranscriptions: next }
      }
    }
    if (s.candidateTranscriptions[s.candidateTranscriptions.length - 1] === text) {
      return { candidateTranscriptions: s.candidateTranscriptions }
    }
    const nextTranscriptions = [...s.candidateTranscriptions, text]
    const nextSegmentIds = [..._candidateSegmentIds, segmentId]
    const overflow = Math.max(0, nextTranscriptions.length - MAX_CANDIDATE_TRANSCRIPTIONS)
    _candidateSegmentIds = overflow > 0 ? nextSegmentIds.slice(overflow) : nextSegmentIds
    return {
      candidateTranscriptions: overflow > 0
        ? nextTranscriptions.slice(overflow)
        : nextTranscriptions,
    }
  }),

  setTranslation: (seq, text) => set((s) => {
    const next = { ...s.translations }
    next[seq] = text
    return {
      translations: removeOldestTail(next, MAX_TRANSLATIONS),
      translationErrors: s.translationErrors.filter((x) => x !== seq),
    }
  }),
  markTranslationError: (seq) => set((s) => {
    const next = s.translationErrors.includes(seq)
      ? s.translationErrors
      : [...s.translationErrors, seq]
    return {
      translationErrors: takeTail(next, MAX_TRANSLATIONS),
    }
  }),

  startAnswer: (id, question, meta) =>
    set((s) => {
      const existing = s.qaPairs.find((qa) => qa.id === id)
      if (existing) {
        if (existing.status !== 'streaming') {
          return capQaPairs(s.qaPairs, s.streamingIds, s.currentStreamingId)
        }
        const streamingIds = s.streamingIds.includes(id) ? s.streamingIds : [...s.streamingIds, id]
        return capQaPairs(
          s.qaPairs.map((qa) =>
            qa.id === id
              ? {
                  ...qa,
                  question,
                  questionSource: meta?.source ?? qa.questionSource,
                  modelLabel: meta?.modelName ?? qa.modelLabel,
                }
              : qa,
          ),
          streamingIds,
          id,
        )
      }
      const streamingIds = [...s.streamingIds, id]
      return capQaPairs([
        ...s.qaPairs,
        {
          id,
          question,
          answer: '',
          thinkContent: '',
          isThinking: false,
          timestamp: Date.now() / 1000,
          questionSource: meta?.source,
          modelLabel: meta?.modelName,
          status: 'streaming' as QAStatus,
        },
      ], streamingIds, id)
    }),

  appendThinkChunk: (id, chunk) => {
    const buf = _chunkBuffer.get(id) ?? { answer: '', think: '' }
    buf.think += chunk
    _chunkBuffer.set(id, buf)
    _scheduleChunkFlush(set)
  },

  appendAnswerChunk: (id, chunk) => {
    const buf = _chunkBuffer.get(id) ?? { answer: '', think: '' }
    buf.answer += chunk
    _chunkBuffer.set(id, buf)
    _scheduleChunkFlush(set)
  },

  finalizeAnswer: (id, question, answer, thinkContent, modelName, firstTokenMs, totalMs) => {
    _chunkBuffer.delete(id)
    set((s) => {
      const next = s.streamingIds.filter((x) => x !== id)
      const existing = s.qaPairs.some((qa) => qa.id === id)
      const qaPairs = existing
        ? s.qaPairs.map((qa) =>
            qa.id === id
              ? {
                  ...qa,
                  question,
                  answer,
                  thinkContent: thinkContent ?? qa.thinkContent,
                  isThinking: false,
                  modelLabel: modelName ?? qa.modelLabel,
                  firstTokenMs: firstTokenMs ?? qa.firstTokenMs,
                  totalMs: totalMs ?? qa.totalMs,
                  status: 'done' as QAStatus,
                }
              : qa,
          )
        : [
            ...s.qaPairs,
            {
              id,
              question,
              answer,
              thinkContent: thinkContent ?? '',
              isThinking: false,
              timestamp: Date.now() / 1000,
              modelLabel: modelName,
              firstTokenMs,
              totalMs,
              status: 'done' as QAStatus,
            },
          ]
      return capQaPairs(qaPairs, next, next.length ? next[next.length - 1] : null)
    })
  },

  cancelAnswer: (id) => {
    _chunkBuffer.delete(id)
    set((s) => {
      const next = s.streamingIds.filter((x) => x !== id)
      return capQaPairs(
        s.qaPairs.map((qa) =>
          qa.id === id ? { ...qa, isThinking: false, status: 'cancelled' as QAStatus } : qa,
        ),
        next,
        next.length ? next[next.length - 1] : null,
      )
    })
  },

  errorAnswer: (id, message) => {
    _chunkBuffer.delete(id)
    set((s) => {
      const next = s.streamingIds.filter((x) => x !== id)
      return capQaPairs(
        s.qaPairs.map((qa) =>
          qa.id === id
            ? { ...qa, isThinking: false, status: 'error' as QAStatus, errorMessage: message }
            : qa,
        ),
        next,
        next.length ? next[next.length - 1] : null,
      )
    })
  },

  setVisionVerify: (id, verdict, reason) =>
    set((s) => ({
      qaPairs: s.qaPairs.map((qa) =>
        qa.id === id ? { ...qa, visionVerify: { verdict, reason } } : qa,
      ),
    })),

  setInitData: (data) => {
    _chunkBuffer.clear()
    const candidateSegments = Array.isArray(data.candidate_answer_segments)
      ? data.candidate_answer_segments
      : []
    const restoredCandidatePairs: Array<{ text: string; segmentId: string | null }> = candidateSegments.length > 0
      ? candidateSegments
          .map((segment: any) => ({
            text: String(segment?.text ?? '').trim(),
            segmentId: segment?.segment_id ? String(segment.segment_id) : null,
          }))
          .filter((segment: { text: string; segmentId: string | null }) => Boolean(segment.text))
      : (data.candidate_transcriptions ?? [])
          .map((text: unknown) => ({ text: String(text ?? '').trim(), segmentId: null }))
          .filter((segment: { text: string; segmentId: string | null }) => Boolean(segment.text))
    const restoredCandidatePairsTail = takeTail(restoredCandidatePairs, MAX_CANDIDATE_TRANSCRIPTIONS)
    const restoredCandidateTranscriptions = restoredCandidatePairsTail.map((segment) => segment.text)
    _candidateSegmentIds = restoredCandidatePairsTail.map((segment) => segment.segmentId)
    if (_chunkFlushTimer !== null) {
      clearTimeout(_chunkFlushTimer)
      _chunkFlushTimer = null
    }
    const baseQaPairs: QAPair[] = (data.qa_pairs ?? []).map(
      (qa: Partial<QAPair> & { id: string; question: string; answer: string }) => {
        const visionVerify = normalizeVisionVerify((qa as any).visionVerify ?? (qa as any).vision_verify)
        return {
          ...qa,
          thinkContent: qa.thinkContent ?? '',
          isThinking: false,
          timestamp: qa.timestamp ?? Date.now() / 1000,
          questionSource: (qa as any).source ?? qa.questionSource,
          modelLabel: (qa as any).model_name ?? qa.modelLabel,
          status: qa.status ?? 'done' as QAStatus,
          ...(visionVerify ? { visionVerify } : {}),
        }
      },
    )
    const rawStreaming = Array.isArray(data.streaming_answers) ? data.streaming_answers : []
    const seenStreamingIds = new Set<string>()
    const hydratedStreaming: QAPair[] = []
    for (const item of rawStreaming) {
      const id = typeof item?.id === 'string' ? item.id : ''
      if (!id || seenStreamingIds.has(id)) continue
      seenStreamingIds.add(id)
      const answerText = typeof item.answer === 'string' ? item.answer : ''
      const thinkText = typeof item.think === 'string' ? item.think : ''
      hydratedStreaming.push({
        id,
        question: typeof item.question === 'string' ? item.question : '',
        answer: answerText,
        thinkContent: thinkText,
        isThinking: Boolean(thinkText) && !answerText,
        timestamp: Date.now() / 1000,
        questionSource: item.source,
        modelLabel: item.model_name,
        status: 'streaming',
      })
    }
    const streamingIds = hydratedStreaming.map((qa) => qa.id)
    const capped = capQaPairs(
      [
        ...baseQaPairs.filter((qa) => !seenStreamingIds.has(qa.id)),
        ...hydratedStreaming,
      ],
      streamingIds,
      streamingIds.length > 0 ? streamingIds[streamingIds.length - 1] : null,
    )
    set({
      transcriptions: takeTail(data.transcriptions ?? [], MAX_TRANSCRIPTIONS),
      translations: {},
      translationErrors: [],
      candidateTranscriptions: restoredCandidateTranscriptions,
      qaPairs: capped.qaPairs,
      currentStreamingId: capped.currentStreamingId,
      streamingIds: capped.streamingIds,
      isRecording: data.is_recording ?? false,
      isPaused: data.is_paused ?? false,
      sttLoaded: data.stt_loaded ?? false,
      candidateSttLoaded: false,
      candidateSttLoading: false,
      candidateSttProvider: '',
    })
  },

  clearSession: () => {
    _chunkBuffer.clear()
    _candidateSegmentIds = []
    if (_chunkFlushTimer !== null) {
      clearTimeout(_chunkFlushTimer)
      _chunkFlushTimer = null
    }
    set({
      transcriptions: [],
      transcriptionPartial: '',
      candidateTranscriptions: [],
      qaPairs: [],
      translations: {},
      translationErrors: [],
      currentStreamingId: null,
      streamingIds: [],
      isPaused: false,
      candidateSttLoaded: false,
      candidateSttLoading: false,
      candidateSttProvider: '',
    })
  },
})
