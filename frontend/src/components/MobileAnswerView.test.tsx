import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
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

describe('MobileAnswerView', () => {
  beforeEach(() => {
    useInterviewStore.setState({ qaPairs: [], wsConnected: true })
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
})
