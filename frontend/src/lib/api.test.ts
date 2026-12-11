import { afterEach, describe, expect, it, vi } from 'vitest'
import * as apiModule from './api'
import { api, getErrorMessage } from './api'

function jsonResponse(body: unknown, init: ResponseInit) {
  return new Response(JSON.stringify(body), {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init.headers ?? {}) },
  })
}

describe('api error handling', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('formats FastAPI validation detail arrays into readable field messages', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      jsonResponse(
        {
          detail: [
            {
              loc: ['body', 'screen_capture_region'],
              msg: 'Input should be one of full,left_half',
            },
          ],
        },
        { status: 422, statusText: 'Unprocessable Entity' },
      ),
    ))

    await expect(api.getConfig()).rejects.toThrow(
      '请求失败 (422): body.screen_capture_region: Input should be one of full,left_half',
    )
  })

  it('keeps non-json server failures actionable', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response('upstream gateway timeout', { status: 504, statusText: 'Gateway Timeout' }),
    ))

    await expect(api.getConfig()).rejects.toThrow(
      '请求失败 (504): upstream gateway timeout',
    )
  })

  it('normalizes network failures to a product-facing backend message', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')))

    await expect(api.getConfig()).rejects.toThrow(
      '无法连接后端服务，请确认应用服务已启动后重试',
    )
  })

  it('normalizes upload network failures to the same backend message', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')))

    await expect(api.uploadResume(new File(['demo'], 'resume.pdf'))).rejects.toThrow(
      '无法连接后端服务，请确认应用服务已启动后重试',
    )
    await expect(api.kbUpload(new File(['demo'], 'notes.md'))).rejects.toThrow(
      '无法连接后端服务，请确认应用服务已启动后重试',
    )
  })

  it('extracts safe messages from unknown caught values', () => {
    expect(getErrorMessage(new Error('boom'))).toBe('boom')
    expect(getErrorMessage({ detail: 'backend says no' })).toBe('backend says no')
    expect(getErrorMessage(null, '兜底失败')).toBe('兜底失败')
  })
})

describe('stt preparation api', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('sends an optional identity body for a staged test', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ ok: false, pending: true, config_version: 'v-1' }, { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    const result = await api.sttTest({ model: 'medium', language: 'zh', config_version: 'v-1', attempt_id: 'a1', retry: true })

    expect(result.pending).toBe(true)
    const [, init] = fetchMock.mock.calls[0]
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body as string)).toEqual({
      model: 'medium',
      language: 'zh',
      config_version: 'v-1',
      attempt_id: 'a1',
      retry: true,
    })
  })

  it('keeps the body-less legacy call working', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ ok: true, text: 'demo' }, { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(api.sttTest()).resolves.toMatchObject({ ok: true, text: 'demo' })
    expect(fetchMock.mock.calls[0][1].body).toBeUndefined()
  })

  it('returns the preparation snapshot from status', async () => {
    const payload = {
      loaded: false,
      loading: true,
      model: 'medium',
      provider: 'whisper',
      config_version: 'v-1',
      preparation: { runtime_id: 'rt-1', revision: 3, active: null, pending: [], states: [] },
    }
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(payload, { status: 200 })))

    await expect(api.getSttStatus()).resolves.toMatchObject({
      config_version: 'v-1',
      preparation: { revision: 3 },
    })
  })
})

describe('request cancellation and deadlines', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('does not impose a deadline on long-running requests by default', async () => {
    vi.useFakeTimers()
    let resolveFetch!: (value: Response) => void
    const fetchMock = vi.fn().mockImplementation(() => new Promise<Response>((resolve) => { resolveFetch = resolve }))
    vi.stubGlobal('fetch', fetchMock)

    const pending = api.getConfig()
    await vi.advanceTimersByTimeAsync(60000)
    expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(false)
    resolveFetch(jsonResponse({ ok: true }, { status: 200 }))
    await expect(pending).resolves.toEqual({ ok: true })
  })

  it('honors a custom status request timeout even with an external signal', async () => {
    vi.useFakeTimers()
    const controller = new AbortController()
    vi.stubGlobal('fetch', vi.fn().mockImplementation(() => new Promise(() => {})))

    const result = expect(apiModule.request('/api/preflight/status', {
      timeoutMs: 1500, signal: controller.signal,
    })).rejects.toMatchObject({ name: 'AbortError' })
    await vi.advanceTimersByTimeAsync(1500)
    await result
    expect(controller.signal.aborted).toBe(false)
  })

  it('keeps external aborts distinguishable from network failures', async () => {
    const controller = new AbortController()
    const fetchMock = vi.fn().mockImplementation(() => new Promise(() => {}))
    vi.stubGlobal('fetch', fetchMock)

    const result = expect(apiModule.fetchBackend('/api/preflight/status', {
      signal: controller.signal, timeoutMs: 20000,
    })).rejects.toMatchObject({ name: 'AbortError' })
    controller.abort(new Error('caller cancelled'))
    await result
    expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true)
  })

  it('rejects an already aborted signal without sending a request', async () => {
    const controller = new AbortController()
    controller.abort()
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    await expect(apiModule.request('/api/preflight/status', {
      signal: controller.signal,
    })).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('keeps the deadline active while the response body is stalled', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true, status: 200,
      text: () => new Promise(() => {}),
    }))

    const result = expect(apiModule.request('/api/preflight/status', {
      timeoutMs: 20000,
    })).rejects.toMatchObject({ name: 'AbortError' })
    await vi.advanceTimersByTimeAsync(20000)
    await result
  })

  it('returns the original response body and releases the timeout and abort listener', async () => {
    vi.useFakeTimers()
    const controller = new AbortController()
    const removeListener = vi.spyOn(controller.signal, 'removeEventListener')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ running: false, steps: {} }, { status: 200 })))

    await expect(apiModule.request('/api/preflight/status', { signal: controller.signal }))
      .resolves.toEqual({ running: false, steps: {} })
    expect(vi.getTimerCount()).toBe(0)
    expect(removeListener).toHaveBeenCalledWith('abort', expect.any(Function))
  })

  it.each([
    ['preflightCancel', '/api/assist/preflight/cancel'],
    ['examPreflightCancel', '/api/assist/exam-preflight/cancel'],
  ] as const)('posts %s to the cancellation endpoint and preserves ok=false', async (method, path) => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ ok: false }, { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(api[method]()).resolves.toEqual({ ok: false })
    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining(path), expect.objectContaining({ method: 'POST' }))
  })
})
