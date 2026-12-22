import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import AnswerStyleSection from './AnswerStyleSection'
import type { PromptMode, PromptPreviewResponse } from '@/lib/api'
import { updateConfigAndRefresh } from '@/lib/configSync'
import { useInterviewStore } from '@/stores/configStore'

const getPromptPreviewMock = vi.hoisted(() => vi.fn())

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    api: {
      ...actual.api,
      getPromptPreview: getPromptPreviewMock,
    },
  }
})

vi.mock('@/lib/configSync', () => ({
  updateConfigAndRefresh: vi.fn().mockResolvedValue({ ok: true }),
}))

const FOUR_MODES: PromptMode[] = ['asr_realtime', 'manual_text', 'server_screen_code', 'written_exam']

const STATIC_EXPLANATION =
  '此预览依据当前设置生成，仅展示后续新回答的提示词模板；已排队或正在生成的回答沿用派发时配置快照。实际逐题是否展示简历/知识库、以及实时高 churn、自动屏幕感知或图片提问等路径是否抑制风格，由答题时上下文决定。'

function makePreview(overrides: Partial<PromptPreviewResponse> = {}): PromptPreviewResponse {
  return {
    preview_kind: 'template_for_next_answers',
    mode: 'manual_text',
    requested_mode: 'manual_text',
    effective_mode: 'manual_text',
    global_written_exam_override: false,
    style_preset: 'structured_star',
    effective_style_preset: 'structured_star',
    style_applied: true,
    suppression_reasons: [],
    prompt: 'TEMPLATE PROMPT BODY',
    resume_redacted: false,
    kb_redacted: false,
    ...overrides,
  }
}

describe('AnswerStyleSection', () => {
  beforeEach(() => {
    getPromptPreviewMock.mockReset()
    getPromptPreviewMock.mockImplementation(async (mode: PromptMode) =>
      makePreview({
        mode,
        requested_mode: mode,
        effective_mode: mode,
        prompt: `PROMPT FOR ${mode}`,
      }),
    )
    vi.mocked(updateConfigAndRefresh).mockReset()
    vi.mocked(updateConfigAndRefresh).mockResolvedValue({ ok: true } as any)
    useInterviewStore.setState({
      config: { answer_style_preset: 'structured_star', written_exam_mode: false } as any,
      toastMessage: null,
    })
  })

  it('loads the manual_text preview on mount and shows the template snapshot explanation', async () => {
    getPromptPreviewMock.mockResolvedValue(makePreview({ prompt: 'TEMPLATE PROMPT BODY' }))

    render(<AnswerStyleSection />)

    expect(screen.getByText('回答风格与提示词模板')).toBeInTheDocument()
    expect(screen.getByText('提示词模板预览')).toBeInTheDocument()
    expect(screen.getByText(STATIC_EXPLANATION)).toBeInTheDocument()

    await waitFor(() => {
      expect(getPromptPreviewMock).toHaveBeenCalledWith('manual_text')
    })
    const promptEl = await screen.findByText('TEMPLATE PROMPT BODY')
    expect(promptEl.tagName).toBe('PRE')
  })

  it('requests all four preview modes from the mode selector', async () => {
    render(<AnswerStyleSection />)
    await waitFor(() => expect(getPromptPreviewMock).toHaveBeenCalledWith('manual_text'))

    const select = screen.getByLabelText('预览模式') as HTMLSelectElement
    expect(Array.from(select.options).map((o) => o.value)).toEqual(FOUR_MODES)

    const switchOrder: PromptMode[] = ['asr_realtime', 'server_screen_code', 'written_exam', 'manual_text']
    for (const mode of switchOrder) {
      fireEvent.change(select, { target: { value: mode } })
      await waitFor(() => expect(getPromptPreviewMock).toHaveBeenLastCalledWith(mode))
    }
    expect(await screen.findByText('PROMPT FOR manual_text')).toBeInTheDocument()
    expect(getPromptPreviewMock).toHaveBeenCalledTimes(1 + switchOrder.length)
  })

  it('shows a loading state while the preview request is pending', async () => {
    let resolvePreview!: (value: PromptPreviewResponse) => void
    getPromptPreviewMock.mockImplementation(
      () =>
        new Promise<PromptPreviewResponse>((resolve) => {
          resolvePreview = resolve
        }),
    )

    render(<AnswerStyleSection />)

    expect(await screen.findByText('正在加载预览…')).toBeInTheDocument()
    await act(async () => {
      resolvePreview(makePreview({ prompt: 'LOADED PROMPT' }))
    })
    expect(await screen.findByText('LOADED PROMPT')).toBeInTheDocument()
    expect(screen.queryByText('正在加载预览…')).toBeNull()
  })

  it('shows an error with retry and recovers when retried', async () => {
    getPromptPreviewMock.mockRejectedValueOnce(new Error('backend down'))

    render(<AnswerStyleSection />)

    expect(await screen.findByText(/预览加载失败/)).toBeInTheDocument()
    expect(screen.getByText(/backend down/)).toBeInTheDocument()

    getPromptPreviewMock.mockResolvedValueOnce(makePreview({ prompt: 'RECOVERED PROMPT' }))
    fireEvent.click(screen.getByRole('button', { name: '重试' }))

    expect(await screen.findByText('RECOVERED PROMPT')).toBeInTheDocument()
    expect(getPromptPreviewMock).toHaveBeenCalledTimes(2)
  })

  it('shows an error instead of crashing on a malformed preview response', async () => {
    getPromptPreviewMock.mockResolvedValueOnce({})

    render(<AnswerStyleSection />)

    expect(await screen.findByText(/预览加载失败/)).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('提示词预览响应格式无效')
  })

  it('shows redaction hints for resume and knowledge base placeholders', async () => {
    getPromptPreviewMock.mockResolvedValue(
      makePreview({ resume_redacted: true, kb_redacted: true, prompt: 'REDACTED PROMPT' }),
    )

    render(<AnswerStyleSection />)

    expect(await screen.findByText('REDACTED PROMPT')).toBeInTheDocument()
    expect(screen.getByText('简历内容已脱敏占位')).toBeInTheDocument()
    expect(screen.getByText('知识库内容未在预览中展示（该模式可能按题目检索注入）')).toBeInTheDocument()
  })

  it('renders every suppression reason, including unsupported_mode', async () => {
    getPromptPreviewMock.mockResolvedValue(
      makePreview({
        style_applied: false,
        suppression_reasons: [
          'written_exam_override',
          'written_exam',
          'server_screen_code',
          'unsupported_mode',
          'source_auto_screen',
          'source_manual_image',
          'high_churn',
          'default_preset',
        ],
      }),
    )

    render(<AnswerStyleSection />)

    const status = await screen.findByText(/本模式未应用所选风格/)
    for (const label of [
      '全局笔试模式覆盖',
      '笔试模式',
      '服务端截屏识题',
      '该模式不支持风格注入',
      '自动屏幕感知来源',
      '图片手动提问来源',
      '高频短问题抑制',
      '当前为默认风格',
    ]) {
      expect(status.textContent).toContain(label)
    }
  })

  it('explains the global written exam override with requested and effective modes', async () => {
    getPromptPreviewMock
      .mockResolvedValueOnce(
        makePreview({
          requested_mode: 'manual_text',
          effective_mode: 'written_exam',
          global_written_exam_override: true,
          style_applied: false,
          suppression_reasons: ['written_exam_override'],
          prompt: 'WRITTEN EXAM PROMPT',
        }),
      )
      .mockResolvedValueOnce(
        makePreview({
          mode: 'asr_realtime',
          requested_mode: 'asr_realtime',
          effective_mode: 'written_exam',
          global_written_exam_override: true,
          style_applied: false,
          suppression_reasons: ['written_exam_override'],
          prompt: 'WRITTEN EXAM PROMPT 2',
        }),
      )

    render(<AnswerStyleSection />)

    expect(await screen.findByText('WRITTEN EXAM PROMPT')).toBeInTheDocument()
    const override = screen.getByText(/全局笔试模式已覆盖所选模式/)
    expect(override.textContent).toContain('请求模式：手动文本提问')
    expect(override.textContent).toContain('实际模式：笔试模式')

    fireEvent.change(screen.getByLabelText('预览模式'), { target: { value: 'asr_realtime' } })
    expect(await screen.findByText('WRITTEN EXAM PROMPT 2')).toBeInTheDocument()
    const overrideAsr = screen.getByText(/全局笔试模式已覆盖所选模式/)
    expect(overrideAsr.textContent).toContain('请求模式：实时语音提问')
    expect(overrideAsr.textContent).toContain('实际模式：笔试模式')
  })

  it('ignores stale preview responses that resolve after a newer mode switch', async () => {
    let resolveStale!: (value: PromptPreviewResponse) => void
    getPromptPreviewMock
      .mockImplementationOnce(
        () =>
          new Promise<PromptPreviewResponse>((resolve) => {
            resolveStale = resolve
          }),
      )
      .mockResolvedValueOnce(
        makePreview({
          mode: 'written_exam',
          requested_mode: 'written_exam',
          effective_mode: 'written_exam',
          prompt: 'NEWEST PROMPT',
        }),
      )

    render(<AnswerStyleSection />)
    await waitFor(() => expect(getPromptPreviewMock).toHaveBeenCalledWith('manual_text'))

    fireEvent.change(screen.getByLabelText('预览模式'), { target: { value: 'written_exam' } })
    expect(await screen.findByText('NEWEST PROMPT')).toBeInTheDocument()

    await act(async () => {
      resolveStale(makePreview({ prompt: 'STALE PROMPT' }))
      await Promise.resolve()
    })

    expect(screen.queryByText('STALE PROMPT')).toBeNull()
    expect(screen.getByText('NEWEST PROMPT')).toBeInTheDocument()
  })

  it('refreshes the preview panel after a preset is saved successfully', async () => {
    render(<AnswerStyleSection />)
    await waitFor(() => expect(getPromptPreviewMock).toHaveBeenCalledTimes(1))
    expect(await screen.findByText('PROMPT FOR manual_text')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '简洁口语' }))

    await waitFor(() => {
      expect(updateConfigAndRefresh).toHaveBeenCalledWith({ answer_style_preset: 'concise_conversational' })
      expect(getPromptPreviewMock).toHaveBeenCalledTimes(2)
    })
  })

  it('keeps the selected preview mode when a pending save resolves after a mode switch', async () => {
    let resolveSave!: (value: { ok: boolean }) => void
    vi.mocked(updateConfigAndRefresh).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSave = resolve
        }) as any,
    )

    render(<AnswerStyleSection />)
    await waitFor(() => expect(getPromptPreviewMock).toHaveBeenCalledTimes(1))
    expect(await screen.findByText('PROMPT FOR manual_text')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '简洁口语' }))
    await waitFor(() => expect(updateConfigAndRefresh).toHaveBeenCalledTimes(1))

    fireEvent.change(screen.getByLabelText('预览模式'), { target: { value: 'written_exam' } })
    expect(await screen.findByText('PROMPT FOR written_exam')).toBeInTheDocument()

    await act(async () => {
      resolveSave({ ok: true })
      await Promise.resolve()
    })

    await waitFor(() => expect(getPromptPreviewMock).toHaveBeenLastCalledWith('written_exam'))
    expect(await screen.findByText('PROMPT FOR written_exam')).toBeInTheDocument()
    expect(screen.queryByText('PROMPT FOR manual_text')).toBeNull()
  })

  it('does not refresh or toast when the reset save fails', async () => {
    render(<AnswerStyleSection />)
    await waitFor(() => expect(getPromptPreviewMock).toHaveBeenCalledTimes(1))

    vi.mocked(updateConfigAndRefresh).mockRejectedValueOnce(new Error('save failed'))
    fireEvent.click(screen.getByRole('button', { name: '恢复默认回答风格' }))

    await waitFor(() => {
      expect(updateConfigAndRefresh).toHaveBeenCalledWith({ answer_style_preset: 'default' })
    })
    expect(getPromptPreviewMock).toHaveBeenCalledTimes(1)
    expect(useInterviewStore.getState().toastMessage).toBeNull()
  })

  it('supersedes a successful reset when another preset is selected immediately', async () => {
    const pendingSaves: Array<(value: { ok: boolean }) => void> = []
    vi.mocked(updateConfigAndRefresh).mockImplementation(
      () =>
        new Promise((resolve) => {
          pendingSaves.push(resolve)
        }) as any,
    )

    render(<AnswerStyleSection />)
    await waitFor(() => expect(getPromptPreviewMock).toHaveBeenCalledTimes(1))
    expect(await screen.findByText('PROMPT FOR manual_text')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '恢复默认回答风格' }))
    fireEvent.click(screen.getByRole('button', { name: '简洁口语' }))
    await waitFor(() => expect(updateConfigAndRefresh).toHaveBeenCalledTimes(1))
    expect(updateConfigAndRefresh).toHaveBeenNthCalledWith(1, { answer_style_preset: 'default' })

    await act(async () => {
      pendingSaves[0]({ ok: true })
      await Promise.resolve()
    })
    await waitFor(() => expect(updateConfigAndRefresh).toHaveBeenCalledTimes(2))
    expect(updateConfigAndRefresh).toHaveBeenNthCalledWith(2, {
      answer_style_preset: 'concise_conversational',
    })

    expect(useInterviewStore.getState().toastMessage).toBeNull()
    expect(getPromptPreviewMock).toHaveBeenCalledTimes(1)

    await act(async () => {
      pendingSaves[1]({ ok: true })
      await Promise.resolve()
    })
    await waitFor(() => expect(getPromptPreviewMock).toHaveBeenCalledTimes(2))
    expect(getPromptPreviewMock).toHaveBeenLastCalledWith('manual_text')
    expect(useInterviewStore.getState().toastMessage).toBeNull()
  })

  it('exposes the preset choices as a named group', async () => {
    render(<AnswerStyleSection />)

    const group = screen.getByRole('group', { name: '回答风格预设' })
    const buttons = within(group).getAllByRole('button')
    expect(buttons).toHaveLength(4)
    expect(buttons.map((button) => button.getAttribute('aria-pressed'))).toEqual([
      'false',
      'false',
      'true',
      'false',
    ])
  })

  it('announces preview loading, errors, and the labeled preview result', async () => {
    let rejectPreview!: (reason?: unknown) => void
    getPromptPreviewMock.mockImplementationOnce(
      () =>
        new Promise<PromptPreviewResponse>((_resolve, reject) => {
          rejectPreview = reject
        }),
    )

    render(<AnswerStyleSection />)

    const loadingStatus = await screen.findByRole('status')
    expect(loadingStatus).toHaveTextContent('正在加载预览…')

    await act(async () => {
      rejectPreview(new Error('preview down'))
    })

    expect(await screen.findByRole('alert')).toHaveTextContent('预览加载失败：preview down')

    getPromptPreviewMock.mockResolvedValueOnce(makePreview({ prompt: 'ANNOUNCED PROMPT' }))
    fireEvent.click(screen.getByRole('button', { name: '重试' }))

    const promptEl = await screen.findByLabelText('提示词模板预览内容')
    expect(promptEl.tagName).toBe('PRE')
    expect(promptEl).toHaveTextContent('ANNOUNCED PROMPT')
    expect(screen.getByRole('status')).toHaveTextContent('ANNOUNCED PROMPT')
  })
})
