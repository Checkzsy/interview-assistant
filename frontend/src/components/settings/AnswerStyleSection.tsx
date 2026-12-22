import { Loader2, RefreshCw, Sparkles } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'

import {
  api,
  type AnswerStylePreset,
  type PromptMode,
  type PromptPreviewResponse,
  type StyleSuppressionReason,
} from '@/lib/api'
import { updateConfigAndRefresh } from '@/lib/configSync'
import { useInterviewStore } from '@/stores/configStore'
import { Field, SaveStateBadge, Section, useAutoSaveSetting } from './shared'

const PRESET_OPTIONS: { value: AnswerStylePreset; label: string }[] = [
  { value: 'default', label: '默认回答风格' },
  { value: 'concise_conversational', label: '简洁口语' },
  { value: 'structured_star', label: '结构化 STAR' },
  { value: 'technical_deep_dive', label: '技术深挖' },
]

const MODE_OPTIONS: { value: PromptMode; label: string }[] = [
  { value: 'asr_realtime', label: '实时语音提问' },
  { value: 'manual_text', label: '手动文本提问' },
  { value: 'server_screen_code', label: '服务端截屏识题' },
  { value: 'written_exam', label: '笔试模式' },
]

const SUPPRESSION_REASON_LABELS: Record<StyleSuppressionReason, string> = {
  written_exam_override: '全局笔试模式覆盖',
  written_exam: '笔试模式',
  server_screen_code: '服务端截屏识题',
  unsupported_mode: '该模式不支持风格注入',
  source_auto_screen: '自动屏幕感知来源',
  source_manual_image: '图片手动提问来源',
  high_churn: '高频短问题抑制',
  default_preset: '当前为默认风格',
}

const STATIC_EXPLANATION =
  '此预览依据当前设置生成，仅展示后续新回答的提示词模板；已排队或正在生成的回答沿用派发时配置快照。实际逐题是否展示简历/知识库、以及实时高 churn、自动屏幕感知或图片提问等路径是否抑制风格，由答题时上下文决定。'

function modeLabel(mode: PromptMode): string {
  return MODE_OPTIONS.find((m) => m.value === mode)?.label ?? mode
}

export default function AnswerStyleSection() {
  const preset = useInterviewStore((s) => s.config?.answer_style_preset ?? 'default')
  const autoSave = useAutoSaveSetting<Record<string, unknown>>(updateConfigAndRefresh)

  const [previewMode, setPreviewMode] = useState<PromptMode>('manual_text')
  const previewModeRef = useRef<PromptMode>('manual_text')
  const [preview, setPreview] = useState<PromptPreviewResponse | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const requestSeqRef = useRef(0)
  const actionSeqRef = useRef(0)

  const refreshPreview = useCallback(async (mode: PromptMode) => {
    const seq = ++requestSeqRef.current
    setPreviewLoading(true)
    setPreviewError(null)
    try {
      const res = await api.getPromptPreview(mode)
      if (requestSeqRef.current !== seq) return
      if (!res || typeof res.prompt !== 'string' || !Array.isArray(res.suppression_reasons)) {
        throw new Error('提示词预览响应格式无效')
      }
      setPreview(res)
    } catch (err) {
      if (requestSeqRef.current !== seq) return
      setPreview(null)
      setPreviewError(err instanceof Error ? err.message : typeof err === 'string' ? err : '未知错误')
    } finally {
      if (requestSeqRef.current === seq) setPreviewLoading(false)
    }
  }, [])

  useEffect(() => {
    void refreshPreview(previewMode)
  }, [refreshPreview, previewMode])

  const handlePreviewModeChange = (mode: PromptMode) => {
    previewModeRef.current = mode
    setPreviewMode(mode)
  }

  const handlePresetSelect = async (value: AnswerStylePreset) => {
    const actionSeq = ++actionSeqRef.current
    const ok = await autoSave.saveNow({ answer_style_preset: value })
    if (actionSeqRef.current !== actionSeq) return
    if (ok) void refreshPreview(previewModeRef.current)
  }

  const handleReset = async () => {
    const actionSeq = ++actionSeqRef.current
    const ok = await autoSave.saveNow({ answer_style_preset: 'default' })
    if (actionSeqRef.current !== actionSeq) return
    if (ok) {
      useInterviewStore.getState().setToastMessage('已恢复默认回答风格')
      void refreshPreview(previewModeRef.current)
    }
  }

  const saving = autoSave.state === 'saving'

  return (
    <Section
      title="回答风格与提示词模板"
      icon={<Sparkles className="w-3.5 h-3.5" />}
      keywords="回答风格 提示词 风格 模板 STAR 深挖 简洁口语 口语 回答 preset style prompt template"
    >
      <div className="flex justify-end">
        <SaveStateBadge mode="explicit" state={autoSave.state} error={autoSave.error} />
      </div>

      <Field label="回答风格预设" hint="选择后续新回答使用的回答风格，保存后对新的回答生效">
        <div role="group" aria-label="回答风格预设" className="grid grid-cols-2 gap-1.5">
          {PRESET_OPTIONS.map((opt) => {
            const active = preset === opt.value
            return (
              <button
                key={opt.value}
                type="button"
                aria-pressed={active}
                onClick={() => void handlePresetSelect(opt.value)}
                className={`rounded-lg border px-3 py-2 text-xs font-medium transition-colors ${
                  active
                    ? 'border-accent-blue bg-accent-blue/10 text-accent-blue ring-1 ring-accent-blue/30'
                    : 'border-bg-hover bg-bg-tertiary/30 text-text-secondary hover:border-accent-blue/40 hover:text-text-primary'
                }`}
              >
                {opt.label}
              </button>
            )
          })}
        </div>
      </Field>

      <Field label="恢复默认">
        <button
          type="button"
          onClick={() => void handleReset()}
          disabled={preset === 'default' || saving}
          className="rounded-lg border border-bg-hover bg-bg-tertiary/30 px-3 py-1.5 text-xs font-medium text-text-secondary transition-colors hover:border-accent-blue/40 hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-40"
        >
          恢复默认回答风格
        </button>
      </Field>

      <div className="space-y-1.5 pt-1">
        <p className="text-xs font-medium text-text-secondary">提示词模板预览</p>
        <div className="flex items-center gap-2">
          <select
            aria-label="预览模式"
            value={previewMode}
            onChange={(e) => handlePreviewModeChange(e.target.value as PromptMode)}
            className="input-field w-full max-w-[220px]"
          >
            {MODE_OPTIONS.map((m) => (
              <option key={m.value} value={m.value}>
                {m.label}
              </option>
            ))}
          </select>
          <button
            type="button"
            aria-label="刷新预览"
            disabled={previewLoading}
            onClick={() => void refreshPreview(previewMode)}
            className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-bg-hover bg-bg-tertiary/30 text-text-secondary transition-colors hover:border-accent-blue/40 hover:text-text-primary disabled:opacity-40"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${previewLoading ? 'animate-spin' : ''}`} />
          </button>
        </div>
        <p className="text-[10px] leading-relaxed text-text-muted">{STATIC_EXPLANATION}</p>

        {previewLoading && (
          <p role="status" aria-live="polite" className="flex items-center gap-1.5 text-[11px] text-text-muted">
            <Loader2 className="w-3 h-3 animate-spin" />
            正在加载预览…
          </p>
        )}

        {!previewLoading && previewError && (
          <div className="space-y-1.5">
            <p role="alert" className="text-[11px] text-accent-red">预览加载失败：{previewError}</p>
            <button
              type="button"
              onClick={() => void refreshPreview(previewMode)}
              className="rounded-lg border border-accent-red/40 bg-accent-red/10 px-3 py-1 text-xs font-medium text-accent-red transition-colors hover:bg-accent-red/20"
            >
              重试
            </button>
          </div>
        )}

        {!previewLoading && !previewError && preview && (
          <div role="status" aria-live="polite" className="space-y-1.5">
            {preview.global_written_exam_override && (
              <p className="text-[11px] text-accent-amber">
                {`全局笔试模式已覆盖所选模式（请求模式：${modeLabel(preview.requested_mode)}；实际模式：${modeLabel(preview.effective_mode)}）`}
              </p>
            )}
            {!preview.style_applied && preview.suppression_reasons.length > 0 && (
              <p className="text-[11px] text-text-muted">
                本模式未应用所选风格：{preview.suppression_reasons.map((r) => SUPPRESSION_REASON_LABELS[r]).join('、')}
              </p>
            )}
            {preview.resume_redacted && <p className="text-[11px] text-text-muted">简历内容已脱敏占位</p>}
            {preview.kb_redacted && (
              <p className="text-[11px] text-text-muted">知识库内容未在预览中展示（该模式可能按题目检索注入）</p>
            )}
            <pre
              aria-label="提示词模板预览内容"
              className="max-h-64 overflow-auto whitespace-pre-wrap rounded-lg border border-bg-hover bg-bg-tertiary/40 p-2.5 text-[10px] leading-relaxed text-text-secondary"
            >
              {preview.prompt}
            </pre>
          </div>
        )}
      </div>
    </Section>
  )
}
