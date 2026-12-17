import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from './App'
import { useInterviewStore } from '@/stores/configStore'
import { useUiPrefsStore } from '@/stores/uiPrefsStore'


const apiMock = vi.hoisted(() => ({
  getConfig: vi.fn(),
  getDevices: vi.fn(),
  getOptions: vi.fn(),
  checkModelsHealth: vi.fn(),
  kbStatus: vi.fn(),
  updateConfig: vi.fn(),
  askFromServerScreen: vi.fn(),
  setGestureRectEnabled: vi.fn(() => Promise.resolve({ ok: true, enabled: false })),
  getScreenPerceptionStatus: vi.fn(() => Promise.resolve({
    ok: true,
    enabled: false,
    running: false,
    pending_restart: false,
    error: '',
  })),
  setScreenPerceptionEnabled: vi.fn(() => Promise.resolve({ ok: true, enabled: false })),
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

vi.mock('@/lib/api', () => ({
  api: apiMock,
}))

vi.mock('@/hooks/useInterviewWS', () => ({
  useInterviewWS: () => undefined,
}))

vi.mock('@/components/TranscriptionPanel', () => ({ default: () => <div>transcript</div> }))
vi.mock('@/components/AnswerPanel', () => ({ default: () => <div>answer</div> }))
vi.mock('@/components/ControlBar', () => ({ default: () => <div>controls</div> }))
vi.mock('@/components/SettingsDrawer', () => ({ default: () => null }))
vi.mock('@/components/KnowledgeMap', () => ({ default: () => <div>knowledge</div> }))
vi.mock('@/components/ResumeOptimizer', () => ({ default: () => <div>resume</div> }))
vi.mock('@/components/JobTracker', () => ({ default: () => <div>jobs</div> }))
vi.mock('@/components/MockInterview', () => ({ default: () => <div>mock interview</div> }))


describe('App bootstrap', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useInterviewStore.setState({
      config: null,
      devices: [],
      options: null,
      sttLoaded: false,
      sttLoading: true,
      sttActiveProvider: '',
      sttFallbackLoaded: false,
      modelHealth: {},
      modelHealthDetail: {},
      modelHealthLatency: {},
      tokenUsage: { prompt: 0, completion: 0, total: 0, byModel: {} },
      fallbackToast: null,
      toastMessage: null,
      settingsOpen: false,
      qaPairs: [],
      streamingIds: [],
      currentStreamingId: null,
      transcriptions: [],
      isPaused: false,
      wsConnected: true,
    } as any)
    useUiPrefsStore.setState({ appMode: 'assist' })
    apiMock.getConfig.mockResolvedValue({
      models: [{ name: 'demo', supports_vision: false }],
      active_model: 0,
      api_key_set: true,
      think_mode: false,
      think_effort: 'off',
      stt_provider: 'whisper',
    })
    apiMock.getDevices.mockResolvedValue({ devices: [], platform: null })
    apiMock.getOptions.mockResolvedValue({ positions: [], languages: [] })
    apiMock.checkModelsHealth.mockResolvedValue(undefined)
    apiMock.updateConfig.mockResolvedValue({ ok: true })
    apiMock.askFromServerScreen.mockResolvedValue({ ok: true })
    apiMock.kbStatus.mockResolvedValue({
      enabled: false,
      total_docs: 0,
      total_chunks: 0,
      deadline_ms: 150,
      asr_deadline_ms: 80,
      deps: { docx: false, pdf: false, ocr: false, vision: false },
    })
  })

  it('renders the init error view when config bootstrap fails', async () => {
    apiMock.getConfig.mockRejectedValue(new Error('backend down'))

    render(<App />)

    await waitFor(() => {
      expect(screen.getByText('连接后端失败')).toBeInTheDocument()
    })
    expect(screen.getByText('backend down')).toBeInTheDocument()
    expect(screen.getByText(/正在请求 \/api\/config/)).toBeInTheDocument()
    expect(screen.getByText(/确认后端服务已启动/)).toBeInTheDocument()
  })

  it('keeps rendering the app when non-critical bootstrap requests fail', async () => {
    apiMock.getDevices.mockRejectedValue(new Error('devices down'))
    apiMock.getOptions.mockRejectedValue(new Error('options down'))

    render(<App />)

    await waitFor(() => {
      expect(screen.getByRole('tab', { name: '实时辅助' })).toBeInTheDocument()
    })

    expect(screen.queryByText('连接后端失败')).not.toBeInTheDocument()
  })

  it('does not allow disabled models to be picked as the priority answer model', async () => {
    apiMock.getConfig.mockResolvedValue({
      models: [
        { name: 'Enabled Model', supports_vision: false, enabled: true },
        { name: 'Disabled Model', supports_vision: true, enabled: false },
      ],
      active_model: 0,
      api_key_set: true,
      think_mode: false,
      think_effort: 'off',
      stt_provider: 'whisper',
    })

    render(<App />)

    const trigger = await screen.findByRole('button', { name: /优先答题模型 Enabled Model/ })
    fireEvent.click(trigger)

    const disabledOption = screen.getByRole('button', { name: /Disabled Model/ })
    expect(disabledOption).toBeDisabled()
    fireEvent.click(disabledOption)

    expect(apiMock.updateConfig).not.toHaveBeenCalled()
  })

  it('serializes priority model changes so the latest selection wins', async () => {
    const firstSave = deferred<{ ok: boolean }>()
    apiMock.getConfig.mockResolvedValue({
      models: [
        { name: 'First Model', supports_vision: false, enabled: true },
        { name: 'Second Model', supports_vision: false, enabled: true },
        { name: 'Third Model', supports_vision: true, enabled: true },
      ],
      active_model: 0,
      api_key_set: true,
      think_mode: false,
      think_effort: 'off',
      stt_provider: 'whisper',
    })
    apiMock.updateConfig
      .mockReturnValueOnce(firstSave.promise)
      .mockResolvedValue({ ok: true })

    render(<App />)

    fireEvent.click(await screen.findByRole('button', { name: /优先答题模型 First Model/ }))
    fireEvent.click(screen.getByRole('button', { name: /Second Model/ }))

    await waitFor(() => {
      expect(apiMock.updateConfig).toHaveBeenCalledWith({ active_model: 1 })
    })
    expect(apiMock.updateConfig).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: /优先答题模型 First Model/ }))
    fireEvent.click(screen.getByRole('button', { name: /Third Model/ }))

    expect(apiMock.updateConfig).toHaveBeenCalledTimes(1)

    await act(async () => {
      firstSave.resolve({ ok: true })
      await firstSave.promise
    })

    await waitFor(() => {
      expect(apiMock.updateConfig).toHaveBeenCalledTimes(2)
    })
    expect(apiMock.updateConfig).toHaveBeenNthCalledWith(2, { active_model: 2 })
    await waitFor(() => {
      expect(useInterviewStore.getState().toastMessage).toBe('已设为优先答题模型：Third Model')
    })
  })

  it('shows model preparation progress in the status chip instead of a silent "loading"', async () => {
    apiMock.getConfig.mockResolvedValue({
      models: [{ name: 'demo', supports_vision: false }],
      active_model: 0,
      api_key_set: true,
      think_mode: false,
      think_effort: 'off',
      stt_provider: 'whisper',
      whisper_model: 'medium',
      whisper_language: 'zh',
    })
    useInterviewStore.setState({
      sttLoaded: false,
      sttLoading: true,
      sttPreparation: {
        runtime_id: 'rt-1',
        revision: 3,
        active: null,
        pending: [],
        states: [
          {
            key: ['medium', 'zh'],
            attempt_id: 'a1',
            phase: 'downloading',
            downloaded_bytes: 458_400_000,
            total_bytes: 1_528_000_000,
            progress: 30,
            started_at: 1,
            updated_at: 2,
            error: null,
            roles: ['main'],
          },
        ],
      },
    } as any)

    render(<App />)

    expect(await screen.findByText('正在下载模型 30%')).toBeInTheDocument()
  })

  it('keeps the header silent for another consumer role and for a ready main model', async () => {
    apiMock.getConfig.mockResolvedValue({
      models: [{ name: 'demo', supports_vision: false }],
      active_model: 0,
      api_key_set: true,
      think_mode: false,
      think_effort: 'off',
      stt_provider: 'whisper',
      whisper_model: 'medium',
      whisper_language: 'zh',
    })
    const base = {
      key: ['medium', 'zh'],
      attempt_id: 'a1',
      downloaded_bytes: 10,
      total_bytes: 100,
      progress: 10,
      started_at: 1,
      updated_at: 2,
      error: null,
    }
    useInterviewStore.setState({
      sttLoaded: false,
      sttLoading: true,
      sttPreparation: {
        runtime_id: 'rt-1',
        revision: 3,
        active: null,
        pending: [],
        states: [
          { ...base, phase: 'downloading', roles: ['candidate'] },
          { ...base, key: ['small', 'zh'], phase: 'downloading', roles: ['main'] },
        ],
      },
    } as any)

    render(<App />)

    await waitFor(() => {
      expect(screen.getByText('加载中')).toBeInTheDocument()
    })
    expect(screen.queryByText(/正在下载模型/)).not.toBeInTheDocument()
  })

  it('surfaces model health detail in the priority model tooltip', async () => {
    useInterviewStore.setState({
      modelHealth: { 0: 'error' },
      modelHealthDetail: { 0: '401 unauthorized' },
      modelHealthLatency: {},
    } as any)

    render(<App />)

    const trigger = await screen.findByRole('button', { name: /连接失败：401 unauthorized/ })
    expect(trigger).toHaveAttribute('title', expect.stringContaining('401 unauthorized'))
  })

  it('switches mobile written-exam view to the answer tab when a question starts', async () => {
    const originalInnerWidth = window.innerWidth
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 })
    apiMock.getConfig.mockResolvedValue({
      models: [{ name: 'demo', supports_vision: true, enabled: true }],
      active_model: 0,
      api_key_set: true,
      written_exam_mode: true,
      think_mode: false,
      think_effort: 'off',
      stt_provider: 'whisper',
    })

    try {
      render(<App />)

      await waitFor(() => {
        expect(screen.getByRole('button', { name: '答题记录' })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'AI 答案' })).toBeInTheDocument()
      })
      expect(screen.getByRole('button', { name: '答题记录' })).toHaveClass('border-accent-blue')
      expect(screen.getByRole('button', { name: 'AI 答案' })).not.toHaveClass('border-accent-blue')

      act(() => {
        useInterviewStore.getState().startAnswer('qa-exam-1', '截图题', {
          source: 'server_screen_single',
          modelName: 'demo',
        })
      })

      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'AI 答案' })).toHaveClass('border-accent-blue')
        expect(screen.getByRole('button', { name: '答题记录' })).not.toHaveClass('border-accent-blue')
      })
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalInnerWidth })
    }
  })
})

describe('Window control buttons', () => {
  const minimizeSpy = vi.fn()
  const quitSpy = vi.fn()
  const originalElectronAPI = window.electronAPI

  beforeEach(() => {
    vi.clearAllMocks()
    useInterviewStore.setState({
      config: null,
      devices: [],
      options: null,
      sttLoaded: false,
      sttLoading: true,
      sttActiveProvider: '',
      sttFallbackLoaded: false,
      modelHealth: {},
      modelHealthDetail: {},
      modelHealthLatency: {},
      tokenUsage: { prompt: 0, completion: 0, total: 0, byModel: {} },
      fallbackToast: null,
      toastMessage: null,
      settingsOpen: false,
      qaPairs: [],
      streamingIds: [],
      currentStreamingId: null,
      transcriptions: [],
      isPaused: false,
      wsConnected: true,
    } as any)
    useUiPrefsStore.setState({ appMode: 'assist', gestureRectEnabled: false, screenPerceptionEnabled: false })
    apiMock.getConfig.mockResolvedValue({
      models: [{ name: 'demo', supports_vision: false }],
      active_model: 0,
      api_key_set: true,
      think_mode: false,
      think_effort: 'off',
      stt_provider: 'whisper',
    })
    apiMock.getDevices.mockResolvedValue({ devices: [], platform: null })
    apiMock.getOptions.mockResolvedValue({ positions: [], languages: [] })
    apiMock.checkModelsHealth.mockResolvedValue(undefined)
    apiMock.updateConfig.mockResolvedValue({ ok: true })
    apiMock.askFromServerScreen.mockResolvedValue({ ok: true })
    apiMock.kbStatus.mockResolvedValue({
      enabled: false,
      total_docs: 0,
      total_chunks: 0,
      deadline_ms: 150,
      asr_deadline_ms: 80,
      deps: { docx: false, pdf: false, ocr: false, vision: false },
    })
    minimizeSpy.mockReset()
    quitSpy.mockReset()
  })

  afterEach(() => {
    window.electronAPI = originalElectronAPI
  })

  it('does not show window control buttons when electronAPI is absent', async () => {
    delete (window as any).electronAPI

    render(<App />)

    await waitFor(() => {
      expect(screen.getByRole('tab', { name: '实时辅助' })).toBeInTheDocument()
    })

    expect(screen.queryByRole('button', { name: '最小化窗口' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '退出应用' })).not.toBeInTheDocument()
    expect(apiMock.setGestureRectEnabled).not.toHaveBeenCalled()
  })

  it('shows minimize and quit buttons when electronAPI is present', async () => {
    window.electronAPI = {
      minimizeWindow: minimizeSpy,
      quitApp: quitSpy,
    } as any

    render(<App />)

    expect(await screen.findByRole('button', { name: '最小化窗口' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '退出应用' })).toBeInTheDocument()
  })

  it('calls electronAPI.minimizeWindow when minimize button is clicked', async () => {
    window.electronAPI = {
      minimizeWindow: minimizeSpy,
      quitApp: quitSpy,
    } as any

    render(<App />)

    const btn = await screen.findByRole('button', { name: '最小化窗口' })
    fireEvent.click(btn)

    expect(minimizeSpy).toHaveBeenCalledTimes(1)
    expect(quitSpy).not.toHaveBeenCalled()
  })

  it('calls electronAPI.quitApp when quit button is clicked', async () => {
    window.electronAPI = {
      minimizeWindow: minimizeSpy,
      quitApp: quitSpy,
    } as any

    render(<App />)

    const btn = await screen.findByRole('button', { name: '退出应用' })
    fireEvent.click(btn)

    expect(quitSpy).toHaveBeenCalledTimes(1)
    expect(minimizeSpy).not.toHaveBeenCalled()
  })

  it('syncs gesture rect preference to the backend on desktop', async () => {
    window.electronAPI = {
      minimizeWindow: minimizeSpy,
      quitApp: quitSpy,
    } as any

    render(<App />)

    await waitFor(() => {
      expect(apiMock.setGestureRectEnabled).toHaveBeenCalledWith(false)
    })
  })

  it('syncs screen perception preference from the backend on launch without posting', async () => {
    apiMock.getScreenPerceptionStatus.mockResolvedValueOnce({
      ok: true,
      enabled: true,
      running: true,
      pending_restart: false,
      error: '',
    })

    render(<App />)

    await waitFor(() => {
      expect(useUiPrefsStore.getState().screenPerceptionEnabled).toBe(true)
    })
    expect(apiMock.getScreenPerceptionStatus).toHaveBeenCalledOnce()
    expect(apiMock.setScreenPerceptionEnabled).not.toHaveBeenCalled()
  })

  it('posts an explicit screen perception toggle and syncs the server result', async () => {
    apiMock.setScreenPerceptionEnabled.mockResolvedValueOnce({ ok: true, enabled: false })

    render(<App />)
    await waitFor(() => expect(apiMock.getScreenPerceptionStatus).toHaveBeenCalledOnce())

    act(() => useUiPrefsStore.getState().setScreenPerceptionEnabled(true))

    await waitFor(() => {
      expect(apiMock.setScreenPerceptionEnabled).toHaveBeenCalledWith(true)
      expect(useUiPrefsStore.getState().screenPerceptionEnabled).toBe(false)
    })
  })

  it('ignores a screen perception status response that arrives after a user toggle', async () => {
    const status = deferred<{
      ok: boolean
      enabled: boolean
      running: boolean
      pending_restart: boolean
      error: string
    }>()
    apiMock.getScreenPerceptionStatus.mockReturnValueOnce(status.promise)
    apiMock.setScreenPerceptionEnabled.mockResolvedValueOnce({ ok: true, enabled: true })

    render(<App />)
    act(() => useUiPrefsStore.getState().setScreenPerceptionEnabled(true))
    await waitFor(() => expect(apiMock.setScreenPerceptionEnabled).toHaveBeenCalledWith(true))
    await act(async () => {
      status.resolve({ ok: true, enabled: false, running: false, pending_restart: false, error: '' })
      await status.promise
    })

    expect(useUiPrefsStore.getState().screenPerceptionEnabled).toBe(true)
  })

  it('reverts screen perception preference when an explicit toggle is rejected', async () => {
    apiMock.setScreenPerceptionEnabled.mockRejectedValueOnce(new Error('屏幕感知不可用'))

    render(<App />)
    await waitFor(() => expect(apiMock.getScreenPerceptionStatus).toHaveBeenCalledOnce())
    act(() => useUiPrefsStore.getState().setScreenPerceptionEnabled(true))

    await waitFor(() => {
      expect(apiMock.setScreenPerceptionEnabled).toHaveBeenCalledWith(true)
      expect(useUiPrefsStore.getState().screenPerceptionEnabled).toBe(false)
    })
  })

  it('reverts gesture preference and toasts when the backend rejects it', async () => {
    window.electronAPI = {
      minimizeWindow: minimizeSpy,
      quitApp: quitSpy,
    } as any
    useUiPrefsStore.setState({ gestureRectEnabled: true })
    apiMock.setGestureRectEnabled.mockRejectedValueOnce(new Error('鼠标手势不可用'))

    render(<App />)

    await waitFor(() => {
      expect(apiMock.setGestureRectEnabled).toHaveBeenNthCalledWith(1, true)
    })
    await waitFor(() => {
      expect(useUiPrefsStore.getState().gestureRectEnabled).toBe(false)
    })
    expect(await screen.findByText('鼠标手势不可用')).toBeInTheDocument()
  })
})


describe('App mock interview navigation', () => {
  it('renders the mock interview module and navigation tab', async () => {
    apiMock.getConfig.mockResolvedValue({
      models: [{ name: 'demo', supports_vision: false }],
      active_model: 0,
      api_key_set: true,
      think_mode: false,
      think_effort: 'off',
      stt_provider: 'whisper',
    })
    apiMock.getDevices.mockResolvedValue({ devices: [], platform: null })
    apiMock.getOptions.mockResolvedValue({ positions: [], languages: [] })
    apiMock.checkModelsHealth.mockResolvedValue(undefined)
    apiMock.kbStatus.mockResolvedValue({
      enabled: false,
      total_docs: 0,
      total_chunks: 0,
      deadline_ms: 150,
      asr_deadline_ms: 80,
      deps: { docx: false, pdf: false, ocr: false, vision: false },
    })
    useUiPrefsStore.setState({ appMode: 'mock-interview' as any })

    render(<App />)

    await waitFor(() => {
      expect(screen.getByText('mock interview')).toBeInTheDocument()
    })
    expect(screen.getByRole('tab', { name: '模拟面试' })).toBeInTheDocument()
  })
})

describe('App mobile viewport shell', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useUiPrefsStore.setState({ appMode: 'assist' })
    useInterviewStore.setState({
      config: null,
      devices: [],
      options: null,
      sttLoaded: false,
      sttLoading: false,
      sttActiveProvider: '',
      sttFallbackLoaded: false,
      modelHealth: {},
      modelHealthDetail: {},
      modelHealthLatency: {},
      qaPairs: [],
      wsConnected: false,
    })
    apiMock.getConfig.mockResolvedValue(null)
    apiMock.getDevices.mockResolvedValue({ devices: [], platform: null })
    apiMock.getOptions.mockResolvedValue(null)
    apiMock.checkModelsHealth.mockResolvedValue({})
    apiMock.kbStatus.mockResolvedValue(null)
  })

  it('sizes the app with dynamic viewport height instead of h-screen', () => {
    const { container } = render(<App />)
    const root = container.firstElementChild as HTMLElement
    expect(root.className).toContain('h-dvh')
    expect(root.className).not.toContain('h-screen')
  })

  it('keeps the mobile mode tabs on one line', () => {
    render(<App />)
    const tabs = within(screen.getByTestId('mobile-tab-switcher')).getAllByRole('button')
    expect(tabs.length).toBeGreaterThanOrEqual(2)
    for (const tab of tabs) {
      expect(tab.className).toContain('whitespace-nowrap')
    }
  })
})
