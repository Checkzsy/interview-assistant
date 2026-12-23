import dayjs from 'dayjs'
import { X } from 'lucide-react'
import { useUiPrefsStore } from '@/stores/uiPrefsStore'
import { isLightColorScheme } from '@/lib/colorScheme'
import type { Application } from './types'
import type { ApplicationReviewItem } from './helpers'
import { StageBadge, isTerminalStage } from './stageConfig'

export default function ApplicationReviewsModal({
  app,
  items,
  loading,
  highlightedReviewId,
  onClose,
  onViewDetail,
}: {
  app: Application
  items: ApplicationReviewItem[]
  loading: boolean
  highlightedReviewId?: number | null
  onClose: () => void
  onViewDetail: (sessionId: number) => void
}) {
  const colorScheme = useUiPrefsStore((s) => s.colorScheme)
  const isLight = isLightColorScheme(colorScheme)
  const latestReviewAt = items[0]?.ended_at ?? items[0]?.started_at ?? null
  const latestScore = items[0]?.avg_score ?? null
  const scoredCount = items.filter((item) => item.avg_score != null).length
  const shortSampleCount = items.filter((item) => item.auto_sync_eligible === false).length
  const closedStage = isTerminalStage(app.stage)
  const latestReviewLabel = latestReviewAt != null
    ? dayjs.unix(Math.floor(latestReviewAt)).format('YYYY-MM-DD HH:mm')
    : '--'
  const latestScoreLabel = latestScore != null ? latestScore.toFixed(1) : '未出分'
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-0 sm:p-4 backdrop-blur-md">
      <div className="flex h-full w-full max-w-3xl flex-col overflow-hidden rounded-none border border-bg-hover bg-bg-secondary/95 shadow-2xl backdrop-blur-xl sm:h-auto sm:max-h-[82vh] sm:rounded-2xl animate-modal-pop-in">
        <div className="flex items-start justify-between gap-3 border-b border-bg-hover px-5 py-3.5">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-bold text-text-primary">关联复盘</h3>
              <StageBadge stage={app.stage} isLight={isLight} />
            </div>
            <p className="mt-1 truncate text-xs text-text-muted">
              {app.company} · {app.position || '岗位'}
              {app.city ? ` · ${app.city}` : ''}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-xl p-2 text-text-muted transition-all duration-150 active:scale-90 hover:bg-bg-hover hover:text-text-primary"
            aria-label="关闭"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-3 sm:p-4">
          {loading ? (
            <div className="py-10 text-center text-sm text-text-muted">加载中...</div>
          ) : items.length === 0 ? (
            <div className="border-l border-bg-hover/80 py-2 pl-3">
              <div className="text-sm font-semibold text-text-primary">暂无关联复盘</div>
              <div className="mt-1 text-xs text-text-muted">
                {closedStage ? '已结束，可手动补挂。' : '暂无复盘。'}
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              <div className="flex flex-col gap-1.5 border-b border-bg-hover/80 pb-3 lg:flex-row lg:items-center lg:justify-between">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-text-muted">
                  <span className="font-medium text-text-primary">{items.length} 场复盘</span>
                  {shortSampleCount > 0 ? (
                    <span>短样本 {shortSampleCount}</span>
                  ) : null}
                  <span>最近 {latestReviewLabel}</span>
                </div>
                <div className="flex flex-wrap items-center gap-3 text-xs text-text-muted">
                  <span>最近得分 <span className="font-semibold text-text-primary">{latestScoreLabel}</span></span>
                  <span>已出分 <span className="font-semibold text-text-primary">{scoredCount}</span></span>
                </div>
              </div>

              <div>
                {items.map((item, index) => {
                  const reviewAt = item.ended_at ?? item.started_at
                  const highlighted = highlightedReviewId != null && item.id === highlightedReviewId
                  return (
                    <div key={item.id} className="relative pl-6">
                      {index < items.length - 1 ? (
                        <div className="absolute left-[11px] top-8 h-[calc(100%-0.5rem)] w-px bg-bg-hover" aria-hidden />
                      ) : null}
                      <div className={`absolute left-0 top-5 h-3 w-3 rounded-full border-2 bg-bg-secondary ${
                        highlighted ? 'border-accent-blue' : 'border-bg-hover'
                      }`} aria-hidden />
                      <div className="border-b border-bg-hover/70 py-3">
                        <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <div className="text-sm font-semibold text-text-primary">
                                {item.title || item.company || item.role || `复盘 #${item.id}`}
                              </div>
                              <span className={`text-[11px] font-medium ${reviewStatusTone(item.status)}`}>
                                {reviewStatusLabel(item.status)}
                              </span>
                              {highlighted ? (
                                <span className="text-[11px] font-medium text-accent-blue">
                                  当前这场
                                </span>
                              ) : null}
                              {item.auto_sync_eligible === false ? (
                                <span className="text-[11px] font-medium text-amber-500">
                                  短样本
                                </span>
                              ) : null}
                            </div>
                            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-text-muted">
                              <span>{reviewAt != null ? dayjs.unix(Math.floor(reviewAt)).format('YYYY-MM-DD HH:mm') : '--'}</span>
                              <span>{item.turn_count} 轮</span>
                              <span>{item.role || app.position || '岗位未填写'}</span>
                            </div>
                            {item.summary_preview ? (
                              <p className="mt-3 line-clamp-3 text-xs leading-relaxed text-text-secondary">{item.summary_preview}</p>
                            ) : null}
                          </div>
                          <div className="flex shrink-0 items-center gap-3">
                            <div className={`text-xs font-bold ${reviewScoreTone(item.avg_score)}`}>
                              {item.avg_score != null ? item.avg_score.toFixed(1) : '未出分'}
                            </div>
                            <button
                              type="button"
                              onClick={() => onViewDetail(item.id)}
                              className="rounded-md border border-accent-blue/25 bg-transparent px-3 py-2 text-xs font-medium text-accent-blue transition-colors hover:bg-accent-blue/5"
                            >
                              打开复盘
                            </button>
                          </div>
                        </div>
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

function reviewScoreTone(score: number | null) {
  if (score == null) return 'text-text-muted'
  if (score < 6) return 'text-yellow-500'
  if (score >= 8) return 'text-green-500'
  return 'text-blue-500'
}

function reviewStatusLabel(status: string) {
  switch (status) {
    case 'recording':
      return '录制中'
    case 'recorded':
      return '待生成'
    case 'analyzing':
      return '分析中'
    case 'completed':
      return '已完成'
    case 'partial_capture':
      return '部分录制'
    case 'analysis_failed':
      return '分析失败'
    default:
      return status
  }
}

function reviewStatusTone(status: string) {
  switch (status) {
    case 'completed':
      return 'text-green-500'
    case 'analysis_failed':
      return 'text-red-500'
    case 'analyzing':
      return 'text-blue-500'
    case 'partial_capture':
      return 'text-yellow-500'
    case 'recorded':
      return 'text-amber-500'
    default:
      return 'text-text-muted'
  }
}
