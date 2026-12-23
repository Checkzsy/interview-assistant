import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import MockInterview from './MockInterview'

const apiMock = vi.hoisted(() => ({
  mockInterviewCreateSession: vi.fn(),
  mockInterviewGenerateQuestion: vi.fn(),
  mockInterviewSubmitAnswer: vi.fn(),
  mockInterviewSubmitAudioAnswer: vi.fn(),
  mockInterviewGenerateFeedback: vi.fn(),
  mockInterviewFinishSession: vi.fn(),
  mockInterviewGenerateReport: vi.fn(),
  mockInterviewSessions: vi.fn(),
  mockInterviewSession: vi.fn(),
  mockInterviewCreatePracticeSession: vi.fn(),
  mockInterviewExportReportUrl: vi.fn((sessionId: number) => `/api/mock-interview/sessions/${sessionId}/report/export`),
  mockInterviewDeleteSession: vi.fn(),
}))

vi.mock('@/lib/api', () => ({
  api: apiMock,
  getErrorMessage: (error: unknown, fallback = '操作失败') =>
    error instanceof Error && error.message ? error.message : fallback,
}))

beforeEach(() => {
  apiMock.mockInterviewSessions.mockResolvedValue({
    items: [],
    total: 0,
    page: 1,
    page_size: 20,
  })
})

describe('MockInterview', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    apiMock.mockInterviewCreateSession.mockResolvedValue({
      id: 7,
      status: 'created',
      company: 'ACME',
      role: '后端开发',
      language: '中文',
      planned_question_count: 1,
      question_count: 0,
      answered_question_count: 0,
      reviewed_question_count: 0,
      average_score: null,
    })
    apiMock.mockInterviewGenerateQuestion.mockResolvedValue({
      id: 11,
      session_id: 7,
      seq: 1,
      question_text: '请介绍你在 FastAPI 项目中做过的一次接口性能优化。',
      question_type: 'project',
      status: 'waiting_answer',
      skill_tags: ['FastAPI', '性能优化'],
    })
    apiMock.mockInterviewSubmitAnswer.mockResolvedValue({
      id: 11,
      status: 'answered',
      answer_text: '我用 Redis 缓存热点查询，并将 P95 延迟从 800ms 降到 120ms。',
    })
    apiMock.mockInterviewGenerateFeedback.mockResolvedValue({
      id: 11,
      status: 'reviewed',
      overall_score: 8,
      feedback: {
        overall_score: 8,
        dimensions: [
          { name: '事实正确性', score: 8, comment: '技术描述基本正确' },
          { name: '表达结构', score: 7, comment: '缺少背景与结果衔接' },
        ],
        strengths: ['量化了性能收益'],
        improvements: ['补充排查过程和取舍'],
        evidence: ['P95 延迟从 800ms 降到 120ms'],
        reference_answer: '建议按背景-做法-结果-取舍结构回答。',
      },
    })
    apiMock.mockInterviewFinishSession.mockResolvedValue({ ok: true, status: 'completed' })
    apiMock.mockInterviewCreatePracticeSession.mockResolvedValue({
      id: 12,
      parent_session_id: 7,
      status: 'created',
      company: 'ACME',
      role: '后端开发',
      language: '中文',
      planned_question_count: 2,
      question_count: 0,
      answered_question_count: 0,
      reviewed_question_count: 0,
      average_score: null,
      focus_areas: ['Redis 持久化与恢复', '缓存场景取舍'],
    })
    apiMock.mockInterviewGenerateReport.mockResolvedValue({
      id: 7,
      status: 'completed',
      report_markdown: '## 整场总结\n基础概念覆盖较好，但需要补足持久化取舍。',
      report_strengths: ['基础概念覆盖较好'],
      report_weaknesses: ['持久化取舍表达不足'],
      report_focus_areas: ['Redis 持久化与恢复', '缓存场景取舍'],
      report_generated_at: 1234567890,
    })
  })

  it('runs the text mock-interview flow from setup to completion', async () => {
    render(<MockInterview />)

    fireEvent.change(screen.getByLabelText('公司'), { target: { value: 'ACME' } })
    fireEvent.change(screen.getByLabelText('岗位'), { target: { value: '后端开发' } })
    fireEvent.change(screen.getByLabelText('岗位描述'), {
      target: { value: '负责高并发服务，熟悉 Redis 和 FastAPI。' },
    })
    fireEvent.change(screen.getByLabelText('简历快照'), {
      target: { value: '做过订单查询接口优化，P95 从 800ms 降到 120ms。' },
    })
    fireEvent.change(screen.getByLabelText('计划题数'), { target: { value: '1' } })

    fireEvent.click(screen.getByRole('button', { name: '开始模拟面试' }))

    await waitFor(() =>
      expect(apiMock.mockInterviewCreateSession).toHaveBeenCalledWith({
        company: 'ACME',
        role: '后端开发',
        language: '中文',
        jd_snapshot: '负责高并发服务，熟悉 Redis 和 FastAPI。',
        resume_snapshot: '做过订单查询接口优化，P95 从 800ms 降到 120ms。',
        planned_question_count: 1,
      }),
    )
    await waitFor(() => expect(screen.getByText('会话已创建')).toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: '生成下一题' }))
    await waitFor(() =>
      expect(screen.getByText('请介绍你在 FastAPI 项目中做过的一次接口性能优化。')).toBeInTheDocument(),
    )
    expect(apiMock.mockInterviewGenerateQuestion).toHaveBeenCalledWith(7)
    expect(screen.getByText('FastAPI')).toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('你的回答'), {
      target: { value: '我用 Redis 缓存热点查询，并将 P95 延迟从 800ms 降到 120ms。' },
    })
    fireEvent.click(screen.getByRole('button', { name: '提交回答' }))

    await waitFor(() =>
      expect(apiMock.mockInterviewSubmitAnswer).toHaveBeenCalledWith(
        11,
        '我用 Redis 缓存热点查询，并将 P95 延迟从 800ms 降到 120ms。',
      ),
    )
    await waitFor(() => expect(screen.getByRole('button', { name: '生成点评' })).toBeEnabled())

    fireEvent.click(screen.getByRole('button', { name: '生成点评' }))
    await waitFor(() => expect(screen.getByText('事实正确性')).toBeInTheDocument())
    expect(apiMock.mockInterviewGenerateFeedback).toHaveBeenCalledWith(11)
    expect(screen.getByLabelText('总体评分')).toHaveTextContent('8 分')
    expect(screen.getByText('AI 点评仅供参考，请结合岗位事实自行核对。')).toBeInTheDocument()
    expect(screen.getAllByText(/P95 延迟从 800ms 降到 120ms/).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/补充排查过程和取舍/).length).toBeGreaterThan(0)

    fireEvent.click(screen.getByRole('button', { name: '完成面试' }))
    await waitFor(() => expect(apiMock.mockInterviewFinishSession).toHaveBeenCalledWith(7))
    await waitFor(() => expect(screen.getByText('面试已完成')).toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: '生成整场报告' }))
    await waitFor(() => expect(apiMock.mockInterviewGenerateReport).toHaveBeenCalledWith(7))
    await waitFor(() => expect(screen.getByText('整场报告')).toBeInTheDocument())
    expect(screen.getAllByText(/基础概念覆盖较好/).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/持久化取舍表达不足/).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/Redis 持久化与恢复/).length).toBeGreaterThan(0)
    const exportLink = screen.getByRole('link', { name: '导出报告' })
    expect(exportLink).toHaveAttribute('download')
    expect(exportLink.getAttribute('href')).toContain('/api/mock-interview/sessions/7/report/export')

    let resolvePractice!: (value: any) => void
    apiMock.mockInterviewCreatePracticeSession.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePractice = resolve
        }),
    )
    fireEvent.click(screen.getByRole('button', { name: '开始弱项复练' }))
    expect(screen.getByRole('button', { name: '开始模拟面试' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '生成整场报告' })).toBeDisabled()
    resolvePractice({
      id: 12,
      parent_session_id: 7,
      status: 'created',
      company: 'ACME',
      role: '后端开发',
      language: '中文',
      planned_question_count: 2,
      question_count: 0,
      answered_question_count: 0,
      reviewed_question_count: 0,
      average_score: null,
      focus_areas: ['Redis 持久化与恢复', '缓存场景取舍'],
    })
    await waitFor(() => expect(apiMock.mockInterviewCreatePracticeSession).toHaveBeenCalledWith(7))
    await waitFor(() => expect(screen.getByText('弱项复练会话已创建')).toBeInTheDocument())
    expect(screen.getByRole('button', { name: '生成下一题' })).toBeEnabled()
  })

  it('shows an actionable create error and keeps the form ready for retry', async () => {
    render(<MockInterview />)

    fireEvent.change(screen.getByLabelText('岗位'), { target: { value: '后端开发' } })
    apiMock.mockInterviewCreateSession.mockRejectedValueOnce(new Error('模型未配置有效 API Key'))
    fireEvent.click(screen.getByRole('button', { name: '开始模拟面试' }))

    await waitFor(() => expect(screen.getByText('模型未配置有效 API Key')).toBeInTheDocument())
    expect(screen.getByRole('button', { name: '开始模拟面试' })).toBeInTheDocument()
  })
})


  it('submits a WAV audio answer and marks the question answered', async () => {
    apiMock.mockInterviewSubmitAudioAnswer.mockResolvedValue({
      id: 11,
      session_id: 7,
      seq: 1,
      status: 'answered',
      answer_text: '我用 Redis 做缓存优化。',
    })
    render(<MockInterview />)

    fireEvent.change(screen.getByLabelText('公司'), { target: { value: 'ACME' } })
    fireEvent.change(screen.getByLabelText('岗位'), { target: { value: '后端开发' } })
    fireEvent.change(screen.getByLabelText('计划题数'), { target: { value: '1' } })
    fireEvent.click(screen.getByRole('button', { name: '开始模拟面试' }))
    await waitFor(() => expect(apiMock.mockInterviewCreateSession).toHaveBeenCalled())

    fireEvent.click(screen.getByRole('button', { name: /^生成下一题$/ }))
    await waitFor(() => expect(apiMock.mockInterviewGenerateQuestion).toHaveBeenCalled())

    const input = screen.getByLabelText('上传语音回答（WAV）') as HTMLInputElement
    const file = new File(['wav'], 'answer.wav', { type: 'audio/wav' })
    fireEvent.change(input, { target: { files: [file] } })
    await waitFor(() => expect(apiMock.mockInterviewSubmitAudioAnswer).toHaveBeenCalled())
    expect(apiMock.mockInterviewSubmitAudioAnswer).toHaveBeenCalledWith(11, file)
  })

describe('MockInterview action boundaries', () => {
  it('disables interview actions until prerequisites are met', () => {
    render(<MockInterview />)

    expect(screen.getByRole('button', { name: '开始模拟面试' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '生成下一题' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '完成面试' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '生成整场报告' })).toBeDisabled()

    fireEvent.change(screen.getByLabelText('岗位'), { target: { value: '后端开发' } })
    expect(screen.getByRole('button', { name: '开始模拟面试' })).toBeEnabled()
  })
})







describe('MockInterview planned question boundaries', () => {
  it('allows finishing only after all planned questions are reviewed', async () => {
    apiMock.mockInterviewCreateSession.mockResolvedValue({
      id: 8,
      status: 'created',
      company: 'ACME',
      role: '后端开发',
      language: '中文',
      planned_question_count: 2,
      question_count: 0,
      answered_question_count: 0,
      reviewed_question_count: 0,
      average_score: null,
    })
    apiMock.mockInterviewGenerateQuestion
      .mockResolvedValueOnce({
        id: 21,
        session_id: 8,
        seq: 1,
        question_text: 'Redis 持久化有哪些方式？',
        question_type: 'technical',
        status: 'waiting_answer',
        skill_tags: ['Redis'],
      })
      .mockResolvedValue({
        id: 22,
        session_id: 8,
        seq: 2,
        question_text: '缓存穿透如何处理？',
        question_type: 'technical',
        status: 'waiting_answer',
        skill_tags: ['缓存'],
      })
    apiMock.mockInterviewSubmitAnswer
      .mockResolvedValueOnce({ id: 21, status: 'answered', answer_text: 'RDB 和 AOF。' })
      .mockResolvedValue({ id: 22, status: 'answered', answer_text: '布隆过滤器和空值缓存。' })
    apiMock.mockInterviewGenerateFeedback
      .mockResolvedValueOnce({
        id: 21,
        status: 'reviewed',
        overall_score: 7,
        feedback: {
          overall_score: 7,
          dimensions: [{ name: '事实正确性', score: 7, comment: '答到两类方式' }],
          strengths: [],
          improvements: [],
          evidence: [],
          reference_answer: '',
        },
      })
      .mockResolvedValue({
        id: 22,
        status: 'reviewed',
        overall_score: 8,
        feedback: {
          overall_score: 8,
          dimensions: [{ name: '事实正确性', score: 8, comment: '方案正确' }],
          strengths: [],
          improvements: [],
          evidence: [],
          reference_answer: '',
        },
      })
    apiMock.mockInterviewFinishSession.mockResolvedValue({ ok: true, status: 'completed' })

    render(<MockInterview />)
    fireEvent.change(screen.getByLabelText('岗位'), { target: { value: '后端开发' } })
    fireEvent.change(screen.getByLabelText('计划题数'), { target: { value: '2' } })
    fireEvent.click(screen.getByRole('button', { name: '开始模拟面试' }))
    await waitFor(() => expect(screen.getByText('会话已创建')).toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: '生成下一题' }))
    await waitFor(() => expect(screen.getByText('Redis 持久化有哪些方式？')).toBeInTheDocument())
    fireEvent.change(screen.getByLabelText('你的回答'), { target: { value: 'RDB 和 AOF。' } })
    fireEvent.click(screen.getByRole('button', { name: '提交回答' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '生成点评' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: '生成点评' }))
    await waitFor(() => expect(screen.getByText('事实正确性')).toBeInTheDocument())

    expect(screen.getByRole('button', { name: '完成面试' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '生成下一题' })).toBeEnabled()

    fireEvent.click(screen.getByRole('button', { name: '生成下一题' }))
    await waitFor(() => expect(screen.getByText('缓存穿透如何处理？')).toBeInTheDocument())
    fireEvent.change(screen.getByLabelText('你的回答'), { target: { value: '布隆过滤器和空值缓存。' } })
    fireEvent.click(screen.getByRole('button', { name: '提交回答' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '生成点评' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: '生成点评' }))
    await waitFor(() => expect(screen.getByText('方案正确')).toBeInTheDocument())

    expect(screen.getByRole('button', { name: '完成面试' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: '完成面试' }))
    await waitFor(() => expect(apiMock.mockInterviewFinishSession).toHaveBeenCalledWith(8))
  })
})



describe('MockInterview session history', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('loads sessions and restores an in-progress question with its answer', async () => {
    apiMock.mockInterviewSessions.mockResolvedValue({
      items: [
        {
          id: 9,
          status: 'in_progress',
          company: 'ACME',
          role: '后端开发',
          language: '中文',
          planned_question_count: 1,
          question_count: 1,
          answered_question_count: 1,
          reviewed_question_count: 0,
          average_score: null,
        },
      ],
      total: 1,
      page: 1,
      page_size: 20,
    })
    apiMock.mockInterviewSession.mockResolvedValue({
      id: 9,
      status: 'in_progress',
      company: 'ACME',
      role: '后端开发',
      language: '中文',
      jd_snapshot: '负责高并发服务',
      resume_snapshot: '做过订单查询优化',
      planned_question_count: 1,
      question_count: 1,
      answered_question_count: 1,
      reviewed_question_count: 0,
      average_score: null,
      questions: [
        {
          id: 31,
          session_id: 9,
          seq: 1,
          question_text: '请介绍你在 FastAPI 项目中做过的一次接口性能优化。',
          question_type: 'project',
          status: 'answered',
          skill_tags: ['FastAPI'],
          answer_text: '我用 Redis 缓存热点查询，并将 P95 延迟从 800ms 降到 120ms。',
          overall_score: null,
          feedback: null,
        },
      ],
    })

    render(<MockInterview />)

    const resumeButton = await screen.findByRole('button', { name: /恢复 ACME 后端开发会话/ })
    fireEvent.click(resumeButton)

    await waitFor(() => expect(apiMock.mockInterviewSessions).toHaveBeenCalled())
    await waitFor(() => expect(apiMock.mockInterviewSession).toHaveBeenCalledWith(9))
    await waitFor(() =>
      expect(screen.getByText('请介绍你在 FastAPI 项目中做过的一次接口性能优化。')).toBeInTheDocument(),
    )
    expect(screen.getByLabelText('你的回答')).toHaveValue(
      '我用 Redis 缓存热点查询，并将 P95 延迟从 800ms 降到 120ms。',
    )
    expect(screen.getByText('已恢复会话')).toBeInTheDocument()
  })



  it('shows practice badge and progress tracking when resuming a practice session', async () => {
    apiMock.mockInterviewSessions.mockResolvedValue({
      items: [
        {
          id: 55,
          status: 'completed',
          company: 'ACME',
          role: '后端开发',
          language: '中文',
          planned_question_count: 2,
          question_count: 2,
          answered_question_count: 2,
          reviewed_question_count: 2,
          average_score: 8.5,
          parent_session_id: 9,
          parent_summary: { id: 9, average_score: 7, focus_areas: ['Redis 持久化与恢复'] },
        },
      ],
      total: 1,
      page: 1,
      page_size: 20,
    })
    apiMock.mockInterviewSession.mockResolvedValue({
      id: 55,
      status: 'in_progress',
      company: 'ACME',
      role: '后端开发',
      language: '中文',
      planned_question_count: 2,
      question_count: 1,
      answered_question_count: 1,
      reviewed_question_count: 0,
      average_score: 8,
      parent_session_id: 9,
      parent_summary: { id: 9, average_score: 7, focus_areas: ['Redis 持久化与恢复'] },
      questions: [],
    })

    render(<MockInterview />)

    await waitFor(() =>
      expect(screen.getByText('弱项复练')).toBeInTheDocument(),
    )
    await waitFor(() => expect(screen.getByText('均分 8.5')).toBeInTheDocument())

    const resumeButton = await screen.findByRole('button', { name: /恢复 ACME 后端开发会话/ })
    fireEvent.click(resumeButton)
    await waitFor(() => expect(apiMock.mockInterviewSession).toHaveBeenCalledWith(55))
    await waitFor(() => expect(screen.getByText('原始场次均分 7')).toBeInTheDocument())
    expect(screen.getByText(/本次 8/)).toBeInTheDocument()
    expect(screen.getByText(/进步追踪/)).toBeInTheDocument()
  })

  it('deletes a session from history', async () => {
    apiMock.mockInterviewSessions.mockResolvedValue({
      items: [
        {
          id: 9,
          status: 'in_progress',
          company: 'ACME',
          role: '后端开发',
          language: '中文',
          planned_question_count: 1,
          question_count: 1,
          answered_question_count: 1,
          reviewed_question_count: 0,
          average_score: null,
        },
      ],
      total: 1,
      page: 1,
      page_size: 20,
    })
    apiMock.mockInterviewDeleteSession.mockResolvedValue({ ok: true })

    render(<MockInterview />)

    await waitFor(() => expect(screen.getByText('ACME · 后端开发')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: /删除 ACME 后端开发会话/ }))
    await waitFor(() => expect(apiMock.mockInterviewDeleteSession).toHaveBeenCalledWith(9))
    await waitFor(() => expect(screen.queryByText('ACME · 后端开发')).not.toBeInTheDocument())
  })
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function raceSession(id: number, overrides: Record<string, unknown> = {}) {
  const isA = id === 7
  return {
    id,
    status: 'in_progress',
    company: isA ? 'ACME' : 'Globex',
    role: isA ? '后端开发' : '前端开发',
    language: '中文',
    planned_question_count: 2,
    question_count: 0,
    answered_question_count: 0,
    reviewed_question_count: 0,
    average_score: null,
    ...overrides,
  }
}

function raceDetail(id: number, overrides: Record<string, unknown> = {}) {
  return { ...raceSession(id), questions: [], ...overrides }
}

function raceQuestion(
  sessionId: number,
  id: number,
  questionText: string,
  overrides: Record<string, unknown> = {},
) {
  return {
    id,
    session_id: sessionId,
    seq: 1,
    question_text: questionText,
    question_type: 'technical',
    status: 'waiting_answer',
    skill_tags: ['Redis'],
    answer_text: '',
    overall_score: null,
    feedback: null,
    ...overrides,
  }
}

function history(items: Record<string, unknown>[]) {
  return { items, total: items.length, page: 1, page_size: 20 }
}

describe('MockInterview cross-session races', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    apiMock.mockInterviewExportReportUrl.mockImplementation(
      (sessionId: number) => `/api/mock-interview/sessions/${sessionId}/report/export`,
    )
    apiMock.mockInterviewSessions.mockResolvedValue(history([]))
  })

  it('ignores a late A generate success after A -> B -> A without resetting newer busy state', async () => {
    const firstGenerate = deferred<any>()
    const secondGenerate = deferred<any>()
    apiMock.mockInterviewSessions.mockResolvedValue(history([raceSession(7), raceSession(8)]))
    apiMock.mockInterviewSession.mockImplementation((id: number) =>
      Promise.resolve(id === 7 ? raceDetail(7) : raceDetail(8)),
    )
    apiMock.mockInterviewGenerateQuestion
      .mockImplementationOnce(() => firstGenerate.promise)
      .mockImplementationOnce(() => secondGenerate.promise)

    render(<MockInterview />)

    fireEvent.click(await screen.findByRole('button', { name: /恢复 ACME 后端开发会话/ }))
    await waitFor(() => expect(screen.getByLabelText('岗位')).toHaveValue('后端开发'))
    fireEvent.click(screen.getByRole('button', { name: '生成下一题' }))
    expect(screen.getByRole('button', { name: '出题中…' })).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: /恢复 Globex 前端开发会话/ }))
    await waitFor(() => expect(screen.getByLabelText('岗位')).toHaveValue('前端开发'))
    expect(screen.getByRole('button', { name: '生成下一题' })).toBeEnabled()

    fireEvent.click(screen.getByRole('button', { name: /恢复 ACME 后端开发会话/ }))
    await waitFor(() => expect(screen.getByLabelText('岗位')).toHaveValue('后端开发'))
    fireEvent.click(screen.getByRole('button', { name: '生成下一题' }))
    expect(screen.getByRole('button', { name: '出题中…' })).toBeDisabled()

    await act(async () => {
      firstGenerate.resolve(raceQuestion(7, 11, 'A 的迟到题目'))
    })
    expect(screen.queryByText('A 的迟到题目')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '出题中…' })).toBeDisabled()

    await act(async () => {
      secondGenerate.resolve(raceQuestion(7, 12, 'A 的新题目'))
    })
    await waitFor(() => expect(screen.getByText('A 的新题目')).toBeInTheDocument())
    expect(screen.getByText('第 1 题已生成')).toBeInTheDocument()
  })

  it('ignores a late A generate rejection after A -> B -> A', async () => {
    const firstGenerate = deferred<any>()
    const secondGenerate = deferred<any>()
    apiMock.mockInterviewSessions.mockResolvedValue(history([raceSession(7), raceSession(8)]))
    apiMock.mockInterviewSession.mockImplementation((id: number) =>
      Promise.resolve(id === 7 ? raceDetail(7) : raceDetail(8)),
    )
    apiMock.mockInterviewGenerateQuestion
      .mockImplementationOnce(() => firstGenerate.promise)
      .mockImplementationOnce(() => secondGenerate.promise)

    render(<MockInterview />)

    fireEvent.click(await screen.findByRole('button', { name: /恢复 ACME 后端开发会话/ }))
    await waitFor(() => expect(screen.getByLabelText('岗位')).toHaveValue('后端开发'))
    fireEvent.click(screen.getByRole('button', { name: '生成下一题' }))

    fireEvent.click(screen.getByRole('button', { name: /恢复 Globex 前端开发会话/ }))
    await waitFor(() => expect(screen.getByLabelText('岗位')).toHaveValue('前端开发'))
    fireEvent.click(screen.getByRole('button', { name: /恢复 ACME 后端开发会话/ }))
    await waitFor(() => expect(screen.getByLabelText('岗位')).toHaveValue('后端开发'))
    fireEvent.click(screen.getByRole('button', { name: '生成下一题' }))
    expect(screen.getByRole('button', { name: '出题中…' })).toBeDisabled()

    await act(async () => {
      firstGenerate.reject(new Error('旧会话出题失败'))
    })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByText('旧会话出题失败')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '出题中…' })).toBeDisabled()

    await act(async () => {
      secondGenerate.resolve(raceQuestion(7, 13, 'A 的第二次题目'))
    })
    await waitFor(() => expect(screen.getByText('A 的第二次题目')).toBeInTheDocument())
  })

  it('ignores a late text answer submission after switching sessions', async () => {
    const firstSubmit = deferred<any>()
    const secondSubmit = deferred<any>()
    apiMock.mockInterviewSessions.mockResolvedValue(history([raceSession(7), raceSession(8)]))
    apiMock.mockInterviewSession.mockImplementation((id: number) =>
      Promise.resolve(
        id === 7
          ? raceDetail(7, { questions: [raceQuestion(7, 101, 'A 的题目')] })
          : raceDetail(8, { questions: [raceQuestion(8, 102, 'B 的题目')] }),
      ),
    )
    apiMock.mockInterviewSubmitAnswer
      .mockImplementationOnce(() => firstSubmit.promise)
      .mockImplementationOnce(() => secondSubmit.promise)

    render(<MockInterview />)

    fireEvent.click(await screen.findByRole('button', { name: /恢复 ACME 后端开发会话/ }))
    await waitFor(() => expect(screen.getByText('A 的题目')).toBeInTheDocument())
    fireEvent.change(screen.getByLabelText('你的回答'), { target: { value: 'A 的回答' } })
    fireEvent.click(screen.getByRole('button', { name: '提交回答' }))
    expect(screen.getByRole('button', { name: '提交中…' })).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: /恢复 Globex 前端开发会话/ }))
    await waitFor(() => expect(screen.getByText('B 的题目')).toBeInTheDocument())
    expect(screen.getByRole('button', { name: '提交回答' })).toBeDisabled()

    fireEvent.change(screen.getByLabelText('你的回答'), { target: { value: 'B 的回答' } })
    fireEvent.click(screen.getByRole('button', { name: '提交回答' }))
    expect(screen.getByRole('button', { name: '提交中…' })).toBeDisabled()

    await act(async () => {
      firstSubmit.resolve({
        ...raceQuestion(7, 101, 'A 的题目'),
        status: 'answered',
        answer_text: 'A 的回答',
      })
    })
    expect(screen.getByLabelText('你的回答')).toHaveValue('B 的回答')
    expect(screen.getByRole('button', { name: '提交中…' })).toBeDisabled()
    expect(screen.queryByText('回答已提交，可以生成点评')).not.toBeInTheDocument()

    await act(async () => {
      secondSubmit.resolve({
        ...raceQuestion(8, 102, 'B 的题目'),
        status: 'answered',
        answer_text: 'B 的回答',
      })
    })
    await waitFor(() => expect(screen.getByText('回答已提交，可以生成点评')).toBeInTheDocument())
    expect(screen.getByRole('button', { name: '生成点评' })).toBeEnabled()
  })

  it('ignores a late audio submission failure after switching sessions', async () => {
    const firstAudio = deferred<any>()
    const secondAudio = deferred<any>()
    apiMock.mockInterviewSessions.mockResolvedValue(history([raceSession(7), raceSession(8)]))
    apiMock.mockInterviewSession.mockImplementation((id: number) =>
      Promise.resolve(
        id === 7
          ? raceDetail(7, { questions: [raceQuestion(7, 201, 'A 的语音题目')] })
          : raceDetail(8, { questions: [raceQuestion(8, 202, 'B 的语音题目')] }),
      ),
    )
    apiMock.mockInterviewSubmitAudioAnswer
      .mockImplementationOnce(() => firstAudio.promise)
      .mockImplementationOnce(() => secondAudio.promise)

    render(<MockInterview />)

    fireEvent.click(await screen.findByRole('button', { name: /恢复 ACME 后端开发会话/ }))
    await waitFor(() => expect(screen.getByText('A 的语音题目')).toBeInTheDocument())
    const firstInput = screen.getByLabelText('上传语音回答（WAV）') as HTMLInputElement
    fireEvent.change(firstInput, {
      target: { files: [new File(['a'], 'a.wav', { type: 'audio/wav' })] },
    })
    expect(screen.getByText('转写中…')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /恢复 Globex 前端开发会话/ }))
    await waitFor(() => expect(screen.getByText('B 的语音题目')).toBeInTheDocument())
    expect(screen.queryByText('转写中…')).not.toBeInTheDocument()
    const secondInput = screen.getByLabelText('上传语音回答（WAV）') as HTMLInputElement
    expect(secondInput).toBeEnabled()
    fireEvent.change(secondInput, {
      target: { files: [new File(['b'], 'b.wav', { type: 'audio/wav' })] },
    })
    expect(screen.getByText('转写中…')).toBeInTheDocument()

    await act(async () => {
      firstAudio.reject(new Error('旧语音转写失败'))
    })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByText('旧语音转写失败')).not.toBeInTheDocument()
    expect(screen.getByText('转写中…')).toBeInTheDocument()
    expect(secondInput).toBeDisabled()

    await act(async () => {
      secondAudio.resolve({
        ...raceQuestion(8, 202, 'B 的语音题目'),
        status: 'answered',
        answer_text: 'B 的语音回答',
      })
    })
    await waitFor(() => expect(screen.getByText('语音回答已转写并提交')).toBeInTheDocument())
    expect(screen.getByRole('button', { name: '生成点评' })).toBeEnabled()
  })

  it('ignores late create success and failure after switching sessions', async () => {
    const firstCreate = deferred<any>()
    const secondCreate = deferred<any>()
    apiMock.mockInterviewSessions.mockResolvedValue(history([raceSession(8)]))
    apiMock.mockInterviewSession.mockResolvedValue(raceDetail(8))
    apiMock.mockInterviewCreateSession
      .mockImplementationOnce(() => firstCreate.promise)
      .mockImplementationOnce(() => secondCreate.promise)

    render(<MockInterview />)

    const resumeB = await screen.findByRole('button', { name: /恢复 Globex 前端开发会话/ })
    fireEvent.change(screen.getByLabelText('岗位'), { target: { value: '后端开发' } })
    fireEvent.click(screen.getByRole('button', { name: '开始模拟面试' }))
    expect(screen.getByRole('button', { name: '创建中…' })).toBeDisabled()

    fireEvent.click(resumeB)
    await waitFor(() => expect(screen.getByLabelText('岗位')).toHaveValue('前端开发'))
    await waitFor(() => expect(screen.getByText('已恢复会话')).toBeInTheDocument())
    expect(screen.getByRole('button', { name: '开始模拟面试' })).toBeEnabled()

    await act(async () => {
      firstCreate.resolve(raceSession(7, { status: 'created', planned_question_count: 1 }))
    })
    expect(screen.getByLabelText('岗位')).toHaveValue('前端开发')
    expect(screen.queryByText('会话已创建')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '开始模拟面试' }))
    expect(screen.getByRole('button', { name: '创建中…' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: /恢复 Globex 前端开发会话/ }))
    await waitFor(() => expect(screen.getByRole('button', { name: '开始模拟面试' })).toBeEnabled())
    await waitFor(() => expect(screen.getByText('已恢复会话')).toBeInTheDocument())

    await act(async () => {
      secondCreate.reject(new Error('旧创建失败'))
    })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByText('旧创建失败')).not.toBeInTheDocument()
    expect(screen.getByLabelText('岗位')).toHaveValue('前端开发')
  })

  it('ignores a late finish success after switching sessions', async () => {
    const firstFinish = deferred<any>()
    const secondFinish = deferred<any>()
    apiMock.mockInterviewSessions.mockResolvedValue(history([
      raceSession(7, { planned_question_count: 1 }),
      raceSession(8, { planned_question_count: 1 }),
    ]))
    apiMock.mockInterviewSession.mockImplementation((id: number) =>
      Promise.resolve(
        id === 7
          ? raceDetail(7, {
              planned_question_count: 1,
              questions: [raceQuestion(7, 301, 'A 已完成题', { status: 'reviewed' })],
            })
          : raceDetail(8, {
              planned_question_count: 1,
              questions: [raceQuestion(8, 302, 'B 已完成题', { status: 'reviewed' })],
            }),
      ),
    )
    apiMock.mockInterviewFinishSession
      .mockImplementationOnce(() => firstFinish.promise)
      .mockImplementationOnce(() => secondFinish.promise)

    render(<MockInterview />)

    fireEvent.click(await screen.findByRole('button', { name: /恢复 ACME 后端开发会话/ }))
    await waitFor(() => expect(screen.getByText('A 已完成题')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '完成面试' }))
    expect(screen.getByRole('button', { name: '完成中…' })).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: /恢复 Globex 前端开发会话/ }))
    await waitFor(() => expect(screen.getByText('B 已完成题')).toBeInTheDocument())
    expect(screen.getByRole('button', { name: '完成面试' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: '完成面试' }))
    expect(screen.getByRole('button', { name: '完成中…' })).toBeDisabled()

    await act(async () => {
      firstFinish.resolve({ ok: true, status: 'completed' })
    })
    expect(screen.getByRole('button', { name: '完成中…' })).toBeDisabled()
    expect(screen.queryByText('面试已完成')).not.toBeInTheDocument()

    await act(async () => {
      secondFinish.resolve({ ok: true, status: 'completed' })
    })
    await waitFor(() => expect(screen.getByText('面试已完成')).toBeInTheDocument())
    expect(screen.getByRole('button', { name: '生成整场报告' })).toBeEnabled()
  })

  it('ignores a late report result after switching sessions', async () => {
    const report = deferred<any>()
    apiMock.mockInterviewSessions.mockResolvedValue(history([
      raceSession(7, { status: 'completed', planned_question_count: 1 }),
      raceSession(8),
    ]))
    apiMock.mockInterviewSession.mockImplementation((id: number) =>
      Promise.resolve(
        id === 7 ? raceDetail(7, { status: 'completed', planned_question_count: 1 }) : raceDetail(8),
      ),
    )
    apiMock.mockInterviewGenerateReport.mockImplementationOnce(() => report.promise)

    render(<MockInterview />)

    fireEvent.click(await screen.findByRole('button', { name: /恢复 ACME 后端开发会话/ }))
    await waitFor(() => expect(screen.getByRole('button', { name: '生成整场报告' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: '生成整场报告' }))
    expect(screen.getByRole('button', { name: '报告生成中…' })).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: /恢复 Globex 前端开发会话/ }))
    await waitFor(() => expect(screen.getByLabelText('岗位')).toHaveValue('前端开发'))
    expect(screen.queryByText('报告生成中…')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '生成整场报告' })).toBeDisabled()

    await act(async () => {
      report.resolve({
        ...raceDetail(7, { status: 'completed', planned_question_count: 1 }),
        report_markdown: 'A 的迟到报告',
        report_strengths: ['旧优势'],
        report_weaknesses: ['旧弱项'],
        report_focus_areas: ['Redis'],
        report_generated_at: 1,
      })
    })
    expect(screen.getByLabelText('岗位')).toHaveValue('前端开发')
    expect(screen.queryByText('A 的迟到报告')).not.toBeInTheDocument()
    expect(screen.queryByText('整场报告')).not.toBeInTheDocument()
    expect(screen.queryByText('整场报告已生成')).not.toBeInTheDocument()
    expect(screen.getByText('已恢复会话')).toBeInTheDocument()
  })

  it('ignores a late practice session result after switching sessions', async () => {
    const practice = deferred<any>()
    apiMock.mockInterviewSessions.mockResolvedValue(history([
      raceSession(7, { status: 'completed', planned_question_count: 1 }),
      raceSession(8),
    ]))
    apiMock.mockInterviewSession.mockImplementation((id: number) =>
      Promise.resolve(
        id === 7
          ? raceDetail(7, {
              status: 'completed',
              planned_question_count: 1,
              report_markdown: 'A 的报告',
              report_focus_areas: ['Redis'],
            })
          : raceDetail(8),
      ),
    )
    apiMock.mockInterviewCreatePracticeSession.mockImplementationOnce(() => practice.promise)

    render(<MockInterview />)

    fireEvent.click(await screen.findByRole('button', { name: /恢复 ACME 后端开发会话/ }))
    await waitFor(() => expect(screen.getByRole('button', { name: '开始弱项复练' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: '开始弱项复练' }))
    expect(screen.getByRole('button', { name: '复练会话创建中…' })).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: /恢复 Globex 前端开发会话/ }))
    await waitFor(() => expect(screen.getByLabelText('岗位')).toHaveValue('前端开发'))
    expect(screen.queryByText('复练会话创建中…')).not.toBeInTheDocument()

    await act(async () => {
      practice.resolve({
        ...raceSession(9, {
          parent_session_id: 7,
          status: 'completed',
          report_markdown: '复练报告',
          report_focus_areas: ['Redis'],
        }),
      })
    })
    expect(screen.getByLabelText('岗位')).toHaveValue('前端开发')
    expect(screen.queryByText('弱项复练会话已创建')).not.toBeInTheDocument()
    expect(screen.queryByText('弱项复练')).not.toBeInTheDocument()
    expect(screen.getAllByText('Globex · 前端开发')).toHaveLength(1)
    expect(screen.getByText('已恢复会话')).toBeInTheDocument()
  })

  it('ignores a late delete response without clearing the newly resumed session', async () => {
    const deletion = deferred<any>()
    apiMock.mockInterviewSessions.mockResolvedValue(history([raceSession(7), raceSession(8)]))
    apiMock.mockInterviewSession.mockImplementation((id: number) =>
      Promise.resolve(
        id === 7 ? raceDetail(7) : raceDetail(8, { questions: [raceQuestion(8, 401, 'B 保留的题目')] }),
      ),
    )
    apiMock.mockInterviewDeleteSession.mockImplementationOnce(() => deletion.promise)

    render(<MockInterview />)

    fireEvent.click(await screen.findByRole('button', { name: /恢复 ACME 后端开发会话/ }))
    await waitFor(() => expect(screen.getByLabelText('岗位')).toHaveValue('后端开发'))
    fireEvent.click(screen.getByRole('button', { name: /删除 ACME 后端开发会话/ }))
    await waitFor(() => expect(screen.getByText('删除中')).toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: /恢复 Globex 前端开发会话/ }))
    await waitFor(() => expect(screen.getByText('B 保留的题目')).toBeInTheDocument())

    await act(async () => {
      deletion.resolve({ ok: true })
    })
    await waitFor(() => expect(screen.queryByText('ACME · 后端开发')).not.toBeInTheDocument())
    expect(screen.getByText('B 保留的题目')).toBeInTheDocument()
    expect(screen.getByLabelText('岗位')).toHaveValue('前端开发')
    expect(screen.queryByText('准备中')).not.toBeInTheDocument()
    expect(screen.getByText('已恢复会话')).toBeInTheDocument()
  })

  it('ignores a late resume detail after its session was deleted', async () => {
    const detail = deferred<any>()
    apiMock.mockInterviewSessions.mockResolvedValue(history([raceSession(7)]))
    apiMock.mockInterviewSession.mockImplementationOnce(() => detail.promise)
    apiMock.mockInterviewDeleteSession.mockResolvedValue({ ok: true })

    render(<MockInterview />)

    fireEvent.click(await screen.findByRole('button', { name: /恢复 ACME 后端开发会话/ }))
    await waitFor(() => expect(screen.getByText('恢复中…')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: /删除 ACME 后端开发会话/ }))
    await waitFor(() => expect(apiMock.mockInterviewDeleteSession).toHaveBeenCalledWith(7))
    await waitFor(() => expect(screen.queryByText('ACME · 后端开发')).not.toBeInTheDocument())

    await act(async () => {
      detail.resolve(raceDetail(7, { questions: [raceQuestion(7, 501, '删除后不应恢复的题目')] }))
    })
    expect(screen.queryByText('删除后不应恢复的题目')).not.toBeInTheDocument()
    expect(screen.queryByText('已恢复会话')).not.toBeInTheDocument()
    expect(screen.getByLabelText('岗位')).toHaveValue('')
  })

  it('ignores a late history list response after a practice session changed the history', async () => {
    const initialList = deferred<any>()
    apiMock.mockInterviewSessions.mockImplementationOnce(() => initialList.promise)
    apiMock.mockInterviewCreateSession.mockResolvedValue(
      raceSession(7, {
        status: 'completed',
        planned_question_count: 1,
        question_count: 1,
        answered_question_count: 1,
        reviewed_question_count: 1,
        average_score: 8,
        report_markdown: '初始报告',
        report_strengths: ['优势'],
        report_weaknesses: [],
        report_focus_areas: ['Redis'],
        report_generated_at: 1,
      }),
    )
    apiMock.mockInterviewCreatePracticeSession.mockResolvedValue(
      raceSession(9, {
        parent_session_id: 7,
        status: 'completed',
        company: '复练公司',
        role: '复练岗位',
        report_markdown: '复练报告',
        report_focus_areas: ['Redis'],
      }),
    )

    render(<MockInterview />)

    fireEvent.change(screen.getByLabelText('岗位'), { target: { value: '后端开发' } })
    fireEvent.click(screen.getByRole('button', { name: '开始模拟面试' }))
    await waitFor(() => expect(screen.getByText('会话已创建')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '开始弱项复练' }))
    await waitFor(() => expect(screen.getByText('弱项复练会话已创建')).toBeInTheDocument())
    expect(screen.getByText('复练公司 · 复练岗位')).toBeInTheDocument()

    await act(async () => {
      initialList.resolve(history([raceSession(5, { company: '旧公司', role: '旧岗位' })]))
    })
    expect(screen.getByText('复练公司 · 复练岗位')).toBeInTheDocument()
    expect(screen.queryByText('旧公司 · 旧岗位')).not.toBeInTheDocument()
  })
})
