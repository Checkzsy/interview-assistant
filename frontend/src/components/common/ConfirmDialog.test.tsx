import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import ConfirmDialog from './ConfirmDialog'

describe('ConfirmDialog', () => {
  it('renders into document.body, not the calling subtree', () => {
    // 回归：祖先节点带 backdrop-filter 时会成为 fixed 定位的 containing block，
    // 遮罩会缩进该容器内而不是铺满视口。portal 到 body 才能摆脱它。
    const { container } = render(
      <div className="backdrop-blur-md">
        <ConfirmDialog open title="删除这条投递记录？" onConfirm={vi.fn()} onCancel={vi.fn()} />
      </div>,
    )

    const blurred = container.querySelector('.backdrop-blur-md')
    expect(blurred).not.toBeNull()
    expect(blurred?.contains(screen.getByRole('dialog'))).toBe(false)
    expect(document.body.contains(screen.getByRole('dialog'))).toBe(true)
  })

  it('renders nothing while closed', () => {
    render(<ConfirmDialog open={false} title="标题" onConfirm={vi.fn()} onCancel={vi.fn()} />)

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('traps Tab focus inside the dialog and restores focus on close', async () => {
    const opener = document.createElement('button')
    opener.textContent = 'opener'
    document.body.appendChild(opener)
    opener.focus()

    const { rerender } = render(
      <ConfirmDialog open title="确认" onConfirm={vi.fn()} onCancel={vi.fn()} />,
    )

    const cancelButton = screen.getByRole('button', { name: '取消' })
    const confirmButton = screen.getByRole('button', { name: '确认' })
    await waitFor(() => expect(document.activeElement).toBe(cancelButton))

    fireEvent.keyDown(cancelButton, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(confirmButton)

    fireEvent.keyDown(confirmButton, { key: 'Tab' })
    expect(document.activeElement).toBe(cancelButton)

    rerender(
      <ConfirmDialog open={false} title="确认" onConfirm={vi.fn()} onCancel={vi.fn()} />,
    )
    expect(document.activeElement).toBe(opener)
    opener.remove()
  })
})
