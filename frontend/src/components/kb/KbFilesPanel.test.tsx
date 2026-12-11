import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import KbFilesPanel from './KbFilesPanel'
import { useKbStore } from '@/stores/kbStore'
import { useInterviewStore } from '@/stores/configStore'

const apiMock = vi.hoisted(() => ({
  kbUpload: vi.fn(),
  kbDelete: vi.fn(),
  kbReindex: vi.fn(),
}))

vi.mock('@/lib/api', () => ({
  api: apiMock,
}))

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function renderPanel(onChanged = vi.fn().mockResolvedValue(undefined)) {
  render(<KbFilesPanel onChanged={onChanged} />)
  return { onChanged }
}

describe('KbFilesPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    apiMock.kbUpload.mockResolvedValue({ path: 'notes.md', size: 12 })
    apiMock.kbDelete.mockResolvedValue({ ok: true })
    apiMock.kbReindex.mockResolvedValue({ docs_indexed: 1, docs_deleted: 0 })
    useKbStore.setState({
      docs: [
        {
          id: 'notes.md',
          path: 'notes.md',
          size: 12,
          mtime: 1710000000,
          loader: 'text',
          chunk_count: 2,
          status: 'ok',
        },
      ],
    } as any)
    useInterviewStore.setState({
      toastMessage: null,
      toasts: [],
    } as any)
    window.confirm = vi.fn(() => true)
  })

  it('shows only upload formats and the Markdown recommendation in the upload card', () => {
    useKbStore.setState({ docs: [] })
    renderPanel()

    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    expect(input).toHaveAttribute('accept', '.md,.docx,.pdf')
    const uploadCard = screen.getByRole('button', { name: /把笔记拖到这里/ })
    expect(within(uploadCard).getByText('考虑到召回质量，优先建议使用md格式的文档上传知识库')).toBeVisible()
    for (const extension of ['.md', '.docx', '.pdf']) {
      expect(screen.getByText(extension)).toBeVisible()
    }
    expect(screen.queryByText('.txt')).not.toBeInTheDocument()
    expect(screen.queryByText('.log')).not.toBeInTheDocument()
    expect(screen.getByText('· 不支持 .doc')).toBeVisible()
  })

  it('keeps the Markdown recommendation visible when documents exist', () => {
    renderPanel()

    expect(screen.getByText('考虑到召回质量，优先建议使用md格式的文档上传知识库')).toBeVisible()
  })

  it.each(['.txt', '.log'])('rejects dropped %s files before uploading', async (extension) => {
    useKbStore.setState({ docs: [] })
    renderPanel()
    const file = new File(['plain text'], `notes${extension}`, { type: 'text/plain' })

    fireEvent.drop(screen.getByRole('button', { name: /把笔记拖到这里/ }), {
      dataTransfer: { files: [file] },
    })

    expect(await screen.findByText(`不支持的文件类型: notes${extension}`)).toBeVisible()
    expect(apiMock.kbUpload).not.toHaveBeenCalled()
  })

  it('ignores duplicate file selections while an upload is pending', async () => {
    const upload = deferred<{ path: string; size: number }>()
    apiMock.kbUpload.mockReturnValueOnce(upload.promise)
    const { onChanged } = renderPanel()
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    const file = new File(['hello'], 'notes.md', { type: 'text/markdown' })

    fireEvent.change(input, { target: { files: [file] } })
    fireEvent.change(input, { target: { files: [file] } })

    expect(apiMock.kbUpload).toHaveBeenCalledTimes(1)

    await act(async () => {
      upload.resolve({ path: 'notes.md', size: 12 })
      await upload.promise
    })

    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
  })

  it('ignores duplicate reindex requests while the first one is pending', async () => {
    const reindex = deferred<Record<string, unknown>>()
    apiMock.kbReindex.mockReturnValueOnce(reindex.promise)
    renderPanel()

    const button = screen.getByRole('button', { name: /重建索引/ })
    fireEvent.click(button)
    fireEvent.click(button)

    expect(apiMock.kbReindex).toHaveBeenCalledTimes(1)
    expect(apiMock.kbReindex).toHaveBeenCalledWith(true)
    expect(button).toBeDisabled()

    await act(async () => {
      reindex.resolve({ docs_indexed: 1, docs_deleted: 0 })
      await reindex.promise
    })

    await waitFor(() => expect(button).toBeEnabled())
  })

  it('ignores duplicate delete requests while the first one is pending', async () => {
    const deleteCall = deferred<{ ok: boolean }>()
    apiMock.kbDelete.mockReturnValueOnce(deleteCall.promise)
    renderPanel()

    const button = screen.getByRole('button', { name: '删除 notes.md' })
    fireEvent.click(button)
    fireEvent.click(button)

    // 删除确认走自绘弹窗：点行内按钮只打开弹窗，不会直接发请求
    expect(apiMock.kbDelete).not.toHaveBeenCalled()
    fireEvent.click(await screen.findByRole('button', { name: '删除' }))

    expect(apiMock.kbDelete).toHaveBeenCalledTimes(1)

    // 请求未完成时再点行内删除按钮应被忽略，不会弹第二个确认框
    fireEvent.click(button)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(apiMock.kbDelete).toHaveBeenCalledTimes(1)

    await act(async () => {
      deleteCall.resolve({ ok: true })
      await deleteCall.promise
    })

    await waitFor(() => expect(button).toBeEnabled())
  })
})
