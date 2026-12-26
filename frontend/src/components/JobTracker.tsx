import {
  lazy,
  Suspense,
  startTransition,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import dayjs from 'dayjs'
import {
  Briefcase,
  CalendarDays,
  ChevronDown,
  Plus,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Undo2,
  X,
} from 'lucide-react'
import { api } from '@/lib/api'
import { useInterviewStore } from '@/stores/configStore'
import { useUiPrefsStore } from '@/stores/uiPrefsStore'
import ApplicationsTable, {
  getSuggestionGroups,
  STANDARD_CITY_OPTIONS,
  STANDARD_POSITION_OPTIONS,
} from './job-tracker/ApplicationsTable'
import ApplicationReviewsModal from './job-tracker/ApplicationReviewsModal'

const KanbanBoard = lazy(() => import('./job-tracker/KanbanBoard'))
const OfferEditModal = lazy(() => import('./job-tracker/OfferEditModal'))
import type { Application, Offer, Stage } from './job-tracker/types'
import { parseApplication, parseOffer } from './job-tracker/types'
import { isLightColorScheme } from '@/lib/colorScheme'
import {
  ONGOING_STAGES,
  STAGE_LABELS,
  isRejectedStage,
  isTerminalStage,
  TERMINAL_STAGES,
} from './job-tracker/stageConfig'
import type {
  ApplicationReviewItem,
  CreateNotice,
  DetailIntent,
  FocusFilter,
} from './job-tracker/helpers'
import {
  describeCreateContinueAction,
  describeCreateNotice,
  describeCreateNoticeNextStep,
  fromDateInput,
  getFocusFilterForStage,
  matchesFocusFilter,
  parseApplicationResponse,
  parseApplicationReviewItem,
  sortApplicationReviewItems,
} from './job-tracker/helpers'

const SHOW_TERMINAL_STORAGE_KEY = 'ia-jobtracker-show-terminal'

type CreateApplicationDraft = {
  appliedAtInput: string
  company: string
  city: string
  position: string
  stage: Stage
}

type FocusNotice = {
  applicationId: number
  company: string
  position: string
  openReviews: boolean
}

type HeaderSnapshotTone = 'neutral' | 'blue' | 'amber' | 'green' | 'red'

const PRIMARY_FOCUS_FILTERS: FocusFilter[] = ['active', 'due', 'interview', 'all']
const COMPACT_PRIMARY_FILTERS_WITH_REJECTED: FocusFilter[] = ['active', 'due', 'rejected', 'all']

function createInitialDraft(): CreateApplicationDraft {
  return {
    appliedAtInput: dayjs().format('YYYY-MM-DD'),
    company: '',
    city: '',
    position: '',
    stage: 'applied',
  }
}

function useCompactLayout(maxWidth = 640) {
  const read = () => {
    if (typeof window === 'undefined') return false
    if (typeof window.matchMedia === 'function') {
      return window.matchMedia(`(max-width: ${Math.max(0, maxWidth - 0.02)}px)`).matches
    }
    return window.innerWidth < maxWidth
  }
  const [compact, setCompact] = useState(read)

  useEffect(() => {
    if (typeof window === 'undefined') return undefined
    const update = (next: boolean) => setCompact((current) => (current === next ? current : next))
    if (typeof window.matchMedia === 'function') {
      const media = window.matchMedia(`(max-width: ${Math.max(0, maxWidth - 0.02)}px)`)
      const onChange = () => update(media.matches)
      onChange()
      if (typeof media.addEventListener === 'function') {
        media.addEventListener('change', onChange)
        return () => media.removeEventListener('change', onChange)
      }
      media.addListener(onChange)
      return () => media.removeListener(onChange)
    }
    const onResize = () => update(window.innerWidth < maxWidth)
    onResize()
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [maxWidth])

  return compact
}

export default function JobTracker() {
  const setToastMessage = useInterviewStore((s) => s.setToastMessage)
  const colorScheme = useUiPrefsStore((s) => s.colorScheme)
  const appMode = useUiPrefsStore((s) => s.appMode)
  const setAppMode = useUiPrefsStore((s) => s.setAppMode)
  const jobTrackerDeepLink = useUiPrefsStore((s) => s.jobTrackerDeepLink)
  const clearJobTrackerDeepLink = useUiPrefsStore((s) => s.clearJobTrackerDeepLink)
  const setReviewDeepLinkSessionId = useUiPrefsStore((s) => s.setReviewDeepLinkSessionId)
  const isLight = isLightColorScheme(colorScheme)
  const [applications, setApplications] = useState<Application[]>([])
  const [offers, setOffers] = useState<Offer[]>([])
  const [loading, setLoading] = useState(true)
  const [view, setView] = useState<'table' | 'kanban'>('table')
  const [search, setSearch] = useState('')
  const deferredSearch = useDeferredValue(search)
  const [focusFilter, setFocusFilter] = useState<FocusFilter>('active')
  const [selectedAppId, setSelectedAppId] = useState<number | null>(null)
  const [highlightedAppId, setHighlightedAppId] = useState<number | null>(null)
  const [composerOpen, setComposerOpen] = useState(false)
  const [creating, setCreating] = useState(false)
  const [createDraft, setCreateDraft] = useState<CreateApplicationDraft>(createInitialDraft)
  const [createNotice, setCreateNotice] = useState<CreateNotice | null>(null)
  const [focusNotice, setFocusNotice] = useState<FocusNotice | null>(null)
  const [detailIntent, setDetailIntent] = useState<DetailIntent | null>(null)
  const [offerModalApp, setOfferModalApp] = useState<Application | null>(null)
  const [reviewModalApp, setReviewModalApp] = useState<Application | null>(null)
  const [reviewItems, setReviewItems] = useState<ApplicationReviewItem[]>([])
  const [reviewLoading, setReviewLoading] = useState(false)
  const [reviewModalHighlightId, setReviewModalHighlightId] = useState<number | null>(null)
  const listLoadSeqRef = useRef(0)
  const listMutationSeqRef = useRef(0)
  const applicationPatchSeqRef = useRef<Map<number, number>>(new Map())
  const reviewRequestSeqRef = useRef(0)
  const createApplicationRef = useRef(false)
  const [showSecondaryFilters, setShowSecondaryFilters] = useState(false)
  const isCompactLayout = useCompactLayout()
  const isNarrowDetailLayout = useCompactLayout(1024)
  const [showTerminalStages, setShowTerminalStages] = useState(() => {
    try {
      const v = localStorage.getItem(SHOW_TERMINAL_STORAGE_KEY)
      if (v === null) return false
      return v === '1'
    } catch {
      return false
    }
  })

  useEffect(() => {
    try {
      localStorage.setItem(SHOW_TERMINAL_STORAGE_KEY, showTerminalStages ? '1' : '0')
    } catch {
      /* ignore */
    }
  }, [showTerminalStages])

  useEffect(() => {
    if (highlightedAppId == null) return undefined
    const timer = window.setTimeout(() => setHighlightedAppId(null), 2400)
    return () => window.clearTimeout(timer)
  }, [highlightedAppId])

  useEffect(() => {
    if (focusNotice == null) return undefined
    const timer = window.setTimeout(() => setFocusNotice(null), 3600)
    return () => window.clearTimeout(timer)
  }, [focusNotice])

  useEffect(() => {
    if (!isCompactLayout) return
    if (view !== 'table') setView('table')
  }, [isCompactLayout, view])

  const markListMutated = useCallback(() => {
    listMutationSeqRef.current += 1
  }, [])

  const load = useCallback(async () => {
    const requestSeq = listLoadSeqRef.current + 1
    listLoadSeqRef.current = requestSeq
    const mutationSeq = listMutationSeqRef.current
    const isCurrentLoad = () =>
      listLoadSeqRef.current === requestSeq &&
      listMutationSeqRef.current === mutationSeq

    setLoading(true)
    try {
      const [aRes, oRes] = await Promise.all([
        api.jobTrackerApplications(),
        api.jobTrackerListOffers(),
      ])
      if (!isCurrentLoad()) return
      const nextApplications = (aRes.items as Record<string, unknown>[]).map(parseApplication)
      const nextOffers = (oRes.items as Record<string, unknown>[]).map(parseOffer)
      startTransition(() => {
        if (!isCurrentLoad()) return
        setApplications(nextApplications)
        setOffers(nextOffers)
      })
    } catch (e) {
      if (isCurrentLoad()) {
        setToastMessage(e instanceof Error ? e.message : '加载失败')
      }
    } finally {
      if (listLoadSeqRef.current === requestSeq) {
        setLoading(false)
      }
    }
  }, [setToastMessage])

  useEffect(() => {
    load()
  }, [load])

  useEffect(() => {
    if (applications.length === 0) {
      setSelectedAppId(null)
      return
    }
    if (selectedAppId == null || !applications.some((app) => app.id === selectedAppId)) {
      setSelectedAppId(applications[0].id)
    }
  }, [applications, selectedAppId])

  const offerByAppId = useMemo(() => {
    const m = new Map<number, Offer>()
    for (const offer of offers) m.set(offer.application_id, offer)
    return m
  }, [offers])

  const onPatch = useCallback(
    async (id: number, patch: Partial<Application>) => {
      const patchSeq = (applicationPatchSeqRef.current.get(id) ?? 0) + 1
      applicationPatchSeqRef.current.set(id, patchSeq)
      const isCurrentPatch = () => applicationPatchSeqRef.current.get(id) === patchSeq
      try {
        const raw = await api.jobTrackerPatchApplication(id, patch as Record<string, unknown>)
        if (!isCurrentPatch()) return false
        const rawRecord = raw as Record<string, unknown>
        markListMutated()
        startTransition(() => {
          if (!isCurrentPatch()) return
          setApplications((prev) => prev.map((item) => (
            item.id === id ? parseApplicationResponse(rawRecord, item.review_summary) : item
          )))
        })
        return true
      } catch (e) {
        if (isCurrentPatch()) {
          setToastMessage(e instanceof Error ? e.message : '保存失败')
          load()
        }
        return false
      }
    },
    [load, markListMutated, setToastMessage],
  )

  const onDelete = useCallback(
    async (id: number) => {
      try {
        await api.jobTrackerDeleteApplication(id)
        applicationPatchSeqRef.current.delete(id)
        markListMutated()
        startTransition(() => {
          setApplications((prev) => prev.filter((item) => item.id !== id))
          setOffers((prev) => prev.filter((offer) => offer.application_id !== id))
        })
      } catch (e) {
        setToastMessage(e instanceof Error ? e.message : '删除失败')
      }
    },
    [markListMutated, setToastMessage],
  )

  const onStageChange = useCallback(
    async (appId: number, stage: string) => {
      const ok = await onPatch(appId, { stage })
      if (ok) {
        setToastMessage(`已移至 ${STAGE_LABELS[stage] ?? stage}`)
      }
    },
    [onPatch, setToastMessage],
  )

  const onReorderInStage = useCallback(
    async (stage: string, orderedIds: number[]) => {
      markListMutated()
      setApplications((prev) =>
        prev.map((app) => {
          const index = orderedIds.indexOf(app.id)
          if (index < 0 || app.stage !== stage) return app
          return { ...app, sort_order: index }
        }),
      )
      try {
        await api.jobTrackerReorderStage(stage, orderedIds)
      } catch (e) {
        setToastMessage(e instanceof Error ? e.message : '排序失败')
        load()
      }
    },
    [load, markListMutated, setToastMessage],
  )

  const terminalApplicationsCount = useMemo(() => applications.filter((app) => isTerminalStage(app.stage)).length, [applications])
  const rejectedCount = useMemo(() => applications.filter((app) => isRejectedStage(app.stage)).length, [applications])
  const withdrawnCount = useMemo(() => applications.filter((app) => app.stage === 'withdrawn').length, [applications])
  const dueSoonCutoff = useMemo(() => dayjs().add(3, 'day').endOf('day').unix(), [])
  const offerCount = useMemo(
    () => applications.filter((app) => app.stage === 'offer' || offerByAppId.has(app.id)).length,
    [applications, offerByAppId],
  )
  const ongoingApplicationsCount = useMemo(
    () => applications.filter((app) => !isTerminalStage(app.stage) && app.stage !== 'offer' && !offerByAppId.has(app.id)).length,
    [applications, offerByAppId],
  )
  const dueSoonCount = useMemo(
    () =>
      applications.filter(
        (app) =>
          !isTerminalStage(app.stage) &&
          app.stage !== 'offer' &&
          !offerByAppId.has(app.id) &&
          app.next_followup_at != null &&
          app.next_followup_at <= dueSoonCutoff,
      ).length,
    [applications, dueSoonCutoff, offerByAppId],
  )
  const interviewCount = useMemo(
    () => applications.filter((app) => ['written', 'interview1', 'interview2', 'interview3', 'hr'].includes(app.stage)).length,
    [applications],
  )
  const filteredApplications = useMemo(
    () => applications.filter((app) => matchesFocusFilter(app, focusFilter, offerByAppId, dueSoonCutoff)),
    [applications, dueSoonCutoff, focusFilter, offerByAppId],
  )
  const applicationSuggestions = useMemo(() => {
    const cities = new Set<string>()
    const positions = new Set<string>()
    for (const app of applications) {
      const city = app.city.trim()
      if (city) cities.add(city)
      const position = app.position.trim()
      if (position) positions.add(position)
    }
    return { cities: Array.from(cities), positions: Array.from(positions) }
  }, [applications])

  const createApplication = useCallback(async () => {
    const company = createDraft.company.trim()
    if (!company) {
      setToastMessage('先填公司名，再创建记录')
      return
    }
    if (createApplicationRef.current) return
    createApplicationRef.current = true
    setCreating(true)
    try {
      const raw = await api.jobTrackerCreateApplication({
        company,
        city: createDraft.city.trim(),
        position: createDraft.position.trim() || '岗位',
        stage: createDraft.stage,
        applied_at: fromDateInput(createDraft.appliedAtInput),
      })
      const row = parseApplicationResponse(raw as Record<string, unknown>)
      markListMutated()
      setApplications((prev) => [row, ...prev])
      setSearch('')
      setSelectedAppId(row.id)
      setHighlightedAppId(row.id)
      setFocusFilter(getFocusFilterForStage(row.stage))
      setShowSecondaryFilters(false)
      setView('table')
      setComposerOpen(false)
      setCreateDraft(createInitialDraft())
      setCreateNotice({
        id: row.id,
        company: row.company,
        position: row.position,
        city: row.city,
        appliedAt: row.applied_at,
        stage: row.stage,
      })
      setToastMessage(`已新建 ${row.company}`)
    } catch (e) {
      setToastMessage(e instanceof Error ? e.message : '新增失败')
    } finally {
      createApplicationRef.current = false
      setCreating(false)
    }
  }, [createDraft, markListMutated, setToastMessage])

  const openOfferModal = useCallback((app: Application) => {
    setOfferModalApp(app)
  }, [])

  const openReviewsModal = useCallback(
    async (app: Application, highlightedReviewId: number | null = null) => {
      const requestSeq = reviewRequestSeqRef.current + 1
      reviewRequestSeqRef.current = requestSeq
      setReviewModalApp(app)
      setReviewModalHighlightId(highlightedReviewId)
      setReviewItems([])
      setReviewLoading(true)
      try {
        const res = await api.jobTrackerApplicationReviews(app.id)
        if (reviewRequestSeqRef.current !== requestSeq) return
        const items = (res.items as Record<string, unknown>[])
          .map(parseApplicationReviewItem)
          .filter((item): item is ApplicationReviewItem => item !== null)
        setReviewItems(sortApplicationReviewItems(items))
      } catch (e) {
        if (reviewRequestSeqRef.current !== requestSeq) return
        setToastMessage(e instanceof Error ? e.message : '加载关联复盘失败')
      } finally {
        if (reviewRequestSeqRef.current === requestSeq) {
          setReviewLoading(false)
        }
      }
    },
    [setToastMessage],
  )

  const openReviewDetail = useCallback((sessionId: number) => {
    setReviewDeepLinkSessionId(sessionId)
    if (reviewModalApp) {
      setToastMessage(`已打开 ${reviewModalApp.company}${reviewModalApp.position ? ` · ${reviewModalApp.position}` : ''} 的复盘详情`)
    } else {
      setToastMessage('已打开复盘详情')
    }
    setAppMode('review')
  }, [reviewModalApp, setAppMode, setReviewDeepLinkSessionId, setToastMessage])

  useEffect(() => {
    if (appMode !== 'job-tracker' || !jobTrackerDeepLink || applications.length === 0) return
    const targetApp = applications.find((app) => app.id === jobTrackerDeepLink.applicationId)
    if (!targetApp) return
    setSelectedAppId(targetApp.id)
    setHighlightedAppId(targetApp.id)
    setFocusFilter(getFocusFilterForStage(targetApp.stage))
    setShowSecondaryFilters(false)
    setView('table')
    setFocusNotice({
      applicationId: targetApp.id,
      company: targetApp.company,
      position: targetApp.position,
      openReviews: Boolean(jobTrackerDeepLink.openReviews),
    })
    clearJobTrackerDeepLink()
    if (jobTrackerDeepLink.openReviews) {
      void openReviewsModal(targetApp, jobTrackerDeepLink.highlightReviewId ?? null)
    }
  }, [appMode, applications, clearJobTrackerDeepLink, jobTrackerDeepLink, openReviewsModal])

  const saveOffer = useCallback(
    async (payload: Record<string, unknown>) => {
      const raw = await api.jobTrackerUpsertOffer(payload)
      const offer = parseOffer(raw as Record<string, unknown>)
      markListMutated()
      startTransition(() => {
        setOffers((prev) => {
          const index = prev.findIndex((item) => item.application_id === offer.application_id)
          if (index < 0) return [...prev, offer]
          const next = [...prev]
          next[index] = offer
          return next
        })
      })
      setToastMessage('Offer 已保存')
    },
    [markListMutated, setToastMessage],
  )

  const offerForModal = offerModalApp ? offerByAppId.get(offerModalApp.id) ?? null : null
  const visibleCount = filteredApplications.length
  const focusFilterOptions: { key: FocusFilter; label: string; count: number }[] = [
    { key: 'active', label: '进行中', count: ongoingApplicationsCount },
    { key: 'due', label: '待跟进', count: dueSoonCount },
    { key: 'interview', label: '面试中', count: interviewCount },
    { key: 'offer', label: 'Offer', count: offerCount },
    { key: 'rejected', label: '挂了', count: rejectedCount },
    ...(withdrawnCount > 0
      ? [{ key: 'withdrawn' as FocusFilter, label: '已放弃', count: withdrawnCount }]
      : []),
    { key: 'all', label: '全部', count: applications.length },
  ]
  const primaryFocusFilterKeys = isCompactLayout && rejectedCount > 0
    ? COMPACT_PRIMARY_FILTERS_WITH_REJECTED
    : PRIMARY_FOCUS_FILTERS
  const primaryFocusFilterOptions = focusFilterOptions.filter((item) => primaryFocusFilterKeys.includes(item.key))
  const secondaryFocusFilterOptions = focusFilterOptions.filter((item) => !primaryFocusFilterKeys.includes(item.key))
  const visibleSecondaryFocusFilterOptions = secondaryFocusFilterOptions.filter((item) => item.count > 0 || item.key === focusFilter)
  const selectedSecondaryFilter = secondaryFocusFilterOptions.find((item) => item.key === focusFilter) ?? null
  const currentFocusOption = focusFilterOptions.find((item) => item.key === focusFilter) ?? focusFilterOptions[focusFilterOptions.length - 1]
  const snapshotItems = applications.length === 0
    ? []
    : [
        {
          label: focusFilter === 'all' ? '当前' : currentFocusOption.label,
          value: `${visibleCount} 条`,
          tone: focusFilter === 'all' ? 'blue' : 'green',
        },
        {
          label: '待跟进',
          value: dueSoonCount > 0 ? `${dueSoonCount} 条` : '已清空',
          tone: dueSoonCount > 0 ? 'amber' : 'neutral',
        },
        terminalApplicationsCount > 0
          ? {
              label: '已结束',
              value: `${terminalApplicationsCount} 条`,
              tone: rejectedCount > 0 ? 'red' : 'neutral',
            }
          : {
              label: 'Offer',
              value: offerCount > 0 ? `${offerCount} 条` : '暂无',
              tone: offerCount > 0 ? 'green' : 'neutral',
            },
      ] satisfies Array<{ label: string; value: string; tone: HeaderSnapshotTone }>

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto bg-bg-primary">
      <div
        className={`flex-shrink-0 border-b px-3 py-2.5 md:px-4 ${
          isLight ? 'border-bg-hover bg-white/95' : 'border-white/[0.06] bg-bg-secondary/20'
        }`}
      >
        <div className="flex flex-col gap-2">
          <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
            <div className="flex items-center gap-2.5">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-bg-hover bg-bg-secondary text-accent-blue shadow-sm">
                <Briefcase className="h-5 w-5" strokeWidth={2} />
              </div>
              <div className="space-y-0.5">
                <h2 className="text-base font-bold tracking-tight text-text-primary">求职进度</h2>
              </div>
            </div>

            <div className="flex w-full flex-col gap-2 lg:max-w-3xl">
              <div className="relative w-full lg:ml-auto lg:max-w-sm">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-text-muted" />
                <input
                  type="search"
                  placeholder="搜索公司 / 岗位 / 城市 / 待办"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape' && search) {
                      e.preventDefault()
                      setSearch('')
                    }
                  }}
                  className={`w-full rounded-xl border py-2 pl-9 ${search ? 'pr-9' : 'pr-3'} text-sm text-text-primary placeholder:text-text-muted/70 focus:border-accent-blue/40 focus:outline-none focus:ring-2 focus:ring-accent-blue/15 transition-all shadow-sm ${
                    isLight ? 'border-bg-hover bg-white' : 'border-white/[0.08] bg-black/15'
                  }`}
                />
                {search ? (
                  <button
                    type="button"
                    onClick={() => setSearch('')}
                    className="absolute right-2 top-1/2 rounded-lg p-1 text-text-muted transition-all active:scale-90 hover:bg-bg-hover hover:text-text-primary"
                    aria-label="清空搜索"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                ) : null}
              </div>

              {isCompactLayout ? (
                <div className="flex items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={load}
                    disabled={loading}
                    className={`rounded-xl border p-2 text-text-muted transition-all duration-150 active:scale-90 hover:border-accent-blue/25 hover:text-accent-blue shadow-sm disabled:opacity-50 ${
                      isLight ? 'border-bg-hover bg-white' : 'border-white/[0.08] bg-black/15'
                    }`}
                    title="刷新"
                  >
                    <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
                  </button>

                  <button
                    type="button"
                    onClick={() => setComposerOpen((prev) => !prev)}
                    className="flex items-center gap-1.5 rounded-xl bg-accent-blue px-3.5 py-2 text-sm font-semibold text-white transition-all duration-150 active:scale-95 shadow-sm hover:brightness-105"
                  >
                    <Plus className="h-4 w-4" strokeWidth={2.2} />
                    {composerOpen ? '收起新增' : '新增记录'}
                  </button>
                </div>
              ) : (
                <div className="flex w-full flex-wrap items-center gap-2 lg:justify-end">
                  <button
                    type="button"
                    onClick={load}
                    disabled={loading}
                    className={`rounded-xl border p-2 text-text-muted transition-all duration-150 active:scale-90 hover:border-accent-blue/25 hover:text-accent-blue shadow-sm disabled:opacity-50 ${
                      isLight ? 'border-bg-hover bg-white' : 'border-white/[0.08] bg-black/15'
                    }`}
                    title="刷新"
                  >
                    <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
                  </button>

                  <button
                    type="button"
                    onClick={() => setComposerOpen((prev) => !prev)}
                    className="flex items-center gap-1.5 rounded-xl bg-accent-blue px-3.5 py-2 text-sm font-semibold text-white transition-all duration-150 active:scale-95 shadow-sm hover:brightness-105"
                  >
                    <Plus className="h-4 w-4" strokeWidth={2.2} />
                    {composerOpen ? '收起新增' : '新增记录'}
                  </button>
                  {applications.length > 0 ? (
                    <button
                      type="button"
                      onClick={() => setView((prev) => prev === 'table' ? 'kanban' : 'table')}
                      className={`rounded-xl border px-3 py-2 text-xs font-medium transition-all duration-150 active:scale-95 shadow-sm ${
                        isLight
                          ? 'border-bg-hover bg-white text-text-secondary hover:text-text-primary hover:border-gray-300'
                          : 'border-white/[0.08] bg-black/10 text-text-secondary hover:text-text-primary hover:border-white/15'
                      }`}
                    >
                      {view === 'table' ? '整理模式' : '返回表格'}
                    </button>
                  ) : null}
                </div>
              )}
            </div>
          </div>

          {applications.length > 0 ? (
            <div className="text-[11px] leading-relaxed text-text-muted">
              {isCompactLayout ? (
                <div className="flex flex-wrap gap-2">
                  {snapshotItems.map((item) => (
                    <HeaderSnapshotPill
                      key={item.label}
                      label={item.label}
                      value={item.value}
                      tone={item.tone}
                      isLight={isLight}
                    />
                  ))}
                </div>
              ) : (
                <DesktopOverviewSummary
                  items={snapshotItems}
                  isLight={isLight}
                />
              )}
            </div>
          ) : null}

          {applications.length > 0 ? (
            isCompactLayout ? (
              <div className="space-y-2">
                <div className="flex gap-2 overflow-x-auto pb-1 [scrollbar-width:none]">
                  {primaryFocusFilterOptions.map((item) => (
                    <button
                      key={item.key}
                      type="button"
                      onClick={() => {
                        setFocusFilter(item.key)
                        setShowSecondaryFilters(false)
                      }}
                      className={`shrink-0 rounded-xl border px-3 py-1.5 text-xs font-medium transition-all duration-150 active:scale-95 shadow-sm ${
                        focusFilter === item.key
                          ? 'border-accent-blue/40 bg-accent-blue/10 text-accent-blue font-semibold ring-1 ring-accent-blue/20'
                          : isLight
                            ? 'border-bg-hover bg-white text-text-secondary hover:text-text-primary hover:border-gray-300'
                            : 'border-white/[0.08] bg-black/10 text-text-secondary hover:text-text-primary hover:border-white/15'
                      }`}
                    >
                      {item.label} · {item.count}
                    </button>
                  ))}
                  {visibleSecondaryFocusFilterOptions.length > 0 ? (
                    <button
                      type="button"
                      onClick={() => setShowSecondaryFilters((prev) => !prev)}
                      className={`shrink-0 inline-flex items-center gap-1 rounded-xl border px-3 py-1.5 text-xs font-medium transition-all duration-150 active:scale-95 shadow-sm ${
                        selectedSecondaryFilter
                          ? 'border-accent-blue/40 bg-accent-blue/10 text-accent-blue font-semibold ring-1 ring-accent-blue/20'
                          : isLight
                            ? 'border-bg-hover bg-white text-text-secondary hover:text-text-primary hover:border-gray-300'
                            : 'border-white/[0.08] bg-black/10 text-text-secondary hover:text-text-primary hover:border-white/15'
                      }`}
                    >
                      <SlidersHorizontal className="h-3.5 w-3.5" />
                      {selectedSecondaryFilter ? `${selectedSecondaryFilter.label} · ${selectedSecondaryFilter.count}` : '更多状态'}
                      <ChevronDown className={`h-3.5 w-3.5 transition-transform ${showSecondaryFilters ? 'rotate-180' : ''}`} />
                    </button>
                  ) : null}
                </div>

                {showSecondaryFilters ? (
                  <div className={`grid gap-2 rounded-2xl border p-2.5 shadow-xl backdrop-blur-xl animate-popover-in ${
                    isLight ? 'border-bg-hover bg-white/95' : 'border-white/[0.08] bg-bg-secondary/90'
                  }`}>
                    {visibleSecondaryFocusFilterOptions.map((item) => (
                      <button
                        key={item.key}
                        type="button"
                        onClick={() => {
                          setFocusFilter(item.key)
                          setShowSecondaryFilters(false)
                        }}
                        className={`rounded-xl border px-3 py-2 text-left text-xs font-medium transition-all duration-150 active:scale-95 shadow-sm ${
                          focusFilter === item.key
                            ? 'border-accent-blue/40 bg-accent-blue/10 text-accent-blue font-semibold ring-1 ring-accent-blue/20'
                            : isLight
                              ? 'border-bg-hover bg-bg-secondary text-text-secondary hover:text-text-primary'
                              : 'border-white/[0.08] bg-black/10 text-text-secondary hover:text-text-primary'
                        }`}
                      >
                        {item.label} · {item.count}
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : (
              <div className="space-y-2">
                <div className="flex gap-2 overflow-x-auto pb-1 [scrollbar-width:none] sm:flex-wrap">
                  {primaryFocusFilterOptions.map((item) => (
                    <button
                      key={item.key}
                      type="button"
                      onClick={() => {
                        setFocusFilter(item.key)
                        setShowSecondaryFilters(false)
                      }}
                      className={`shrink-0 rounded-xl border px-3 py-1.5 text-xs font-medium transition-all duration-150 active:scale-95 shadow-sm ${
                        focusFilter === item.key
                          ? 'border-accent-blue/40 bg-accent-blue/10 text-accent-blue font-semibold ring-1 ring-accent-blue/20'
                          : isLight
                            ? 'border-bg-hover bg-white text-text-secondary hover:text-text-primary hover:border-gray-300'
                            : 'border-white/[0.08] bg-black/10 text-text-secondary hover:text-text-primary hover:border-white/15'
                      }`}
                    >
                      {item.label} · {item.count}
                    </button>
                  ))}
                  {visibleSecondaryFocusFilterOptions.length > 0 ? (
                    <button
                      type="button"
                      onClick={() => setShowSecondaryFilters((prev) => !prev)}
                      className={`shrink-0 inline-flex items-center gap-1 rounded-xl border px-3 py-1.5 text-xs font-medium transition-all duration-150 active:scale-95 shadow-sm ${
                        selectedSecondaryFilter
                          ? 'border-accent-blue/40 bg-accent-blue/10 text-accent-blue font-semibold ring-1 ring-accent-blue/20'
                          : isLight
                            ? 'border-bg-hover bg-white text-text-secondary hover:text-text-primary hover:border-gray-300'
                            : 'border-white/[0.08] bg-black/10 text-text-secondary hover:text-text-primary hover:border-white/15'
                      }`}
                    >
                      <SlidersHorizontal className="h-3.5 w-3.5" />
                      {selectedSecondaryFilter ? `${selectedSecondaryFilter.label} · ${selectedSecondaryFilter.count}` : '更多状态'}
                      <ChevronDown className={`h-3.5 w-3.5 transition-transform ${showSecondaryFilters ? 'rotate-180' : ''}`} />
                    </button>
                  ) : null}
                </div>

                {showSecondaryFilters && visibleSecondaryFocusFilterOptions.length > 0 ? (
                  <div className={`flex flex-wrap gap-2 rounded-2xl border p-2.5 shadow-xl backdrop-blur-xl animate-popover-in ${
                    isLight ? 'border-bg-hover bg-white/95' : 'border-white/[0.08] bg-bg-secondary/90'
                  }`}>
                    {visibleSecondaryFocusFilterOptions.map((item) => (
                      <button
                        key={item.key}
                        type="button"
                        onClick={() => {
                          setFocusFilter(item.key)
                          setShowSecondaryFilters(false)
                        }}
                        className={`rounded-xl border px-3 py-2 text-left text-xs font-medium transition-all duration-150 active:scale-95 shadow-sm ${
                          focusFilter === item.key
                            ? 'border-accent-blue/40 bg-accent-blue/10 text-accent-blue font-semibold ring-1 ring-accent-blue/20'
                            : isLight
                              ? 'border-bg-hover bg-bg-secondary text-text-secondary hover:text-text-primary'
                              : 'border-white/[0.08] bg-black/10 text-text-secondary hover:text-text-primary'
                        }`}
                      >
                        {item.label} · {item.count}
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
            )
          ) : null}

          {composerOpen && (
            <QuickCreatePanel
              draft={createDraft}
              creating={creating}
              isLight={isLight}
              citySuggestions={applicationSuggestions.cities}
              positionSuggestions={applicationSuggestions.positions}
              onChange={setCreateDraft}
              onCancel={() => {
                setComposerOpen(false)
                setCreateDraft(createInitialDraft())
              }}
              onSubmit={createApplication}
            />
          )}

          {createNotice != null && (
            <CreateSuccessBanner
              notice={createNotice}
              continueLabel={describeCreateContinueAction(createNotice).label}
              isLight={isLight}
              onDismiss={() => setCreateNotice(null)}
              onContinue={() => {
                const continueAction = describeCreateContinueAction(createNotice)
                setView('table')
                setSelectedAppId(createNotice.id)
                setHighlightedAppId(createNotice.id)
                setFocusFilter(getFocusFilterForStage(createNotice.stage))
                setShowSecondaryFilters(false)
                setDetailIntent({ applicationId: createNotice.id, mode: continueAction.mode })
                setCreateNotice(null)
              }}
              onUndo={async () => {
                await onDelete(createNotice.id)
                if (selectedAppId === createNotice.id) {
                  setSelectedAppId(null)
                }
                setCreateNotice(null)
                setToastMessage(`已撤销 ${createNotice.company}`)
              }}
            />
          )}

          {focusNotice != null && (
            <FocusArrivalBanner
              notice={focusNotice}
              isLight={isLight}
              onDismiss={() => setFocusNotice(null)}
            />
          )}
        </div>
      </div>

      <div
        className={`p-3 md:p-4 ${
          view === 'kanban'
            ? isLight
              ? 'bg-bg-secondary'
              : 'bg-bg-primary'
            : ''
        }`}
      >
        {loading && applications.length === 0 ? (
          <div className="space-y-2 px-1 py-2" aria-busy="true" aria-live="polite">
            <span className="sr-only">正在加载求职数据…</span>
            {Array.from({ length: 6 }).map((_, index) => (
              <div
                key={index}
                className="h-12 animate-pulse rounded-xl bg-bg-tertiary/50"
                style={{ animationDelay: `${index * 70}ms`, opacity: 1 - index * 0.08 }}
              />
            ))}
          </div>
        ) : view === 'table' && applications.length === 0 ? (
          <JobTrackerZeroState
            onCreate={() => setComposerOpen(true)}
          />
        ) : view === 'table' ? (
          <ApplicationsTable
            applications={filteredApplications}
            citySuggestions={applicationSuggestions.cities}
            positionSuggestions={applicationSuggestions.positions}
            offerByAppId={offerByAppId}
            onPatch={onPatch}
            onDelete={onDelete}
            onOpenOffer={openOfferModal}
            onOpenReviews={openReviewsModal}
            search={deferredSearch}
            selectedId={selectedAppId}
            onSelect={setSelectedAppId}
            highlightedId={highlightedAppId}
            compactDetailLayout={isNarrowDetailLayout}
            detailIntent={detailIntent}
            onConsumeDetailIntent={() => setDetailIntent(null)}
            hiddenApplicationsCount={Math.max(0, applications.length - filteredApplications.length)}
            hiddenApplicationsPreview={applications.filter((app) => !matchesFocusFilter(app, focusFilter, offerByAppId, dueSoonCutoff)).slice(0, 3)}
            focusFilterLabel={currentFocusOption.label}
            onShowAll={() => setFocusFilter('all')}
          />
        ) : (
          <div>
            <Suspense fallback={<div className="flex h-48 items-center justify-center text-sm text-text-muted">加载看板中…</div>}>
              <KanbanBoard
                applications={filteredApplications}
                onStageChange={onStageChange}
                onReorderInStage={onReorderInStage}
                onDelete={onDelete}
                search={deferredSearch}
                showTerminalStages={showTerminalStages}
                onShowTerminalStagesChange={setShowTerminalStages}
                terminalApplicationsCount={terminalApplicationsCount}
              />
            </Suspense>
          </div>
        )}
      </div>

      {offerModalApp != null && (
        <Suspense fallback={null}>
          <OfferEditModal
            open={offerModalApp != null}
            application={offerModalApp}
            offer={offerForModal}
            onClose={() => setOfferModalApp(null)}
            onSave={saveOffer}
          />
        </Suspense>
      )}

      {reviewModalApp != null && (
        <ApplicationReviewsModal
          app={reviewModalApp}
          items={reviewItems}
          loading={reviewLoading}
          highlightedReviewId={reviewModalHighlightId}
          onClose={() => {
            reviewRequestSeqRef.current += 1
            setReviewModalApp(null)
            setReviewModalHighlightId(null)
            setReviewItems([])
            setReviewLoading(false)
          }}
          onViewDetail={openReviewDetail}
        />
      )}
    </div>
  )
}

function HeaderSnapshotPill({
  label,
  value,
  tone,
  isLight,
}: {
  label: string
  value: string
  tone: HeaderSnapshotTone
  isLight: boolean
}) {
  const toneClass = {
    neutral: isLight ? 'text-text-secondary' : 'text-text-secondary',
    blue: isLight ? 'text-accent-blue' : 'text-accent-blue',
    amber: isLight ? 'text-yellow-600' : 'text-yellow-400',
    green: isLight ? 'text-emerald-600' : 'text-emerald-400',
    red: isLight ? 'text-red-600' : 'text-red-400',
  }[tone]

  return (
    <span className="inline-flex min-w-0 items-center gap-1.5 text-[11px]">
      <span className="shrink-0 text-text-muted">{label}</span>
      <span className={`shrink-0 font-semibold ${toneClass}`}>{value}</span>
    </span>
  )
}

function DesktopOverviewSummary({
  items,
  isLight,
}: {
  items: Array<{ label: string; value: string; tone: HeaderSnapshotTone }>
  isLight: boolean
}) {
  return (
    <div className="flex max-w-full flex-wrap items-center gap-x-3 gap-y-1">
        {items.map((item) => (
          <DesktopOverviewInlineStat
            key={item.label}
            label={item.label}
            value={item.value}
            tone={item.tone}
            isLight={isLight}
          />
        ))}
    </div>
  )
}

function DesktopOverviewInlineStat({
  label,
  value,
  tone,
  isLight,
}: {
  label: string
  value: string
  tone: HeaderSnapshotTone
  isLight: boolean
}) {
  const toneClass = {
    neutral: isLight ? 'text-text-secondary' : 'text-text-secondary',
    blue: isLight ? 'text-accent-blue' : 'text-accent-blue',
    amber: isLight ? 'text-yellow-600' : 'text-yellow-400',
    green: isLight ? 'text-emerald-600' : 'text-emerald-400',
    red: isLight ? 'text-red-600' : 'text-red-400',
  }[tone]

  return (
    <span className="inline-flex min-w-0 items-center gap-1.5 text-[11px]">
      <span className="shrink-0 text-text-muted">{label}</span>
      <span className={`shrink-0 font-semibold ${toneClass}`}>{value}</span>
    </span>
  )
}

function JobTrackerZeroState({ onCreate }: { onCreate: () => void }) {
  return (
    <section className="border-l border-bg-hover/80 py-2 pl-3">
      <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
        <div className="min-w-0">
          <div className="text-sm font-semibold text-text-primary">暂无岗位记录</div>
        </div>
        <button
          type="button"
          onClick={onCreate}
          className="inline-flex h-9 shrink-0 items-center justify-center gap-2 rounded-md bg-accent-blue px-4 text-sm font-semibold text-white transition hover:brightness-110"
        >
          <Plus className="h-4 w-4" />
          新建记录
        </button>
      </div>
    </section>
  )
}

function CreateSuccessBanner({
  notice,
  continueLabel,
  isLight,
  onContinue,
  onDismiss,
  onUndo,
}: {
  notice: CreateNotice
  continueLabel: string
  isLight: boolean
  onContinue: () => void
  onDismiss: () => void
  onUndo: () => void | Promise<void>
}) {
  const noticeCopy = describeCreateNotice(notice)
  const nextStepCopy = describeCreateNoticeNextStep(notice)
  const identityText = [notice.position || '岗位', notice.city].filter(Boolean).join(' · ')

  return (
    <section
      className={`flex flex-col gap-3 border-l pl-3 lg:flex-row lg:items-center lg:justify-between ${
        isLight ? 'border-bg-hover' : 'border-white/[0.12]'
      }`}
    >
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <div className="text-sm font-semibold text-text-primary">
            已创建 {notice.company}
          </div>
          {identityText ? (
            <span className="text-[11px] text-text-secondary">
              {identityText}
            </span>
          ) : null}
          <span className="text-[11px] font-medium text-accent-blue">
            {noticeCopy.rail}
          </span>
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-text-muted">
          <span>{continueLabel === '补进度' ? '补阶段/跟进' : nextStepCopy.title}</span>
          <span>已定位详情</span>
        </div>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2 lg:justify-end">
        <button
          type="button"
          onClick={onContinue}
          className="rounded-md bg-accent-blue px-3 py-2 text-xs font-semibold text-white transition hover:brightness-110"
        >
          {continueLabel}
        </button>
        <button
          type="button"
          onClick={() => void onUndo()}
          className="inline-flex items-center gap-1.5 rounded-md border border-bg-hover px-3 py-2 text-xs font-medium text-text-secondary transition-colors hover:text-text-primary"
        >
          <Undo2 className="h-3.5 w-3.5" />
          撤销
        </button>
        <button
          type="button"
          onClick={onDismiss}
          className="rounded-md border border-bg-hover px-3 py-2 text-xs font-medium text-text-secondary transition-colors hover:text-text-primary"
        >
          收起
        </button>
      </div>
    </section>
  )
}

function FocusArrivalBanner({
  notice,
  isLight,
  onDismiss,
}: {
  notice: FocusNotice
  isLight: boolean
  onDismiss: () => void
}) {
  return (
    <section
      className={`flex flex-col gap-3 border-l pl-3 md:flex-row md:items-center md:justify-between ${
        isLight ? 'border-bg-hover' : 'border-white/[0.12]'
      }`}
    >
      <div>
        <div className="text-sm font-semibold text-text-primary">
          已定位到 {notice.company}{notice.position ? ` · ${notice.position}` : ''}
        </div>
        <div className="mt-1 text-xs text-text-muted">{notice.openReviews ? '已打开复盘时间线' : '已选中详情'}</div>
      </div>
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={onDismiss}
          className="rounded-md border border-bg-hover px-3 py-2 text-xs font-medium text-text-secondary transition-colors hover:text-text-primary"
        >
          知道了
        </button>
      </div>
    </section>
  )
}

export function QuickCreatePanel({
  draft,
  creating,
  isLight,
  citySuggestions,
  positionSuggestions,
  onChange,
  onCancel,
  onSubmit,
}: {
  draft: CreateApplicationDraft
  creating: boolean
  isLight: boolean
  citySuggestions: string[]
  positionSuggestions: string[]
  onChange: (draft: CreateApplicationDraft) => void
  onCancel: () => void
  onSubmit: () => void
}) {
  const inputClass = `rounded-xl border px-3 py-2 text-xs text-text-primary outline-none focus:border-accent-blue/40 focus:ring-2 focus:ring-accent-blue/20 transition-all shadow-sm ${
    isLight ? 'border-bg-hover bg-white hover:border-gray-300' : 'border-white/[0.08] bg-black/25 hover:border-white/15'
  }`
  const cityGroups = getSuggestionGroups(STANDARD_CITY_OPTIONS, citySuggestions)
  const positionGroups = getSuggestionGroups(STANDARD_POSITION_OPTIONS, positionSuggestions)
  const renderSuggestionOptions = (groups: ReturnType<typeof getSuggestionGroups>) => (
    <>
      <optgroup label="标准选项">
        {groups.standard.map((value) => (
          <option key={`standard-${value}`} value={value} />
        ))}
      </optgroup>
      {groups.history.length > 0 ? (
        <optgroup label="历史记录">
          {groups.history.map((value) => (
            <option key={`history-${value}`} value={value} />
          ))}
        </optgroup>
      ) : null}
    </>
  )

  return (
    <section
      className={`rounded-2xl border p-4 shadow-md backdrop-blur-md animate-fade-up transition-colors ${
        isLight ? 'border-bg-hover/80 bg-white/90' : 'border-white/[0.08] bg-bg-secondary/80'
      }`}
    >
      <div className="flex flex-col gap-2.5 xl:flex-row xl:items-center xl:justify-between">
        <div className="min-w-0">
          <div className="text-sm font-bold text-text-primary">快速新增</div>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="rounded-xl border border-bg-hover px-3 py-1.5 text-xs font-medium text-text-muted transition-all duration-150 active:scale-95 hover:text-text-primary hover:border-gray-300 shadow-sm"
          >
            取消
          </button>
          <button
            type="button"
            disabled={creating}
            onClick={onSubmit}
            className="rounded-xl bg-accent-blue px-3.5 py-1.5 text-xs font-semibold text-white transition-all duration-150 active:scale-95 shadow-sm hover:brightness-105 disabled:opacity-60"
          >
            {creating ? '创建中...' : '创建记录'}
          </button>
        </div>
      </div>

      <div className="mt-3.5 grid gap-3 md:grid-cols-2 xl:grid-cols-5">
        <label className="flex flex-col gap-1.5 text-xs text-text-secondary">
          投递日期
          <div className="relative">
            <CalendarDays className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-text-muted" />
            <input
              type="date"
              value={draft.appliedAtInput}
              onChange={(e) => onChange({ ...draft, appliedAtInput: e.target.value })}
              className={`${inputClass} w-full pl-9`}
            />
          </div>
        </label>
        <label className="flex flex-col gap-1.5 text-xs text-text-secondary">
          公司名称
          <input
            autoFocus
            value={draft.company}
            onChange={(e) => onChange({ ...draft, company: e.target.value })}
            placeholder="例如 OpenAI"
            className={inputClass}
          />
        </label>
        <label className="flex flex-col gap-1.5 text-xs text-text-secondary">
          城市
          <input
            list="quick-create-city-suggestions"
            value={draft.city}
            onChange={(e) => onChange({ ...draft, city: e.target.value })}
            placeholder="例如 上海 / Remote"
            className={inputClass}
          />
          <datalist id="quick-create-city-suggestions">
            {renderSuggestionOptions(cityGroups)}
          </datalist>
        </label>
        <label className="flex flex-col gap-1.5 text-xs text-text-secondary">
          岗位名称
          <input
            list="quick-create-position-suggestions"
            value={draft.position}
            onChange={(e) => onChange({ ...draft, position: e.target.value })}
            placeholder="例如 Frontend Engineer"
            className={inputClass}
          />
          <datalist id="quick-create-position-suggestions">
            {renderSuggestionOptions(positionGroups)}
          </datalist>
        </label>
        <label className="flex flex-col gap-1.5 text-xs text-text-secondary">
          阶段
          <select
            value={draft.stage}
            onChange={(e) => onChange({ ...draft, stage: e.target.value as Stage })}
            className={inputClass}
          >
            <optgroup label="进行中">
              {ONGOING_STAGES.map((stage) => (
                <option key={stage} value={stage}>
                  {STAGE_LABELS[stage] ?? stage}
                </option>
              ))}
            </optgroup>
            <optgroup label="已结束">
              {TERMINAL_STAGES.map((stage) => (
                <option key={stage} value={stage}>
                  {STAGE_LABELS[stage] ?? stage}
                </option>
              ))}
            </optgroup>
          </select>
        </label>
      </div>
    </section>
  )
}
