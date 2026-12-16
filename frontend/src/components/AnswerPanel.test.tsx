import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import AnswerPanel from './AnswerPanel'
import AnswerRefineActions from './AnswerRefineActions'
import { useInterviewStore } from '@/stores/configStore'
import { useUiPrefsStore } from '@/stores/uiPrefsStore'
import { api } from '@/lib/api'

vi.mock('./SoundTest', () => ({ default: () => <div>sound-test-ready</div> }))
vi.mock('./WrittenExamTest', () => ({ default: () => <div>written-exam-test-ready</div> }))
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, api: { ...actual.api, refineAnswer: vi.fn() } }
})

function resetStores(writtenExamMode = false) {
  useInterviewStore.setState({
    isRecording: false,
    isPaused: false,
    qaPairs: [],
    streamingIds: [],
    currentStreamingId: null,
    config: {
      api_key_set: true,
      written_exam_mode: writtenExamMode,
      models: [{ name: 'Lite Ark', enabled: true, supports_vision: true, supports_think: true }],
      active_model: 0,
      answer_autoscroll_bottom_px: 40,
    },
    toggleSettings: vi.fn(),
  } as any)
  useUiPrefsStore.setState({
    answerPanelLayout: 'cards',
    colorScheme: 'aurora',
  } as any)
}

describe('AnswerPanel empty recording state', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetStores(false)
  })

  it('hides the sound preflight panel while interview recording is active', async () => {
    render(<AnswerPanel />)

    expect(await screen.findByText('sound-test-ready')).toBeInTheDocument()

    act(() => {
      useInterviewStore.getState().setRecording(true)
    })

    await waitFor(() => {
      expect(screen.queryByText('sound-test-ready')).not.toBeInTheDocument()
    })

    act(() => {
      useInterviewStore.getState().setRecording(false)
    })

    expect(await screen.findByText('sound-test-ready')).toBeInTheDocument()
  })

  it('hides the written exam preflight panel while exam recording is active', async () => {
    resetStores(true)
    render(<AnswerPanel />)

    expect(await screen.findByText('written-exam-test-ready')).toBeInTheDocument()

    act(() => {
      useInterviewStore.getState().setRecording(true)
    })

    await waitFor(() => {
      expect(screen.queryByText('written-exam-test-ready')).not.toBeInTheDocument()
    })
  })

  it('labels realtime and multi-screenshot answer sources', async () => {
    resetStores(false)
    useInterviewStore.setState({
      qaPairs: [
        {
          id: 'qa-asr',
          question: 'Redis 怎么持久化？',
          answer: 'AOF 和 RDB 组合。',
          thinkContent: '',
          isThinking: false,
          timestamp: 1710000000,
          questionSource: 'asr',
          modelLabel: 'Lite Ark',
          status: 'done',
        },
        {
          id: 'qa-screen',
          question: '两张截图里的代码题怎么修？',
          answer: '```python\nprint("ok")\n```',
          thinkContent: '',
          isThinking: false,
          timestamp: 1710000001,
          questionSource: 'server_screen_multi',
          modelLabel: 'Lite Ark',
          status: 'done',
        },
      ],
      streamingIds: [],
    } as any)

    render(<AnswerPanel />)

    expect(screen.getByText('实时转写')).toBeInTheDocument()
    expect(screen.getByText('连续截图审题')).toBeInTheDocument()
  })

  it('starts auto-follow when the first answer arrives after an empty state', async () => {
    const originalScrollIntoView = Element.prototype.scrollIntoView
    const scrollIntoView = vi.fn()
    Object.defineProperty(Element.prototype, 'scrollIntoView', {
      configurable: true,
      value: scrollIntoView,
    })
    const scrollHeightSpy = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(1000)
    const clientHeightSpy = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(280)

    try {
      render(<AnswerPanel />)

      act(() => {
        useInterviewStore.setState({
          qaPairs: [{
            id: 'qa-first',
            question: '第一道题',
            answer: '正在生成',
            thinkContent: '',
            isThinking: false,
            timestamp: Date.now(),
            status: 'streaming',
          }],
          streamingIds: ['qa-first'],
        } as any)
      })

      await waitFor(() => expect(scrollIntoView).toHaveBeenCalled())
    } finally {
      if (originalScrollIntoView) {
        Object.defineProperty(Element.prototype, 'scrollIntoView', {
          configurable: true,
          value: originalScrollIntoView,
        })
      } else {
        delete (Element.prototype as any).scrollIntoView
      }
      scrollHeightSpy.mockRestore()
      clientHeightSpy.mockRestore()
    }
  })

  it('never lets the answer area scroll horizontally', async () => {
    resetStores(false)
    useInterviewStore.setState({
      qaPairs: [
        {
          id: 'qa-wide',
          question: `https://example.com/${'A'.repeat(300)}`,
          answer: `https://example.com/${'B'.repeat(300)}`,
          thinkContent: '',
          isThinking: false,
          timestamp: 1710000002,
          questionSource: 'server_screen',
          modelLabel: 'Lite Ark',
          status: 'done',
        },
      ],
    } as any)
    render(<AnswerPanel />)

    const scroll = await screen.findByTestId('answer-scroll')
    expect(scroll).toHaveClass('overflow-x-hidden')
    const questions = await screen.findAllByText(new RegExp('A{20}'))
    expect(questions[0]).toHaveClass('break-words')
  })
})

describe('AnswerPanel answer actions', () => {
  const doneQa = {
    id: 'qa-actions',
    question: '介绍一下自己',
    answer: '## 回答\n**第一点** 内容',
    thinkContent: '',
    isThinking: false,
    timestamp: 1710000003,
    questionSource: 'manual_text',
    modelLabel: 'Lite Ark',
    status: 'done',
  }

  beforeEach(() => {
    vi.clearAllMocks()
    resetStores(false)
  })

  it('requests a refine action for a finished answer', async () => {
    ;(api.refineAnswer as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: true })
    useInterviewStore.setState({ qaPairs: [doneQa] } as any)
    render(<AnswerPanel />)

    fireEvent.click(await screen.findByRole('button', { name: '更简洁' }))

    await waitFor(() => expect(api.refineAnswer).toHaveBeenCalledWith('qa-actions', 'shorter'))
  })

  it('shows an error when refining fails', async () => {
    ;(api.refineAnswer as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('服务不可用'))
    useInterviewStore.setState({ qaPairs: [doneQa] } as any)
    render(<AnswerPanel />)

    fireEvent.click(await screen.findByRole('button', { name: '更口语' }))

    expect(await screen.findByText('服务不可用')).toBeInTheDocument()
  })

  it('clears stale refine errors when the answer card changes', async () => {
    ;(api.refineAnswer as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('旧错误'))
    const { rerender } = render(<AnswerRefineActions qa={doneQa as any} />)

    fireEvent.click(screen.getByRole('button', { name: '更口语' }))
    expect(await screen.findByText('旧错误')).toBeInTheDocument()

    rerender(
      <AnswerRefineActions
        qa={{ ...doneQa, id: 'qa-next', question: '新问题', answer: '新回答', status: 'done' } as any}
      />,
    )
    expect(screen.queryByText('旧错误')).not.toBeInTheDocument()
  })

  it('toggles read-aloud speech for a finished answer', async () => {
    class FakeUtterance {
      text: string
      lang = ''
      rate = 1
      voice: unknown = null
      onend: (() => void) | null = null
      onerror: (() => void) | null = null
      constructor(text: string) {
        this.text = text
      }
    }
    const speak = vi.fn()
    const cancel = vi.fn()
    vi.stubGlobal('SpeechSynthesisUtterance', FakeUtterance)
    Object.defineProperty(window, 'speechSynthesis', {
      configurable: true,
      value: { speak, cancel, getVoices: () => [] },
    })
    try {
      useInterviewStore.setState({ qaPairs: [doneQa] } as any)
      render(<AnswerPanel />)

      fireEvent.click(await screen.findByRole('button', { name: '朗读答案' }))
      expect(speak).toHaveBeenCalledTimes(1)
      expect(await screen.findByRole('button', { name: '停止朗读' })).toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: '停止朗读' }))
      expect(cancel).toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
