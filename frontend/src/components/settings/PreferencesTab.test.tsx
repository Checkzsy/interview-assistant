import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import PreferencesTab from './PreferencesTab'
import { SettingsSearchContext } from './shared'
import { updateConfigAndRefresh } from '@/lib/configSync'
import { prepareExamOverlayPrompt } from '@/lib/examOverlay'
import { useInterviewStore } from '@/stores/configStore'
import { useUiPrefsStore } from '@/stores/uiPrefsStore'

vi.mock('@/lib/configSync', () => ({
  updateConfigAndRefresh: vi.fn().mockResolvedValue({ ok: true }),
}))

vi.mock('@/lib/examOverlay', () => ({
  prepareExamOverlayPrompt: vi.fn(),
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    api: {
      ...actual.api,
      getPromptPreview: vi.fn().mockResolvedValue({
        preview_kind: 'template_for_next_answers',
        mode: 'manual_text',
        requested_mode: 'manual_text',
        effective_mode: 'manual_text',
        global_written_exam_override: false,
        style_preset: 'default',
        effective_style_preset: 'default',
        style_applied: false,
        suppression_reasons: ['default_preset'],
        prompt: 'PREVIEW',
        resume_redacted: false,
        kb_redacted: false,
      }),
    },
  }
})

describe('PreferencesTab', () => {
  afterEach(() => {
    vi.useRealTimers()
    delete (window as unknown as { electronAPI?: unknown }).electronAPI
  })

  beforeEach(() => {
    localStorage.clear()
    vi.mocked(updateConfigAndRefresh).mockReset()
    vi.mocked(updateConfigAndRefresh).mockResolvedValue({ ok: true } as any)
    vi.mocked(prepareExamOverlayPrompt).mockClear()
    useInterviewStore.setState({
      config: {
        stt_provider: 'whisper',
        screen_capture_region: 'left_half',
        screen_capture_max_long_edge: 1600,
        multi_screen_capture_idle_sec: 10,
        written_exam_mode: false,
        written_exam_think: false,
        kb_top_k: 4,
      },
      options: {
        screen_capture_regions: ['full', 'left_half', 'right_half'],
      },
      platformInfo: null,
      sttLoaded: true,
      sttLoading: false,
      sttActiveProvider: 'whisper',
      sttFallbackLoaded: false,
    } as any)
    useUiPrefsStore.setState({
      interviewOverlayEnabled: false,
      interviewOverlayMode: 'glass',
      interviewOverlayShowBg: true,
      interviewOverlayPromptMaxWidth: 820,
      interviewOverlayPromptAutoFollow: false,
    })
  })

  it('exposes the screen capture long-edge limit', async () => {
    render(<PreferencesTab />)

    expect(screen.getByText('自动保存')).toBeInTheDocument()
    fireEvent.click(screen.getByText('工作模式'))
    expect(screen.getByText('截图最长边: 1600px')).toBeInTheDocument()
    const input = screen.getByDisplayValue('1600')

    fireEvent.change(input, { target: { value: '2400' } })

    await waitFor(() => {
      expect(updateConfigAndRefresh).toHaveBeenCalledWith({ screen_capture_max_long_edge: 2400 })
    })
  })

  it('documents overlay passthrough and scroll shortcuts in the overlay hint', () => {
    useUiPrefsStore.setState({ interviewOverlayEnabled: true })
    render(<PreferencesTab />)

    fireEvent.click(screen.getByText('工作模式'))

    const hint = screen.getByText(/悬浮窗不会抢占焦点/).closest('p')
    expect(hint).toHaveTextContent('滚动答案')
    expect(hint).toHaveTextContent('滚动题目（仅专注面板）')
    expect(hint).toHaveTextContent('切换鼠标穿透')
  })

  it('saves answer length choices immediately from common preferences', async () => {
    render(<PreferencesTab />)

    fireEvent.click(screen.getByRole('button', { name: /简短回答/ }))

    await waitFor(() => {
      expect(updateConfigAndRefresh).toHaveBeenCalledWith({ assist_high_churn_short_answer: true })
    })
  })

  it('allows zero to disable screen capture scaling', async () => {
    render(<PreferencesTab />)

    fireEvent.click(screen.getByText('工作模式'))
    fireEvent.change(screen.getByDisplayValue('1600'), { target: { value: '0' } })

    await waitFor(() => {
      expect(updateConfigAndRefresh).toHaveBeenCalledWith({ screen_capture_max_long_edge: 0 })
    })
  })

  it('merges multiple debounced preference edits into one save payload', async () => {
    vi.useFakeTimers()
    render(<PreferencesTab />)

    fireEvent.click(screen.getByText('工作模式'))
    fireEvent.change(screen.getByDisplayValue('1600'), { target: { value: '2400' } })
    fireEvent.click(screen.getByText('知识库与引用'))
    fireEvent.change(screen.getByDisplayValue('4'), { target: { value: '6' } })

    await act(async () => {
      await vi.advanceTimersByTimeAsync(600)
    })

    expect(updateConfigAndRefresh).toHaveBeenCalledWith({
      screen_capture_max_long_edge: 2400,
      kb_top_k: 6,
    })
    expect(updateConfigAndRefresh).toHaveBeenCalledTimes(1)
  })

  it('auto-saves knowledge retrieval deadlines from preferences', async () => {
    vi.useFakeTimers()
    render(<PreferencesTab />)

    fireEvent.click(screen.getByText('知识库与引用'))
    fireEvent.change(screen.getByDisplayValue('150'), { target: { value: '220' } })
    fireEvent.change(screen.getByDisplayValue('80'), { target: { value: '60' } })

    await act(async () => {
      await vi.advanceTimersByTimeAsync(600)
    })

    expect(updateConfigAndRefresh).toHaveBeenCalledWith({
      kb_deadline_ms: 220,
      kb_asr_deadline_ms: 60,
    })
  })

  it('serializes immediate auto-save writes so older requests cannot finish last', async () => {
    let resolveFirst: ((value: unknown) => void) | null = null
    const firstSave = new Promise((resolve) => {
      resolveFirst = resolve
    })
    vi.mocked(updateConfigAndRefresh)
      .mockImplementationOnce(() => firstSave as any)
      .mockResolvedValue({ ok: true } as any)

    render(<PreferencesTab />)

    fireEvent.click(screen.getByRole('button', { name: /简短回答/ }))
    await waitFor(() => {
      expect(updateConfigAndRefresh).toHaveBeenCalledTimes(1)
    })

    fireEvent.click(screen.getByRole('button', { name: /详细回答/ }))
    await act(async () => {
      await Promise.resolve()
    })
    expect(updateConfigAndRefresh).toHaveBeenCalledTimes(1)

    await act(async () => {
      if (!resolveFirst) throw new Error('first save resolver was not captured')
      resolveFirst({ ok: true })
      await firstSave
      await Promise.resolve()
    })

    await waitFor(() => {
      expect(updateConfigAndRefresh).toHaveBeenCalledTimes(2)
    })
    expect(updateConfigAndRefresh).toHaveBeenLastCalledWith({ assist_high_churn_short_answer: false })
  })

  it('flushes pending auto-save edits when unmounted before debounce fires', async () => {
    vi.useFakeTimers()
    const { unmount } = render(<PreferencesTab />)

    fireEvent.click(screen.getByText('工作模式'))
    fireEvent.change(screen.getByDisplayValue('1600'), { target: { value: '2400' } })
    unmount()

    await act(async () => {
      await Promise.resolve()
    })

    expect(updateConfigAndRefresh).toHaveBeenCalledWith({ screen_capture_max_long_edge: 2400 })
  })

  it('does not prepare exam overlay prompt when enabling exam mode save fails', async () => {
    vi.mocked(updateConfigAndRefresh).mockRejectedValueOnce(new Error('save failed'))
    render(<PreferencesTab />)

    fireEvent.click(screen.getByText('工作模式'))
    fireEvent.click(screen.getAllByText('笔试模式')[0])

    await waitFor(() => {
      expect(updateConfigAndRefresh).toHaveBeenCalledWith({ written_exam_mode: true })
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(prepareExamOverlayPrompt).not.toHaveBeenCalled()
  })

  it('lets prompt mode opt into auto-follow from local overlay preferences', () => {
    useUiPrefsStore.setState({
      interviewOverlayEnabled: true,
      interviewOverlayMode: 'prompt',
      interviewOverlayShowBg: false,
      interviewOverlayPromptAutoFollow: false,
    })
    render(<PreferencesTab />)

    fireEvent.click(screen.getByText('工作模式'))
    const toggle = screen.getByLabelText('靠近底部时自动跟随最新内容') as HTMLInputElement
    expect(toggle.checked).toBe(false)

    fireEvent.click(toggle)

    expect(useUiPrefsStore.getState().interviewOverlayPromptAutoFollow).toBe(true)
    expect(localStorage.getItem('ia_overlay_prompt_auto_follow')).toBe('1')
  })

  it('explains that window-level stealth needs the desktop client in browser mode', () => {
    render(<PreferencesTab />)

    fireEvent.click(screen.getByText('工作模式'))

    expect(screen.getByTestId('screen-protection-card')).toBeInTheDocument()
    expect(screen.getByText(/浏览器模式不支持窗口级隐身/)).toBeInTheDocument()
    // 浏览器模式没有开关，避免给出一个点了没反应的按钮
    expect(screen.queryByRole('switch', { name: '屏幕共享隐身' })).toBeNull()
  })

  it('reports the real capture capability and toggles protection through electronAPI', async () => {
    const setContentProtection = vi.fn(() => Promise.resolve(false))
    ;(window as unknown as { electronAPI: unknown }).electronAPI = {
      getWindowState: vi.fn(() => Promise.resolve({
        alwaysOnTop: false,
        contentProtection: true,
        visible: true,
        captureCapability: {
          platform: 'win32',
          supported: true,
          mode: 'exclude',
          label: '窗口排除（真隐身）',
          detail: 'Windows build 19045 支持 WDA_EXCLUDEFROMCAPTURE。',
        },
      })),
      getCaptureCapability: vi.fn(() => Promise.resolve(null)),
      setContentProtection,
    }

    render(<PreferencesTab />)
    fireEvent.click(screen.getByText('工作模式'))

    await waitFor(() => {
      expect(screen.getByText(/窗口排除（真隐身）/)).toBeInTheDocument()
    })

    const toggle = screen.getByRole('switch', { name: '屏幕共享隐身' })
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    expect(toggle.className).toContain('h-[18px]')
    expect(toggle.className).not.toContain('h-4.5')

    fireEvent.click(toggle)

    await waitFor(() => {
      expect(setContentProtection).toHaveBeenCalledWith(false)
    })
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    expect(screen.getByText(/已关闭：窗口会正常出现在录屏与屏幕共享画面中/)).toBeInTheDocument()
  })

  it('ignores a stale window-state load after the user toggles protection', async () => {
    let resolveWindowState!: (value: {
      alwaysOnTop: boolean
      contentProtection: boolean
      visible: boolean
      captureCapability: {
        platform: string
        supported: boolean
        mode: string
        label: string
        detail: string
      }
    }) => void
    let resolveSetContentProtection!: (value: boolean) => void
    const getWindowState = vi.fn(() => new Promise<Parameters<typeof resolveWindowState>[0]>((resolve) => {
      resolveWindowState = resolve
    }))
    const setContentProtection = vi.fn(() => new Promise<boolean>((resolve) => {
      resolveSetContentProtection = resolve
    }))
    ;(window as unknown as { electronAPI: unknown }).electronAPI = {
      getWindowState,
      getCaptureCapability: vi.fn(() => Promise.resolve(null)),
      setContentProtection,
    }

    render(<PreferencesTab />)
    await waitFor(() => {
      expect(getWindowState).toHaveBeenCalled()
    })
    fireEvent.click(screen.getByText('工作模式'))

    const toggle = screen.getByRole('switch', { name: '屏幕共享隐身' })
    fireEvent.click(toggle)
    await waitFor(() => {
      expect(setContentProtection).toHaveBeenCalledWith(false)
    })
    await act(async () => {
      resolveSetContentProtection(false)
    })
    expect(toggle.getAttribute('aria-checked')).toBe('false')

    await act(async () => {
      resolveWindowState({
        alwaysOnTop: false,
        contentProtection: true,
        visible: true,
        captureCapability: {
          platform: 'win32',
          supported: true,
          mode: 'exclude',
          label: '窗口排除（真隐身）',
          detail: 'Windows build 19045 支持 WDA_EXCLUDEFROMCAPTURE。',
        },
      })
    })

    expect(screen.getByRole('switch', { name: '屏幕共享隐身' }).getAttribute('aria-checked')).toBe('false')
  })

  it('warns when the system can only fall back to black-block masking', async () => {
    ;(window as unknown as { electronAPI: unknown }).electronAPI = {
      getWindowState: vi.fn(() => Promise.resolve({
        alwaysOnTop: false,
        contentProtection: true,
        visible: true,
        captureCapability: {
          platform: 'win32',
          supported: false,
          mode: 'monitor',
          label: '黑块遮挡（旧系统回退）',
          detail: 'Windows build 19040 低于 19041，只能退化为黑块遮挡。',
        },
      })),
      getCaptureCapability: vi.fn(() => Promise.resolve(null)),
      setContentProtection: vi.fn(() => Promise.resolve(true)),
    }

    render(<PreferencesTab />)
    fireEvent.click(screen.getByText('工作模式'))

    await waitFor(() => {
      expect(screen.getByText(/黑块遮挡（旧系统回退）/)).toBeInTheDocument()
    })
    expect(screen.getByText(/可能反而引起注意/)).toBeInTheDocument()
  })

  it('documents screen perception defaults and data flow accurately', () => {
    render(<PreferencesTab />)

    const description = screen.getByText(/定时截取配置的屏幕区域/).closest('p') as HTMLElement
    expect(description).toHaveTextContent('默认关闭')
    expect(description).toHaveTextContent('Windows 使用本地 OCR')
    expect(description).toHaveTextContent('OCR 结果为空或本地 OCR 不可用')
    expect(description).toHaveTextContent('已启用视觉模型')
    expect(description).toHaveTextContent('把截图发送给该视觉模型服务商')
    expect(description).toHaveTextContent('识别出的文本会发送给当前答题模型')
    expect(description).toHaveTextContent('非 Windows 平台没有本地 OCR')
    expect(description).toHaveTextContent('仅当存在已启用的视觉模型时才会发送截图')
  })

  it('offers the off-by-default triple-click rectangle gesture on desktop', () => {
    ;(window as unknown as { electronAPI: unknown }).electronAPI = {}
    useUiPrefsStore.setState({ gestureRectEnabled: false })

    render(<PreferencesTab />)
    const toggle = screen.getByRole('switch', { name: '两次三击框选提问' })
    expect(toggle).toHaveAttribute('aria-checked', 'false')

    fireEvent.click(toggle)

    expect(useUiPrefsStore.getState().gestureRectEnabled).toBe(true)
  })

  it('renders enabled switch tracks with a height Tailwind actually generates', () => {
    ;(window as unknown as { electronAPI: unknown }).electronAPI = {
      setClipboardWatch: vi.fn(() => Promise.resolve({ ok: true })),
      setGestureRectEnabled: vi.fn(() => Promise.resolve({ ok: true })),
    }
    useUiPrefsStore.setState({ clipboardAskEnabled: true, gestureRectEnabled: true })

    render(<PreferencesTab />)
    for (const name of ['监听剪切板', '两次三击框选提问']) {
      const toggle = screen.getByRole('switch', { name })
      expect(toggle).toHaveAttribute('aria-checked', 'true')
      expect(toggle.className).toContain('h-[18px]')
      expect(toggle.className).not.toContain('h-4.5')
      expect(toggle.className).toContain('bg-accent-green')
    }
  })

  it('finds the answer style section through settings search for 提示词 and 风格', () => {
    const { unmount } = render(
      <SettingsSearchContext.Provider value="提示词">
        <PreferencesTab />
      </SettingsSearchContext.Provider>,
    )
    expect(screen.getByText('回答风格与提示词模板')).toBeInTheDocument()
    unmount()

    render(
      <SettingsSearchContext.Provider value="风格">
        <PreferencesTab />
      </SettingsSearchContext.Provider>,
    )
    expect(screen.getByText('回答风格与提示词模板')).toBeInTheDocument()
    expect(screen.getByText('提示词模板预览')).toBeInTheDocument()
  })

  it('saves the structured STAR answer style preset immediately', async () => {
    render(<PreferencesTab />)

    fireEvent.click(screen.getByRole('button', { name: '结构化 STAR' }))

    await waitFor(() => {
      expect(updateConfigAndRefresh).toHaveBeenCalledWith({ answer_style_preset: 'structured_star' })
    })
  })

  it('resets the answer style to default and only toasts on a successful save', async () => {
    useInterviewStore.setState({
      config: {
        ...useInterviewStore.getState().config,
        answer_style_preset: 'structured_star',
      } as any,
      toastMessage: null,
    })
    render(<PreferencesTab />)
    const resetButton = screen.getByRole('button', { name: '恢复默认回答风格' })
    expect(resetButton).toBeEnabled()

    vi.mocked(updateConfigAndRefresh).mockRejectedValueOnce(new Error('save failed'))
    fireEvent.click(resetButton)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(updateConfigAndRefresh).toHaveBeenCalledWith({ answer_style_preset: 'default' })
    expect(useInterviewStore.getState().toastMessage).toBeNull()

    fireEvent.click(resetButton)
    await waitFor(() => {
      expect(useInterviewStore.getState().toastMessage).toBe('已恢复默认回答风格')
    })
    expect(updateConfigAndRefresh).toHaveBeenCalledTimes(2)
  })

  it('disables the answer style reset button while the default preset is active', () => {
    render(<PreferencesTab />)
    expect(screen.getByRole('button', { name: '恢复默认回答风格' })).toBeDisabled()
  })
})
