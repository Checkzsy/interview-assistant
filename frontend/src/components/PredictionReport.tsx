import { useEffect, useRef, useState } from 'react'
import {
  api,
  getErrorMessage,
  type PredictionReportDetail,
  type PredictionReportSummary,
} from '@/lib/api'

const DIFFICULTY_LABELS = { easy: '简单', medium: '中等', hard: '困难' } as const

export default function PredictionReport() {
  const [jdText, setJdText] = useState('')
  const [history, setHistory] = useState<PredictionReportSummary[]>([])
  const [report, setReport] = useState<PredictionReportDetail | null>(null)
  const [historyLoading, setHistoryLoading] = useState(true)
  const [generating, setGenerating] = useState(false)
  const [loadingId, setLoadingId] = useState<string | null>(null)
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [error, setError] = useState('')
  const historyRevision = useRef(0)
  const deletedIds = useRef(new Set<string>())
  const busy = generating || loadingId !== null || deletingId !== null

  useEffect(() => {
    let active = true
    const revision = historyRevision.current
    api.predictionList(50).then(({ items }) => {
      if (active) {
        setHistory((current) => {
          const knownIds = new Set(current.map((item) => item.id))
          return [...current, ...items.filter((item) => !knownIds.has(item.id))]
            .filter((item) => !deletedIds.current.has(item.id)).slice(0, 50)
        })
      }
    }).catch((failure: unknown) => {
      if (active && historyRevision.current === revision) setError(getErrorMessage(failure))
    }).finally(() => {
      if (active) setHistoryLoading(false)
    })
    return () => { active = false }
  }, [])

  async function generate() {
    const jd = jdText.trim()
    if (!jd || busy) return
    if (jd.length < 20 || jd.length > 20000) {
      setError('岗位 JD 去除首尾空白后须为 20–20000 字符。')
      return
    }
    setError('')
    setGenerating(true)
    try {
      const result = await api.predictionGenerate(jd)
      historyRevision.current += 1
      setReport(result)
      const item: PredictionReportSummary = {
        id: result.id,
        created_at: result.created_at,
        model: result.model,
        title: result.title,
        summary: result.summary,
        question_count: result.questions.length,
      }
      setHistory((current) => [item, ...current.filter((entry) => entry.id !== item.id)].slice(0, 50))
    } catch (failure) {
      setError(getErrorMessage(failure))
    } finally {
      setGenerating(false)
    }
  }

  async function loadReport(id: string) {
    if (busy) return
    setError('')
    setLoadingId(id)
    try {
      const result = await api.predictionGet(id)
      setReport(result)
      setJdText(result.jd_text)
    } catch (failure) {
      setError(getErrorMessage(failure))
    } finally {
      setLoadingId(null)
    }
  }

  async function deleteReport(id: string) {
    if (busy) return
    setError('')
    setDeletingId(id)
    try {
      await api.predictionDelete(id)
      deletedIds.current.add(id)
      historyRevision.current += 1
      setHistory((current) => current.filter((item) => item.id !== id))
      setReport((current) => current?.id === id ? null : current)
    } catch (failure) {
      setError(getErrorMessage(failure))
    } finally {
      setDeletingId(null)
    }
  }

  return (
    <div className="flex-1 min-h-0 overflow-auto custom-scrollbar bg-bg-primary p-4 md:p-6">
      <div className="mx-auto max-w-6xl">
        <h1 className="text-xl font-semibold text-text-primary">押题报告</h1>
        <p className="mt-1 text-sm text-text-muted">粘贴岗位 JD，结合当前简历生成 8–12 道面试押题与回答要点。</p>
        {error && <div role="alert" className="mt-4 rounded-xl border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-500 whitespace-pre-wrap">{error}</div>}
        <div className="mt-5 grid grid-cols-1 gap-5 xl:grid-cols-[minmax(320px,0.9fr)_minmax(0,1.1fr)]">
          <aside className="min-w-0 space-y-5">
            <section className="rounded-2xl border border-bg-hover/40 bg-bg-secondary/80 p-4 md:p-5">
              <label htmlFor="prediction-jd" className="text-sm font-medium text-text-primary">岗位 JD</label>
              <textarea
                id="prediction-jd"
                value={jdText}
                onChange={(event) => setJdText(event.target.value)}
                rows={11}
                maxLength={20000}
                placeholder="粘贴岗位职责、技能要求和任职资格（至少 20 字）"
                className="mt-3 w-full resize-y rounded-xl border border-bg-hover/60 bg-bg-primary p-3 text-sm text-text-primary outline-none focus:border-accent-blue"
              />
              <div className="mt-2 flex items-center justify-between gap-3">
                <span className="text-xs text-text-muted">{jdText.trim().length} / 20000 字</span>
                <button
                  type="button"
                  onClick={() => void generate()}
                  disabled={!jdText.trim() || busy}
                  className="rounded-xl bg-accent-blue px-4 py-2 text-sm font-medium text-white disabled:opacity-40"
                >{generating ? '生成中…' : '生成押题报告'}</button>
              </div>
              <p className="mt-3 text-xs text-text-muted">使用设置中的当前模型和简历；历史报告最多保留最近 50 份。</p>
            </section>
            <section className="rounded-2xl border border-bg-hover/40 bg-bg-secondary/80 p-4 md:p-5">
              <h2 className="text-sm font-medium text-text-primary">历史报告</h2>
              {historyLoading && <p role="status" className="mt-3 text-sm text-text-muted">加载历史报告中…</p>}
              {!historyLoading && history.length === 0 && <p className="mt-3 text-sm text-text-muted">暂无历史报告</p>}
              <ul className="mt-3 space-y-2">
                {history.map((item) => (
                  <li key={item.id} className={`flex items-center gap-2 rounded-xl border p-2 ${report?.id === item.id ? 'border-accent-blue/50 bg-accent-blue/5' : 'border-bg-hover/40'}`}>
                    <button
                      type="button"
                      aria-label={`查看 ${item.title}`}
                      aria-pressed={report?.id === item.id}
                      disabled={busy}
                      onClick={() => void loadReport(item.id)}
                      className="min-w-0 flex-1 text-left disabled:opacity-50"
                    >
                      <span className="block truncate text-sm text-text-primary">{loadingId === item.id ? '加载中…' : item.title}</span>
                      <span className="mt-1 block text-xs text-text-muted">{new Date(item.created_at * 1000).toLocaleString()} · {item.question_count} 题</span>
                    </button>
                    <button
                      type="button"
                      aria-label={`删除 ${item.title}`}
                      disabled={busy}
                      onClick={() => void deleteReport(item.id)}
                      className="shrink-0 rounded-lg px-2 py-1 text-xs text-text-muted hover:text-red-500 disabled:opacity-40"
                    >{deletingId === item.id ? '删除中…' : '删除'}</button>
                  </li>
                ))}
              </ul>
            </section>
          </aside>
          <section aria-label="报告详情" aria-busy={generating || loadingId !== null} className="min-w-0 rounded-2xl border border-bg-hover/40 bg-bg-secondary/80 p-4 md:p-5">
            {report ? (
              <>
                <h2 className="text-lg font-semibold text-text-primary">{report.title}</h2>
                <p className="mt-2 text-xs text-text-muted">{new Date(report.created_at * 1000).toLocaleString()} · {report.model} · {report.questions.length} 题</p>
                <p className="mt-4 whitespace-pre-wrap text-sm leading-6 text-text-secondary">{report.summary}</p>
                <ol className="mt-5 space-y-4">
                  {report.questions.map((question) => (
                    <li key={question.ord} className="rounded-xl border border-bg-hover/40 bg-bg-primary/60 p-4">
                      <div className="mb-2 flex flex-wrap gap-2 text-xs text-text-muted">
                        <span>第 {question.ord} 题</span>
                        <span className="rounded bg-accent-blue/10 px-2 text-accent-blue">{question.category}</span>
                        <span>{DIFFICULTY_LABELS[question.difficulty]}</span>
                      </div>
                      <h3 className="whitespace-pre-wrap break-words text-sm font-medium leading-6 text-text-primary">{question.question}</h3>
                      <ul className="mt-3 list-disc space-y-2 pl-5 text-sm leading-6 text-text-secondary">
                        {question.points.map((point, index) => <li key={index} className="whitespace-pre-wrap break-words">{point}</li>)}
                      </ul>
                    </li>
                  ))}
                </ol>
              </>
            ) : (
              <div role="status" className="flex min-h-64 items-center justify-center text-center text-sm text-text-muted">
                {generating ? '正在结合岗位与简历生成报告…' : loadingId ? '加载报告中…' : '生成一份押题报告，或从左侧历史记录中选择查看。'}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  )
}
