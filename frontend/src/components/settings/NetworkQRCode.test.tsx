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
  })

  it('renders the LAN URL and QR image after network info loads', async () => {
    const json = vi.fn().mockResolvedValue({ url: 'http://192.168.1.9:8000' })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ json }))

    render(<NetworkQRCode />)

    expect(await screen.findByText('http://192.168.1.9:8000')).toBeInTheDocument()
    await waitFor(() => {
      expect(QRCode.toDataURL).toHaveBeenCalledWith('http://192.168.1.9:8000', {
        width: 200,
        margin: 2,
        color: { dark: '#000000', light: '#ffffff' },
      })
    })
    expect(screen.getByRole('img', { name: 'QR Code' })).toHaveAttribute('src', 'data:image/png;base64,qr')
  })

  it('switches the QR target between the full app and the answer-only view', async () => {
    const json = vi.fn().mockResolvedValue({ url: 'http://192.168.31.99:18080/?t=abc' })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ json }))

    render(<NetworkQRCode />)
    expect(await screen.findByText('http://192.168.31.99:18080/?t=abc')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '答题视图' }))
    expect(await screen.findByText('http://192.168.31.99:18080/?t=abc&view=answer')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '答题视图' })).toHaveAttribute('aria-pressed', 'true')

    fireEvent.click(screen.getByRole('button', { name: '完整界面' }))
    expect(await screen.findByText('http://192.168.31.99:18080/?t=abc')).toBeInTheDocument()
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
})
