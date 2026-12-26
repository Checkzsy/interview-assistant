import { useCallback, useEffect, useRef, useState, lazy, Suspense } from 'react'
import {
  X,
  LayoutGrid,
  Mic,
  BrainCircuit,
  Settings2,
  Search,
} from 'lucide-react'
import { useUiSettings } from '@/stores/hooks'
import { INPUT_FIELD_STYLE, SettingsSearchContext } from './shared'
import ConfirmDialog from '@/components/common/ConfirmDialog'

const PreferencesTab = lazy(() => import('./PreferencesTab'))
const SpeechTab = lazy(() => import('./SpeechTab'))
const ModelsTab = lazy(() => import('./ModelsTab'))

export default function SettingsDrawer() {
  const { settingsOpen, toggleSettings, settingsDrawerTab, setSettingsDrawerTab } = useUiSettings()

  const drawerRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const previousActiveRef = useRef<HTMLElement | null>(null)
  const wasOpenRef = useRef(false)
  const dirtyExplicitCountRef = useRef(0)
  const [searchQuery, setSearchQuery] = useState('')
  const [noResults, setNoResults] = useState(false)
  const [dirtyExplicitSections, setDirtyExplicitSections] = useState<Record<string, boolean>>({})
  const [pendingAction, setPendingAction] = useState<
    { type: 'close' } | { type: 'tab'; tab: 'general' | 'config' | 'models' } | null
  >(null)
  const dirtyExplicitCount = Object.values(dirtyExplicitSections).filter(Boolean).length
  const dirtyExplicitLabels = [
    dirtyExplicitSections.speech ? '语音配置' : null,
    dirtyExplicitSections.models ? '模型配置' : null,
  ].filter(Boolean)

  useEffect(() => {
    const handleDirtyChange = (event: Event) => {
      const detail = (event as CustomEvent<{ key?: string; dirty?: boolean }>).detail
      if (!detail?.key) return
      setDirtyExplicitSections((prev) => ({ ...prev, [detail.key as string]: !!detail.dirty }))
    }
    window.addEventListener('settings-dirty-change', handleDirtyChange)
    return () => window.removeEventListener('settings-dirty-change', handleDirtyChange)
  }, [])

  useEffect(() => {
    dirtyExplicitCountRef.current = dirtyExplicitCount
  }, [dirtyExplicitCount])

  const closeSettings = useCallback(() => {
    if (dirtyExplicitCountRef.current > 0) {
      // 有未保存改动时挂起动作，交给统一确认框，确认后再真正关闭。
      setPendingAction({ type: 'close' })
      return
    }
    toggleSettings()
  }, [toggleSettings])

  const changeTab = useCallback((tab: typeof settingsDrawerTab) => {
    if (tab === settingsDrawerTab) return
    if (dirtyExplicitCountRef.current > 0) {
      setPendingAction({ type: 'tab', tab })
      return
    }
    setSettingsDrawerTab(tab)
  }, [setSettingsDrawerTab, settingsDrawerTab])

  const confirmPendingAction = useCallback(() => {
    const action = pendingAction
    setPendingAction(null)
    if (!action) return
    if (action.type === 'close') {
      toggleSettings()
      return
    }
    setSettingsDrawerTab(action.tab)
  }, [pendingAction, setSettingsDrawerTab, toggleSettings])

  // 检查搜索是否有命中 (仅 general/config tab 判断, 兼容 lazy tab 的挂载时序)
  useEffect(() => {
    if (!settingsOpen) return
    if (!searchQuery.trim() || settingsDrawerTab === 'models') {
      setNoResults(false)
      return
    }
    let cancelled = false
    const checkHits = () => {
      if (cancelled) return
      const hits = contentRef.current?.querySelectorAll('[data-search-title]')
      setNoResults(!hits || hits.length === 0)
    }
    // 多次检查覆盖 lazy load / React batch 时序
    const timers = [
      setTimeout(checkHits, 0),
      setTimeout(checkHits, 60),
      setTimeout(checkHits, 200),
    ]
    const observer = contentRef.current ? new MutationObserver(checkHits) : null
    if (contentRef.current && observer) {
      observer.observe(contentRef.current, { childList: true, subtree: true })
    }
    return () => {
      cancelled = true
      timers.forEach((t) => clearTimeout(t))
      observer?.disconnect()
    }
  }, [searchQuery, settingsDrawerTab, settingsOpen])

  useEffect(() => {
    if (!settingsOpen) {
      if (wasOpenRef.current) {
        previousActiveRef.current?.focus()
        wasOpenRef.current = false
      }
      return
    }
    if (!wasOpenRef.current) {
      previousActiveRef.current = document.activeElement as HTMLElement | null
      wasOpenRef.current = true
    }
  }, [settingsOpen])

  useEffect(() => {
    if (!settingsOpen || !drawerRef.current) return
    const root = drawerRef.current

    // 涵盖原生表单元素 + 可编辑元素 + ARIA 自定义控件 + 显式 tabindex 节点
    const FOCUSABLE_SELECTOR = [
      'a[href]',
      'button:not([disabled])',
      'input:not([disabled]):not([type="hidden"])',
      'select:not([disabled])',
      'textarea:not([disabled])',
      '[contenteditable]:not([contenteditable="false"])',
      '[role="checkbox"]:not([aria-disabled="true"])',
      '[role="switch"]:not([aria-disabled="true"])',
      '[role="radio"]:not([aria-disabled="true"])',
      '[role="menuitem"]',
      '[role="tab"]',
      '[tabindex]:not([tabindex="-1"])',
    ].join(',')

    const collectFocusable = (): HTMLElement[] => {
      const nodes = Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
      return nodes.filter((el) => {
        if (el.hasAttribute('disabled')) return false
        if (el.getAttribute('aria-hidden') === 'true') return false
        if (el.getAttribute('tabindex') === '-1') return false
        if (el.offsetWidth === 0 && el.offsetHeight === 0 && el.getClientRects().length === 0) {
          return false
        }
        return true
      })
    }

    const initial = collectFocusable()
    initial[0]?.focus()

    const hasExternalModal = () =>
      Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"]')).some(
        (dialog) => !root.contains(dialog),
      )

    const handleKeyDown = (e: KeyboardEvent) => {
      // 确认框等 portal 到 body 的上层弹窗打开时，把 Tab 与 Esc 让给它们。
      if (hasExternalModal()) return
      if (e.key === 'Escape') {
        closeSettings()
        return
      }
      if (e.key !== 'Tab') return
      const nodes = collectFocusable()
      if (nodes.length === 0) return
      const idx = nodes.indexOf(document.activeElement as HTMLElement)
      if (e.shiftKey) {
        if (idx <= 0) {
          e.preventDefault()
          nodes[nodes.length - 1].focus()
        }
      } else {
        if (idx === -1 || idx >= nodes.length - 1) {
          e.preventDefault()
          nodes[0].focus()
        }
      }
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [settingsOpen, closeSettings])

  if (!settingsOpen) return null

  const tabs: { key: typeof settingsDrawerTab; label: string; icon: React.ReactNode }[] = [
    { key: 'general', label: '常用', icon: <LayoutGrid className="w-3.5 h-3.5" /> },
    { key: 'config', label: '语音', icon: <Mic className="w-3.5 h-3.5" /> },
    { key: 'models', label: '模型', icon: <BrainCircuit className="w-3.5 h-3.5" /> },
  ]

  const activeTabIdx = tabs.findIndex((t) => t.key === settingsDrawerTab)

  return (
    <>
      <div className="fixed inset-0 bg-black/60 backdrop-blur-sm z-40 animate-fade-in" onClick={closeSettings} />
      <div ref={drawerRef} role="dialog" aria-modal="true" aria-labelledby="settings-title" className="animate-drawer-slide-in fixed right-0 top-0 bottom-0 w-full sm:w-[520px] lg:w-[560px] bg-bg-secondary/95 backdrop-blur-xl z-50 shadow-2xl shadow-black/40 flex flex-col border-l border-bg-tertiary/80">
        {/* Header */}
        <div className="flex-shrink-0 border-b border-bg-tertiary px-4 pt-4 pb-0 bg-bg-secondary/95">
          <div className="flex items-start justify-between mb-3">
            <div className="min-w-0">
              <h2 id="settings-title" className="text-base font-semibold text-text-primary flex items-center gap-2">
                <Settings2 className="w-4.5 h-4.5 text-accent-blue" />
                设置中心
              </h2>
              <p className="text-[11px] text-text-muted mt-0.5">常用偏好、语音链路、模型队列分区管理</p>
              {dirtyExplicitLabels.length > 0 && (
                <p className="mt-1 text-[11px] font-medium text-accent-amber">
                  未保存：{dirtyExplicitLabels.join(' · ')}
                </p>
              )}
            </div>
            <button type="button" onClick={closeSettings} className="p-1.5 rounded-lg text-text-muted hover:text-text-primary hover:bg-bg-tertiary transition-all duration-150 active:scale-95" aria-label="关闭">
              <X className="w-5 h-5" />
            </button>
          </div>
          {/* 搜索框: 快速过滤 Section/Collapsible (仅 general/config tab 支持结构化过滤) */}
          <div className="relative mb-3">
            <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-text-muted pointer-events-none" />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && searchQuery) {
                  e.stopPropagation()
                  setSearchQuery('')
                }
              }}
              placeholder={settingsDrawerTab === 'models' ? '模型页直接在队列中编辑' : '搜索设置项，如 VAD / 知识库 / 截图 / 主题'}
              aria-label="搜索设置项"
              className="w-full text-xs pl-8 pr-8 py-2 rounded-lg bg-bg-tertiary/60 border border-bg-hover/60 text-text-primary placeholder-text-muted focus:outline-none focus:border-accent-blue/60 focus:ring-2 focus:ring-accent-blue/20 transition"
              disabled={settingsDrawerTab === 'models'}
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="absolute right-2 top-1/2 -translate-y-1/2 p-0.5 rounded text-text-muted hover:text-accent-red hover:bg-bg-hover/50"
                aria-label="清空搜索"
                title="清空搜索 (Esc)"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          {/* Tab bar with animated indicator */}
          <div className="relative">
            <div className="flex rounded-xl bg-bg-tertiary/80 p-1 gap-1">
              {tabs.map((t) => (
                <button
                  key={t.key}
                  type="button"
                  onClick={() => changeTab(t.key)}
                  className={`relative flex-1 flex items-center justify-center gap-1.5 py-2.5 px-2 rounded-lg text-xs font-medium transition-all z-10 ${
                    settingsDrawerTab === t.key
                      ? 'text-accent-blue'
                      : 'text-text-muted hover:text-text-primary'
                  }`}
                >
                  {t.icon}
                  {t.label}
                </button>
              ))}
            </div>
            {/* Sliding indicator */}
            <div
              className="absolute top-1 bottom-1 rounded-lg bg-bg-secondary shadow-sm transition-all duration-200 ease-out"
              style={{
                left: `calc(${activeTabIdx} * ${100 / tabs.length}% + 4px)`,
                width: `calc(${100 / tabs.length}% - 8px)`,
              }}
            />
          </div>
        </div>

        {/* Content */}
        <div
          ref={contentRef}
          data-testid="settings-drawer-content"
          className="flex-1 overflow-y-auto min-h-0 pb-[env(safe-area-inset-bottom)]"
        >
          <SettingsSearchContext.Provider value={settingsDrawerTab === 'models' ? '' : searchQuery}>
            <Suspense fallback={<div className="flex items-center justify-center py-12 text-text-muted text-sm">加载中…</div>}>
              {settingsDrawerTab === 'general' && <PreferencesTab />}
              {settingsDrawerTab === 'config' && <SpeechTab />}
              {settingsDrawerTab === 'models' && <ModelsTab />}
            </Suspense>
            {noResults && (
              <div className="flex flex-col items-center justify-center py-12 gap-3 text-center">
                <Search className="w-8 h-8 text-text-muted/40" />
                <div>
                  <p className="text-sm text-text-primary font-medium">没有找到匹配 "{searchQuery}" 的设置项</p>
                  <p className="text-[11px] text-text-muted mt-1">
                    可以试试 "VAD / KB / 截图 / 主题 / 快捷词"，或切到其它 Tab
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-bg-tertiary/60 border border-bg-hover/60 text-xs text-text-primary hover:bg-bg-hover/60 transition"
                >
                  <X className="w-3 h-3" />
                  清空搜索
                </button>
              </div>
            )}
          </SettingsSearchContext.Provider>
        </div>
      </div>

      <style>{INPUT_FIELD_STYLE}</style>

      <ConfirmDialog
        open={pendingAction != null}
        tone="default"
        title={pendingAction?.type === 'tab' ? '切换前放弃未保存的更改？' : '关闭前放弃未保存的更改？'}
        description="未保存的改动会丢失。"
        confirmLabel={pendingAction?.type === 'tab' ? '放弃并切换' : '放弃并关闭'}
        cancelLabel="继续编辑"
        onCancel={() => setPendingAction(null)}
        onConfirm={confirmPendingAction}
      >
        {dirtyExplicitLabels.length > 0 ? (
          <div className="rounded-lg border border-accent-amber/30 bg-accent-amber/10 px-3 py-2 text-accent-amber">
            未保存：{dirtyExplicitLabels.join(' · ')}
          </div>
        ) : null}
      </ConfirmDialog>
    </>
  )
}
