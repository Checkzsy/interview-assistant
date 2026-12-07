import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import PredictionReport from './PredictionReport'

const apiMock = vi.hoisted(() => ({
  predictionGenerate: vi.fn(),
  predictionList: vi.fn(),
  predictionGet: vi.fn(),
  predictionDelete: vi.fn(),
}))

vi.mock('@/lib/api', () => ({
  api: apiMock,
  getErrorMessage: (error: unknown) => error instanceof Error ? error.message : String(error),
}))

const report = {
  id: 'report-1',
  created_at: 1730000000,
  jd_text: '后端工程师，熟悉分布式缓存设计与系统性能优化，具有项目经验',
  resume_summary: '后端项目经历',
  model: 'test-model',
  title: '后端岗位押题',
  summary: '重点准备缓存一致性',
  questions: [{ ord: 1, question: '如何设计缓存一致性方案？', points: ['分析一致性要求', '说明失效机制', '比较性能取舍'], category: '系统设计', difficulty: 'medium' }],
}

describe('PredictionReport', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    apiMock.predictionList.mockResolvedValue({ items: [] })
    apiMock.predictionGenerate.mockResolvedValue(report)
    apiMock.predictionGet.mockResolvedValue(report)
    apiMock.predictionDelete.mockResolvedValue(undefined)
  })

  afterEach(cleanup)

  it('disables generation for an empty or whitespace JD', async () => {
    render(<PredictionReport />)
    expect(screen.getByRole('button', { name: '生成押题报告' })).toBeDisabled()
    fireEvent.change(screen.getByLabelText('岗位 JD'), { target: { value: '   ' } })
    expect(screen.getByRole('button', { name: '生成押题报告' })).toBeDisabled()
    await screen.findByText('暂无历史报告')
  })

  it('generates and renders questions, points, category and difficulty', async () => {
    render(<PredictionReport />)
    fireEvent.change(screen.getByLabelText('岗位 JD'), { target: { value: report.jd_text } })
    fireEvent.click(screen.getByRole('button', { name: '生成押题报告' }))
    expect(await screen.findByText(report.questions[0].question)).toBeInTheDocument()
    expect(screen.getByText('分析一致性要求')).toBeInTheDocument()
    expect(screen.getByText('系统设计')).toBeInTheDocument()
    expect(screen.getByText('中等')).toBeInTheDocument()
    expect(screen.getByText(report.summary)).toBeInTheDocument()
  })

  it('loads a report when its history item is clicked', async () => {
    apiMock.predictionList.mockResolvedValue({ items: [{ ...report, question_count: 8 }] })
    render(<PredictionReport />)
    fireEvent.click(await screen.findByRole('button', { name: /查看 后端岗位押题/ }))
    expect(await screen.findByText(report.questions[0].question)).toBeInTheDocument()
    expect(apiMock.predictionGet).toHaveBeenCalledWith(report.id)
  })

  it('keeps both the generated report and history when the initial list arrives late', async () => {
    const oldReport = { ...report, id: 'old-report', title: '旧岗位押题', question_count: 8 }
    let resolveHistory: (value: { items: typeof oldReport[] }) => void = () => undefined
    apiMock.predictionList.mockReturnValue(new Promise((resolve) => { resolveHistory = resolve }))
    render(<PredictionReport />)
    fireEvent.change(screen.getByLabelText('岗位 JD'), { target: { value: report.jd_text } })
    fireEvent.click(screen.getByRole('button', { name: '生成押题报告' }))
    await screen.findByText(report.questions[0].question)
    await act(async () => { resolveHistory({ items: [oldReport] }) })
    expect(screen.getByRole('button', { name: '查看 旧岗位押题' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '查看 后端岗位押题' })).toBeInTheDocument()
  })

  it('shows the backend detail when generation fails', async () => {
    apiMock.predictionGenerate.mockRejectedValue(new Error('请求失败 (502): 模型返回格式无效'))
    render(<PredictionReport />)
    fireEvent.change(screen.getByLabelText('岗位 JD'), { target: { value: report.jd_text } })
    fireEvent.click(screen.getByRole('button', { name: '生成押题报告' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('模型返回格式无效')
  })

  it('deletes the selected report and removes its detail and history', async () => {
    apiMock.predictionList.mockResolvedValue({ items: [{ ...report, question_count: 8 }] })
    render(<PredictionReport />)
    fireEvent.click(await screen.findByRole('button', { name: /查看 后端岗位押题/ }))
    await screen.findByText(report.questions[0].question)
    fireEvent.click(screen.getByRole('button', { name: '删除 后端岗位押题' }))
    await screen.findByText('暂无历史报告')
    expect(screen.queryByText(report.questions[0].question)).not.toBeInTheDocument()
  })
})
