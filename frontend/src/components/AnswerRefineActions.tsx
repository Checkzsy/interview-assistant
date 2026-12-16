import { useEffect, useState } from 'react'
import { Loader2, RefreshCw, Square, Volume2 } from 'lucide-react'
import type { QAPair } from '@/stores/slices/types'
import { api } from '@/lib/api'
import {
  isAnswerSpeechSpeaking,
  isSpeechSupported,
  stopAnswerSpeech,
  subscribeAnswerSpeech,
  toggleAnswerSpeech,
} from '@/lib/answerSpeech'

type RefineAction = 'shorter' | 'conversational' | 'structured' | 'regenerate'

const REFINE_BUTTONS: { action: RefineAction; label: string }[] = [
  { action: 'shorter', label: '更简洁' },
  { action: 'conversational', label: '更口语' },
  { action: 'structured', label: '更结构化' },
  { action: 'regenerate', label: '重新生成' },
]

type Props = {
  qa: QAPair
  isStreaming?: boolean
  className?: string
}

export default function AnswerRefineActions({ qa, isStreaming = false, className = '' }: Props) {
  const [speaking, setSpeaking] = useState(isAnswerSpeechSpeaking(qa.id))
  const [refining, setRefining] = useState<RefineAction | null>(null)
  const [refineError, setRefineError] = useState<string | null>(null)
  const [speechSupported, setSpeechSupported] = useState(isSpeechSupported())

  useEffect(() => subscribeAnswerSpeech(() => setSpeaking(isAnswerSpeechSpeaking(qa.id))), [qa.id])

  useEffect(() => {
    setRefining(null)
    setRefineError(null)
  }, [qa.id])

  useEffect(() => {
    setSpeechSupported(isSpeechSupported())
    return () => {
      if (isAnswerSpeechSpeaking(qa.id)) stopAnswerSpeech()
    }
  }, [qa.id])

  const status = qa.status ?? (qa.answer ? 'done' : 'streaming')
  if (isStreaming || status !== 'done' || !qa.answer?.trim() || !qa.id) return null

  const handleRefine = async (action: RefineAction) => {
    if (refining) return
    setRefining(action)
    setRefineError(null)
    try {
      await api.refineAnswer(qa.id, action)
    } catch (err) {
      setRefineError(err instanceof Error ? err.message : '改写请求失败，请稍后重试')
    } finally {
      setRefining(null)
    }
  }

  return (
    <div className={`mt-2.5 pt-2 border-t border-bg-tertiary/30 space-y-1.5 ${className}`}>
      <div className="flex flex-wrap items-center gap-1.5">
        {speechSupported && (
          <button
            type="button"
            onClick={() => toggleAnswerSpeech(qa.id, qa.answer)}
            aria-pressed={speaking}
            className="inline-flex items-center gap-1 rounded-md border border-bg-hover/70 bg-bg-tertiary/40 px-2 py-1 text-[11px] text-text-secondary hover:text-text-primary hover:border-accent-blue/40 transition-colors"
          >
            {speaking ? <Square className="w-3 h-3" /> : <Volume2 className="w-3 h-3" />}
            {speaking ? '停止朗读' : '朗读答案'}
          </button>
        )}
        {REFINE_BUTTONS.map(({ action, label }) => (
          <button
            key={action}
            type="button"
            disabled={refining !== null}
            onClick={() => void handleRefine(action)}
            className="inline-flex items-center gap-1 rounded-md border border-bg-hover/70 bg-bg-tertiary/40 px-2 py-1 text-[11px] text-text-secondary hover:text-text-primary hover:border-accent-blue/40 transition-colors disabled:cursor-not-allowed disabled:opacity-50"
          >
            {refining === action ? <Loader2 className="w-3 h-3 animate-spin" /> : action === 'regenerate' ? <RefreshCw className="w-3 h-3" /> : null}
            {label}
          </button>
        ))}
      </div>
      {refineError && <p className="text-[11px] text-accent-red">{refineError}</p>}
    </div>
  )
}
