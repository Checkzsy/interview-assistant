import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import QRCode from 'qrcode'

import NetworkQRCode from './NetworkQRCode'

const qrcodeMock = vi.hoisted(() => ({
  toDataURL: vi.fn(),
}))

vi.mock('qrcode', () => ({
  default: qrcodeMock,
}))

vi.mock('@/lib/backendUrl', () => ({
  buildApiUrl: (path: string) => path,
}))

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('NetworkQRCode', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    qrcodeMock.toDataURL.mockResolvedValue('data:image/png;base64,qr')
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    delete window.electronAPI
  })

  it('renders the answer-view LAN URL and QR image by default', async () => {
    const json = vi.fn().mockResolvedValue({ url: 'http://192.168.1.9:8000' })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ json }))

    render(<NetworkQRCode />)

    expect(await screen.findByText('http://192.168.1.9:8000/?view=answer')).toBeInTheDocument()
    await waitFor(() => {
      expect(QRCode.toDataURL).toHaveBeenCalledWith('http://192.168.1.9:8000/?view=answer', {
        width: 200,
        margin: 2,
        color: { dark: '#000000', light: '#ffffff' },
      })
    })
    expect(screen.getByRole('img', { name: 'QR Code' })).toHaveAttribute('src', 'data:image/png;base64,qr')
  })

  it('defaults to the answer-only view while preserving the full-app switch and token', async () => {
    const json = vi.fn().mockResolvedValue({ url: 'http://192.168.31.99:18080/?t=abc' })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ json }))

    render(<NetworkQRCode />)
    expect(await screen.findByText('http://192.168.31.99:18080/?t=abc&view=answer')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '答题视图' })).toHaveAttribute('aria-pressed', 'true')

    fireEvent.click(screen.getByRole('button', { name: '完整界面' }))
    expect(await screen.findByText('http://192.168.31.99:18080/?t=abc')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '答题视图' }))
    expect(await screen.findByText('http://192.168.31.99:18080/?t=abc&view=answer')).toBeInTheDocument()
  })

  it('stops processing network info when unmounted before fetch resolves', async () => {
    const fetchResult = deferred<{ json: () => Promise<{ url: string }> }>()
    const json = vi.fn().mockResolvedValue({ url: 'http://192.168.1.9:8000' })
    vi.stubGlobal('fetch', vi.fn().mockReturnValue(fetchResult.promise))

    const { unmount } = render(<NetworkQRCode />)
    unmount()

    await act(async () => {
      fetchResult.resolve({ json })
      await fetchResult.promise
      await Promise.resolve()
    })

    expect(json).not.toHaveBeenCalled()
    expect(QRCode.toDataURL).not.toHaveBeenCalled()
  })

  it('hides the QR and network request when desktop LAN access is disabled', async () => {
    vi.stubGlobal('electronAPI', {
      getLanAccess: vi.fn().mockResolvedValue({ enabled: false }),
      setLanAccess: vi.fn(),
    })
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    render(<NetworkQRCode />)

    expect(await screen.findByText('手机访问已关闭，开启并重启应用后可用手机扫码')).toBeInTheDocument()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(QRCode.toDataURL).not.toHaveBeenCalled()
    expect(screen.queryByRole('img', { name: 'QR Code' })).not.toBeInTheDocument()
  })

  it('enables LAN access from the switch and shows the restart hint', async () => {
    const setLanAccess = vi.fn().mockResolvedValue({ enabled: true, restartRequired: true })
    vi.stubGlobal('electronAPI', {
      getLanAccess: vi.fn().mockResolvedValue({ enabled: false }),
      setLanAccess,
    })
    const json = vi.fn().mockResolvedValue({ url: 'http://192.168.1.9:8000' })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ json }))

    render(<NetworkQRCode />)

    const toggle = await screen.findByRole('switch', { name: '手机访问' })
    expect(toggle).toHaveAttribute('aria-checked', 'false')
    expect(toggle.className).toContain('h-[18px]')
    fireEvent.click(toggle)

    await waitFor(() => {
      expect(setLanAccess).toHaveBeenCalledWith(true)
    })
    expect(await screen.findByText('重启应用后生效')).toBeInTheDocument()
  })

  it('does not render the LAN switch in browser mode', async () => {
    const json = vi.fn().mockResolvedValue({ url: 'http://192.168.1.9:8000' })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ json }))

    render(<NetworkQRCode />)

    expect(await screen.findByText('http://192.168.1.9:8000/?view=answer')).toBeInTheDocument()
    expect(screen.queryByRole('switch', { name: '手机访问' })).not.toBeInTheDocument()
  })

  it('disables LAN access from the switch and hides the QR', async () => {
    const setLanAccess = vi.fn().mockResolvedValue({ enabled: false, restartRequired: true })
    vi.stubGlobal('electronAPI', {
      getLanAccess: vi.fn().mockResolvedValue({ enabled: true }),
      setLanAccess,
    })
    const json = vi.fn().mockResolvedValue({ url: 'http://192.168.1.9:8000' })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ json }))

    render(<NetworkQRCode />)

    const toggle = await screen.findByRole('switch', { name: '手机访问' })
    expect(toggle).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(toggle)

    await waitFor(() => {
      expect(setLanAccess).toHaveBeenCalledWith(false)
    })
    expect(await screen.findByText('重启应用后关闭手机访问，重启前仍可扫码')).toBeInTheDocument()
    expect(screen.queryByRole('img', { name: 'QR Code' })).not.toBeInTheDocument()
    expect(screen.getByText('重启应用后生效')).toBeInTheDocument()
  })

  it('keeps LAN access enabled when reading the preference fails', async () => {
    vi.stubGlobal('electronAPI', {
      getLanAccess: vi.fn().mockRejectedValue(new Error('ipc unavailable')),
      setLanAccess: vi.fn(),
    })
    const json = vi.fn().mockResolvedValue({ url: 'http://192.168.1.9:8000' })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ json }))

    render(<NetworkQRCode />)

    expect(await screen.findByText('http://192.168.1.9:8000/?view=answer')).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: '手机访问' })).toHaveAttribute('aria-checked', 'true')
  })

  it('keeps current state and shows an error when saving LAN preference fails', async () => {
    const setLanAccess = vi.fn().mockResolvedValue({ enabled: true, restartRequired: false, saved: false })
    vi.stubGlobal('electronAPI', {
      getLanAccess: vi.fn().mockResolvedValue({ enabled: true }),
      setLanAccess,
    })
    const json = vi.fn().mockResolvedValue({ url: 'http://192.168.1.9:8000' })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ json }))

    render(<NetworkQRCode />)

    const toggle = await screen.findByRole('switch', { name: '手机访问' })
    fireEvent.click(toggle)

    await waitFor(() => {
      expect(setLanAccess).toHaveBeenCalledWith(false)
    })
    expect(toggle).toHaveAttribute('aria-checked', 'true')
    expect(await screen.findByText('保存失败，请检查权限后重试')).toBeInTheDocument()
    expect(screen.queryByText('重启应用后生效')).not.toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'QR Code' })).toBeInTheDocument()
  })
})
