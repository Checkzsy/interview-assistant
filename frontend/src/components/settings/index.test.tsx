import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import SettingsDrawer from './index'
import { useInterviewStore } from '@/stores/configStore'

const preferencesImport = vi.hoisted(() => ({ loaded: false }))
vi.mock('./PreferencesTab', async () => {
  const actual = await vi.importActual<typeof import('./PreferencesTab')>('./PreferencesTab')
  preferencesImport.loaded = true
  return actual
})

describe('SettingsDrawer', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
      configurable: true,
      get: () => 120,
    })
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get: () => 32,
    })
    HTMLElement.prototype.getClientRects = vi.fn(() => [{ width: 120, height: 32 }] as any)

    useInterviewStore.setState({
      settingsOpen: true,
      settingsDrawerTab: 'config',
      config: {
        stt_provider: 'whisper',
        whisper_model: 'base',
        whisper_language: 'auto',
        whisper_preload: false,
        doubao_stt_app_id: '',
        doubao_stt_access_token: '',
        doubao_stt_api_key: '',
        doubao_stt_resource_id: '',
        doubao_stt_boosting_table_id: '',
        generic_stt_api_base_url: '',
        generic_stt_api_key: '',
        generic_stt_model: '',
        generic_stt_custom_headers: '',
        candidate_asr_enabled: false,
        candidate_stt_provider: 'whisper',
        candidate_whisper_model: '',
        candidate_whisper_language: '',
        candidate_remote_stt_enabled: false,
        candidate_context_enabled: true,
        candidate_context_wait_ms: 200,
        candidate_context_max_chars: 900,
        candidate_context_min_chars: 6,
        candidate_streaming_asr_enabled: true,
        candidate_streaming_asr_interval_ms: 1500,
        candidate_mic_compatibility_mode: true,
        silence_threshold: 0.01,
        silence_duration: 1.2,
        transcription_min_sig_chars: 2,
        assist_transcription_merge_gap_sec: 2,
        assist_transcription_merge_max_sec: 12,
        assist_high_churn_short_answer: false,
        auto_detect: true,
      },
      options: {
        stt_providers: ['whisper', 'doubao', 'generic'],
        whisper_models: ['tiny', 'base'],
      },
    } as any)
  })

  it('loads PreferencesTab only when the general tab is opened', async () => {
    preferencesImport.loaded = false
    useInterviewStore.setState({ settingsOpen: false, settingsDrawerTab: 'general' })

    render(<SettingsDrawer />)
    expect(preferencesImport.loaded).toBe(false)
    expect(screen.queryByText('常用偏好')).not.toBeInTheDocument()

    await act(async () => {
      useInterviewStore.setState({ settingsOpen: true, settingsDrawerTab: 'config' })
    })
    expect(preferencesImport.loaded).toBe(false)

    await act(async () => {
      useInterviewStore.setState({ settingsDrawerTab: 'general' })
    })
    expect(await screen.findByText('常用偏好', {}, { timeout: 5000 })).toBeInTheDocument()
    expect(preferencesImport.loaded).toBe(true)
  })

  it('keeps focus on the active field when dirty state changes', async () => {
    const outsideButton = document.createElement('button')
    outsideButton.textContent = 'outside'
    document.body.appendChild(outsideButton)
    outsideButton.focus()

    render(<SettingsDrawer />)

    const modelSelect = await screen.findByTestId('main-whisper-model')
    modelSelect.focus()
    fireEvent.change(modelSelect, { target: { value: 'tiny' } })

    await waitFor(() => {
      expect(screen.getAllByText('有未保存更改').length).toBeGreaterThan(0)
    })
    expect(document.activeElement).not.toBe(outsideButton)
    expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(true)

    outsideButton.remove()
  })

  it('restores focus to the opener after dirty state changes and close is confirmed', async () => {
    const outsideButton = document.createElement('button')
    outsideButton.textContent = 'outside'
    document.body.appendChild(outsideButton)
    outsideButton.focus()

    render(<SettingsDrawer />)

    const modelSelect = await screen.findByTestId('main-whisper-model')
    fireEvent.change(modelSelect, { target: { value: 'tiny' } })
    await waitFor(() => {
      expect(screen.getAllByText('有未保存更改').length).toBeGreaterThan(0)
    })

    fireEvent.click(screen.getByRole('button', { name: '关闭' }))

    // 未保存改动改由自绘确认框接管，不再是 window.confirm
    const dialog = await screen.findByRole('dialog', { name: '关闭前放弃未保存的更改？' })
    fireEvent.click(within(dialog).getByRole('button', { name: '放弃并关闭' }))

    await waitFor(() => {
      expect(document.activeElement).toBe(outsideButton)
    })
    outsideButton.remove()
  })

  it('asks before switching tabs with unsaved explicit settings', async () => {
    render(<SettingsDrawer />)

    const modelSelect = await screen.findByTestId('main-whisper-model')
    fireEvent.change(modelSelect, { target: { value: 'tiny' } })
    await waitFor(() => {
      expect(screen.getAllByText('有未保存更改').length).toBeGreaterThan(0)
    })

    fireEvent.click(screen.getByRole('button', { name: /模型/ }))

    const dialog = await screen.findByRole('dialog', { name: '切换前放弃未保存的更改？' })
    // 选「继续编辑」应留在原 Tab
    fireEvent.click(within(dialog).getByRole('button', { name: '继续编辑' }))

    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '切换前放弃未保存的更改？' })).not.toBeInTheDocument()
    })
    expect(screen.getByText('语音链路')).toBeInTheDocument()
  })

  it('yields its focus trap and Escape handler to a portaled modal above it', async () => {
    render(<SettingsDrawer />)

    const modelSelect = await screen.findByTestId('main-whisper-model')
    fireEvent.change(modelSelect, { target: { value: 'tiny' } })
    await waitFor(() => {
      expect(screen.getAllByText('有未保存更改').length).toBeGreaterThan(0)
    })

    const portalModal = document.createElement('div')
    portalModal.setAttribute('role', 'dialog')
    portalModal.setAttribute('aria-modal', 'true')
    const portalButton = document.createElement('button')
    portalButton.textContent = 'portal action'
    portalModal.appendChild(portalButton)
    document.body.appendChild(portalModal)
    portalButton.focus()

    fireEvent.keyDown(portalButton, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: '关闭前放弃未保存的更改？' })).not.toBeInTheDocument()

    fireEvent.keyDown(portalButton, { key: 'Tab' })
    expect(document.activeElement).toBe(portalButton)

    portalModal.remove()
  })

  it('shows explicit unsaved sections in the drawer header', async () => {
    render(<SettingsDrawer />)

    const modelSelect = await screen.findByTestId('main-whisper-model')
    fireEvent.change(modelSelect, { target: { value: 'tiny' } })

    expect(await screen.findByText('未保存：语音配置')).toBeInTheDocument()
  })
})

describe('SettingsDrawer mobile scrolling', () => {
  it('scrolls its content and reserves the bottom safe area', async () => {
    render(<SettingsDrawer />)

    const content = await screen.findByTestId('settings-drawer-content')
    expect(content.className).toContain('overflow-y-auto')
    expect(content.className).toContain('env(safe-area-inset-bottom)')
  })
})
