import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import InterviewOverlay from './InterviewOverlay'
import { useInterviewStore } from '@/stores/configStore'
import { useShortcutsStore } from '@/stores/shortcutsStore'
import { useUiPrefsStore } from '@/stores/uiPrefsStore'

const apiMock = vi.hoisted(() => ({
  getConfig: vi.fn(),
  askFromServerScreen: vi.fn(),
  cancelAsk: vi.fn(),
  clear: vi.fn(),
}))
const useInterviewWSMock = vi.hoisted(() => vi.fn())

vi.mock('@/hooks/useInterviewWS', () => ({
  useInterviewWS: useInterviewWSMock,
}))

vi.mock('@/lib/api', () => ({
  api: apiMock,
  getErrorMessage: (err: unknown, fallback: string) => err instanceof Error ? err.message : fallback,
}))

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((promiseResolve) => {
    resolve = promiseResolve
  })
  return { promise, resolve }
}

const qa = {
  id: 'qa-1',
  question: '给定 n 个非负整数，计算能接多少雨水。',
  answer: '双指针维护左右最大高度，一次遍历即可计算总雨水。',
  thinkContent: '',
  isThinking: false,
  timestamp: Date.now(),
}

beforeEach(() => {
  localStorage.clear()
  apiMock.getConfig.mockReset()
  apiMock.askFromServerScreen.mockReset()
  apiMock.cancelAsk.mockReset()
  apiMock.clear.mockReset()
  useInterviewWSMock.mockReset()
  apiMock.getConfig.mockResolvedValue({ written_exam_mode: false })
  apiMock.askFromServerScreen.mockResolvedValue({ ok: true })
  apiMock.cancelAsk.mockResolvedValue({ ok: true })
  apiMock.clear.mockResolvedValue({ ok: true })
  delete (window as unknown as { electronAPI?: unknown }).electronAPI
  useShortcutsStore.getState().resetShortcuts()
  useInterviewStore.setState({
    qaPairs: [qa],
    streamingIds: [],
    isRecording: true,
    config: { written_exam_mode: false } as never,
  })
  useUiPrefsStore.setState({
    interviewOverlayEnabled: true,
    interviewOverlayOpacity: 0.88,
    interviewOverlayFontSize: 14,
    interviewOverlayFontColor: '#334155',
    interviewOverlayShowBg: true,
    interviewOverlayMode: 'glass',
    interviewOverlayFocusWidthPct: 96,
    interviewOverlayFocusHeightPct: 90,
    interviewOverlayPromptMaxWidth: 820,
    interviewOverlayPromptAutoFollow: false,
    interviewOverlayMaxLines: 0,
    interviewOverlayVisible: true,
  })
  localStorage.setItem('ia_overlay_enabled', '1')
  localStorage.setItem('ia_overlay_mode', 'glass')
  localStorage.setItem('ia_overlay_show_bg', '1')
})

describe('InterviewOverlay', () => {
  it('connects its websocket only while the overlay window is enabled and visible', () => {
    ;(window as unknown as { electronAPI: unknown }).electronAPI = {
      getOverlayState: vi.fn().mockResolvedValue(null),
      onOverlayState: vi.fn(() => () => {}),
    }
    useUiPrefsStore.setState({ interviewOverlayEnabled: true, interviewOverlayVisible: false })
    const { rerender } = render(<InterviewOverlay />)

    expect(useInterviewWSMock).toHaveBeenLastCalledWith(false)

    act(() => {
      useUiPrefsStore.setState({ interviewOverlayVisible: true })
    })
    rerender(<InterviewOverlay />)

    expect(useInterviewWSMock).toHaveBeenLastCalledWith(true)

    act(() => {
      useUiPrefsStore.setState({ interviewOverlayEnabled: false })
    })
    rerender(<InterviewOverlay />)

    expect(useInterviewWSMock).toHaveBeenLastCalledWith(false)
  })

  it('renders the existing glass overlay mode', () => {
    render(<InterviewOverlay />)

    expect(screen.getByText(/双指针维护左右最大高度/)).toBeInTheDocument()
    expect(document.querySelector('.ov-shell--bg')).toBeInTheDocument()
  })

  it('renders the existing prompt overlay mode', () => {
    useUiPrefsStore.setState({ interviewOverlayMode: 'prompt', interviewOverlayShowBg: false })
    localStorage.setItem('ia_overlay_mode', 'prompt')
    localStorage.setItem('ia_overlay_show_bg', '0')

    render(<InterviewOverlay />)

    expect(screen.getByText(/双指针维护左右最大高度/)).toBeInTheDocument()
    expect(document.querySelector('.ov-shell--nobg')).toBeInTheDocument()
  })

  it('hydrates written-exam mode in the standalone overlay window', async () => {
    apiMock.getConfig.mockResolvedValue({ written_exam_mode: true })
    useInterviewStore.setState({ qaPairs: [], isRecording: true, config: null })

    render(<InterviewOverlay />)

    await waitFor(() => expect(screen.getByText('笔试中…')).toBeInTheDocument())
    expect(apiMock.getConfig).toHaveBeenCalledTimes(1)
  })

  it('retries initial config hydration after 300ms and applies the result', async () => {
    vi.useFakeTimers()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      apiMock.getConfig
        .mockRejectedValueOnce(new Error('temporary failure'))
        .mockResolvedValueOnce({ written_exam_mode: true })
      useInterviewStore.setState({ qaPairs: [], isRecording: true, config: null })

      render(<InterviewOverlay />)

      expect(apiMock.getConfig).toHaveBeenCalledTimes(1)
      await act(async () => {
        await Promise.resolve()
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(299)
      })
      expect(apiMock.getConfig).toHaveBeenCalledTimes(1)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1)
      })
      await act(async () => {
        await Promise.resolve()
      })

      expect(apiMock.getConfig).toHaveBeenCalledTimes(2)
      expect(useInterviewStore.getState().config?.written_exam_mode).toBe(true)
      expect(warnSpy).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
      warnSpy.mockRestore()
    }
  })

  it('stops after three config hydration attempts and warns once', async () => {
    vi.useFakeTimers()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      apiMock.getConfig.mockRejectedValue(new Error('offline'))
      useInterviewStore.setState({ qaPairs: [], isRecording: true, config: null })

      render(<InterviewOverlay />)

      expect(apiMock.getConfig).toHaveBeenCalledTimes(1)
      await act(async () => {
        await Promise.resolve()
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300)
      })
      await act(async () => {
        await Promise.resolve()
      })
      expect(apiMock.getConfig).toHaveBeenCalledTimes(2)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(600)
      })
      await act(async () => {
        await Promise.resolve()
      })
      expect(apiMock.getConfig).toHaveBeenCalledTimes(3)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10000)
      })
      await act(async () => {
        await Promise.resolve()
      })

      expect(apiMock.getConfig).toHaveBeenCalledTimes(3)
      expect(warnSpy).toHaveBeenCalledTimes(1)
      expect(String(warnSpy.mock.calls[0][0])).toContain('[InterviewOverlay]')
      expect(useInterviewStore.getState().config).toBeNull()
    } finally {
      vi.useRealTimers()
      warnSpy.mockRestore()
    }
  })

  it('cancels pending config hydration retries after unmount', async () => {
    vi.useFakeTimers()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      apiMock.getConfig.mockRejectedValue(new Error('offline'))
      useInterviewStore.setState({ qaPairs: [], isRecording: true, config: null })

      const view = render(<InterviewOverlay />)
      await act(async () => {
        await Promise.resolve()
      })

      view.unmount()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000)
      })
      await act(async () => {
        await Promise.resolve()
      })

      expect(apiMock.getConfig).toHaveBeenCalledTimes(1)
      expect(warnSpy).not.toHaveBeenCalled()
      expect(useInterviewStore.getState().config).toBeNull()
    } finally {
      vi.useRealTimers()
      warnSpy.mockRestore()
    }
  })

  it('shows failed screenshot self-checks inside prompt overlay mode', () => {
    useUiPrefsStore.setState({ interviewOverlayMode: 'prompt', interviewOverlayShowBg: false })
    localStorage.setItem('ia_overlay_mode', 'prompt')
    localStorage.setItem('ia_overlay_show_bg', '0')
    useInterviewStore.setState({
      qaPairs: [{
        ...qa,
        question: '两张截图里的代码题怎么修？',
        answer: '```python\nprint(0)\n```',
        visionVerify: {
          verdict: 'FAIL',
          reason: '第二张截图里的样例不通过',
        },
      }],
    })

    render(<InterviewOverlay />)

    expect(screen.getByRole('alert')).toHaveTextContent('自检不一致 · 人工复核')
    expect(screen.getByText('第二张截图里的样例不通过')).toBeInTheDocument()
  })

  it('does not auto-follow streamed prompt overlay content by default', () => {
    useUiPrefsStore.setState({ interviewOverlayMode: 'prompt', interviewOverlayShowBg: false })
    localStorage.setItem('ia_overlay_mode', 'prompt')
    localStorage.setItem('ia_overlay_show_bg', '0')
    useInterviewStore.setState({
      qaPairs: [{ ...qa, answer: '正在生成第一段。', status: 'streaming' }],
      streamingIds: ['qa-1'],
    })
    const { rerender } = render(<InterviewOverlay />)
    const scroller = document.querySelector('.ov-answer') as HTMLDivElement
    Object.defineProperty(scroller, 'scrollHeight', { value: 1000, configurable: true })
    Object.defineProperty(scroller, 'clientHeight', { value: 200, configurable: true })
    scroller.scrollTop = 790

    act(() => {
      useInterviewStore.setState({
        qaPairs: [{ ...qa, answer: '正在生成第一段。\n继续生成第二段。', status: 'streaming' }],
        streamingIds: ['qa-1'],
      })
    })
    rerender(<InterviewOverlay />)

    expect(scroller.scrollTop).toBe(790)
  })

  it('keeps following streamed prompt overlay content when auto-follow is enabled', () => {
    useUiPrefsStore.setState({
      interviewOverlayMode: 'prompt',
      interviewOverlayShowBg: false,
      interviewOverlayPromptAutoFollow: true,
    })
    localStorage.setItem('ia_overlay_mode', 'prompt')
    localStorage.setItem('ia_overlay_show_bg', '0')
    localStorage.setItem('ia_overlay_prompt_auto_follow', '1')
    useInterviewStore.setState({
      qaPairs: [{ ...qa, answer: '正在生成第一段。', status: 'streaming' }],
      streamingIds: ['qa-1'],
    })
    const { rerender } = render(<InterviewOverlay />)
    const scroller = document.querySelector('.ov-answer') as HTMLDivElement
    Object.defineProperty(scroller, 'scrollHeight', { value: 1000, configurable: true })
    Object.defineProperty(scroller, 'clientHeight', { value: 200, configurable: true })
    scroller.scrollTop = 790
    fireEvent.scroll(scroller)

    act(() => {
      useInterviewStore.setState({
        qaPairs: [{ ...qa, answer: '正在生成第一段。\n继续生成第二段。', status: 'streaming' }],
        streamingIds: ['qa-1'],
      })
    })
    rerender(<InterviewOverlay />)

    expect(scroller.scrollTop).toBe(1000)
  })

  it('pauses prompt overlay auto-follow when the user scrolls up during streaming', () => {
    useUiPrefsStore.setState({
      interviewOverlayMode: 'prompt',
      interviewOverlayShowBg: false,
      interviewOverlayPromptAutoFollow: true,
    })
    localStorage.setItem('ia_overlay_mode', 'prompt')
    localStorage.setItem('ia_overlay_show_bg', '0')
    localStorage.setItem('ia_overlay_prompt_auto_follow', '1')
    useInterviewStore.setState({
      qaPairs: [{ ...qa, answer: '正在生成第一段。', status: 'streaming' }],
      streamingIds: ['qa-1'],
    })
    const { rerender } = render(<InterviewOverlay />)
    const scroller = document.querySelector('.ov-answer') as HTMLDivElement
    Object.defineProperty(scroller, 'scrollHeight', { value: 1000, configurable: true })
    Object.defineProperty(scroller, 'clientHeight', { value: 200, configurable: true })
    scroller.scrollTop = 120
    fireEvent.scroll(scroller)

    act(() => {
      useInterviewStore.setState({
        qaPairs: [{ ...qa, answer: '正在生成第一段。\n继续生成第二段。', status: 'streaming' }],
        streamingIds: ['qa-1'],
      })
    })
    rerender(<InterviewOverlay />)

    expect(scroller.scrollTop).toBe(120)
  })

  it('resumes auto-follow after switching focus tabs during streaming', () => {
    useUiPrefsStore.setState({ interviewOverlayMode: 'focus', interviewOverlayShowBg: true })
    localStorage.setItem('ia_overlay_mode', 'focus')
    localStorage.setItem('ia_overlay_show_bg', '1')
    useInterviewStore.setState({
      qaPairs: [{
        ...qa,
        answer: '## 解题思路\n先说思路。\n\n## 代码解决方案\n正在写代码。',
        status: 'streaming',
      }],
      streamingIds: ['qa-1'],
    })
    const { rerender } = render(<InterviewOverlay />)
    const scroller = document.querySelector('.ov-focus-content') as HTMLDivElement
    Object.defineProperty(scroller, 'scrollHeight', { value: 1000, configurable: true })
    Object.defineProperty(scroller, 'clientHeight', { value: 200, configurable: true })
    scroller.scrollTop = 120
    fireEvent.scroll(scroller)

    fireEvent.click(screen.getAllByText('解题思路')[0])

    act(() => {
      useInterviewStore.setState({
        qaPairs: [{
          ...qa,
          answer: '## 解题思路\n先说思路。\n\n## 代码解决方案\n正在写代码。\n继续生成。',
          status: 'streaming',
        }],
        streamingIds: ['qa-1'],
      })
    })
    rerender(<InterviewOverlay />)

    expect(scroller.scrollTop).toBe(1000)
  })

  it('formats markdown in the regular overlay modes', () => {
    useInterviewStore.setState({
      qaPairs: [{
        ...qa,
        answer: '## 回答要点\n- 使用双指针\n\n```ts\nconst total = 0\n```',
      }],
    })

    render(<InterviewOverlay />)

    expect(screen.getByRole('heading', { name: '回答要点' })).toBeInTheDocument()
    expect(screen.getByRole('listitem')).toHaveTextContent('使用双指针')
    expect(screen.getByText('const total = 0')).toBeInTheDocument()
    expect(screen.queryByText(/## 回答要点/)).not.toBeInTheDocument()
  })

  it('marks overlay code blocks for soft wrapping in prompt mode', () => {
    const longLine = `const result = ${'veryLongIdentifier'.repeat(16)}`
    useUiPrefsStore.setState({ interviewOverlayMode: 'prompt', interviewOverlayShowBg: false })
    localStorage.setItem('ia_overlay_mode', 'prompt')
    localStorage.setItem('ia_overlay_show_bg', '0')
    useInterviewStore.setState({
      qaPairs: [{
        ...qa,
        answer: `\`\`\`ts\n${longLine}\n\`\`\``,
      }],
    })

    render(<InterviewOverlay />)

    const codeBlock = document.querySelector('.ov-code-block')
    expect(codeBlock).toBeInTheDocument()
    expect(codeBlock).toHaveTextContent(longLine)
    expect(codeBlock?.querySelector('.ov-code.language-ts')).toBeInTheDocument()
  })

  it('keeps markdown code fences valid when prompt max lines trims into a block', () => {
    useUiPrefsStore.setState({
      interviewOverlayMode: 'prompt',
      interviewOverlayShowBg: false,
      interviewOverlayMaxLines: 3,
    })
    localStorage.setItem('ia_overlay_mode', 'prompt')
    localStorage.setItem('ia_overlay_show_bg', '0')
    localStorage.setItem('ia_overlay_max_lines', '3')
    useInterviewStore.setState({
      qaPairs: [{
        ...qa,
        answer: '```python\nprint(1)\nprint(2)\nprint(3)\n```',
      }],
    })

    render(<InterviewOverlay />)

    const code = document.querySelector('.ov-code.language-python')
    expect(code).toBeInTheDocument()
    expect(code).toHaveTextContent('print(2)')
    expect(code).toHaveTextContent('print(3)')
    expect(code).not.toHaveTextContent('print(1)')
    expect(screen.queryByText(/```python/)).not.toBeInTheDocument()
  })

  it('auto-sizes prompt overlay bounds for watch-only display', async () => {
    const resizeOverlayWindow = vi.fn().mockResolvedValue({ ok: true, width: 260, height: 130 })
    const scrollHeightSpy = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(118)
    const scrollWidthSpy = vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(244)
    ;(window as unknown as { electronAPI: unknown }).electronAPI = { resizeOverlayWindow }
    useUiPrefsStore.setState({ interviewOverlayMode: 'prompt', interviewOverlayShowBg: false })
    localStorage.setItem('ia_overlay_mode', 'prompt')
    localStorage.setItem('ia_overlay_show_bg', '0')

    try {
      render(<InterviewOverlay />)

      await waitFor(() => {
        expect(resizeOverlayWindow).toHaveBeenCalledWith({ width: 260, height: 130 })
      })
      expect(document.querySelector('.ov-root--prompt')).toBeInTheDocument()
    } finally {
      scrollHeightSpy.mockRestore()
      scrollWidthSpy.mockRestore()
    }
  })

  it('skips duplicate prompt resize IPC calls until the computed bounds change', async () => {
    const resizeOverlayWindow = vi.fn().mockResolvedValue({ ok: true, width: 260, height: 130 })
    const scrollHeightSpy = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(118)
    const scrollWidthSpy = vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(244)
    ;(window as unknown as { electronAPI: unknown }).electronAPI = { resizeOverlayWindow }
    useUiPrefsStore.setState({ interviewOverlayMode: 'prompt', interviewOverlayShowBg: false })
    localStorage.setItem('ia_overlay_mode', 'prompt')
    localStorage.setItem('ia_overlay_show_bg', '0')

    try {
      const { rerender } = render(<InterviewOverlay />)

      await waitFor(() => {
        expect(resizeOverlayWindow).toHaveBeenCalledWith({ width: 260, height: 130 })
      })
      expect(resizeOverlayWindow).toHaveBeenCalledTimes(1)

      // Content changes that keep the same computed bounds must not repeat the IPC call.
      act(() => {
        useInterviewStore.setState({ qaPairs: [{ ...qa, answer: `${qa.answer}更新后的内容。` }] })
      })
      rerender(<InterviewOverlay />)
      expect(resizeOverlayWindow).toHaveBeenCalledTimes(1)

      scrollWidthSpy.mockReturnValue(300)
      act(() => {
        useInterviewStore.setState({ qaPairs: [{ ...qa, answer: `${qa.answer}再次更新。` }] })
      })
      rerender(<InterviewOverlay />)
      await waitFor(() => {
        expect(resizeOverlayWindow).toHaveBeenLastCalledWith({ width: 316, height: 130 })
      })
      expect(resizeOverlayWindow).toHaveBeenCalledTimes(2)
    } finally {
      scrollHeightSpy.mockRestore()
      scrollWidthSpy.mockRestore()
    }
  })

  it('coalesces rapid prompt resize changes into one animation frame', () => {
    const resizeOverlayWindow = vi.fn().mockResolvedValue({ ok: true, width: 376, height: 130 })
    const scrollHeightSpy = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(118)
    const scrollWidthSpy = vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(244)
    const frames = new Map<number, FrameRequestCallback>()
    let nextFrameId = 1
    const requestFrameSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      const id = nextFrameId++
      frames.set(id, callback)
      return id
    })
    const cancelFrameSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
      frames.delete(id)
    })
    ;(window as unknown as { electronAPI: unknown }).electronAPI = { resizeOverlayWindow }
    useUiPrefsStore.setState({ interviewOverlayMode: 'prompt', interviewOverlayShowBg: false })
    localStorage.setItem('ia_overlay_mode', 'prompt')
    localStorage.setItem('ia_overlay_show_bg', '0')
    const flushFrames = () => {
      const pending = [...frames.values()]
      frames.clear()
      act(() => { pending.forEach((callback) => callback(performance.now())) })
    }

    try {
      render(<InterviewOverlay />)
      expect(frames.size).toBe(1)
      expect(resizeOverlayWindow).not.toHaveBeenCalled()

      scrollWidthSpy.mockReturnValue(300)
      act(() => {
        useInterviewStore.setState({ qaPairs: [{ ...qa, answer: `${qa.answer}第一次更新。` }] })
      })
      scrollWidthSpy.mockReturnValue(360)
      act(() => {
        useInterviewStore.setState({ qaPairs: [{ ...qa, answer: `${qa.answer}第二次更新。` }] })
      })

      expect(frames.size).toBe(1)
      expect(requestFrameSpy.mock.calls.length).toBeGreaterThanOrEqual(2)
      expect(resizeOverlayWindow).not.toHaveBeenCalled()

      flushFrames()

      expect(resizeOverlayWindow).toHaveBeenCalledTimes(1)
      expect(resizeOverlayWindow).toHaveBeenCalledWith({ width: 376, height: 130 })
      expect(cancelFrameSpy).toHaveBeenCalled()
    } finally {
      requestFrameSpy.mockRestore()
      cancelFrameSpy.mockRestore()
      scrollHeightSpy.mockRestore()
      scrollWidthSpy.mockRestore()
    }
  })

  it('cancels a pending prompt resize frame on unmount', () => {
    const resizeOverlayWindow = vi.fn().mockResolvedValue({ ok: true, width: 260, height: 130 })
    const scrollHeightSpy = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(118)
    const scrollWidthSpy = vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(244)
    const frames = new Map<number, FrameRequestCallback>()
    let nextFrameId = 1
    const requestFrameSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      const id = nextFrameId++
      frames.set(id, callback)
      return id
    })
    const cancelFrameSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
      frames.delete(id)
    })
    ;(window as unknown as { electronAPI: unknown }).electronAPI = { resizeOverlayWindow }
    useUiPrefsStore.setState({ interviewOverlayMode: 'prompt', interviewOverlayShowBg: false })
    localStorage.setItem('ia_overlay_mode', 'prompt')
    localStorage.setItem('ia_overlay_show_bg', '0')

    try {
      const { unmount } = render(<InterviewOverlay />)
      expect(frames.size).toBe(1)
      const pendingId = [...frames.keys()][0]

      unmount()

      expect(cancelFrameSpy).toHaveBeenCalledWith(pendingId)
      expect(frames.size).toBe(0)
      expect(resizeOverlayWindow).not.toHaveBeenCalled()
    } finally {
      requestFrameSpy.mockRestore()
      cancelFrameSpy.mockRestore()
      scrollHeightSpy.mockRestore()
      scrollWidthSpy.mockRestore()
    }
  })

  it('does not keep a failed resize cached after prompt mode is left', async () => {
    const lateResize = createDeferred<{ ok: boolean; skipped?: boolean; width?: number; height?: number }>()
    const resizeOverlayWindow = vi.fn()
      .mockImplementationOnce(() => lateResize.promise)
      .mockResolvedValueOnce({ ok: true, width: 260, height: 130 })
    const scrollHeightSpy = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(118)
    const scrollWidthSpy = vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(244)
    ;(window as unknown as { electronAPI: unknown }).electronAPI = { resizeOverlayWindow }
    useUiPrefsStore.setState({ interviewOverlayMode: 'prompt', interviewOverlayShowBg: false })
    localStorage.setItem('ia_overlay_mode', 'prompt')
    localStorage.setItem('ia_overlay_show_bg', '0')

    try {
      const { rerender } = render(<InterviewOverlay />)
      await waitFor(() => expect(resizeOverlayWindow).toHaveBeenCalledTimes(1))

      act(() => {
        useUiPrefsStore.setState({ interviewOverlayMode: 'focus' })
      })
      rerender(<InterviewOverlay />)
      act(() => {
        useUiPrefsStore.setState({ interviewOverlayMode: 'prompt' })
      })
      rerender(<InterviewOverlay />)

      await waitFor(() => expect(resizeOverlayWindow).toHaveBeenCalledTimes(2))
      expect(resizeOverlayWindow).toHaveBeenLastCalledWith({ width: 260, height: 130 })

      await act(async () => {
        lateResize.resolve({ ok: true, skipped: true })
        await lateResize.promise
      })
      act(() => {
        useInterviewStore.setState({
          qaPairs: [{ ...qa, id: 'qa-1', answer: '同尺寸触发重渲染' }],
          streamingIds: ['qa-1'],
        })
      })
      rerender(<InterviewOverlay />)
      expect(resizeOverlayWindow).toHaveBeenCalledTimes(2)
    } finally {
      scrollHeightSpy.mockRestore()
      scrollWidthSpy.mockRestore()
    }
  })

  it('ignores a stale skipped resize when bounds return to a newer cached size', async () => {
    const lateResize = createDeferred<{ ok: boolean; skipped?: boolean; width?: number; height?: number }>()
    const resizeOverlayWindow = vi.fn()
      .mockImplementationOnce(() => lateResize.promise)
      .mockResolvedValue({ ok: true, width: 260, height: 130 })
    const scrollHeightSpy = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(118)
    const scrollWidthSpy = vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(244)
    ;(window as unknown as { electronAPI: unknown }).electronAPI = { resizeOverlayWindow }
    useUiPrefsStore.setState({ interviewOverlayMode: 'prompt', interviewOverlayShowBg: false })
    localStorage.setItem('ia_overlay_mode', 'prompt')
    localStorage.setItem('ia_overlay_show_bg', '0')

    try {
      const { rerender } = render(<InterviewOverlay />)
      await waitFor(() => expect(resizeOverlayWindow).toHaveBeenCalledTimes(1))
      expect(resizeOverlayWindow).toHaveBeenNthCalledWith(1, { width: 260, height: 130 })

      scrollWidthSpy.mockReturnValue(300)
      act(() => {
        useInterviewStore.setState({ qaPairs: [{ ...qa, answer: '尺寸 B' }], streamingIds: ['qa-1'] })
      })
      rerender(<InterviewOverlay />)
      await waitFor(() => expect(resizeOverlayWindow).toHaveBeenCalledTimes(2))

      scrollWidthSpy.mockReturnValue(244)
      act(() => {
        useInterviewStore.setState({ qaPairs: [{ ...qa, answer: '尺寸 A 再次出现' }], streamingIds: ['qa-1'] })
      })
      rerender(<InterviewOverlay />)
      await waitFor(() => expect(resizeOverlayWindow).toHaveBeenCalledTimes(3))

      await act(async () => {
        lateResize.resolve({ ok: true, skipped: true })
        await lateResize.promise
      })
      act(() => {
        useInterviewStore.setState({ qaPairs: [{ ...qa, answer: '尺寸 A 后续更新' }], streamingIds: ['qa-1'] })
      })
      rerender(<InterviewOverlay />)
      await waitFor(() => expect(resizeOverlayWindow).toHaveBeenCalledTimes(3))
      expect(resizeOverlayWindow).toHaveBeenNthCalledWith(2, { width: 316, height: 130 })
      expect(resizeOverlayWindow).toHaveBeenNthCalledWith(3, { width: 260, height: 130 })
    } finally {
      scrollHeightSpy.mockRestore()
      scrollWidthSpy.mockRestore()
    }
  })

  it('retries the same prompt bounds after the desktop skips or rejects the request', async () => {
    const resizeOverlayWindow = vi.fn()
      .mockResolvedValueOnce({ ok: true, skipped: true })
      .mockResolvedValueOnce({ ok: false })
      .mockResolvedValueOnce({ ok: true, width: 260, height: 130 })
    const scrollHeightSpy = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(118)
    const scrollWidthSpy = vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(244)
    ;(window as unknown as { electronAPI: unknown }).electronAPI = { resizeOverlayWindow }
    useUiPrefsStore.setState({ interviewOverlayMode: 'prompt', interviewOverlayShowBg: false })
    localStorage.setItem('ia_overlay_mode', 'prompt')
    localStorage.setItem('ia_overlay_show_bg', '0')

    try {
      render(<InterviewOverlay />)

      await waitFor(() => {
        expect(resizeOverlayWindow).toHaveBeenCalledTimes(1)
      })
      expect(resizeOverlayWindow).toHaveBeenLastCalledWith({ width: 260, height: 130 })
      await act(async () => { await Promise.resolve() })

      act(() => {
        useInterviewStore.setState({ qaPairs: [{ ...qa, answer: `${qa.answer}重试一。` }] })
      })
      await waitFor(() => {
        expect(resizeOverlayWindow).toHaveBeenCalledTimes(2)
      })
      expect(resizeOverlayWindow).toHaveBeenLastCalledWith({ width: 260, height: 130 })
      await act(async () => { await Promise.resolve() })

      act(() => {
        useInterviewStore.setState({ qaPairs: [{ ...qa, answer: `${qa.answer}重试二。` }] })
      })
      await waitFor(() => {
        expect(resizeOverlayWindow).toHaveBeenCalledTimes(3)
      })
      expect(resizeOverlayWindow).toHaveBeenLastCalledWith({ width: 260, height: 130 })

      act(() => {
        useInterviewStore.setState({ qaPairs: [{ ...qa, answer: `${qa.answer}成功后不再重复。` }] })
      })
      await act(async () => { await Promise.resolve() })
      expect(resizeOverlayWindow).toHaveBeenCalledTimes(3)
    } finally {
      scrollHeightSpy.mockRestore()
      scrollWidthSpy.mockRestore()
    }
  })

  it('measures prompt height from its content instead of a stale tall scroll viewport', async () => {
    const resizeOverlayWindow = vi.fn().mockResolvedValue({ ok: true, width: 260, height: 92 })
    const scrollHeightSpy = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function () {
      return this.classList.contains('ov-answer') ? 400 : 80
    })
    const scrollWidthSpy = vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(244)
    ;(window as unknown as { electronAPI: unknown }).electronAPI = { resizeOverlayWindow }
    useUiPrefsStore.setState({ interviewOverlayMode: 'prompt', interviewOverlayShowBg: false })
    localStorage.setItem('ia_overlay_mode', 'prompt')
    localStorage.setItem('ia_overlay_show_bg', '0')

    try {
      render(<InterviewOverlay />)

      await waitFor(() => {
        expect(resizeOverlayWindow).toHaveBeenCalledWith({ width: 260, height: 92 })
      })
    } finally {
      scrollHeightSpy.mockRestore()
      scrollWidthSpy.mockRestore()
    }
  })

  it('does not let an overflowing review question stretch prompt width', async () => {
    const resizeOverlayWindow = vi.fn().mockResolvedValue({ ok: true, width: 260, height: 130 })
    const scrollHeightSpy = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(118)
    const scrollWidthSpy = vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(function () {
      if (this.classList.contains('ov-answer-stack')) return 1200
      return 244
    })
    ;(window as unknown as { electronAPI: unknown }).electronAPI = { resizeOverlayWindow }
    useUiPrefsStore.setState({ interviewOverlayMode: 'prompt', interviewOverlayShowBg: false })
    localStorage.setItem('ia_overlay_mode', 'prompt')
    localStorage.setItem('ia_overlay_show_bg', '0')
    useInterviewStore.setState({
      qaPairs: [
        qa,
        { ...qa, id: 'qa-2', question: '这是一条非常长的题目'.repeat(30) },
      ],
    })

    try {
      render(<InterviewOverlay />)

      await waitFor(() => {
        expect(resizeOverlayWindow).toHaveBeenCalledWith({ width: 260, height: 130 })
      })
    } finally {
      scrollHeightSpy.mockRestore()
      scrollWidthSpy.mockRestore()
    }
  })

  it('caps prompt overlay auto width so long content wraps', async () => {
    const resizeOverlayWindow = vi.fn().mockResolvedValue({ ok: true, width: 820, height: 130 })
    const scrollHeightSpy = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(118)
    const scrollWidthSpy = vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(1200)
    ;(window as unknown as { electronAPI: unknown }).electronAPI = { resizeOverlayWindow }
    useUiPrefsStore.setState({ interviewOverlayMode: 'prompt', interviewOverlayShowBg: false })
    localStorage.setItem('ia_overlay_mode', 'prompt')
    localStorage.setItem('ia_overlay_show_bg', '0')

    try {
      render(<InterviewOverlay />)

      await waitFor(() => {
        expect(resizeOverlayWindow).toHaveBeenCalledWith({ width: 820, height: 130 })
      })
    } finally {
      scrollHeightSpy.mockRestore()
      scrollWidthSpy.mockRestore()
    }
  })

  it('uses promptMaxWidth as initial width when there is no content yet', async () => {
    const resizeOverlayWindow = vi.fn().mockResolvedValue({ ok: true, width: 700, height: 130 })
    const scrollWidthSpy = vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(0)
    const scrollHeightSpy = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(118)
    ;(window as unknown as { electronAPI: unknown }).electronAPI = { resizeOverlayWindow }
    useUiPrefsStore.setState({
      interviewOverlayMode: 'prompt',
      interviewOverlayShowBg: false,
      interviewOverlayPromptMaxWidth: 700,
    })
    localStorage.setItem('ia_overlay_mode', 'prompt')
    localStorage.setItem('ia_overlay_show_bg', '0')
    localStorage.setItem('ia_overlay_prompt_max_width', '700')
    useInterviewStore.setState({ qaPairs: [], streamingIds: [] })

    try {
      render(<InterviewOverlay />)

      await waitFor(() => {
        expect(resizeOverlayWindow).toHaveBeenCalledWith(expect.objectContaining({ width: 700 }))
      })
    } finally {
      scrollWidthSpy.mockRestore()
      scrollHeightSpy.mockRestore()
    }
  })

  it('keeps prompt width independent from a previously narrowed viewport', async () => {
    const resizeOverlayWindow = vi.fn().mockResolvedValue({ ok: true, width: 700, height: 130 })
    const scrollWidthSpy = vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(684)
    const scrollHeightSpy = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(118)
    ;(window as unknown as { electronAPI: unknown }).electronAPI = { resizeOverlayWindow }
    useUiPrefsStore.setState({
      interviewOverlayMode: 'prompt',
      interviewOverlayShowBg: false,
      interviewOverlayPromptMaxWidth: 700,
      interviewOverlayVisible: true,
    })
    localStorage.setItem('ia_overlay_mode', 'prompt')
    localStorage.setItem('ia_overlay_show_bg', '0')
    localStorage.setItem('ia_overlay_prompt_max_width', '700')

    try {
      render(<InterviewOverlay />)

      await waitFor(() => {
        expect(resizeOverlayWindow).toHaveBeenCalledWith({ width: 700, height: 130 })
      })
      expect(document.querySelector('.ov-shell--nobg')).toHaveStyle({ '--ov-prompt-max-width': '684px' })
    } finally {
      scrollWidthSpy.mockRestore()
      scrollHeightSpy.mockRestore()
    }
  })

  it('renders focus overlay mode with visual toolbar and tabs', () => {
    useUiPrefsStore.setState({ interviewOverlayMode: 'focus', interviewOverlayShowBg: true })
    localStorage.setItem('ia_overlay_mode', 'focus')
    localStorage.setItem('ia_overlay_show_bg', '1')

    render(<InterviewOverlay />)

    expect(screen.getByText('截图审题')).toBeInTheDocument()
    expect(screen.getByText('取消生成')).toBeInTheDocument()
    expect(screen.getAllByText('结论').length).toBeGreaterThan(0)
    expect(screen.getByText('切换分区')).toBeInTheDocument()
    expect(screen.getByText('切换题目')).toBeInTheDocument()
    expect(screen.getByText(/双指针维护左右最大高度/)).toBeInTheDocument()
    expect(document.querySelector('.ov-shell--focus')).toBeInTheDocument()
  })

  it('shows screenshot self-check status inside focus overlay mode', () => {
    useInterviewStore.setState({
      qaPairs: [{
        ...qa,
        answer: '## 结论\n双指针可通过样例。',
        visionVerify: {
          verdict: 'PASS',
          reason: '样例与约束匹配',
        },
      }],
    })
    useUiPrefsStore.setState({ interviewOverlayMode: 'focus', interviewOverlayShowBg: true })
    localStorage.setItem('ia_overlay_mode', 'focus')
    localStorage.setItem('ia_overlay_show_bg', '1')

    render(<InterviewOverlay />)

    expect(screen.getByRole('status')).toHaveTextContent('自检通过')
    expect(screen.getByText('样例与约束匹配')).toBeInTheDocument()
  })

  it('uses real accessible buttons for focus tools and section tabs', () => {
    useInterviewStore.setState({
      qaPairs: [{
        ...qa,
        answer: '## 解题思路\n双指针。\n\n## 代码解决方案\nreturn 0',
      }],
    })
    useUiPrefsStore.setState({ interviewOverlayMode: 'focus', interviewOverlayShowBg: true })
    localStorage.setItem('ia_overlay_mode', 'focus')
    localStorage.setItem('ia_overlay_show_bg', '1')

    render(<InterviewOverlay />)

    expect(screen.getByRole('button', { name: /^截图审题/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^取消生成/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '解题思路' })).toHaveAttribute('aria-pressed', 'true')

    fireEvent.click(screen.getByRole('button', { name: '代码解决方案' }))

    expect(screen.getByRole('button', { name: '代码解决方案' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByText(/return 0/)).toBeInTheDocument()
  })

  it('settles a cancelled answer locally when the websocket frame is late', async () => {
    vi.useFakeTimers()
    try {
      useInterviewStore.setState({
        qaPairs: [{ ...qa, answer: '取消前的半截正文', status: 'streaming' }],
        streamingIds: ['qa-1'],
      })
      useUiPrefsStore.setState({ interviewOverlayMode: 'focus', interviewOverlayShowBg: true })
      localStorage.setItem('ia_overlay_mode', 'focus')
      localStorage.setItem('ia_overlay_show_bg', '1')

      render(<InterviewOverlay />)

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^取消生成/ }))
        await Promise.resolve()
      })

      expect(apiMock.cancelAsk).toHaveBeenCalledTimes(1)
      expect(useInterviewStore.getState().qaPairs[0].status).toBe('streaming')

      act(() => {
        vi.advanceTimersByTime(1200)
      })

      expect(useInterviewStore.getState().qaPairs[0].status).toBe('cancelled')
      expect(useInterviewStore.getState().streamingIds).toEqual([])
      expect(screen.getByText('上一条回答已取消')).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('prevents duplicate focus toolbar actions while a request is in flight', async () => {
    let resolveAsk: ((value: unknown) => void) | null = null
    const pendingAsk = new Promise((resolve) => {
      resolveAsk = resolve
    })
    apiMock.askFromServerScreen.mockReturnValueOnce(pendingAsk)
    useUiPrefsStore.setState({ interviewOverlayMode: 'focus', interviewOverlayShowBg: true })
    localStorage.setItem('ia_overlay_mode', 'focus')
    localStorage.setItem('ia_overlay_show_bg', '1')

    render(<InterviewOverlay />)

    const screenAction = screen.getByRole('button', { name: /^截图审题/ })
    fireEvent.click(screenAction)
    fireEvent.click(screenAction)

    await waitFor(() => {
      expect(apiMock.askFromServerScreen).toHaveBeenCalledTimes(1)
    })
    expect(screenAction).toBeDisabled()
    expect(screen.getByText('处理中…')).toBeInTheDocument()

    await act(async () => {
      if (!resolveAsk) throw new Error('overlay action resolver was not captured')
      resolveAsk({ ok: true })
      await pendingAsk
    })

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /^截图审题/ })).not.toBeDisabled()
    })
  })

  it('uses a readable dark text color in focus mode regardless of the regular overlay font color', () => {
    useInterviewStore.setState({
      qaPairs: [{ ...qa, answer: '## 结论\n浅色用户字体不应该影响专注面板。' }],
    })
    useUiPrefsStore.setState({
      interviewOverlayMode: 'focus',
      interviewOverlayShowBg: true,
      interviewOverlayFontColor: '#e2e8f0',
    })
    localStorage.setItem('ia_overlay_mode', 'focus')
    localStorage.setItem('ia_overlay_show_bg', '1')
    localStorage.setItem('ia_overlay_max_lines', '2')

    render(<InterviewOverlay />)

    expect(document.querySelector('.ov-focus-content')).toHaveStyle({ color: '#263241' })
  })

  it('renders model-provided markdown sections as dynamic focus tabs', () => {
    useInterviewStore.setState({
      qaPairs: [{
        ...qa,
        question: 'CAP 理论怎么回答？',
        answer: '## 多元答案\n可以从一致性和可用性两条线回答。\n\n## 识别修正\n如果 ASR 把 CAP 识别成 cache，需要切回分布式理论。',
      }],
    })
    useUiPrefsStore.setState({ interviewOverlayMode: 'focus', interviewOverlayShowBg: true })
    localStorage.setItem('ia_overlay_mode', 'focus')
    localStorage.setItem('ia_overlay_show_bg', '1')

    render(<InterviewOverlay />)

    expect(screen.getAllByText('多元答案').length).toBeGreaterThan(0)
    fireEvent.click(screen.getAllByText('识别修正')[0])
    expect(screen.getByRole('heading', { name: '识别修正' })).toBeInTheDocument()
    expect(screen.getByText(/ASR 把 CAP 识别成 cache/)).toBeInTheDocument()
  })

  it('splits numbered bold model headings into focus tabs', () => {
    useInterviewStore.setState({
      qaPairs: [{
        ...qa,
        question: 'LRU 缓存怎么实现？',
        answer: '1. **核心思路**\n哈希表加双向链表。\n\n2. **复杂度分析**\nget/put 都是 O(1)。',
      }],
    })
    useUiPrefsStore.setState({ interviewOverlayMode: 'focus', interviewOverlayShowBg: true })
    localStorage.setItem('ia_overlay_mode', 'focus')
    localStorage.setItem('ia_overlay_show_bg', '1')

    render(<InterviewOverlay />)

    expect(screen.getByRole('button', { name: '核心思路' })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(screen.getByRole('button', { name: '复杂度分析' }))
    expect(screen.getByRole('heading', { name: '复杂度分析' })).toBeInTheDocument()
    expect(screen.getByText(/O\(1\)/)).toBeInTheDocument()
  })

  it('keeps tilde fenced code headings out of focus tabs', () => {
    useInterviewStore.setState({
      qaPairs: [{
        ...qa,
        question: 'Markdown 里有代码块时怎么展示？',
        answer: '## 解题思路\n先说明思路。\n\n~~~md\n## 伪标题\n代码块内容\n~~~\n\n## 复杂度\n一次扫描。',
      }],
    })
    useUiPrefsStore.setState({ interviewOverlayMode: 'focus', interviewOverlayShowBg: true })
    localStorage.setItem('ia_overlay_mode', 'focus')
    localStorage.setItem('ia_overlay_show_bg', '1')

    render(<InterviewOverlay />)

    expect(screen.queryByRole('button', { name: '伪标题' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '复杂度' }))
    expect(screen.getByRole('heading', { name: '复杂度' })).toBeInTheDocument()
    expect(screen.getByText('一次扫描。')).toBeInTheDocument()
  })

  it('uses model-provided self introduction tabs instead of forcing code buckets', () => {
    useInterviewStore.setState({
      qaPairs: [{
        ...qa,
        question: '请介绍一下自己',
        answer: '## 核心背景\n我是后端开发方向。\n\n## 项目亮点\n最近做过推荐系统改造。\n\n## 追问准备\n可以展开讲性能优化。',
      }],
    })
    useUiPrefsStore.setState({ interviewOverlayMode: 'focus', interviewOverlayShowBg: true })
    localStorage.setItem('ia_overlay_mode', 'focus')
    localStorage.setItem('ia_overlay_show_bg', '1')

    render(<InterviewOverlay />)

    expect(screen.getAllByText('核心背景').length).toBeGreaterThan(0)
    expect(screen.getByText('项目亮点')).toBeInTheDocument()
    expect(screen.getByText('追问准备')).toBeInTheDocument()
    expect(screen.queryByText('代码')).not.toBeInTheDocument()
    expect(screen.queryByText('复杂度')).not.toBeInTheDocument()
  })

  it('keeps the model preamble before the first markdown section', () => {
    useInterviewStore.setState({
      qaPairs: [{
        ...qa,
        answer: '先给结论：用双指针一次遍历。\n\n## 解题思路\n维护左右最大值。',
      }],
    })
    useUiPrefsStore.setState({ interviewOverlayMode: 'focus', interviewOverlayShowBg: true })
    localStorage.setItem('ia_overlay_mode', 'focus')
    localStorage.setItem('ia_overlay_show_bg', '1')

    render(<InterviewOverlay />)

    expect(screen.getAllByText('结论').length).toBeGreaterThan(0)
    expect(screen.getByText(/先给结论/)).toBeInTheDocument()
  })

  it('switches dynamic focus tabs from the Electron focus-tab command', async () => {
    let tabListener: ((direction: 'prev' | 'next') => void) | null = null
    ;(window as unknown as { electronAPI: unknown }).electronAPI = {
      onFocusTabCommand: (listener: (direction: 'prev' | 'next') => void) => {
        tabListener = listener
        return vi.fn()
      },
    }
    useInterviewStore.setState({
      qaPairs: [{
        ...qa,
        answer: '## 解题思路\n双指针。\n\n## 代码解决方案\n```python\nreturn 0\n```',
      }],
    })
    useUiPrefsStore.setState({ interviewOverlayMode: 'focus', interviewOverlayShowBg: true })
    localStorage.setItem('ia_overlay_mode', 'focus')
    localStorage.setItem('ia_overlay_show_bg', '1')

    render(<InterviewOverlay />)

    expect(screen.getByText(/双指针/)).toBeInTheDocument()
    act(() => { tabListener?.('next') })
    expect(await screen.findByText(/return 0/)).toBeInTheDocument()
  })

  it('registers overlay IPC listeners once and unsubscribes them on unmount', () => {
    const unsubFocus = vi.fn()
    const unsubQuestion = vi.fn()
    const unsubScroll = vi.fn()
    const onFocusTabCommand = vi.fn((_listener: (direction: 'prev' | 'next') => void) => unsubFocus)
    const onOverlayQuestionCommand = vi.fn((_listener: (direction: 'prev' | 'next') => void) => unsubQuestion)
    const onOverlayScrollCommand = vi.fn(
      (_listener: (payload: { target: 'answer' | 'question'; direction: 'up' | 'down' }) => void) => unsubScroll,
    )
    ;(window as unknown as { electronAPI: unknown }).electronAPI = {
      onFocusTabCommand,
      onOverlayQuestionCommand,
      onOverlayScrollCommand,
    }
    useInterviewStore.setState({
      qaPairs: [
        { ...qa, id: 'qa-1', question: '第一题', answer: '第一题答案。' },
        { ...qa, id: 'qa-2', question: '第二题', answer: '第二题答案。' },
      ],
      streamingIds: ['qa-2'],
    })
    useUiPrefsStore.setState({ interviewOverlayMode: 'focus', interviewOverlayShowBg: true })
    localStorage.setItem('ia_overlay_mode', 'focus')
    localStorage.setItem('ia_overlay_show_bg', '1')

    const { rerender, unmount } = render(<InterviewOverlay />)
    expect(onFocusTabCommand).toHaveBeenCalledTimes(1)
    expect(onOverlayQuestionCommand).toHaveBeenCalledTimes(1)
    expect(onOverlayScrollCommand).toHaveBeenCalledTimes(1)

    // Streaming updates rerender the overlay; listeners must stay registered.
    act(() => {
      useInterviewStore.setState({
        qaPairs: [
          { ...qa, id: 'qa-1', question: '第一题', answer: '第一题答案。' },
          { ...qa, id: 'qa-2', question: '第二题', answer: '第二题新答案。' },
        ],
        streamingIds: ['qa-2'],
      })
    })
    rerender(<InterviewOverlay />)
    expect(onFocusTabCommand).toHaveBeenCalledTimes(1)
    expect(onOverlayQuestionCommand).toHaveBeenCalledTimes(1)
    expect(onOverlayScrollCommand).toHaveBeenCalledTimes(1)

    unmount()
    expect(unsubFocus).toHaveBeenCalledTimes(1)
    expect(unsubQuestion).toHaveBeenCalledTimes(1)
    expect(unsubScroll).toHaveBeenCalledTimes(1)
  })

  it('keeps the active focus tab stable when a streaming heading label changes', async () => {
    useInterviewStore.setState({
      qaPairs: [{
        ...qa,
        answer: '## 解题思路\n先说思路。\n\n## 代码\nreturn 1',
      }],
      streamingIds: ['qa-1'],
    })
    useUiPrefsStore.setState({ interviewOverlayMode: 'focus', interviewOverlayShowBg: true })
    localStorage.setItem('ia_overlay_mode', 'focus')
    localStorage.setItem('ia_overlay_show_bg', '1')

    const { rerender } = render(<InterviewOverlay />)

    fireEvent.click(screen.getAllByText('代码')[0])
    expect(screen.getByText(/return 1/)).toBeInTheDocument()

    act(() => {
      useInterviewStore.setState({
        qaPairs: [{
          ...qa,
          answer: '## 解题思路\n先说思路。\n\n## 代码解决方案\nreturn 1\nreturn 2',
        }],
        streamingIds: ['qa-1'],
      })
    })
    rerender(<InterviewOverlay />)

    expect(await screen.findByRole('heading', { name: '代码解决方案' })).toBeInTheDocument()
    expect(screen.getByText(/return 2/)).toBeInTheDocument()
    expect(screen.queryByText(/先说思路/)).not.toBeInTheDocument()
  })

  it('reviews previous and next questions from the overlay question command without changing generation', async () => {
    let questionListener: ((direction: 'prev' | 'next') => void) | null = null
    ;(window as unknown as { electronAPI: unknown }).electronAPI = {
      onOverlayQuestionCommand: (listener: (direction: 'prev' | 'next') => void) => {
        questionListener = listener
        return vi.fn()
      },
    }
    useInterviewStore.setState({
      qaPairs: [
        { ...qa, id: 'qa-1', question: '第一题', answer: '第一题答案。' },
        { ...qa, id: 'qa-2', question: '第二题', answer: '第二题正在生成。', status: 'streaming' },
      ],
      streamingIds: ['qa-2'],
    })
    useUiPrefsStore.setState({ interviewOverlayMode: 'glass', interviewOverlayShowBg: true })

    render(<InterviewOverlay />)

    expect(screen.getByText(/第二题正在生成/)).toBeInTheDocument()
    act(() => { questionListener?.('prev') })
    expect(await screen.findByText(/第一题答案/)).toBeInTheDocument()
    expect(useInterviewStore.getState().streamingIds).toEqual(['qa-2'])
    act(() => { questionListener?.('next') })
    expect(await screen.findByText(/第二题正在生成/)).toBeInTheDocument()
  })

  it('clears review pin when navigating back to the latest question so auto-follow resumes', async () => {
    let questionListener: ((direction: 'prev' | 'next') => void) | null = null
    ;(window as unknown as { electronAPI: unknown }).electronAPI = {
      onOverlayQuestionCommand: (listener: (direction: 'prev' | 'next') => void) => {
        questionListener = listener
        return vi.fn()
      },
    }
    useInterviewStore.setState({
      qaPairs: [
        { ...qa, id: 'qa-1', question: '第一题', answer: '第一题答案。' },
        { ...qa, id: 'qa-2', question: '第二题', answer: '第二题答案。' },
      ],
      streamingIds: [],
    })
    useUiPrefsStore.setState({ interviewOverlayMode: 'glass', interviewOverlayShowBg: true })

    const { rerender } = render(<InterviewOverlay />)

    expect(screen.getByText(/第二题答案/)).toBeInTheDocument()
    act(() => { questionListener?.('prev') })
    expect(await screen.findByText(/第一题答案/)).toBeInTheDocument()

    act(() => { questionListener?.('next') })
    expect(await screen.findByText(/第二题答案/)).toBeInTheDocument()

    act(() => {
      useInterviewStore.setState({
        qaPairs: [
          { ...qa, id: 'qa-1', question: '第一题', answer: '第一题答案。' },
          { ...qa, id: 'qa-2', question: '第二题', answer: '第二题答案。' },
          { ...qa, id: 'qa-3', question: '第三题', answer: '第三题最新答案。', status: 'streaming' },
        ],
        streamingIds: ['qa-3'],
      })
    })
    rerender(<InterviewOverlay />)

    expect(await screen.findByText(/第三题最新答案/)).toBeInTheDocument()
  })

  it('keeps the streaming question focus tab isolated while reviewing history', async () => {
    let questionListener: ((direction: 'prev' | 'next') => void) | null = null
    ;(window as unknown as { electronAPI: unknown }).electronAPI = {
      onOverlayQuestionCommand: (listener: (direction: 'prev' | 'next') => void) => {
        questionListener = listener
        return vi.fn()
      },
    }
    useInterviewStore.setState({
      qaPairs: [
        {
          ...qa,
          id: 'qa-1',
          question: '第一题',
          answer: '## 多元答案\n历史回答。\n\n## 识别修正\n历史纠错。',
        },
        {
          ...qa,
          id: 'qa-2',
          question: '第二题代码',
          answer: '## 解题思路\n当前思路。\n\n## 代码解决方案\n正在写代码。',
          status: 'streaming',
        },
      ],
      streamingIds: ['qa-2'],
    })
    useUiPrefsStore.setState({ interviewOverlayMode: 'focus', interviewOverlayShowBg: true })
    localStorage.setItem('ia_overlay_mode', 'focus')
    localStorage.setItem('ia_overlay_show_bg', '1')

    render(<InterviewOverlay />)

    expect(screen.getByText(/正在写代码/)).toBeInTheDocument()
    fireEvent.click(screen.getAllByText('解题思路')[0])
    expect(screen.getByText(/当前思路/)).toBeInTheDocument()

    act(() => { questionListener?.('prev') })
    expect(await screen.findByText(/历史回答/)).toBeInTheDocument()
    expect(screen.getByText('新答案生成中')).toBeInTheDocument()
    fireEvent.click(screen.getAllByText('识别修正')[0])
    expect(screen.getByText(/历史纠错/)).toBeInTheDocument()

    act(() => { questionListener?.('next') })
    expect(await screen.findByText(/当前思路/)).toBeInTheDocument()
    expect(useInterviewStore.getState().streamingIds).toEqual(['qa-2'])
  })

  it('returns to the live question after submitting a screen review from history', async () => {
    let questionListener: ((direction: 'prev' | 'next') => void) | null = null
    ;(window as unknown as { electronAPI: unknown }).electronAPI = {
      onOverlayQuestionCommand: (listener: (direction: 'prev' | 'next') => void) => {
        questionListener = listener
        return vi.fn()
      },
    }
    useInterviewStore.setState({
      qaPairs: [
        { ...qa, id: 'qa-1', question: '第一题', answer: '第一题答案。' },
        { ...qa, id: 'qa-2', question: '第二题', answer: '第二题正在生成。', status: 'streaming' },
      ],
      streamingIds: ['qa-2'],
    })
    useUiPrefsStore.setState({ interviewOverlayMode: 'focus', interviewOverlayShowBg: true })
    localStorage.setItem('ia_overlay_mode', 'focus')
    localStorage.setItem('ia_overlay_show_bg', '1')

    render(<InterviewOverlay />)

    act(() => { questionListener?.('prev') })
    expect(await screen.findByText(/第一题答案/)).toBeInTheDocument()
    expect(screen.getByText(/回看 1\/2/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /^截图审题/ }))

    await waitFor(() => expect(apiMock.askFromServerScreen).toHaveBeenCalledTimes(1))
    expect(await screen.findByText(/第二题正在生成/)).toBeInTheDocument()
    expect(screen.getByText(/当前 2\/2/)).toBeInTheDocument()
    expect(screen.queryByText(/第一题答案/)).not.toBeInTheDocument()
  })

  it('keeps tab state for older questions that are still generating in parallel', async () => {
    let questionListener: ((direction: 'prev' | 'next') => void) | null = null
    ;(window as unknown as { electronAPI: unknown }).electronAPI = {
      onOverlayQuestionCommand: (listener: (direction: 'prev' | 'next') => void) => {
        questionListener = listener
        return vi.fn()
      },
    }
    useInterviewStore.setState({
      qaPairs: [{
        ...qa,
        id: 'qa-1',
        question: '第一题代码',
        answer: '## 解题思路\n旧题思路。\n\n## 代码解决方案\nreturn 1\n\n## 复杂度与测试\nO(n)',
        status: 'streaming',
      }],
      streamingIds: ['qa-1'],
    })
    useUiPrefsStore.setState({ interviewOverlayMode: 'focus', interviewOverlayShowBg: true })
    localStorage.setItem('ia_overlay_mode', 'focus')
    localStorage.setItem('ia_overlay_show_bg', '1')

    const { rerender } = render(<InterviewOverlay />)
    fireEvent.click(screen.getAllByText('代码解决方案')[0])
    expect(screen.getByText(/return 1/)).toBeInTheDocument()

    const manyQaPairs = [
      useInterviewStore.getState().qaPairs[0],
      ...Array.from({ length: 24 }, (_, index) => ({
        ...qa,
        id: `qa-${index + 2}`,
        question: `第 ${index + 2} 题`,
        answer: index === 23 ? '最新题正在生成。' : `第 ${index + 2} 题答案。`,
        status: index === 23 ? 'streaming' as const : 'done' as const,
      })),
    ]
    useInterviewStore.setState({
      qaPairs: manyQaPairs,
      streamingIds: ['qa-1', 'qa-25'],
    })
    rerender(<InterviewOverlay />)
    expect(screen.getByText(/return 1/)).toBeInTheDocument()
    expect(screen.queryByText(/最新题正在生成/)).not.toBeInTheDocument()

    act(() => {
      for (let i = 0; i < 24; i += 1) questionListener?.('next')
    })
    expect(await screen.findByText(/最新题正在生成/)).toBeInTheDocument()
    expect(screen.getByText(/当前 25\/25/)).toBeInTheDocument()

    act(() => {
      for (let i = 0; i < 24; i += 1) questionListener?.('prev')
    })

    expect(await screen.findByText(/return 1/)).toBeInTheDocument()
    expect(screen.getByText(/回看 1\/25|当前 1\/25/)).toBeInTheDocument()
    expect(screen.queryByText(/^O\(n\)$/)).not.toBeInTheDocument()
  })

  it('marks the latest streamed tab as forming while the model is still generating', () => {
    useInterviewStore.setState({
      qaPairs: [{
        ...qa,
        answer: '## 解题思路\n正在分析。\n\n## 代码解决方案\n',
      }],
      streamingIds: ['qa-1'],
    })
    useUiPrefsStore.setState({ interviewOverlayMode: 'focus', interviewOverlayShowBg: true })
    localStorage.setItem('ia_overlay_mode', 'focus')
    localStorage.setItem('ia_overlay_show_bg', '1')

    render(<InterviewOverlay />)

    expect(document.querySelector('.ov-focus-tab--forming')).toBeInTheDocument()
  })

  it('shows an omission hint when focus content is limited by max lines', () => {
    useInterviewStore.setState({
      qaPairs: [{
        ...qa,
        answer: '## 详细说明\n第一行\n第二行\n第三行\n第四行',
      }],
    })
    useUiPrefsStore.setState({
      interviewOverlayMode: 'focus',
      interviewOverlayShowBg: true,
      interviewOverlayMaxLines: 2,
    })
    localStorage.setItem('ia_overlay_mode', 'focus')
    localStorage.setItem('ia_overlay_show_bg', '1')
    localStorage.setItem('ia_overlay_max_lines', '2')

    render(<InterviewOverlay />)

    expect(screen.getByText('…以上内容已省略')).toBeInTheDocument()
    expect(screen.queryByText('第一行')).not.toBeInTheDocument()
    expect(screen.getByText(/第三行/)).toBeInTheDocument()
    expect(screen.getByText(/第四行/)).toBeInTheDocument()
  })

  it('auto-follows the latest streamed tab until the user manually pins a tab', () => {
    const { rerender } = render(<InterviewOverlay />)
    useUiPrefsStore.setState({ interviewOverlayMode: 'focus', interviewOverlayShowBg: true })
    localStorage.setItem('ia_overlay_mode', 'focus')
    localStorage.setItem('ia_overlay_show_bg', '1')
    useInterviewStore.setState({
      qaPairs: [{
        ...qa,
        answer: '## 解题思路\n先说思路。\n\n## 代码解决方案\n正在写代码。',
      }],
      streamingIds: ['qa-1'],
    })

    rerender(<InterviewOverlay />)

    expect(screen.getByText(/正在写代码/)).toBeInTheDocument()
    fireEvent.click(screen.getAllByText('解题思路')[0])
    expect(screen.getByText(/先说思路/)).toBeInTheDocument()

    useInterviewStore.setState({
      qaPairs: [{
        ...qa,
        answer: '## 解题思路\n先说思路。\n\n## 代码解决方案\n正在写代码。\n\n## 复杂度与测试\n继续生成。',
      }],
      streamingIds: ['qa-1'],
    })
    rerender(<InterviewOverlay />)

    expect(screen.getByText(/先说思路/)).toBeInTheDocument()
  })

  it('loads user shortcut settings in the overlay window before rendering shortcut hints', async () => {
    let shortcutsListener: ((payload: Record<string, Record<string, unknown>>) => void) | null = null
    const getShortcuts = vi.fn().mockResolvedValue({
      askFromServerScreen: { key: 'CommandOrControl+Shift+9' },
      cancelAnswer: { key: 'CommandOrControl+Escape' },
      hardClearSession: { key: 'CommandOrControl+Shift+8' },
      toggleInterviewOverlay: { key: 'CommandOrControl+Shift+7' },
      focusPrevTab: { key: 'CommandOrControl+Shift+[' },
      focusNextTab: { key: 'CommandOrControl+Shift+]' },
      overlayPrevQuestion: { key: 'CommandOrControl+Shift+Up' },
      overlayNextQuestion: { key: 'CommandOrControl+Shift+Down' },
    })
    const onShortcuts = vi.fn((listener: (payload: Record<string, Record<string, unknown>>) => void) => {
      shortcutsListener = listener
      return vi.fn()
    })
    ;(window as unknown as { electronAPI: unknown }).electronAPI = { getShortcuts, onShortcuts }
    useUiPrefsStore.setState({ interviewOverlayMode: 'focus', interviewOverlayShowBg: true })
    localStorage.setItem('ia_overlay_mode', 'focus')
    localStorage.setItem('ia_overlay_show_bg', '1')

    render(<InterviewOverlay />)

    await waitFor(() => expect(getShortcuts).toHaveBeenCalled())
    await waitFor(() => {
      expect(useShortcutsStore.getState().shortcuts.askFromServerScreen.key).toBe('CommandOrControl+Shift+9')
    })
    expect(await screen.findByText((text, element) => element?.tagName.toLowerCase() === 'kbd' && /9$/.test(text))).toBeInTheDocument()
    expect(screen.getByText((text, element) => element?.tagName.toLowerCase() === 'kbd' && text === 'Ctrl+Esc')).toBeInTheDocument()
    expect(screen.getByText((text, element) => element?.tagName.toLowerCase() === 'kbd' && text === 'Ctrl+Shift+[')).toBeInTheDocument()
    expect(screen.getByText((text, element) => element?.tagName.toLowerCase() === 'kbd' && text === 'Ctrl+Shift+]')).toBeInTheDocument()
    expect(screen.getByText((text, element) => element?.tagName.toLowerCase() === 'kbd' && text === 'Ctrl+Shift+↑')).toBeInTheDocument()
    expect(screen.getByText((text, element) => element?.tagName.toLowerCase() === 'kbd' && text === 'Ctrl+Shift+↓')).toBeInTheDocument()
    expect(onShortcuts).toHaveBeenCalled()

    act(() => {
      shortcutsListener?.({ askFromServerScreen: { key: 'CommandOrControl+Shift+6' } })
    })
    expect(await screen.findByText((text, element) => element?.tagName.toLowerCase() === 'kbd' && /6$/.test(text))).toBeInTheDocument()
  })

  it('scrolls the answer viewport from overlay scroll commands in every visible mode', () => {
    let scrollListener:
      | ((payload: { target: 'answer' | 'question'; direction: 'up' | 'down' }) => void)
      | null = null
    ;(window as unknown as { electronAPI: unknown }).electronAPI = {
      onOverlayScrollCommand: (listener: typeof scrollListener) => {
        scrollListener = listener
        return vi.fn()
      },
    }

    for (const [mode, selector] of [
      ['glass', '.ov-answer'],
      ['prompt', '.ov-answer'],
      ['focus', '.ov-focus-content'],
    ] as const) {
      useUiPrefsStore.setState({
        interviewOverlayMode: mode,
        interviewOverlayShowBg: mode !== 'prompt',
      })
      localStorage.setItem('ia_overlay_mode', mode)
      localStorage.setItem('ia_overlay_show_bg', mode === 'prompt' ? '0' : '1')
      const { unmount } = render(<InterviewOverlay />)
      const scroller = document.querySelector(selector) as HTMLDivElement
      Object.defineProperty(scroller, 'scrollHeight', { value: 1000, configurable: true })
      Object.defineProperty(scroller, 'clientHeight', { value: 120, configurable: true })
      scroller.scrollTop = 0

      act(() => scrollListener?.({ target: 'answer', direction: 'down' }))
      expect(scroller.scrollTop).toBe(40)
      act(() => scrollListener?.({ target: 'answer', direction: 'down' }))
      expect(scroller.scrollTop).toBe(80)
      act(() => scrollListener?.({ target: 'answer', direction: 'up' }))
      expect(scroller.scrollTop).toBe(40)
      act(() => {
        for (let i = 0; i < 30; i += 1) scrollListener?.({ target: 'answer', direction: 'down' })
      })
      expect(scroller.scrollTop).toBe(880)
      unmount()
    }
  })

  it('uses a viewport-proportional scroll step when the panel is taller than the 40px floor', () => {
    let scrollListener:
      | ((payload: { target: 'answer' | 'question'; direction: 'up' | 'down' }) => void)
      | null = null
    ;(window as unknown as { electronAPI: unknown }).electronAPI = {
      onOverlayScrollCommand: (listener: typeof scrollListener) => {
        scrollListener = listener
        return vi.fn()
      },
    }
    useUiPrefsStore.setState({ interviewOverlayMode: 'glass', interviewOverlayShowBg: true })
    localStorage.setItem('ia_overlay_mode', 'glass')
    localStorage.setItem('ia_overlay_show_bg', '1')
    const { unmount } = render(<InterviewOverlay />)
    const scroller = document.querySelector('.ov-answer') as HTMLDivElement
    Object.defineProperty(scroller, 'scrollHeight', { value: 1000, configurable: true })
    Object.defineProperty(scroller, 'clientHeight', { value: 300, configurable: true })
    scroller.scrollTop = 0

    act(() => scrollListener?.({ target: 'answer', direction: 'down' }))
    expect(scroller.scrollTop).toBe(100)
    unmount()
  })

  it('scrolls the wrapped focus question only while focus mode is active', () => {
    let scrollListener:
      | ((payload: { target: 'answer' | 'question'; direction: 'up' | 'down' }) => void)
      | null = null
    ;(window as unknown as { electronAPI: unknown }).electronAPI = {
      onOverlayScrollCommand: (listener: typeof scrollListener) => {
        scrollListener = listener
        return vi.fn()
      },
    }
    useUiPrefsStore.setState({ interviewOverlayMode: 'glass', interviewOverlayShowBg: true })
    localStorage.setItem('ia_overlay_mode', 'glass')
    localStorage.setItem('ia_overlay_show_bg', '1')
    const glass = render(<InterviewOverlay />)
    expect(document.querySelector('.ov-focus-question-text')).toBeNull()
    act(() => scrollListener?.({ target: 'question', direction: 'down' }))
    expect(document.querySelector('.ov-focus-question-text')).toBeNull()
    glass.unmount()

    useUiPrefsStore.setState({ interviewOverlayMode: 'focus', interviewOverlayShowBg: true })
    localStorage.setItem('ia_overlay_mode', 'focus')
    render(<InterviewOverlay />)
    const question = document.querySelector('.ov-focus-question-text') as HTMLDivElement
    Object.defineProperty(question, 'scrollHeight', { value: 300, configurable: true })
    Object.defineProperty(question, 'clientHeight', { value: 90, configurable: true })

    act(() => scrollListener?.({ target: 'question', direction: 'down' }))
    expect(question.scrollTop).toBe(40)
    act(() => {
      for (let i = 0; i < 10; i += 1) scrollListener?.({ target: 'question', direction: 'down' })
    })
    expect(question.scrollTop).toBe(210)
    act(() => scrollListener?.({ target: 'question', direction: 'up' }))
    expect(question.scrollTop).toBe(170)
  })

  it('stops auto-follow when a scroll command leaves the bottom and resumes at the threshold', () => {
    useUiPrefsStore.setState({
      interviewOverlayMode: 'prompt',
      interviewOverlayShowBg: false,
      interviewOverlayPromptAutoFollow: true,
    })
    localStorage.setItem('ia_overlay_mode', 'prompt')
    localStorage.setItem('ia_overlay_show_bg', '0')
    localStorage.setItem('ia_overlay_prompt_auto_follow', '1')
    useInterviewStore.setState({
      qaPairs: [{ ...qa, answer: '正在生成第一段。', status: 'streaming' }],
      streamingIds: ['qa-1'],
    })
    let scrollListener:
      | ((payload: { target: 'answer' | 'question'; direction: 'up' | 'down' }) => void)
      | null = null
    ;(window as unknown as { electronAPI: unknown }).electronAPI = {
      onOverlayScrollCommand: (listener: typeof scrollListener) => {
        scrollListener = listener
        return vi.fn()
      },
    }
    const { rerender } = render(<InterviewOverlay />)
    const scroller = document.querySelector('.ov-answer') as HTMLDivElement
    Object.defineProperty(scroller, 'scrollHeight', { value: 1000, configurable: true })
    Object.defineProperty(scroller, 'clientHeight', { value: 120, configurable: true })

    act(() => scrollListener?.({ target: 'answer', direction: 'down' }))
    expect(scroller.scrollTop).toBe(40)
    act(() => {
      useInterviewStore.setState({
        qaPairs: [{ ...qa, answer: '正在生成第一段。\n继续生成第二段。', status: 'streaming' }],
        streamingIds: ['qa-1'],
      })
    })
    rerender(<InterviewOverlay />)
    expect(scroller.scrollTop).toBe(40)

    Object.defineProperty(scroller, 'scrollHeight', { value: 1200, configurable: true })
    scroller.scrollTop = 1040
    act(() => scrollListener?.({ target: 'answer', direction: 'down' }))
    expect(scroller.scrollTop).toBe(1080)
    act(() => {
      useInterviewStore.setState({
        qaPairs: [{ ...qa, answer: '正在生成第一段。\n继续生成第二段。\n然后再生成一段。', status: 'streaming' }],
        streamingIds: ['qa-1'],
      })
    })
    rerender(<InterviewOverlay />)
    expect(scroller.scrollTop).toBe(1200)
  })
})
