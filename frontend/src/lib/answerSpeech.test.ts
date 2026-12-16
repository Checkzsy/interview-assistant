import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  isAnswerSpeechSpeaking,
  isSpeechSupported,
  splitSpeechChunks,
  speakAnswer,
  stopAnswerSpeech,
  stripMarkdownForSpeech,
  subscribeAnswerSpeech,
  toggleAnswerSpeech,
} from './answerSpeech'

class FakeUtterance {
  text: string
  lang = ''
  rate = 1
  voice: unknown = null
  onend: (() => void) | null = null
  onerror: (() => void) | null = null
  constructor(text: string) {
    this.text = text
  }
}

describe('answerSpeech', () => {
  const speak = vi.fn()
  const cancel = vi.fn()
  const getVoices = vi.fn(() => [
    { lang: 'en-US', default: true, name: 'English' },
    { lang: 'zh-CN', default: false, name: '中文' },
  ])
  const addEventListener = vi.fn()

  beforeEach(() => {
    vi.stubGlobal('SpeechSynthesisUtterance', FakeUtterance)
    Object.defineProperty(window, 'speechSynthesis', {
      configurable: true,
      value: { speak, cancel, getVoices, addEventListener },
    })
    speak.mockClear()
    cancel.mockClear()
    getVoices.mockClear()
    addEventListener.mockClear()
  })

  afterEach(() => {
    stopAnswerSpeech()
    vi.unstubAllGlobals()
  })

  it('reports support only when synthesis and utterance exist', () => {
    expect(isSpeechSupported()).toBe(true)
    Object.defineProperty(window, 'speechSynthesis', { configurable: true, value: undefined })
    expect(isSpeechSupported()).toBe(false)
  })

  it('strips markdown before speaking', () => {
    expect(stripMarkdownForSpeech('## 标题\n- **重点** 见 [文档](https://x.test)\n`code`')).toBe(
      '标题 重点 见 文档 code',
    )
  })

  it('speaks cleaned text with a Chinese voice and cancels the previous utterance', () => {
    const ok = speakAnswer('qa-1', '## 回答\n**第一点**')
    expect(ok).toBe(true)
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(speak).toHaveBeenCalledTimes(1)
    const utterance = speak.mock.calls[0][0] as FakeUtterance
    expect(utterance.text).toBe('回答 第一点')
    expect(utterance.lang).toBe('zh-CN')
    expect((utterance.voice as { name: string }).name).toBe('中文')
    expect(isAnswerSpeechSpeaking()).toBe(true)
    expect(isAnswerSpeechSpeaking('qa-1')).toBe(true)
    expect(isAnswerSpeechSpeaking('qa-2')).toBe(false)
  })

  it('keeps generic type parameters while stripping known html tags', () => {
    expect(stripMarkdownForSpeech('返回 List<String> 与 Map<K, V>')).toBe('返回 List<String> 与 Map<K, V>')
    expect(stripMarkdownForSpeech('第一行<br/>第二行<b>重点</b>')).toBe('第一行 第二行 重点')
  })

  it('subscribes to voiceschanged so late-loaded voices can be picked', () => {
    speakAnswer('qa-1', '第一点')
    expect(addEventListener).toHaveBeenCalledWith('voiceschanged', expect.any(Function))
  })

  it('notifies subscribers and resets state when speech ends', () => {
    const listener = vi.fn()
    const unsubscribe = subscribeAnswerSpeech(listener)
    speakAnswer('qa-1', '第一点')
    expect(listener).toHaveBeenLastCalledWith('qa-1')
    const utterance = speak.mock.calls[0][0] as FakeUtterance
    utterance.onend?.()
    expect(isAnswerSpeechSpeaking()).toBe(false)
    expect(listener).toHaveBeenLastCalledWith(null)
    unsubscribe()
  })

  it('splits long answers into sentence chunks and continues after each utterance ends', () => {
    const chunks = splitSpeechChunks('第一句。第二句！第三句？')
    expect(chunks).toEqual(['第一句。第二句！第三句？'])
    const long = '这是一个很长的句子。'.repeat(30)
    expect(splitSpeechChunks(long).length).toBeGreaterThan(1)

    speakAnswer('qa-1', long)
    expect(speak).toHaveBeenCalledTimes(1)
    const first = speak.mock.calls[0][0] as FakeUtterance
    first.onend?.()
    expect(speak).toHaveBeenCalledTimes(2)
    const second = speak.mock.calls[1][0] as FakeUtterance
    expect(second.text.length).toBeLessThanOrEqual(180)
    expect(second.text).not.toBe(first.text)
  })

  it('stops only when toggling the active answer key', () => {
    expect(toggleAnswerSpeech('qa-1', '第一点')).toBe(true)
    expect(toggleAnswerSpeech('qa-2', '第二点')).toBe(true)
    expect(isAnswerSpeechSpeaking('qa-2')).toBe(true)
    expect(toggleAnswerSpeech('qa-2', '第二点')).toBe(false)
    expect(cancel).toHaveBeenCalledTimes(3)
    expect(isAnswerSpeechSpeaking()).toBe(false)
  })

  it('does not speak empty text and is a no-op without speech support', () => {
    expect(speakAnswer('qa-1', '   ')).toBe(false)
    Object.defineProperty(window, 'speechSynthesis', { configurable: true, value: undefined })
    expect(speakAnswer('qa-1', '第一点')).toBe(false)
  })
})
