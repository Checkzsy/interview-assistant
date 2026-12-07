import { useEffect, useRef } from 'react'
import { useInterviewStore } from '@/stores/configStore'
import { useUiPrefsStore } from '@/stores/uiPrefsStore'
import { useInterviewWS } from '@/hooks/useInterviewWS'
import AnswerMarkdownContent from './AnswerMarkdownContent'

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
  const scrollRef = useRef<HTMLDivElement>(null)
  const followRef = useRef(true)

  const latest = qaPairs.length > 0 ? qaPairs[qaPairs.length - 1] : null
  const answer = latest?.answer ?? ''
  const streaming = latest?.status === 'streaming'
  const prevQuestionIdRef = useRef<string | undefined>(latest?.id)

  // #root 是 overflow:hidden，本视图自身必须作为滚动容器，否则内容不可滚动。
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const onScroll = () => {
      followRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 80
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

  return (
    <div
      ref={scrollRef}
      data-testid="mobile-answer-view"
      className="h-dvh overflow-y-auto overscroll-contain bg-bg-primary text-text-primary"
    >
      <header className="sticky top-0 z-10 flex items-center justify-between border-b border-border-subtle bg-bg-primary/95 px-4 py-3 backdrop-blur">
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

      <main className="space-y-4 px-4 py-5">
        {!latest && (
          <p data-testid="mobile-answer-empty" className="py-16 text-center text-sm text-text-muted">
            等待面试官提问…
          </p>
        )}

        {latest && (
          <>
            <section className="space-y-1.5">
              <h2 className="text-[11px] font-semibold uppercase tracking-wider text-text-muted">
                问题
              </h2>
              <p data-testid="mobile-answer-question" className="text-base font-medium leading-relaxed">
                {latest.question || '（正在识别问题…）'}
              </p>
            </section>

            <section className="space-y-1.5">
              <h2 className="text-[11px] font-semibold uppercase tracking-wider text-text-muted">
                回答
              </h2>
              {answer ? (
                <div data-testid="mobile-answer-body">
                  <AnswerMarkdownContent answer={answer} colorScheme={colorScheme} stream={streaming} />
                </div>
              ) : latest.status === 'error' ? (
                <p className="text-sm text-red-400">{latest.errorMessage || '回答生成失败'}</p>
              ) : (
                <p data-testid="mobile-answer-pending" className="text-sm text-text-muted">
                  {latest.isThinking ? '思考中…' : '生成中…'}
                </p>
              )}
            </section>
          </>
        )}
      </main>
    </div>
  )
}
