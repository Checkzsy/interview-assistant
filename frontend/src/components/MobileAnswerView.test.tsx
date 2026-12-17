import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import type { QAPair } from '@/stores/slices/types'
import { useInterviewStore } from '@/stores/configStore'
import { __UI_PREFS_TEST_KEYS, useUiPrefsStore } from '@/stores/uiPrefsStore'
import MobileAnswerView from './MobileAnswerView'

vi.mock('@/hooks/useInterviewWS', () => ({ useInterviewWS: vi.fn() }))
const apiMock = vi.hoisted(() => ({ askFromServerScreen: vi.fn() }))
vi.mock('@/lib/api', () => ({ api: apiMock }))

function pair(overrides: Partial<QAPair>): QAPair {
  return {
    id: 'qa-1',
    question: '请介绍一下自己',
    answer: '',
    thinkContent: '',
    isThinking: false,
    timestamp: 1,
    ...overrides,
  }
}

/**
 * 视图自身是滚动容器（#root 为 overflow:hidden），因此测试必须在容器元素上
 * 模拟 scrollHeight/clientHeight/scrollTop，而不是 document/window 指标。
 */
function scrollBox() {
  const el = screen.getByTestId('mobile-answer-view')
  const state = { scrollHeight: 2000, clientHeight: 800, scrollTop: 0 }
  Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => state.scrollHeight })
  Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => state.clientHeight })
  Object.defineProperty(el, 'scrollTop', {
    configurable: true,
    get: () => state.scrollTop,
    set: (value: number) => {
      state.scrollTop = value
    },
  })
  return {
    el,
    state,
    scrollTo(top: number) {
      state.scrollTop = top
      fireEvent.scroll(el)
    },
  }
}

describe('MobileAnswerView', () => {
  beforeEach(() => {
    useInterviewStore.setState({ qaPairs: [], wsConnected: true })
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      cb(0)
      return 0
    })
    vi.stubGlobal('cancelAnimationFrame', () => {})
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('renders the latest question and its answer', () => {
    useInterviewStore.setState({
      qaPairs: [
        pair({ id: 'qa-1', question: '旧问题', answer: '旧答案' }),
        pair({ id: 'qa-2', question: '新问题', answer: '**新答案**', status: 'done' }),
      ],
    })
    render(<MobileAnswerView />)
    expect(screen.getByTestId('mobile-answer-question').textContent).toContain('新问题')
    expect(screen.getByTestId('mobile-answer-body').textContent).toContain('新答案')
    expect(screen.queryByText('旧答案')).toBeNull()
  })

  it('shows a generating hint while the latest answer streams', () => {
    useInterviewStore.setState({
      qaPairs: [
        pair({ id: 'qa-1', question: '旧问题', answer: '旧答案' }),
        pair({ id: 'qa-2', question: '新问题', answer: '', status: 'streaming', isThinking: false }),
      ],
    })
    render(<MobileAnswerView />)
    expect(screen.getByTestId('mobile-answer-question').textContent).toContain('新问题')
    expect(screen.getByTestId('mobile-answer-pending').textContent).toContain('生成中')
  })

  it('shows the final error above a partial answer and offers a retry path', () => {
    useInterviewStore.setState({
      qaPairs: [
        pair({
          id: 'qa-1',
          question: '解释一下快速排序',
          answer: '快速排序的核心是分区。',
          status: 'error',
          errorMessage: '生成超时（11 秒）',
        }),
      ],
    })

    render(<MobileAnswerView />)

    expect(screen.getByTestId('mobile-answer-error')).toHaveTextContent('回答中断')
    expect(screen.getByTestId('mobile-answer-error')).toHaveTextContent('生成超时（11 秒）')
    expect(screen.getByTestId('mobile-answer-body').textContent).toContain('快速排序的核心是分区。')
    expect(screen.getByRole('link', { name: /重新提问/ })).toHaveAttribute('href', '/')
  })

  it('shows a cancelled final state and hides the partial answer', () => {
    useInterviewStore.setState({
      qaPairs: [
        pair({
          id: 'qa-1',
          question: '解释一下快速排序',
          answer: '这是取消前的半截正文',
          status: 'cancelled',
        }),
      ],
    })

    render(<MobileAnswerView />)

    expect(screen.getByTestId('mobile-answer-cancelled')).toHaveTextContent('已取消')
    expect(screen.queryByTestId('mobile-answer-body')).not.toBeInTheDocument()
    expect(screen.queryByText('这是取消前的半截正文')).not.toBeInTheDocument()
    expect(screen.queryByTestId('mobile-answer-pending')).not.toBeInTheDocument()
  })

  it('shows cancelled instead of a generating hint before any content arrives', () => {
    useInterviewStore.setState({
      qaPairs: [pair({ id: 'qa-1', question: '解释一下快速排序', answer: '', status: 'cancelled' })],
    })

    render(<MobileAnswerView />)

    expect(screen.getByTestId('mobile-answer-cancelled')).toHaveTextContent('已取消')
    expect(screen.queryByTestId('mobile-answer-pending')).not.toBeInTheDocument()
  })

  it('shows an empty state before the first question', () => {
    render(<MobileAnswerView />)
    expect(screen.getByTestId('mobile-answer-empty').textContent).toContain('等待')
  })

  it('reports the websocket connection state', () => {
    useInterviewStore.setState({ wsConnected: false })
    render(<MobileAnswerView />)
    expect(screen.getByTestId('mobile-answer-connection').textContent).toContain('未连接')
  })

  it('follows streaming answers while the user stays at the bottom', () => {
    useInterviewStore.setState({ qaPairs: [pair({ id: 'qa-1', answer: '第一段', status: 'streaming' })] })
    render(<MobileAnswerView />)
    const box = scrollBox()
    box.scrollTo(1200)
    act(() => {
      useInterviewStore.setState({ qaPairs: [pair({ id: 'qa-1', answer: '第一段，第二段', status: 'streaming' })] })
    })
    expect(box.state.scrollTop).toBe(2000)
  })

  it('stops auto-scrolling after the user scrolls up', () => {
    useInterviewStore.setState({ qaPairs: [pair({ id: 'qa-1', answer: '第一段', status: 'streaming' })] })
    render(<MobileAnswerView />)
    const box = scrollBox()
    box.scrollTo(300)
    act(() => {
      useInterviewStore.setState({ qaPairs: [pair({ id: 'qa-1', answer: '第一段，第二段', status: 'streaming' })] })
    })
    expect(box.state.scrollTop).toBe(300)
  })

  it('resumes auto-scrolling after the user scrolls back to the bottom', () => {
    useInterviewStore.setState({ qaPairs: [pair({ id: 'qa-1', answer: '第一段', status: 'streaming' })] })
    render(<MobileAnswerView />)
    const box = scrollBox()
    box.scrollTo(300)
    box.scrollTo(1200)
    act(() => {
      useInterviewStore.setState({ qaPairs: [pair({ id: 'qa-1', answer: '第一段，第二段', status: 'streaming' })] })
    })
    expect(box.state.scrollTop).toBe(2000)
  })

  it('resumes auto-scrolling for a new question', () => {
    useInterviewStore.setState({ qaPairs: [pair({ id: 'qa-1', answer: '第一段', status: 'streaming' })] })
    render(<MobileAnswerView />)
    const box = scrollBox()
    box.scrollTo(300)
    act(() => {
      useInterviewStore.setState({ qaPairs: [pair({ id: 'qa-2', answer: '', status: 'streaming' })] })
    })
    expect(box.state.scrollTop).toBe(2000)
  })
})

describe('MobileAnswerView reading size, immersion and layout', () => {
  beforeEach(() => {
    localStorage.clear()
    useInterviewStore.setState({
      qaPairs: [
        pair({ id: 'qa-1', question: '旧问题', answer: '旧答案' }),
        pair({ id: 'qa-2', question: '新问题', answer: '**新答案**', status: 'done' }),
      ],
      wsConnected: true,
    })
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      cb(0)
      return 0
    })
    vi.stubGlobal('cancelAnimationFrame', () => {})
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('renders the answer body at the 16px baseline with 1.7 line height and a 17px question', () => {
    render(<MobileAnswerView />)

    const body = screen.getByTestId('mobile-answer-body')
    expect(body.style.fontSize).toBe('16px')
    expect(body.style.lineHeight).toBe('1.7')
    expect(screen.getByTestId('mobile-answer-question').style.fontSize).toBe('17px')
  })

  it('steps through 15/16/18px with A-/A+ and restores the stored size', () => {
    render(<MobileAnswerView />)

    fireEvent.click(screen.getByRole('button', { name: '放大字号' }))
    expect(screen.getByTestId('mobile-answer-body').style.fontSize).toBe('18px')
    expect(useUiPrefsStore.getState().mobileAnswerFontSize).toBe(18)
    expect(localStorage.getItem(__UI_PREFS_TEST_KEYS.mobileAnswerFontSize)).toBe('18')

    fireEvent.click(screen.getByRole('button', { name: '缩小字号' }))
    fireEvent.click(screen.getByRole('button', { name: '缩小字号' }))
    expect(screen.getByTestId('mobile-answer-body').style.fontSize).toBe('15px')
    expect(screen.getByRole('button', { name: '缩小字号' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '放大字号' })).not.toBeDisabled()
  })

  it('uses a real border token for the header divider', () => {
    render(<MobileAnswerView />)

    const header = screen.getByTestId('mobile-answer-header')
    expect(header.className).toContain('border-bg-tertiary')
    expect(header.className).not.toContain('border-border-subtle')
  })

  it('hides the header in immersive mode, keeps an exit button, and does not persist the state', () => {
    render(<MobileAnswerView />)

    fireEvent.click(screen.getByRole('button', { name: '进入沉浸模式' }))
    expect(screen.queryByTestId('mobile-answer-header')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '退出沉浸模式' })).toBeInTheDocument()
    expect(screen.getByTestId('mobile-answer-question')).toBeInTheDocument()
    expect(screen.getByTestId('mobile-answer-body')).toBeInTheDocument()
    expect(Object.keys(localStorage).some((key) => key.includes('immersive'))).toBe(false)

    fireEvent.click(screen.getByRole('button', { name: '退出沉浸模式' }))
    expect(screen.getByTestId('mobile-answer-header')).toBeInTheDocument()
  })

  it('shows 回到最新 only when scrolled more than 80px from the bottom and jumps back', () => {
    render(<MobileAnswerView />)
    const { state, scrollTo } = scrollBox()
    expect(screen.queryByRole('button', { name: '回到最新' })).not.toBeInTheDocument()

    act(() => scrollTo(1100))
    expect(screen.getByRole('button', { name: '回到最新' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '回到最新' }))
    expect(state.scrollTop).toBe(2000)
    expect(screen.queryByRole('button', { name: '回到最新' })).not.toBeInTheDocument()
  })

  it('uses a two-column question/answer layout from the md breakpoint up', () => {
    render(<MobileAnswerView />)

    const main = screen.getByRole('main')
    expect(main.className).toContain('space-y-4')
    expect(main.className).toContain('md:grid')
    expect(main.className).toContain('md:grid-cols-2')
    expect(main.className).toContain('md:items-start')
    expect(main.className).toContain('md:gap-6')
    expect(main.className).toContain('md:space-y-0')

    const questionColumn = screen.getByTestId('mobile-answer-question-column')
    const answerColumn = screen.getByTestId('mobile-answer-answer-column')
    expect(questionColumn.parentElement).toBe(main)
    expect(answerColumn.parentElement).toBe(main)

    // 左列：当前问题；右列：答案与字号控件；移动端仍是问题在上、答案在下
    expect(questionColumn).toContainElement(screen.getByTestId('mobile-answer-question'))
    expect(answerColumn).toContainElement(screen.getByTestId('mobile-answer-body'))
    expect(answerColumn).toContainElement(screen.getByRole('group', { name: '答题字号' }))
    expect(
      questionColumn.compareDocumentPosition(answerColumn) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
  })

  it('keeps the history list hidden below the md breakpoint', () => {
    render(<MobileAnswerView />)

    const history = screen.getByTestId('mobile-answer-history')
    expect(history.className).toContain('hidden')
    expect(history.className).toContain('md:block')
  })

  it('captures the computer screen from the mobile view', async () => {
    let resolveCapture!: () => void
    const pending = new Promise<void>((resolve) => {
      resolveCapture = resolve
    })
    apiMock.askFromServerScreen.mockReturnValueOnce(pending)
    render(<MobileAnswerView />)

    const button = screen.getByRole('button', { name: '电脑截屏' })
    fireEvent.click(button)
    expect(apiMock.askFromServerScreen).toHaveBeenCalledTimes(1)
    expect(button).toBeDisabled()
    expect(button).toHaveTextContent('正在截取电脑屏幕')

    await act(async () => {
      resolveCapture()
    })
    expect(button).toBeEnabled()
  })

  it('shows an error when capturing the computer screen fails', async () => {
    apiMock.askFromServerScreen.mockRejectedValueOnce(new Error('请至少配置一个支持识图的模型'))
    render(<MobileAnswerView />)

    fireEvent.click(screen.getByRole('button', { name: '电脑截屏' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('请至少配置一个支持识图的模型')
  })
})
