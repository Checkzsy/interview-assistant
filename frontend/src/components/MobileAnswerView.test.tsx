import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import type { QAPair } from '@/stores/slices/types'
import { useInterviewStore } from '@/stores/configStore'
import MobileAnswerView from './MobileAnswerView'

vi.mock('@/hooks/useInterviewWS', () => ({ useInterviewWS: vi.fn() }))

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
