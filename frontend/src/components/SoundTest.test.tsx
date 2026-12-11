import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import SoundTest from './SoundTest'
import { useInterviewStore } from '@/stores/configStore'

const apiMock = vi.hoisted(() => ({
  preflightScenarios: vi.fn(),
  preflightRun: vi.fn(),
  preflightStatus: vi.fn(),
  preflightCancel: vi.fn(),
}))

vi.mock('@/lib/api', () => ({ api: apiMock }))
vi.mock('@/lib/backendUrl', () => ({ buildWsUrl: () => 'ws://example.test/ws' }))

class FakeWebSocket {
  static instances: FakeWebSocket[] = []
  onmessage: ((event: MessageEvent) => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
  sent: string[] = []
  constructor(public url: string) {
    FakeWebSocket.instances.push(this)
  }
  close() {}
  send(data: string) {
    this.sent.push(data)
  }
  emit(data: unknown) {
    this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent)
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function flushMicrotasks() {
  await act(async () => {
    for (let iteration = 0; iteration < 10; iteration += 1) await Promise.resolve()
  })
}

describe('SoundTest', () => {
  beforeEach(() => {
    FakeWebSocket.instances = []
    vi.clearAllMocks()
    vi.stubGlobal('WebSocket', FakeWebSocket as unknown as typeof WebSocket)
    useInterviewStore.setState({
      devices: [{ id: 1, name: 'Loopback', is_loopback: true }],
      config: { stt_provider: 'whisper', models: [{ name: 'demo' }], active_model: 0 },
    } as any)
    apiMock.preflightScenarios.mockResolvedValue({
      scenarios: [{ id: 'self_intro', label: '自我介绍', question: 'Q', recommended: true }],
    })
    apiMock.preflightRun.mockResolvedValue({ ok: true })
    apiMock.preflightCancel.mockResolvedValue({ ok: true })
    apiMock.preflightStatus.mockResolvedValue({
      running: false,
      steps: {},
    })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('hydrates an active preflight and keeps polling after websocket close or error', async () => {
    vi.useFakeTimers()
    apiMock.preflightStatus.mockResolvedValue({
      running: true,
      steps: { llm: { status: 'running', detail: '正在恢复模型检测' } },
    })
    render(<SoundTest />)
    await act(async () => { await Promise.resolve() })
    expect(screen.getByText('正在恢复模型检测')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '取消检测' })).toBeEnabled()

    act(() => {
      FakeWebSocket.instances[0].onclose?.()
      FakeWebSocket.instances[0].onerror?.()
    })
    apiMock.preflightStatus.mockResolvedValue({
      running: false,
      steps: { llm: { status: 'pass', detail: '轮询恢复完成', answer: '轮询恢复的模型回答' }, done: { status: 'done' } },
    })
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(screen.getByText('轮询恢复的模型回答')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重新' })).toBeEnabled()
    const calls = apiMock.preflightStatus.mock.calls.length
    await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
    expect(apiMock.preflightStatus).toHaveBeenCalledTimes(calls)
  })

  it('keeps an active preflight running through a transient status fetch failure', async () => {
    vi.useFakeTimers()
    apiMock.preflightStatus
      .mockResolvedValueOnce({ running: true, steps: { llm: { status: 'running', detail: '仍在检测' } } })
      .mockRejectedValueOnce(new Error('network blip'))
      .mockResolvedValue({ running: true, steps: { llm: { status: 'running', detail: '仍在检测' } } })
    render(<SoundTest />)
    await act(async () => { await Promise.resolve() })
    expect(screen.getByRole('button', { name: '取消检测' })).toBeEnabled()

    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })

    expect(screen.getByRole('button', { name: '取消检测' })).toBeEnabled()
    expect(screen.queryByText(/状态获取失败|状态请求超时/)).not.toBeInTheDocument()
  })

  it('cancels immediately once the start request has resolved even before the first poll', async () => {
    const pendingRun = deferred<{ ok: boolean }>()
    apiMock.preflightRun.mockReturnValueOnce(pendingRun.promise)

    render(<SoundTest />)
    const startButton = await screen.findByRole('button', { name: '开始检测' })
    act(() => startButton.click())
    expect(apiMock.preflightRun).toHaveBeenCalledTimes(1)
    await act(async () => {
      pendingRun.resolve({ ok: true })
      await pendingRun.promise
    })

    fireEvent.click(await screen.findByRole('button', { name: '取消检测' }))
    await waitFor(() => expect(apiMock.preflightCancel).toHaveBeenCalledTimes(1))
  })

  it('recovers the retry button when a pending cancel meets a failed start', async () => {
    const pendingRun = deferred<{ ok: boolean }>()
    apiMock.preflightRun.mockReturnValueOnce(pendingRun.promise)

    render(<SoundTest />)
    const startButton = await screen.findByRole('button', { name: '开始检测' })
    act(() => startButton.click())
    expect(apiMock.preflightRun).toHaveBeenCalledTimes(1)
    fireEvent.click(await screen.findByRole('button', { name: '取消检测' }))

    await act(async () => {
      pendingRun.reject(new Error('start failed'))
      await pendingRun.promise.catch(() => undefined)
    })

    expect(screen.getByRole('button', { name: '重新' })).toBeEnabled()
    expect(apiMock.preflightCancel).not.toHaveBeenCalled()
  })

  it('resets the failure budget when a stalled preflight is retried', async () => {
    vi.useFakeTimers()
    let initialCalls = 0
    let afterRetry = false
    let postRetryCalls = 0
    apiMock.preflightStatus.mockImplementation(async () => {
      if (!afterRetry) {
        initialCalls += 1
        if (initialCalls === 1) return { running: true, steps: { llm: { status: 'running', detail: '检测中' } } }
        throw new Error('network down')
      }
      postRetryCalls += 1
      if (postRetryCalls === 1) throw new Error('one more blip')
      return { running: true, steps: { llm: { status: 'running', detail: '重新检测中' } } }
    })
    render(<SoundTest />)
    await act(async () => { await Promise.resolve() })
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(screen.getByRole('button', { name: '重新' })).toBeEnabled()

    afterRetry = true
    fireEvent.click(screen.getByRole('button', { name: '重新' }))
    await act(async () => { await Promise.resolve() })
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })

    expect(screen.getByRole('button', { name: '取消检测' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: '重新' })).not.toBeInTheDocument()
  })

  it.each([
    { running: false, error: '链路检测超时', steps: { error: { status: 'fail', detail: '链路检测超时' } } },
    { running: false, cancelled: true, steps: {} },
  ])('resets an active preflight when polling reports a final status: %j', async (terminalStatus) => {
    vi.useFakeTimers()
    apiMock.preflightStatus.mockResolvedValueOnce({
      running: true, steps: { llm: { status: 'running', detail: '等待模型' } },
    }).mockResolvedValue(terminalStatus)
    render(<SoundTest />)
    await act(async () => { await Promise.resolve() })
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })

    expect(screen.queryByRole('button', { name: '取消检测' })).not.toBeInTheDocument()
    const retry = screen.getByRole('button', { name: '重新' })
    expect(retry).toBeEnabled()
    if (terminalStatus.error) expect(screen.getAllByText(terminalStatus.error).length).toBeGreaterThan(0)
    fireEvent.click(retry)
    expect(apiMock.preflightRun).toHaveBeenCalledTimes(1)
    await act(async () => { await Promise.resolve() })
  })

  it('cancels an active detection, hydrates its final state and allows another run', async () => {
    apiMock.preflightStatus.mockResolvedValueOnce({
      running: true, steps: { llm: { status: 'running', detail: '等待模型' } },
    })
    render(<SoundTest />)
    fireEvent.click(await screen.findByRole('button', { name: '取消检测' }))

    await waitFor(() => expect(apiMock.preflightCancel).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('button', { name: '取消检测' })).not.toBeInTheDocument())
    expect(apiMock.preflightStatus).toHaveBeenCalledTimes(2)
    fireEvent.click(screen.getByRole('button', { name: '重新' }))
    expect(apiMock.preflightRun).toHaveBeenCalledTimes(1)
  })

  it('starts real preflight and renders transcript result', async () => {
    render(<SoundTest />)
    await waitFor(() => expect(screen.getByRole('button', { name: '开始检测' })).toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: '开始检测' }))
    expect(apiMock.preflightRun).toHaveBeenCalledWith('self_intro', 1)

    const ws = FakeWebSocket.instances[0]
    await act(async () => {
      ws.emit({ type: 'preflight_step', step: 'playback', status: 'pass', detail: '已播放测试音频' })
      ws.emit({ type: 'preflight_step', step: 'match', status: 'pass', detail: '识别匹配', transcript: '请介绍一下你最近做过的项目', expected_phrase: '请介绍一下你最近做过的项目' })
      ws.emit({ type: 'preflight_step', step: 'done', status: 'done', detail: '完成' })
      await Promise.resolve()
    })

    await waitFor(() => expect(screen.getByText('识别匹配')).toBeInTheDocument())
    expect(screen.getAllByText('请介绍一下你最近做过的项目').length).toBeGreaterThan(0)
  })

  it('replies to backend websocket heartbeats while idle', async () => {
    render(<SoundTest />)
    await waitFor(() => expect(screen.getByRole('button', { name: '开始检测' })).toBeInTheDocument())

    const ws = FakeWebSocket.instances[0]
    await act(async () => {
      ws.emit({ type: 'ping', ts: 123 })
      await Promise.resolve()
    })

    expect(ws.sent).toEqual([JSON.stringify({ type: 'pong' })])
  })

  it('prefers the default output loopback device for preflight', async () => {
    useInterviewStore.setState({
      devices: [
        { id: 20000, name: 'Monitor Speakers', channels: 2, is_loopback: true, is_default_output: false, host_api: 'WASAPI (soundcard)' },
        { id: 20001, name: 'Headphones', channels: 2, is_loopback: true, is_default_output: true, host_api: 'WASAPI (soundcard)' },
        { id: 3, name: 'Microphone', channels: 1, is_loopback: false, host_api: 'WASAPI' },
      ],
    } as any)

    render(<SoundTest />)
    await waitFor(() => expect(screen.getByRole('button', { name: '开始检测' })).toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: '开始检测' }))

    expect(apiMock.preflightRun).toHaveBeenCalledWith('self_intro', 20001)
  })

  it('starts another preflight when clicking retry after completion', async () => {
    render(<SoundTest />)
    await waitFor(() => expect(screen.getByRole('button', { name: '开始检测' })).toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: '开始检测' }))

    const ws = FakeWebSocket.instances[0]
    await act(async () => {
      ws.emit({ type: 'preflight_step', step: 'playback', status: 'pass', detail: '已播放测试音频' })
      ws.emit({ type: 'preflight_step', step: 'done', status: 'done', detail: '完成' })
      await Promise.resolve()
    })

    await waitFor(() => expect(screen.getByRole('button', { name: '重新' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: '重新' }))

    expect(apiMock.preflightRun).toHaveBeenCalledTimes(2)
    expect(apiMock.preflightRun).toHaveBeenLastCalledWith('self_intro', 1)
  })

  it('ignores rapid duplicate preflight starts while the run request is pending', async () => {
    const pendingRun = deferred<{ ok: boolean }>()
    apiMock.preflightRun.mockReturnValueOnce(pendingRun.promise)

    render(<SoundTest />)
    await waitFor(() => expect(screen.getByRole('button', { name: '开始检测' })).toBeInTheDocument())

    const startButton = screen.getByRole('button', { name: '开始检测' })
    act(() => {
      startButton.click()
      startButton.click()
    })

    expect(apiMock.preflightRun).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: '开始检测' })).toBeDisabled()

    await act(async () => {
      pendingRun.resolve({ ok: true })
      await pendingRun.promise
    })
    await act(async () => {
      FakeWebSocket.instances[0].emit({ type: 'preflight_step', step: 'done', status: 'done', detail: '完成' })
      await Promise.resolve()
    })

    const retryButton = await screen.findByRole('button', { name: '重新' })
    expect(retryButton).toBeEnabled()
    fireEvent.click(retryButton)
    expect(apiMock.preflightRun).toHaveBeenCalledTimes(2)
  })

  it('cancels only after an in-flight start request has completed', async () => {
    const pendingRun = deferred<{ ok: boolean }>()
    apiMock.preflightRun.mockReturnValueOnce(pendingRun.promise)

    render(<SoundTest />)
    const startButton = await screen.findByRole('button', { name: '开始检测' })
    act(() => startButton.click())
    expect(apiMock.preflightRun).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: '取消检测' }))
    expect(apiMock.preflightCancel).not.toHaveBeenCalled()

    await act(async () => {
      pendingRun.resolve({ ok: true })
      await pendingRun.promise
    })

    await waitFor(() => expect(apiMock.preflightCancel).toHaveBeenCalledTimes(1))
    expect(apiMock.preflightStatus).toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: '取消检测' })).not.toBeInTheDocument()
  })

  it('hydrates the generated llm answer from status after completion', async () => {
    apiMock.preflightStatus.mockResolvedValueOnce({ running: false, steps: {} }).mockResolvedValueOnce({
      expected_phrase: '请介绍一下你最近做过的项目',
      captured_transcript: '请介绍一下你最近做过的项目',
      match_ok: true,
      steps: {
        llm: {
          status: 'pass',
          detail: '首 token 420ms · 完整 1800ms',
          question: '请介绍一下你最近做过的项目',
          answer: '这是模型实时生成的自测回答，不是预设文案。',
          first_token_ms: 420,
          total_ms: 1800,
          model_name: 'demo-model',
        },
      },
    })

    render(<SoundTest />)
    await waitFor(() => expect(screen.getByRole('button', { name: '开始检测' })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '开始检测' }))

    const ws = FakeWebSocket.instances[0]
    await act(async () => {
      ws.emit({ type: 'preflight_step', step: 'done', status: 'done', detail: '完成' })
      await Promise.resolve()
    })

    await waitFor(() => {
      expect(screen.getByText('这是模型实时生成的自测回答，不是预设文案。')).toBeInTheDocument()
    })
    expect(screen.getAllByText(/首 token 420ms/).length).toBeGreaterThan(0)
    expect(screen.getByText(/完整 1.8s/)).toBeInTheDocument()
    expect(screen.getByText('模型：demo-model')).toBeInTheDocument()
  })

  it('ignores malformed status step payloads when hydrating after completion', async () => {
    apiMock.preflightStatus.mockResolvedValueOnce({ running: false, steps: {} }).mockResolvedValueOnce({
      expected_phrase: '请介绍一下你最近做过的项目',
      captured_transcript: '请介绍一下你最近做过的项目',
      match_ok: true,
      steps: {
        llm: 'bad-payload',
        ws: null,
      },
    })

    render(<SoundTest />)
    await waitFor(() => expect(screen.getByRole('button', { name: '开始检测' })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '开始检测' }))

    const ws = FakeWebSocket.instances[0]
    await act(async () => {
      ws.emit({ type: 'preflight_step', step: 'done', status: 'done', detail: '完成' })
      await Promise.resolve()
    })

    await waitFor(() => {
      expect(screen.getAllByText('请介绍一下你最近做过的项目').length).toBeGreaterThan(0)
    })
  })

  it('P1-01: in-flight cancel clears the previous success and never hydrates it back', async () => {
    vi.useFakeTimers()
    const completedStatus = {
      running: false,
      steps: {
        playback: { status: 'pass', detail: '播放完成' },
        capture: { status: 'pass', detail: '捕获完成' },
        stt: { status: 'pass', detail: '识别完成' },
        match: { status: 'pass', detail: '匹配完成' },
        llm: { status: 'pass', detail: '旧模型结果', answer: '上一轮的模型回答' },
        ws: { status: 'pass', detail: '推送完成' },
        done: { status: 'done', detail: '完成' },
      },
    }
    apiMock.preflightStatus.mockResolvedValue(completedStatus)

    render(<SoundTest />)
    await flushMicrotasks()
    expect(screen.getByText('上一轮的模型回答')).toBeInTheDocument()
    expect(screen.getByText('链路畅通，可以开始了！')).toBeInTheDocument()

    const pendingRun = deferred<{ ok: boolean }>()
    apiMock.preflightRun.mockReturnValueOnce(pendingRun.promise)
    fireEvent.click(screen.getByRole('button', { name: '重新' }))
    fireEvent.click(screen.getByRole('button', { name: '取消检测' }))

    expect(screen.getByText('正在取消检测…')).toBeInTheDocument()
    expect(screen.queryByText('上一轮的模型回答')).not.toBeInTheDocument()
    expect(screen.queryByText('链路畅通，可以开始了！')).not.toBeInTheDocument()

    await act(async () => {
      pendingRun.resolve({ ok: true })
      await pendingRun.promise
    })
    await flushMicrotasks()

    expect(apiMock.preflightCancel).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('上一轮的模型回答')).not.toBeInTheDocument()
    expect(screen.queryByText('链路畅通，可以开始了！')).not.toBeInTheDocument()
    expect(screen.getByText('检测已取消，可重新检测')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重新' })).toBeEnabled()
    expect(document.querySelectorAll('.animate-spin')).toHaveLength(0)

    FakeWebSocket.instances[0].emit({ type: 'preflight_step', step: 'done', status: 'done', detail: '完成' })
    await flushMicrotasks()
    expect(screen.queryByText('链路畅通，可以开始了！')).not.toBeInTheDocument()
  })

  it('P1-01: bounds cancel confirmation when the start request never resolves', async () => {
    vi.useFakeTimers()
    const pendingRun = deferred<{ ok: boolean }>()
    apiMock.preflightRun.mockReturnValueOnce(pendingRun.promise)

    render(<SoundTest />)
    await flushMicrotasks()
    fireEvent.click(screen.getByRole('button', { name: '开始检测' }))
    fireEvent.click(screen.getByRole('button', { name: '取消检测' }))

    expect(screen.getByText('正在取消检测…')).toBeInTheDocument()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000)
    })

    expect(screen.getByText('检测已取消，可重新检测')).toBeInTheDocument()
    expect(screen.queryByText('正在取消检测…')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重新' })).toBeEnabled()
    expect(document.querySelectorAll('.animate-spin')).toHaveLength(0)
  })

  it('P1-02: websocket end-state error stops a running llm card from spinning', async () => {
    render(<SoundTest />)
    await flushMicrotasks()
    fireEvent.click(screen.getByRole('button', { name: '开始检测' }))
    await flushMicrotasks()

    const ws = FakeWebSocket.instances[0]
    await act(async () => {
      ws.emit({ type: 'preflight_step', step: 'llm', status: 'running', detail: '正在请求模型…' })
      await Promise.resolve()
    })
    expect(screen.getByText('正在请求模型…')).toBeInTheDocument()
    expect(document.querySelectorAll('.animate-spin').length).toBeGreaterThan(0)

    await act(async () => {
      ws.emit({
        type: 'preflight_step',
        step: 'error',
        status: 'fail',
        detail: '检测异常: 链路检测超时（10 秒），请检查模型网络后重试。',
      })
      await Promise.resolve()
    })

    expect(document.querySelectorAll('.animate-spin')).toHaveLength(0)
    expect(screen.queryByText('正在请求模型…')).not.toBeInTheDocument()
    expect(screen.getAllByText('未执行').length).toBeGreaterThan(0)
    expect(screen.getByText('重新')).toBeEnabled()
  })

  it('P1-02: hydrate end-state error replaces stale running details and marks unexecuted steps', async () => {
    vi.useFakeTimers()
    apiMock.preflightStatus
      .mockResolvedValueOnce({
        running: true,
        steps: { llm: { status: 'running', detail: '正在请求模型…' } },
      })
      .mockResolvedValueOnce({
        running: false,
        error: '链路检测超时，请检查模型网络后重试。',
        steps: {
          playback: { status: 'pass', detail: '播放完成' },
          error: { status: 'fail', detail: '检测异常: 链路检测超时，请检查模型网络后重试。' },
          llm: { status: 'running', detail: '正在请求模型…' },
        },
      })

    render(<SoundTest />)
    await flushMicrotasks()
    expect(screen.getByText('正在请求模型…')).toBeInTheDocument()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })

    expect(document.querySelectorAll('.animate-spin')).toHaveLength(0)
    expect(screen.queryByText('正在请求模型…')).not.toBeInTheDocument()
    expect(screen.getByText('播放完成')).toBeInTheDocument()
    expect(screen.getAllByText('未执行').length).toBeGreaterThan(0)
    expect(screen.getByText('重新')).toBeEnabled()
  })

  it('P1-02: cancelled hydrate converges to a neutral state instead of a configuration failure', async () => {
    vi.useFakeTimers()
    apiMock.preflightStatus
      .mockResolvedValueOnce({
        running: true,
        steps: { llm: { status: 'running', detail: '正在请求模型…' } },
      })
      .mockResolvedValueOnce({
        running: false,
        cancelled: true,
        error: '链路检测已取消，请重试。',
        steps: {
          error: { status: 'fail', detail: '检测异常: 链路检测已取消，请重试。' },
          llm: { status: 'running', detail: '正在请求模型…' },
        },
      })

    render(<SoundTest />)
    await flushMicrotasks()
    expect(screen.getByText('正在请求模型…')).toBeInTheDocument()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })

    expect(document.querySelectorAll('.animate-spin')).toHaveLength(0)
    expect(screen.queryByText('正在请求模型…')).not.toBeInTheDocument()
    expect(screen.getByText('检测已取消，可重新检测')).toBeInTheDocument()
    expect(screen.queryByText('部分环节异常，请检查配置后重试')).not.toBeInTheDocument()
    expect(screen.queryByText('链路检测已取消，请重试。')).not.toBeInTheDocument()
    expect(screen.getByText('重新')).toBeEnabled()
  })

  it('P1-02: late websocket messages cannot restart cards after an error outcome', async () => {
    render(<SoundTest />)
    await flushMicrotasks()
    fireEvent.click(screen.getByRole('button', { name: '开始检测' }))
    await flushMicrotasks()
    const ws = FakeWebSocket.instances[0]

    act(() => {
      ws.emit({ type: 'preflight_step', step: 'llm', status: 'running', detail: '正在请求模型…' })
      ws.emit({ type: 'preflight_step', step: 'error', status: 'fail', detail: '检测超时' })
    })
    act(() => {
      ws.emit({ type: 'preflight_step', step: 'llm', status: 'running', detail: '迟到的模型请求' })
    })

    expect(document.querySelectorAll('.animate-spin')).toHaveLength(0)
    expect(screen.queryByText('迟到的模型请求')).not.toBeInTheDocument()
    act(() => {
      ws.emit({ type: 'preflight_step', step: 'done', status: 'done', detail: '迟到的完成' })
    })
    await flushMicrotasks()
    expect(screen.getAllByText('检测超时').length).toBeGreaterThan(0)
    expect(screen.queryByText('链路畅通，可以开始了！')).not.toBeInTheDocument()
  })

  it('P1-02: a cancelled snapshot preserves completed cards and cancels running cards', async () => {
    apiMock.preflightStatus.mockResolvedValueOnce({
      running: false,
      cancelled: true,
      error: '链路检测已取消，请重试。',
      steps: {
        playback: { status: 'pass', detail: '播放完成' },
        llm: { status: 'running', detail: '正在请求模型…' },
        error: { status: 'fail', detail: '检测异常: 链路检测已取消，请重试。' },
      },
    })
    render(<SoundTest />)
    await flushMicrotasks()

    expect(screen.getByText('播放完成')).toBeInTheDocument()
    expect(screen.getByText('已取消')).toBeInTheDocument()
    expect(screen.getAllByText('未执行').length).toBeGreaterThan(0)
    expect(screen.getByText('检测已取消，可重新检测')).toBeInTheDocument()
    expect(document.querySelectorAll('.animate-spin')).toHaveLength(0)
  })

  it.each(['reject', 'timeout'])('P1-01: cancel request %s releases the retry lock neutrally', async (mode) => {
    vi.useFakeTimers()
    const pendingCancel = deferred<{ ok: boolean }>()
    apiMock.preflightCancel.mockReturnValueOnce(pendingCancel.promise)
    render(<SoundTest />)
    await flushMicrotasks()
    fireEvent.click(screen.getByRole('button', { name: '开始检测' }))
    await flushMicrotasks()
    fireEvent.click(screen.getByRole('button', { name: '取消检测' }))
    expect(screen.getByText('正在取消检测…')).toBeInTheDocument()

    if (mode === 'reject') {
      await act(async () => {
        pendingCancel.reject(new Error('network unavailable'))
        await Promise.resolve()
      })
    } else {
      await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    }
    expect(screen.getByText('检测已取消，可重新检测')).toBeInTheDocument()
    expect(screen.queryByText('部分环节异常，请检查配置后重试')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重新' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: '重新' }))
    await flushMicrotasks()
    expect(apiMock.preflightRun).toHaveBeenCalledTimes(2)

    if (mode === 'timeout') {
      await act(async () => {
        pendingCancel.resolve({ ok: true })
        await pendingCancel.promise
      })
      expect(screen.queryByText('检测已取消，可重新检测')).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: '取消检测' })).toBeEnabled()
    }
  })

  it('P1-01: does not poll an earlier result while a new start is in flight', async () => {
    vi.useFakeTimers()
    const pendingRun = deferred<{ ok: boolean }>()
    const pendingStatus = deferred<{ running: boolean; steps: Record<string, { status: string; detail: string }> }>()
    apiMock.preflightRun.mockReturnValueOnce(pendingRun.promise)
    apiMock.preflightStatus.mockResolvedValueOnce({ running: false, steps: {} })
      .mockReturnValueOnce(pendingStatus.promise)
    render(<SoundTest />)
    await flushMicrotasks()
    fireEvent.click(screen.getByRole('button', { name: '开始检测' }))

    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(apiMock.preflightStatus).toHaveBeenCalledTimes(1)

    await act(async () => {
      pendingRun.resolve({ ok: true })
      await pendingRun.promise
    })
    fireEvent.click(screen.getByRole('button', { name: '取消检测' }))
    await flushMicrotasks()
    expect(screen.getByText('检测已取消，可重新检测')).toBeInTheDocument()
  })

  it('P1-01: late start completion after cancellation timeout cannot cancel a retried attempt', async () => {
    vi.useFakeTimers()
    const pendingRun = deferred<{ ok: boolean }>()
    apiMock.preflightRun.mockReturnValueOnce(pendingRun.promise)
    render(<SoundTest />)
    await flushMicrotasks()
    fireEvent.click(screen.getByRole('button', { name: '开始检测' }))
    fireEvent.click(screen.getByRole('button', { name: '取消检测' }))
    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    fireEvent.click(screen.getByRole('button', { name: '重新' }))
    await flushMicrotasks()
    expect(apiMock.preflightRun).toHaveBeenCalledTimes(2)

    await act(async () => {
      pendingRun.resolve({ ok: true })
      await pendingRun.promise
    })
    expect(apiMock.preflightCancel).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: '取消检测' })).toBeEnabled()
    expect(screen.queryByText('检测已取消，可重新检测')).not.toBeInTheDocument()
  })

  it('P1-02: a done snapshot with incomplete step data still has no spinning cards', async () => {
    apiMock.preflightStatus.mockResolvedValueOnce({ running: false, steps: {} }).mockResolvedValueOnce({
      running: false,
      steps: { llm: { status: 'running', detail: '正在请求模型…' } },
    })
    render(<SoundTest />)
    await flushMicrotasks()
    fireEvent.click(screen.getByRole('button', { name: '开始检测' }))
    await flushMicrotasks()
    act(() => {
      FakeWebSocket.instances[0].emit({ type: 'preflight_step', step: 'done', status: 'done', detail: '完成' })
    })
    await flushMicrotasks()

    expect(document.querySelectorAll('.animate-spin')).toHaveLength(0)
    expect(screen.queryByText('正在请求模型…')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重新' })).toBeEnabled()
  })
})
