import { ChevronDown, ChevronRight, Shield, ShieldAlert, ShieldCheck } from 'lucide-react'
import type { ReviewTurn } from './types'
import type { ReviewSourceMeta } from './sourceMeta'

type TurnVisionVerify = {
  verdict: 'PASS' | 'FAIL' | 'UNKNOWN'
  reason: string
}

export function scoreTextClass(score: number): string {
  if (score >= 8) return 'text-green-500'
  if (score >= 6) return 'text-blue-500'
  if (score >= 4) return 'text-yellow-500'
  return 'text-red-500'
}

export function TurnCard({
  turn,
  expanded,
  sourceMeta,
  onToggle,
}: {
  turn: ReviewTurn
  expanded: boolean
  sourceMeta: ReviewSourceMeta
  onToggle: () => void
}) {
  const isWrittenExam = sourceMeta.kind === 'written_exam'
  const answerText = isWrittenExam
    ? (turn.reference_answer_text || turn.candidate_answer_text || '')
    : turn.candidate_answer_text
  const visionVerify = getTurnVisionVerify(turn)
  const improvementAdvice = getStringValue(turn.evidence?.improvement_advice)
  const followUpQuestions = getStringList(turn.evidence?.follow_up_questions).slice(0, 2)
  const evidenceTags = getStringList(turn.evidence?.tags).slice(0, 3)
  const hasActionEvidence = Boolean(improvementAdvice || followUpQuestions.length > 0 || evidenceTags.length > 0)
  const hasAnalysis =
    (turn.strengths && turn.strengths.length > 0) ||
    (turn.risks && turn.risks.length > 0) ||
    (turn.scorecard && Object.keys(turn.scorecard).length > 0) ||
    hasActionEvidence

  const avgScore = getTurnAvgScore(turn)
  const hasAsrCorrection = Boolean(
    !isWrittenExam &&
    turn.original_candidate_answer_text &&
    turn.original_candidate_answer_text !== turn.candidate_answer_text,
  )

  const scoreColor = avgScore !== null
    ? avgScore >= 8 ? 'text-green-500'
      : avgScore >= 6 ? 'text-blue-500'
      : avgScore >= 4 ? 'text-yellow-500'
      : 'text-red-500'
    : 'text-text-muted'

  return (
    <div className="border-t border-bg-hover/70">
      <button
        type="button"
        onClick={onToggle}
        className="flex w-full items-start gap-3 py-3 text-left transition-colors hover:bg-bg-tertiary/15"
      >
        <div className="mt-1 flex-shrink-0">
          {expanded ? (
            <ChevronDown className="h-4 w-4 text-text-muted" />
          ) : (
            <ChevronRight className="h-4 w-4 text-text-muted" />
          )}
        </div>
        <div className="min-w-0 flex-1">
          <div className="mb-1.5 flex items-center gap-2">
            <span className="text-xs font-semibold text-text-muted">第 {turn.seq} 题</span>
            {turn.is_partial && (
              <span className="text-[10px] font-medium text-yellow-500">
                部分录制
              </span>
            )}
            {visionVerify?.verdict === 'FAIL' && (
              <span className="rounded-full border border-yellow-500/30 bg-yellow-500/10 px-1.5 py-0.5 text-[10px] font-semibold text-yellow-500">
                截图自检风险
              </span>
            )}
          </div>
          <div className="text-sm text-text-primary leading-relaxed">{turn.question_text}</div>
        </div>
        {avgScore !== null && (
          <div className="flex-shrink-0 text-right">
            <span className={`text-xs font-semibold ${scoreColor}`}>{avgScore.toFixed(1)}</span>
          </div>
        )}
      </button>

      {expanded && (
        <div className="space-y-3 border-t border-bg-hover/40 py-3">
          {visionVerify && <TurnVisionVerifyNotice verify={visionVerify} />}
          <div>
            <h4 className="mb-2 text-xs font-semibold text-text-muted">{sourceMeta.answerHeading}</h4>
            {hasAsrCorrection && (
              <details className="mb-2 rounded-md border border-accent-blue/20 bg-accent-blue/5 px-3 py-2 text-xs">
                <summary className="cursor-pointer select-none font-semibold text-accent-blue">
                  ASR 已纠错，当前显示纠错后回答
                </summary>
                <div className="mt-2 whitespace-pre-wrap border-l border-bg-hover/80 pl-3 leading-relaxed text-text-muted">
                  原始转写：{turn.original_candidate_answer_text}
                </div>
              </details>
            )}
            <div className="whitespace-pre-wrap text-sm leading-relaxed text-text-primary">
              {answerText || sourceMeta.emptyAnswer}
            </div>
          </div>

          {turn.code_text && (
            <div>
              <h4 className="mb-2 text-xs font-semibold text-text-muted">代码</h4>
              <pre className="overflow-x-auto rounded-md border border-bg-hover/40 bg-bg-tertiary/80 p-3 text-xs">
                <code>{turn.code_text}</code>
              </pre>
            </div>
          )}

          {hasAnalysis && (
            <>
              {turn.scorecard && Object.keys(turn.scorecard).length > 0 && (
                <div>
                  <h4 className="mb-2 text-xs font-semibold text-text-muted">评分详情</h4>
                  <div className="grid gap-x-4 gap-y-1 sm:grid-cols-2">
                    {Object.entries(turn.scorecard).map(([key, score]) => {
                      const parsedScore = parseScoreValue(score)
                      const scoreTone = parsedScore !== null ? scoreTextClass(parsedScore) : 'text-text-muted'
                      const scoreLabel = parsedScore !== null ? parsedScore.toFixed(1) : String(score ?? '—')

                      return (
                        <div
                          key={key}
                          className="flex min-w-0 items-center justify-between gap-3 border-b border-bg-hover/50 py-1.5"
                        >
                          <span className="min-w-0 truncate text-xs text-text-secondary">{key}</span>
                          <span className={`text-sm font-semibold ${scoreTone}`}>{scoreLabel}</span>
                        </div>
                      )
                    })}
                  </div>
                </div>
              )}

              {turn.strengths && turn.strengths.length > 0 && (
                <div>
                  <h4 className="mb-2 text-xs font-semibold text-green-500">亮点</h4>
                  <ul className="space-y-1.5 border-l border-green-500/25 pl-3">
                    {turn.strengths.map((s, idx) => (
                      <li key={idx} className="text-sm leading-relaxed text-text-primary">
                        {s}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {turn.risks && turn.risks.length > 0 && (
                <div>
                  <h4 className="mb-2 text-xs font-semibold text-yellow-500">待改进</h4>
                  <ul className="space-y-1.5 border-l border-yellow-500/25 pl-3">
                    {turn.risks.map((r, idx) => (
                      <li key={idx} className="text-sm leading-relaxed text-text-primary">
                        {r}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {hasActionEvidence && (
                <div className="rounded-md border border-bg-hover/70 bg-bg-tertiary/35 px-3 py-2.5">
                  <h4 className="mb-2 text-xs font-semibold text-text-muted">复练建议</h4>
                  {improvementAdvice && (
                    <div className="text-sm leading-relaxed text-text-primary">{improvementAdvice}</div>
                  )}
                  {followUpQuestions.length > 0 && (
                    <ul className="mt-2 space-y-1.5 border-l border-accent-blue/25 pl-3">
                      {followUpQuestions.map((question, idx) => (
                        <li key={idx} className="text-sm leading-relaxed text-text-primary">
                          {question}
                        </li>
                      ))}
                    </ul>
                  )}
                  {evidenceTags.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {evidenceTags.map((tag) => (
                        <span key={tag} className="rounded border border-bg-hover bg-bg-primary/60 px-1.5 py-0.5 text-[10px] font-medium text-text-muted">
                          {tag}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </>
          )}

          {!hasAnalysis && (
            <div className="border-l border-bg-hover/80 pl-3 text-xs text-text-muted">
              {turn.analysis_status === 'pending'
                ? '等待分析'
                : turn.analysis_status === 'analyzing'
                  ? '分析中...'
                  : '暂无分析'}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function getTurnVisionVerify(turn: ReviewTurn): TurnVisionVerify | null {
  const raw = turn.evidence?.vision_verify
  if (!raw || typeof raw !== 'object') return null
  const data = raw as { verdict?: unknown; reason?: unknown }
  const verdict = String(data.verdict || '').toUpperCase()
  if (verdict !== 'PASS' && verdict !== 'FAIL' && verdict !== 'UNKNOWN') return null
  return {
    verdict,
    reason: String(data.reason ?? '').trim(),
  }
}

function TurnVisionVerifyNotice({ verify }: { verify: TurnVisionVerify }) {
  const meta = verify.verdict === 'PASS'
    ? {
        icon: ShieldCheck,
        label: '截图自检通过',
        className: 'border-green-500/25 bg-green-500/5 text-green-500',
      }
    : verify.verdict === 'FAIL'
      ? {
          icon: ShieldAlert,
          label: '截图自检不一致，请人工复核',
          className: 'border-yellow-500/30 bg-yellow-500/10 text-yellow-500',
        }
      : {
          icon: Shield,
          label: '截图自检无定论',
          className: 'border-bg-hover/70 bg-bg-tertiary/30 text-text-muted',
        }
  const Icon = meta.icon
  return (
    <div
      className={`flex items-start gap-2 rounded-md border px-3 py-2 text-xs leading-relaxed ${meta.className}`}
      role={verify.verdict === 'FAIL' ? 'alert' : 'status'}
    >
      <Icon className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
      <div className="min-w-0">
        <div className="font-semibold">{meta.label}</div>
        {verify.reason && (
          <div className="mt-0.5 break-words opacity-85">{verify.reason}</div>
        )}
      </div>
    </div>
  )
}

export function getTurnAvgScore(turn: ReviewTurn): number | null {
  if (!turn.scorecard || Object.keys(turn.scorecard).length === 0) return null
  const values = Object.values(turn.scorecard)
    .map(parseScoreValue)
    .filter((score): score is number => score !== null)
  if (values.length === 0) return null
  return values.reduce((a, b) => a + b, 0) / values.length
}

export function getStringValue(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

export function getStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean)
}

export function parseScoreValue(value: unknown): number | null {
  let score: number | null = null
  if (typeof value === 'number' && Number.isFinite(value)) {
    score = value
  } else if (typeof value === 'string') {
    const match = value.trim().match(/-?\d+(?:\.\d+)?/)
    if (match) {
      const parsed = Number(match[0])
      if (Number.isFinite(parsed)) score = parsed
    }
  }
  if (score === null || score < 0 || score > 10) return null
  return score
}
