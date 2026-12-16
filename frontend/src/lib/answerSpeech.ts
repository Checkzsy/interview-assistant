export type AnswerSpeechListener = (speakingKey: string | null) => void

const MAX_CHUNK_CHARS = 180

let activeKey: string | null = null
let generation = 0
let voicesBoundTo: SpeechSynthesis | null = null
let cachedVoices: SpeechSynthesisVoice[] = []
const listeners = new Set<AnswerSpeechListener>()

function getSynthesis(): SpeechSynthesis | null {
  if (typeof window === 'undefined') return null
  return typeof window.speechSynthesis !== 'undefined' ? window.speechSynthesis : null
}

function notify() {
  const key = activeKey
  listeners.forEach((listener) => listener(key))
}

function setActiveKey(next: string | null) {
  if (activeKey === next) return
  activeKey = next
  notify()
}

function refreshVoices(synth: SpeechSynthesis) {
  try {
    cachedVoices = typeof synth.getVoices === 'function' ? synth.getVoices() : []
  } catch {
    cachedVoices = []
  }
}

function bindVoicesChanged(synth: SpeechSynthesis) {
  if (voicesBoundTo === synth || typeof synth.addEventListener !== 'function') return
  voicesBoundTo = synth
  synth.addEventListener('voiceschanged', () => refreshVoices(synth))
  refreshVoices(synth)
}

export function isSpeechSupported(): boolean {
  return getSynthesis() !== null && typeof SpeechSynthesisUtterance !== 'undefined'
}

export function isAnswerSpeechSpeaking(key?: string): boolean {
  if (key === undefined) return activeKey !== null
  return activeKey === key
}

export function subscribeAnswerSpeech(listener: AnswerSpeechListener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function stripMarkdownForSpeech(markdown: string): string {
  return markdown
    .replace(/```[a-zA-Z0-9_-]*\n?/g, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+[.)]\s+/gm, '')
    .replace(/[*_~]{1,3}/g, '')
    .replace(/^\s*[-*_]{3,}\s*$/gm, '')
    .replace(/<\/?(?:br|p|div|span|strong|em|b|i|u|s|code|pre|ul|ol|li|a|h[1-6]|blockquote|hr|table|thead|tbody|tr|td|th)(?:\s[^>]*)?\/?>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function pickVoice(voices: SpeechSynthesisVoice[], lang: string): SpeechSynthesisVoice | null {
  if (!voices.length) return null
  const normalized = lang.toLowerCase()
  const prefix = normalized.split('-')[0]
  const exact = voices.find((voice) => voice.lang.toLowerCase() === normalized)
  if (exact) return exact
  const sameLanguage = voices.find((voice) => voice.lang.toLowerCase().startsWith(prefix))
  if (sameLanguage) return sameLanguage
  return voices.find((voice) => voice.default) ?? voices[0] ?? null
}

export function splitSpeechChunks(text: string): string[] {
  const sentences = text.match(/[^。！？!?\n]+[。！？!?\n]*/g) ?? [text]
  const chunks: string[] = []
  let current = ''

  const flush = () => {
    const trimmed = current.trim()
    if (trimmed) chunks.push(trimmed)
    current = ''
  }

  for (const sentence of sentences) {
    let rest = sentence.trim()
    while (rest.length > MAX_CHUNK_CHARS) {
      flush()
      chunks.push(rest.slice(0, MAX_CHUNK_CHARS))
      rest = rest.slice(MAX_CHUNK_CHARS)
    }
    if (!rest) continue
    const separator = current && /[A-Za-z0-9]$/.test(current) && /^[A-Za-z0-9]/.test(rest) ? ' ' : ''
    if (current && (current + separator + rest).length > MAX_CHUNK_CHARS) flush()
    current = current ? `${current}${separator}${rest}` : rest
  }
  flush()
  return chunks
}

export function speakAnswer(key: string, text: string, options?: { lang?: string }): boolean {
  const synth = getSynthesis()
  if (!synth || typeof SpeechSynthesisUtterance === 'undefined') return false
  const cleaned = stripMarkdownForSpeech(text)
  if (!cleaned) return false

  const chunks = splitSpeechChunks(cleaned)
  if (!chunks.length) return false

  const lang = options?.lang ?? 'zh-CN'
  const runGeneration = ++generation
  try {
    synth.cancel()
  } catch {
    // ignore synthesis cancel failures
  }
  bindVoicesChanged(synth)
  const pickCurrentVoice = () => {
    refreshVoices(synth)
    return pickVoice(cachedVoices, lang)
  }
  setActiveKey(key)

  let index = 0
  const finish = () => {
    if (runGeneration !== generation) return
    setActiveKey(null)
  }
  const speakNext = () => {
    if (runGeneration !== generation) return
    if (index >= chunks.length) {
      finish()
      return
    }
    const utterance = new SpeechSynthesisUtterance(chunks[index])
    index += 1
    utterance.lang = lang
    const voice = pickCurrentVoice()
    if (voice) utterance.voice = voice
    utterance.onend = () => {
      if (runGeneration === generation) speakNext()
    }
    utterance.onerror = () => {
      if (runGeneration === generation) finish()
    }
    try {
      synth.speak(utterance)
    } catch {
      finish()
    }
  }
  speakNext()
  return true
}

export function stopAnswerSpeech(): void {
  generation += 1
  const synth = getSynthesis()
  if (synth) {
    try {
      synth.cancel()
    } catch {
      // ignore synthesis cancel failures
    }
  }
  setActiveKey(null)
}

export function toggleAnswerSpeech(key: string, text: string, options?: { lang?: string }): boolean {
  if (activeKey === key) {
    stopAnswerSpeech()
    return false
  }
  return speakAnswer(key, text, options)
}
