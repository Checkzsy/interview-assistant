import type { OverlayStatePayload } from '@/lib/interviewOverlay'

export {}

declare global {
  interface Window {
    electronAPI?: {
    hideWindow: () => Promise<void>
    minimizeWindow: () => Promise<void>
    quitApp: () => Promise<void>
    showWindow: () => Promise<void>
    getLanAccess?: () => Promise<{ enabled: boolean }>
    setLanAccess?: (enabled: boolean) => Promise<{ enabled: boolean; restartRequired: boolean; saved?: boolean }>
      getShortcuts: () => Promise<Record<string, { action: string; key: string; defaultKey: string; label: string; category: string; status?: string }>>
      updateShortcuts: (shortcuts: Array<{ action: string; key: string }>) => Promise<{ ok: boolean; error?: string; shortcuts: Record<string, unknown> }>
      resetShortcuts: () => Promise<{ ok: boolean; error?: string; shortcuts: Record<string, unknown> }>
      toggleAlwaysOnTop: () => Promise<boolean>
      toggleContentProtection: () => Promise<boolean>
      setContentProtection?: (enabled: boolean) => Promise<boolean>
      getWindowState: () => Promise<{
        alwaysOnTop: boolean
        contentProtection: boolean
        visible: boolean
        captureCapability?: CaptureCapability
      }>
      getCaptureCapability?: () => Promise<CaptureCapability>
      setClipboardWatch?: (enabled: boolean) => Promise<{ enabled: boolean }>
      onClipboardText?: (callback: (payload: { text: string; hash: string }) => void) => (() => void)
      syncOverlayWindow?: (payload: Partial<OverlayStatePayload> & { visible?: boolean }) => Promise<{ ok: boolean; visible: boolean }>
      resizeOverlayWindow?: (payload: { width?: number; height?: number }) => Promise<{ ok: boolean; width?: number; height?: number; skipped?: boolean }>
      destroyOverlay?: () => Promise<{ ok: boolean }>
      moveOverlayWindow?: (dx: number, dy: number) => Promise<void>
      overlayDragStart?: () => void
      overlayDragEnd?: () => void
      getOverlayState?: () => Promise<(OverlayStatePayload & { visible: boolean }) | null>
      onOverlayState?: (callback: (payload: OverlayStatePayload) => void) => (() => void)
      onCycleOverlayOpacity?: (callback: () => void) => (() => void)
      onShortcuts?: (callback: (payload: Record<string, Record<string, unknown>> | undefined) => void) => (() => void)
      onFocusTabCommand?: (callback: (direction: 'prev' | 'next') => void) => (() => void)
      onOverlayQuestionCommand?: (callback: (direction: 'prev' | 'next') => void) => (() => void)
      onOverlayScrollCommand?: (callback: (payload: { target: 'answer' | 'question'; direction: 'up' | 'down' }) => void) => (() => void)
      onDesktopToast?: (callback: (payload: { message: string; level?: 'info' | 'success' | 'warn' | 'error' } | string) => void) => (() => void)
      onConfigUpdated?: (callback: (payload: Record<string, unknown>) => void) => (() => void)
      removeOverlayStateListener?: (listener?: (...args: unknown[]) => void) => void
      // 更新模块（Electron 桌面版专属；浏览器模式不存在 electronAPI）
      openExternal?: (url: string) => Promise<{ ok: boolean; error?: string }>
      getUpdaterState?: () => Promise<UpdaterState>
      checkForUpdate?: () => Promise<UpdaterState>
      downloadUpdate?: () => Promise<UpdaterState>
      installUpdate?: (options?: { silent?: boolean }) => Promise<{ ok: boolean; error?: string }>
      onUpdaterState?: (callback: (state: UpdaterState) => void) => (() => void)
    }
  }

  interface CaptureCapability {
    platform: string
    /** Windows: build >= 19041 才是真正的「窗口排除」，否则只是黑块回退 */
    supported: boolean
    mode: 'exclude' | 'monitor' | 'screencapturekit' | 'native'
    label: string
    detail: string
  }

  interface UpdaterState {
    current: string | null
    latest: string | null
    hasUpdate: boolean
    asset: { name: string; size: number | null; url: string | null; updatedAt: string | null } | null
    releaseName: string | null
    publishedAt: string | null
    checking: boolean
    checkError: string | null
    download: {
      status: 'idle' | 'downloading' | 'done' | 'error'
      received: number
      total: number
      error: string | null
      downloadedPath: string | null
      /** 本次已下载/正在下载的目标版本；与 latest 不一致时不得安装 */
      targetVersion: string | null
      targetId: string | null
    }
    install: { blocked: boolean; reason: string | null }
    installing: boolean
    installError: string | null
  }
}
