import { useState, useEffect } from 'react'
import { Smartphone } from 'lucide-react'
import QRCode from 'qrcode'
import { GradientCard } from './shared'
import { buildApiUrl } from '@/lib/backendUrl'
import { buildMobileAnswerViewUrl } from '@/lib/mobileAnswerView'

type ViewMode = 'full' | 'answer'

function LanToggle({
  checked,
  disabled,
  onChange,
}: {
  checked: boolean
  disabled?: boolean
  onChange: () => void
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label="手机访问"
      disabled={disabled}
      onClick={onChange}
      className={`relative flex-shrink-0 w-8 h-[18px] rounded-full transition-colors ${
        checked ? 'bg-accent-green' : 'bg-bg-hover'
      } disabled:cursor-wait disabled:opacity-60`}
    >
      <span
        className={`absolute top-0.5 w-3.5 h-3.5 rounded-full bg-white transition-all ${
          checked ? 'left-[18px]' : 'left-0.5'
        }`}
      />
    </button>
  )
}

export default function NetworkQRCode() {
  const lanSupported = Boolean(window.electronAPI?.getLanAccess && window.electronAPI?.setLanAccess)
  const [qrSrc, setQrSrc] = useState<string | null>(null)
  const [networkUrl, setNetworkUrl] = useState<string | null>(null)
  const [mode, setMode] = useState<ViewMode>('answer')
  const [lanEnabled, setLanEnabled] = useState(true)
  const [lanReady, setLanReady] = useState(() => !lanSupported)
  const [lanToggling, setLanToggling] = useState(false)
  const [restartNotice, setRestartNotice] = useState(false)
  const [saveError, setSaveError] = useState(false)
  const displayUrl = networkUrl && mode === 'answer' ? buildMobileAnswerViewUrl(networkUrl) : networkUrl

  useEffect(() => {
    if (!lanSupported) return
    let cancelled = false

    window.electronAPI?.getLanAccess?.()
      .then((state) => {
        if (!cancelled) setLanEnabled(state.enabled)
      })
      .catch(() => {
        // Keep the default enabled state if IPC is unavailable.
      })
      .finally(() => {
        if (!cancelled) setLanReady(true)
      })

    return () => {
      cancelled = true
    }
  }, [lanSupported])

  useEffect(() => {
    if (!lanReady || !lanEnabled) return
    let cancelled = false

    async function loadNetworkQr() {
      try {
        const response = await fetch(buildApiUrl('/api/network-info'))
        if (cancelled) return
        const data = await response.json() as { url?: unknown }
        if (cancelled) return
        const url = typeof data.url === 'string' ? data.url : ''
        if (!url) return

        setNetworkUrl(url)
      } catch {
        // Network QR is optional; keep settings usable if LAN discovery fails.
      }
    }

    void loadNetworkQr()
    return () => {
      cancelled = true
    }
  }, [lanEnabled, lanReady])

  useEffect(() => {
    if (!lanEnabled || !displayUrl) {
      setQrSrc(null)
      return
    }
    let cancelled = false
    QRCode.toDataURL(displayUrl, {
      width: 200,
      margin: 2,
      color: { dark: '#000000', light: '#ffffff' },
    })
      .then((src) => {
        if (!cancelled) setQrSrc(src)
      })
      .catch(() => {
        // QR generation failure should not break settings.
      })
    return () => {
      cancelled = true
    }
  }, [displayUrl, lanEnabled])

  async function handleLanToggle() {
    const setLanAccess = window.electronAPI?.setLanAccess
    if (!setLanAccess || lanToggling) return

    setLanToggling(true)
    setSaveError(false)
    try {
      const state = await setLanAccess(!lanEnabled)
      setLanEnabled(state.enabled)
      if (state.saved === false) {
        setSaveError(true)
        setRestartNotice(false)
      } else {
        setRestartNotice(Boolean(state.restartRequired))
      }
    } catch {
      setSaveError(true)
    } finally {
      setLanToggling(false)
    }
  }

  if (lanSupported && !lanEnabled) {
    return (
      <GradientCard className="p-4 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-text-muted uppercase tracking-wider">
            <Smartphone className="w-3.5 h-3.5" />
            手机访问
          </div>
          <LanToggle checked={false} disabled={lanToggling} onChange={() => void handleLanToggle()} />
        </div>
        <p className="text-[11px] text-text-secondary leading-relaxed">
          {restartNotice ? '重启应用后关闭手机访问，重启前仍可扫码' : '手机访问已关闭，开启并重启应用后可用手机扫码'}
        </p>
        {restartNotice && <p className="text-[10px] text-accent-blue">重启应用后生效</p>}
        {saveError && <p className="text-[10px] text-accent-red">保存失败，请检查权限后重试</p>}
      </GradientCard>
    )
  }

  if (!networkUrl || !displayUrl) {
    if (lanSupported && (restartNotice || saveError)) {
      return (
        <GradientCard className="p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-text-muted uppercase tracking-wider">
              <Smartphone className="w-3.5 h-3.5" />
              手机访问
            </div>
            <LanToggle checked={lanEnabled} disabled={lanToggling} onChange={() => void handleLanToggle()} />
          </div>
          {restartNotice && <p className="text-[11px] text-text-secondary leading-relaxed">重启应用后生效</p>}
          {saveError && <p className="text-[10px] text-accent-red">保存失败，请检查权限后重试</p>}
        </GradientCard>
      )
    }
    return null
  }

  return (
    <GradientCard className="p-4 space-y-3">
      <div className="flex items-center gap-1.5 text-xs font-semibold text-text-muted uppercase tracking-wider">
        <Smartphone className="w-3.5 h-3.5" />
        手机扫码访问
      </div>
      <div className="flex justify-center gap-2">
        {([
          ['full', '完整界面'],
          ['answer', '答题视图'],
        ] as const).map(([value, label]) => (
          <button
            key={value}
            type="button"
            aria-pressed={mode === value}
            onClick={() => setMode(value)}
            className={`rounded-full px-3 py-1 text-xs transition-colors ${
              mode === value
                ? 'bg-accent-blue text-white'
                : 'bg-bg-secondary text-text-muted hover:text-text-primary'
            }`}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="flex flex-col items-center gap-2">
        {qrSrc && <img src={qrSrc} alt="QR Code" className="rounded-lg" width={160} height={160} />}
        <p className="text-[11px] text-accent-blue break-all text-center select-all">{displayUrl}</p>
        <p className="text-[10px] text-text-muted text-center">
          {mode === 'answer'
            ? '手机只显示当前问题与答案，不加载电脑端完整界面'
            : '手机和电脑需在同一 WiFi 下，音频在电脑端采集'}
        </p>
        <p className="text-[10px] text-text-muted text-center">若手机打不开，请在系统防火墙中允许本应用</p>
      </div>
      {lanSupported && (
        <div className="flex items-center justify-between gap-2 border-t border-bg-hover/50 pt-3">
          <div className="min-w-0">
            <span className="text-xs font-medium text-text-primary">手机访问</span>
            {restartNotice && <p className="mt-0.5 text-[10px] text-accent-blue">重启应用后生效</p>}
            {saveError && <p className="mt-0.5 text-[10px] text-accent-red">保存失败，请检查权限后重试</p>}
          </div>
          <LanToggle checked={lanEnabled} disabled={lanToggling} onChange={() => void handleLanToggle()} />
        </div>
      )}
    </GradientCard>
  )
}
