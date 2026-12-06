import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'
import { act, render, screen } from '@testing-library/react'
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

function mockViewport(scrollHeight: number, innerHeight: number, scrollY: number) {
  Object.defineProperty(document.documentElement, 'scrollHeight', { configurable: true, value: scrollHeight })
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: innerHeight })
  Object.defineProperty(window, 'scrollY', { configurable: true, value: scrollY })
}

describe('MobileAnswerView', () => {
  const originalScrollIntoView = Element.prototype.scrollIntoView
  let scrollIntoView: Mock

  beforeEach(() => {
    useInterviewStore.setState({ qaPairs: [], wsConnected: true })
    scrollIntoView = vi.fn()
    Element.prototype.scrollIntoView = scrollIntoView as unknown as typeof Element.prototype.scrollIntoView
  })

  afterEach(() => {
    Element.prototype.scrollIntoView = originalScrollIntoView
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
    scrollIntoView.mockClear()
    mockViewport(2000, 800, 1200)
    act(() => {
      window.dispatchEvent(new Event('scroll'))
    })
    act(() => {
      useInterviewStore.setState({ qaPairs: [pair({ id: 'qa-1', answer: '第一段，第二段', status: 'streaming' })] })
    })
    expect(scrollIntoView).toHaveBeenCalled()
  })

  it('stops auto-scrolling after the user scrolls up', () => {
    useInterviewStore.setState({ qaPairs: [pair({ id: 'qa-1', answer: '第一段', status: 'streaming' })] })
    render(<MobileAnswerView />)
    mockViewport(2000, 800, 300)
    act(() => {
      window.dispatchEvent(new Event('scroll'))
    })
    scrollIntoView.mockClear()
    act(() => {
      useInterviewStore.setState({ qaPairs: [pair({ id: 'qa-1', answer: '第一段，第二段', status: 'streaming' })] })
    })
    expect(scrollIntoView).not.toHaveBeenCalled()
  })

  it('resumes auto-scrolling for a new question', () => {
    useInterviewStore.setState({ qaPairs: [pair({ id: 'qa-1', answer: '第一段', status: 'streaming' })] })
    render(<MobileAnswerView />)
    mockViewport(2000, 800, 300)
    act(() => {
      window.dispatchEvent(new Event('scroll'))
    })
    scrollIntoView.mockClear()
    act(() => {
      useInterviewStore.setState({ qaPairs: [pair({ id: 'qa-2', answer: '', status: 'streaming' })] })
    })
    expect(scrollIntoView).toHaveBeenCalled()
  })
})
