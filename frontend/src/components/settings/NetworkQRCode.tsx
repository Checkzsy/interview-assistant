import { useState, useEffect } from 'react'
import { Smartphone } from 'lucide-react'
import QRCode from 'qrcode'
import { GradientCard } from './shared'
import { buildApiUrl } from '@/lib/backendUrl'
import { buildMobileAnswerViewUrl } from '@/lib/mobileAnswerView'

type ViewMode = 'full' | 'answer'

export default function NetworkQRCode() {
  const [qrSrc, setQrSrc] = useState<string | null>(null)
  const [networkUrl, setNetworkUrl] = useState<string | null>(null)
  const [mode, setMode] = useState<ViewMode>('full')
  const displayUrl = networkUrl && mode === 'answer' ? buildMobileAnswerViewUrl(networkUrl) : networkUrl

  useEffect(() => {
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
  }, [])

  useEffect(() => {
    if (!displayUrl) return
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
  }, [displayUrl])

  if (!networkUrl || !displayUrl) return null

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
    </GradientCard>
  )
}
