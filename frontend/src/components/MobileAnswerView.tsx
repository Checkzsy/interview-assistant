import { Suspense, lazy, useEffect, useRef, useState } from 'react'
import { AlertTriangle, Ban, Camera } from 'lucide-react'
import { useInterviewStore } from '@/stores/configStore'
import { useUiPrefsStore } from '@/stores/uiPrefsStore'
import type { MobileAnswerFontSize } from '@/stores/uiPrefsStore'
import { useInterviewWS } from '@/hooks/useInterviewWS'
import AnswerRefineActions from './AnswerRefineActions'
import { api } from '@/lib/api'

const AnswerMarkdownContent = lazy(() => import('./AnswerMarkdownContent'))

const FONT_SIZE_STEPS: MobileAnswerFontSize[] = [15, 16, 18]

/**
 * 手机端答题专用视图（`?view=answer`）。
 *
 * 只复用 WS 与面试 store，不挂载 App 主界面，因此不会调用 useAppBootstrap、
 * 也不会请求携带 STT 密钥的 /api/config。WS 的 init 帧自带问答快照，
 * 晚加入的手机能直接看到当前进度。
 */
export default function MobileAnswerView() {
  useInterviewWS()
  const qaPairs = useInterviewStore((s) => s.qaPairs)
  const wsConnected = useInterviewStore((s) => s.wsConnected)
  const colorScheme = useUiPrefsStore((s) => s.colorScheme)
  const fontSize = useUiPrefsStore((s) => s.mobileAnswerFontSize)
  const setFontSize = useUiPrefsStore((s) => s.setMobileAnswerFontSize)
  const scrollRef = useRef<HTMLDivElement>(null)
  const followRef = useRef(true)
  const [immersive, setImmersive] = useState(false)
  const [showJumpToLatest, setShowJumpToLatest] = useState(false)
  const [capturing, setCapturing] = useState(false)
  const [captureError, setCaptureError] = useState('')

  const handleCapture = async () => {
    if (capturing) return
    setCapturing(true)
    setCaptureError('')
    try {
      await api.askFromServerScreen()
    } catch (error) {
      setCaptureError(error instanceof Error ? error.message : '电脑截屏失败')
    } finally {
      setCapturing(false)
    }
  }

  const latest = qaPairs.length > 0 ? qaPairs[qaPairs.length - 1] : null
  const history = qaPairs.slice(0, -1).slice(-5).reverse()
  const answer = latest?.answer ?? ''
  const latestStatus = latest?.status ?? (answer ? 'done' : 'streaming')
  const streaming = latest?.status === 'streaming'
  const prevQuestionIdRef = useRef<string | undefined>(latest?.id)
  const stepIndex = FONT_SIZE_STEPS.indexOf(fontSize)

  // #root 是 overflow:hidden，本视图自身必须作为滚动容器，否则内容不可滚动。
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const onScroll = () => {
      const distance = el.scrollHeight - el.scrollTop - el.clientHeight
      followRef.current = distance <= 80
      setShowJumpToLatest(distance > 80)
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => el.removeEventListener('scroll', onScroll)
  }, [])

  useEffect(() => {
    if (latest?.id !== prevQuestionIdRef.current) {
      prevQuestionIdRef.current = latest?.id
      followRef.current = true
    }
    const el = scrollRef.current
    if (!followRef.current || !el) return
    const frame = requestAnimationFrame(() => {
      el.scrollTop = el.scrollHeight
    })
    return () => cancelAnimationFrame(frame)
  }, [latest?.id, answer])

  const jumpToLatest = () => {
    followRef.current = true
    setShowJumpToLatest(false)
    const el = scrollRef.current
    if (!el) return
    requestAnimationFrame(() => {
      el.scrollTop = el.scrollHeight
    })
  }

  return (
    <div
      ref={scrollRef}
      data-testid="mobile-answer-view"
      className="h-dvh overflow-y-auto overflow-x-hidden overscroll-contain bg-bg-primary text-text-primary"
    >
      {!immersive && (
        <header
          data-testid="mobile-answer-header"
          className="sticky top-0 z-10 flex items-center justify-between border-b border-bg-tertiary bg-bg-primary/95 px-4 py-3 backdrop-blur"
        >
          <span className="text-sm font-semibold">答题视图</span>
          <span className="flex items-center gap-3 text-xs text-text-muted">
            <span data-testid="mobile-answer-connection" className="flex items-center gap-1.5">
              <span
                className={`h-2 w-2 rounded-full ${wsConnected ? 'bg-emerald-500' : 'bg-amber-500'}`}
              />
              {wsConnected ? '已连接' : '未连接'}
            </span>
            <a className="text-accent-blue" href="/">
              完整界面
            </a>
          </span>
        </header>
      )}

      <main className="space-y-4 px-4 py-5 md:grid md:grid-cols-2 md:items-start md:gap-6 md:space-y-0">
        <div data-testid="mobile-answer-question-column" className="space-y-4">
          {latest && (
            <>
              {history.length > 0 && (
                <section data-testid="mobile-answer-history" className="hidden space-y-1.5 md:block">
                  <h2 className="text-[11px] font-semibold uppercase tracking-wider text-text-muted">
                    历史问题
                  </h2>
                  <ul className="space-y-1.5">
                    {history.map((item) => (
                      <li key={item.id} className="truncate text-xs text-text-muted">
                        {item.question}
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              <section className="space-y-1.5">
                <h2 className="text-[11px] font-semibold uppercase tracking-wider text-text-muted">
                  问题
                </h2>
                <p
                  data-testid="mobile-answer-question"
                  className="font-medium"
                  style={{ fontSize: `${fontSize + 1}px`, lineHeight: 1.7 }}
                >
                  {latest.question || '（正在识别问题…）'}
                </p>
              </section>
            </>
          )}
        </div>

        <div data-testid="mobile-answer-answer-column" className="space-y-4">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1" role="group" aria-label="答题字号">
              <button
                type="button"
                aria-label="缩小字号"
                disabled={stepIndex <= 0}
                onClick={() => setFontSize(FONT_SIZE_STEPS[stepIndex - 1])}
                className="min-h-[32px] min-w-[32px] rounded-md border border-bg-tertiary bg-bg-secondary px-2 text-xs font-semibold text-text-secondary disabled:opacity-40"
              >
                A-
              </button>
              <span className="w-10 text-center text-[11px] tabular-nums text-text-muted">{fontSize}px</span>
              <button
                type="button"
                aria-label="放大字号"
                disabled={stepIndex >= FONT_SIZE_STEPS.length - 1}
                onClick={() => setFontSize(FONT_SIZE_STEPS[stepIndex + 1])}
                className="min-h-[32px] min-w-[32px] rounded-md border border-bg-tertiary bg-bg-secondary px-2 text-xs font-semibold text-text-secondary disabled:opacity-40"
              >
                A+
              </button>
            </div>
            {immersive ? (
              <button
                type="button"
                aria-label="退出沉浸模式"
                onClick={() => setImmersive(false)}
                className="min-h-[32px] rounded-md border border-bg-tertiary bg-bg-secondary px-3 text-xs font-medium text-accent-blue"
              >
                退出全屏
              </button>
            ) : (
              <button
                type="button"
                aria-label="进入沉浸模式"
                aria-pressed={false}
                onClick={() => setImmersive(true)}
                className="min-h-[32px] rounded-md border border-bg-tertiary bg-bg-secondary px-3 text-xs font-medium text-text-secondary"
              >
                沉浸阅读
              </button>
            )}
          </div>

          <button
            type="button"
            aria-label="电脑截屏"
            disabled={capturing}
            onClick={handleCapture}
            className="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-md border border-bg-tertiary bg-bg-secondary px-3 text-sm font-medium text-text-primary disabled:opacity-50"
          >
            <Camera className="h-4 w-4" aria-hidden="true" />
            {capturing ? '正在截取电脑屏幕…' : '电脑截屏'}
          </button>
          {captureError && (
            <p role="alert" className="text-xs text-accent-red">
              {captureError}
            </p>
          )}

          {!latest && (
            <p data-testid="mobile-answer-empty" className="py-16 text-center text-sm text-text-muted">
              等待面试官提问…
            </p>
          )}

          {latest && (
            <section className="space-y-1.5">
              <h2 className="text-[11px] font-semibold uppercase tracking-wider text-text-muted">
                回答
              </h2>
              {latestStatus === 'cancelled' ? (
                <div
                  data-testid="mobile-answer-cancelled"
                  className="flex items-start gap-2 rounded-md border border-bg-tertiary bg-bg-secondary/60 px-3 py-2.5 text-sm text-text-secondary"
                >
                  <Ban className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                  <div className="space-y-1">
                    <p className="font-medium text-text-primary">已取消</p>
                    <p className="text-xs text-text-muted">已取消的回答不保留正文，以免被误认为完整答案。</p>
                    <a href="/" className="inline-block text-xs font-medium text-accent-blue">
                      打开完整界面重新提问
                    </a>
                  </div>
                </div>
              ) : latestStatus === 'error' ? (
                <>
                  <div
                    data-testid="mobile-answer-error"
                    role="alert"
                    className="flex items-start gap-2 rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2.5 text-sm text-red-400"
                  >
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                    <div className="space-y-1">
                      <p className="font-medium">
                        {answer ? '回答中断，以下为部分内容' : '回答生成失败'}
                      </p>
                      <p className="text-xs">{latest.errorMessage || '回答生成失败'}</p>
                      <a href="/" className="inline-block text-xs font-medium text-accent-blue">
                        打开完整界面重新提问
                      </a>
                    </div>
                  </div>
                  {answer ? (
                    <div
                      data-testid="mobile-answer-body"
                      style={{ fontSize: `${fontSize}px`, lineHeight: 1.7 }}
                    >
                      <Suspense fallback={<span className="whitespace-pre-wrap">{answer}</span>}>
                        <AnswerMarkdownContent
                          answer={answer}
                          colorScheme={colorScheme}
                          stream={streaming}
                          fontSizePx={fontSize}
                        />
                      </Suspense>
                    </div>
                  ) : null}
                </>
              ) : answer ? (
                <div
                  data-testid="mobile-answer-body"
                  style={{ fontSize: `${fontSize}px`, lineHeight: 1.7 }}
                >
                  <Suspense fallback={<span className="whitespace-pre-wrap">{answer}</span>}>
                    <AnswerMarkdownContent
                      answer={answer}
                      colorScheme={colorScheme}
                      stream={streaming}
                      fontSizePx={fontSize}
                    />
                  </Suspense>
                </div>
              ) : (
                <p data-testid="mobile-answer-pending" className="text-sm text-text-muted">
                  {latest.isThinking ? '思考中…' : '生成中…'}
                </p>
              )}
              <AnswerRefineActions key={latest.id} qa={latest} isStreaming={streaming} />
            </section>
          )}
        </div>
      </main>

      {showJumpToLatest && (
        <button
          type="button"
          aria-label="回到最新"
          onClick={jumpToLatest}
          className="fixed bottom-6 right-4 z-20 rounded-full border border-bg-tertiary bg-bg-secondary/95 px-4 py-2 text-xs font-medium text-accent-blue shadow-lg backdrop-blur"
        >
          回到最新
        </button>
      )}
    </div>
  )
}
