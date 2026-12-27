import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import SessionSettingsPopover from './SessionSettingsPopover'
import { api } from '@/lib/api'
import { useInterviewStore } from '@/stores/configStore'

const updateConfigMock = vi.hoisted(() => vi.fn())
const getConfigMock = vi.hoisted(() => vi.fn())

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    api: {
      ...actual.api,
      updateConfig: updateConfigMock,
      getConfig: getConfigMock,
    },
  }
})

const configWithPreset = (answer_style_preset: string) => ({
  answer_style_preset,
  position: '前端工程师',
  language: '中文',
  think_mode: false,
  models: [],
  active_model: 0,
  model_name: '',
  temperature: 0.7,
  max_tokens: 1000,
})

function renderPopover(open = true) {
  const onClose = vi.fn()
  const anchorRef = { current: document.body }
  const build = (nextOpen: boolean) => (
    <SessionSettingsPopover open={nextOpen} onClose={onClose} anchorRef={anchorRef} />
  )
  const view = render(build(open))
  return { ...view, rerenderPopover: (nextOpen: boolean) => view.rerender(build(nextOpen)) }
}

function seedStore(answer_style_preset = 'default') {
  useInterviewStore.setState({
    config: configWithPreset(answer_style_preset) as never,
    options: { positions: ['前端工程师'], languages: ['中文'], whisper_models: [] },
    tokenUsage: { prompt: 0, completion: 0, total: 0, byModel: {} },
  })
}

describe('SessionSettingsPopover answer style presets', () => {
  beforeEach(() => {
    updateConfigMock.mockReset()
    getConfigMock.mockReset()
    seedStore()
  })

  it('shows the server-refreshed preset after a successful update', async () => {
    updateConfigMock.mockResolvedValue({ ok: true })
    getConfigMock.mockResolvedValue(configWithPreset('concise_conversational'))

    renderPopover()
    fireEvent.click(screen.getByRole('button', { name: '简洁口语' }))

    await waitFor(() => expect(screen.getByRole('button', { name: '简洁口语' })).toHaveAttribute('aria-pressed', 'true'))
    expect(screen.getByRole('button', { name: '默认回答风格' })).toHaveAttribute('aria-pressed', 'false')
    expect(updateConfigMock).toHaveBeenCalledWith({ answer_style_preset: 'concise_conversational' })
    expect(getConfigMock).toHaveBeenCalledTimes(1)
  })

  it('disables preset controls and ignores a second click while saving', async () => {
    let resolveUpdate!: (value: unknown) => void
    updateConfigMock.mockReturnValue(new Promise((resolve) => { resolveUpdate = resolve }))

    renderPopover()
    fireEvent.click(screen.getByRole('button', { name: '简洁口语' }))

    expect(screen.getByRole('region', { name: '回答风格' })).toHaveAttribute('aria-busy', 'true')
    expect(screen.getByRole('button', { name: '简洁口语' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '思考模式切换' })).toBeDisabled()
    expect(screen.getByRole('combobox', { name: '目标岗位' })).toBeDisabled()
    expect(screen.getByRole('combobox', { name: '目标语言' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: '结构化 STAR' }))
    expect(updateConfigMock).toHaveBeenCalledTimes(1)

    resolveUpdate({ ok: true })
    getConfigMock.mockResolvedValue(configWithPreset('concise_conversational'))
    await waitFor(() => expect(screen.getByRole('region', { name: '回答风格' })).toHaveAttribute('aria-busy', 'false'))
  })

  it('disables preset controls while another settings update is in flight', async () => {
    let resolveUpdate!: (value: unknown) => void
    updateConfigMock.mockReturnValue(new Promise((resolve) => { resolveUpdate = resolve }))
    getConfigMock.mockResolvedValue(configWithPreset('default'))

    renderPopover()
    fireEvent.click(screen.getByRole('button', { name: '思考模式切换' }))

    expect(screen.getByRole('region', { name: '回答风格' })).toHaveAttribute('aria-busy', 'true')
    expect(screen.getByRole('button', { name: '简洁口语' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: '简洁口语' }))
    expect(updateConfigMock).toHaveBeenCalledTimes(1)
    expect(updateConfigMock).toHaveBeenCalledWith({ think_mode: true, think_effort: 'xhigh' })

    resolveUpdate({ ok: true })
    await waitFor(() => expect(screen.getByRole('region', { name: '回答风格' })).toHaveAttribute('aria-busy', 'false'))
    expect(updateConfigMock).toHaveBeenCalledTimes(1)
  })

  it('keeps the original selection and reports a save error when writing fails', async () => {
    updateConfigMock.mockRejectedValue(new Error('write failed'))

    renderPopover()
    fireEvent.click(screen.getByRole('button', { name: '技术深挖' }))

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('回答风格保存失败，请重试。'))
    expect(screen.getByRole('alert')).not.toHaveTextContent('已保存')
    expect(screen.queryByRole('button', { name: '重试刷新' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '默认回答风格' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: '技术深挖' })).toHaveAttribute('aria-pressed', 'false')
    expect(getConfigMock).not.toHaveBeenCalled()
  })

  it('reports a refresh failure distinctly and lets the user retry the refresh', async () => {
    updateConfigMock.mockResolvedValue({ ok: true })
    getConfigMock
      .mockRejectedValueOnce(new Error('refresh failed'))
      .mockResolvedValueOnce(configWithPreset('structured_star'))

    renderPopover()
    fireEvent.click(screen.getByRole('button', { name: '结构化 STAR' }))

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('回答风格已保存，但刷新失败，请重试刷新。'))
    expect(screen.getByRole('button', { name: '默认回答风格' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: '结构化 STAR' })).toHaveAttribute('aria-pressed', 'false')
    expect(updateConfigMock).toHaveBeenCalledTimes(1)
    expect(getConfigMock).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: '重试刷新' }))

    await waitFor(() => expect(screen.getByRole('button', { name: '结构化 STAR' })).toHaveAttribute('aria-pressed', 'true'))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(getConfigMock).toHaveBeenCalledTimes(2)
  })

  it('clears stale preset feedback when the popover closes and reopens', async () => {
    updateConfigMock.mockRejectedValue(new Error('write failed'))

    const { rerenderPopover } = renderPopover()
    fireEvent.click(screen.getByRole('button', { name: '技术深挖' }))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('回答风格保存失败，请重试。'))

    rerenderPopover(false)
    rerenderPopover(true)
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
  })

  it('shows an alert and recovers after a think toggle save failure', async () => {
    updateConfigMock.mockRejectedValueOnce(new Error('think failed'))

    renderPopover()
    fireEvent.click(screen.getByRole('button', { name: '思考模式切换' }))

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('think failed'))
    expect(screen.getByRole('button', { name: '思考模式切换' })).not.toBeDisabled()
    expect(screen.getByRole('button', { name: '思考模式切换' })).toHaveAttribute('aria-pressed', 'false')
    expect(getConfigMock).not.toHaveBeenCalled()
  })

  it('shows an alert and recovers after a position save failure', async () => {
    updateConfigMock.mockRejectedValueOnce(new Error('position failed'))
    seedStore()
    useInterviewStore.setState({
      options: { positions: ['前端工程师', '后端工程师'], languages: ['中文'], whisper_models: [] },
    } as never)

    renderPopover()
    fireEvent.change(screen.getByRole('combobox', { name: '目标岗位' }), {
      target: { value: '后端工程师' },
    })

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('position failed'))
    expect(screen.getByRole('combobox', { name: '目标岗位' })).not.toBeDisabled()
    expect(screen.getByRole('combobox', { name: '目标语言' })).not.toBeDisabled()
  })

  it('shows an alert and recovers after a language save failure', async () => {
    updateConfigMock.mockRejectedValueOnce(new Error('language failed'))
    seedStore()
    useInterviewStore.setState({
      options: { positions: ['前端工程师'], languages: ['中文', '英文'], whisper_models: [] },
    } as never)

    renderPopover()
    fireEvent.change(screen.getByRole('combobox', { name: '目标语言' }), {
      target: { value: '英文' },
    })

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('language failed'))
    expect(screen.getByRole('combobox', { name: '目标语言' })).not.toBeDisabled()
    expect(screen.getByRole('combobox', { name: '目标岗位' })).not.toBeDisabled()
  })

  it('clears a settings save error when the popover closes and reopens', async () => {
    updateConfigMock.mockRejectedValueOnce(new Error('think failed'))

    const { rerenderPopover } = renderPopover()
    fireEvent.click(screen.getByRole('button', { name: '思考模式切换' }))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('think failed'))

    rerenderPopover(false)
    rerenderPopover(true)
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
  })
})
