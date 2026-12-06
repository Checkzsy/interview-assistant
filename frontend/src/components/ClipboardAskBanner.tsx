import { useEffect, useState } from 'react'
import { ClipboardPaste, X } from 'lucide-react'
import { api } from '@/lib/api'
import { useUiPrefsStore } from '@/stores/uiPrefsStore'

export type ClipboardAskPayload = { text: string; hash: string }

export default function ClipboardAskBanner() {
  const enabled = useUiPrefsStore((state) => state.clipboardAskEnabled)
  const [pending, setPending] = useState<ClipboardAskPayload | null>(null)
  const [asking, setAsking] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    const bridge = window.electronAPI
    if (!bridge?.setClipboardWatch || !bridge?.onClipboardText) return
    void bridge.setClipboardWatch(enabled)
    if (!enabled) {
      setPending(null)
      setError('')
      return
    }
    return bridge.onClipboardText((payload) => {
      if (!payload?.text) return
      setPending(payload)
      setError('')
    })
  }, [enabled])

  if (!enabled || !pending) return null

  const handleAsk = async () => {
    if (asking) return
    setAsking(true)
    setError('')
    try {
      await api.ask(pending.text)
      setPending(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : '提问失败')
    } finally {
      setAsking(false)
    }
  }

  return (
    <div
      data-testid="clipboard-ask-banner"
      className="fixed bottom-24 left-1/2 z-50 w-[min(92vw,36rem)] -translate-x-1/2 rounded-xl border border-border bg-bg-elevated/95 p-3 shadow-lg backdrop-blur"
    >
      <div className="flex items-start gap-2.5">
        <ClipboardPaste className="mt-0.5 h-4 w-4 shrink-0 text-accent" />
        <div className="min-w-0 flex-1">
          <p className="text-[10px] font-medium text-text-muted">检测到剪切板新内容</p>
          <p
            data-testid="clipboard-ask-preview"
            className="mt-1 line-clamp-2 break-words text-xs leading-relaxed text-text-primary"
          >
            {pending.text}
          </p>
          {error && (
            <p role="alert" className="mt-1.5 text-[11px] text-accent-red">
              {error}
            </p>
          )}
          <div className="mt-2 flex items-center gap-2">
            <button
              type="button"
              onClick={handleAsk}
              disabled={asking}
              className="rounded-md bg-accent px-3 py-1 text-[11px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-60"
            >
              {asking ? '提交中…' : '提问'}
            </button>
            <button
              type="button"
              onClick={() => setPending(null)}
              className="rounded-md px-2 py-1 text-[11px] text-text-muted transition-colors hover:bg-bg-hover hover:text-text-primary"
            >
              忽略
            </button>
          </div>
        </div>
        <button
          type="button"
          aria-label="关闭"
          onClick={() => setPending(null)}
          className="rounded p-1 text-text-muted transition-colors hover:bg-bg-hover hover:text-text-primary"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  )
}
