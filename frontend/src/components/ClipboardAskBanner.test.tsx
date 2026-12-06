import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useUiPrefsStore } from '@/stores/uiPrefsStore'
import ClipboardAskBanner from './ClipboardAskBanner'

const { ask } = vi.hoisted(() => ({ ask: vi.fn() }))
vi.mock('@/lib/api', () => ({ api: { ask } }))

type ClipboardPayload = { text: string; hash: string }

describe('ClipboardAskBanner', () => {
  const originalElectronAPI = window.electronAPI
  let emit: ((payload: ClipboardPayload) => void) | null = null
  let unsubscribe: ReturnType<typeof vi.fn>
  let setClipboardWatch: ReturnType<typeof vi.fn>
  let onClipboardText: ReturnType<typeof vi.fn>

  const installElectron = () => {
    unsubscribe = vi.fn(() => {
      emit = null
    })
    setClipboardWatch = vi.fn(async () => ({ enabled: true }))
    onClipboardText = vi.fn((listener: (payload: ClipboardPayload) => void) => {
      emit = listener
      return unsubscribe
    })
    ;(window as any).electronAPI = { setClipboardWatch, onClipboardText }
  }

  beforeEach(() => {
    ask.mockReset()
    emit = null
    localStorage.clear()
    useUiPrefsStore.setState({ clipboardAskEnabled: false })
    delete (window as any).electronAPI
  })

  afterEach(() => {
    if (originalElectronAPI) (window as any).electronAPI = originalElectronAPI
    else delete (window as any).electronAPI
  })

  it('renders nothing outside Electron', () => {
    const { container } = render(<ClipboardAskBanner />)
    expect(container.innerHTML).toBe('')
  })

  it('stays inactive while the preference is off', () => {
    installElectron()
    const { container } = render(<ClipboardAskBanner />)
    expect(container.innerHTML).toBe('')
    expect(setClipboardWatch).toHaveBeenCalledWith(false)
    expect(onClipboardText).not.toHaveBeenCalled()
  })

  it('previews new clipboard text and sends it only after an explicit click', async () => {
    installElectron()
    useUiPrefsStore.setState({ clipboardAskEnabled: true })
    ask.mockResolvedValueOnce({ ok: true })

    render(<ClipboardAskBanner />)
    await waitFor(() => expect(setClipboardWatch).toHaveBeenCalledWith(true))
    await waitFor(() => expect(onClipboardText).toHaveBeenCalledTimes(1))

    emit?.({ text: '解释一下 TCP 三次握手', hash: 'h1' })

    const preview = await screen.findByTestId('clipboard-ask-preview')
    expect(preview.textContent).toContain('解释一下 TCP 三次握手')
    expect(ask).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '提问' }))

    await waitFor(() => expect(ask).toHaveBeenCalledWith('解释一下 TCP 三次握手'))
    await waitFor(() => expect(screen.queryByTestId('clipboard-ask-banner')).toBeNull())
  })

  it('dismisses without asking when the user ignores the snippet', async () => {
    installElectron()
    useUiPrefsStore.setState({ clipboardAskEnabled: true })

    render(<ClipboardAskBanner />)
    await waitFor(() => expect(onClipboardText).toHaveBeenCalledTimes(1))
    emit?.({ text: '一段不想提问的文字', hash: 'h2' })

    fireEvent.click(await screen.findByRole('button', { name: '忽略' }))

    expect(screen.queryByTestId('clipboard-ask-banner')).toBeNull()
    expect(ask).not.toHaveBeenCalled()
  })

  it('keeps the snippet and surfaces the error when asking fails', async () => {
    installElectron()
    useUiPrefsStore.setState({ clipboardAskEnabled: true })
    ask.mockRejectedValueOnce(new Error('模型未配置'))

    render(<ClipboardAskBanner />)
    await waitFor(() => expect(onClipboardText).toHaveBeenCalledTimes(1))
    emit?.({ text: '会失败的问题', hash: 'h3' })

    fireEvent.click(await screen.findByRole('button', { name: '提问' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('模型未配置')
    expect(screen.getByTestId('clipboard-ask-banner')).toBeTruthy()
  })
})
