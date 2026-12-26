export const GOOGLE_FONTS_URL = 'https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500&family=Noto+Sans+SC:wght@400;500;600;700&display=swap'

export const DEFERRED_FONTS_LINK_ID = 'deferred-google-fonts'

type Waiter = { active: boolean }
type DeferredDocument = Document & { fonts?: { ready?: Promise<unknown> } }
type Phase = 'idle' | 'waiting' | 'raf' | 'done'

const waiters = new Set<Waiter>()
let phase: Phase = 'idle'
let firstFrame: number | null = null
let secondFrame: number | null = null
let loadListening = false
let visibilityListening = false

function findFontLink() {
  return document.getElementById(DEFERRED_FONTS_LINK_ID)
}

function removeListeners() {
  if (loadListening) {
    window.removeEventListener('load', handleLoad)
    loadListening = false
  }
  if (visibilityListening) {
    document.removeEventListener('visibilitychange', handleVisibilityChange)
    visibilityListening = false
  }
}

function cancelFrames() {
  if (firstFrame !== null) {
    cancelAnimationFrame(firstFrame)
    firstFrame = null
  }
  if (secondFrame !== null) {
    cancelAnimationFrame(secondFrame)
    secondFrame = null
  }
}

function finish() {
  cancelFrames()
  removeListeners()
  waiters.forEach((waiter) => {
    waiter.active = false
  })
  waiters.clear()
  phase = 'done'
}

function appendFontLink() {
  if (findFontLink()) {
    finish()
    return
  }
  try {
    const link = document.createElement('link')
    link.id = DEFERRED_FONTS_LINK_ID
    link.rel = 'stylesheet'
    link.href = GOOGLE_FONTS_URL
    link.addEventListener('error', () => {
      // The system fallback remains usable when the remote stylesheet is unavailable.
    }, { once: true })
    document.head.appendChild(link)
  } catch {
    // Keep the existing font fallback; a failed stylesheet must not block the UI.
  }
  finish()
}

function canSchedule() {
  return document.readyState === 'complete' && document.visibilityState === 'visible'
}

function pauseForVisibility() {
  cancelFrames()
  phase = 'waiting'
}

function schedulePaintFrames() {
  if (phase === 'done' || waiters.size === 0) return
  if (!canSchedule()) {
    phase = 'waiting'
    return
  }
  if (phase === 'raf') return

  phase = 'raf'
  firstFrame = requestAnimationFrame(() => {
    firstFrame = null
    if (phase !== 'raf' || waiters.size === 0) return
    if (!canSchedule()) {
      phase = 'waiting'
      return
    }
    secondFrame = requestAnimationFrame(() => {
      secondFrame = null
      if (phase !== 'raf' || waiters.size === 0) return
      if (!canSchedule()) {
        phase = 'waiting'
        return
      }
      appendFontLink()
    })
  })
}

function handleLoad() {
  schedulePaintFrames()
}

function handleVisibilityChange() {
  if (document.visibilityState !== 'visible') {
    pauseForVisibility()
    return
  }
  schedulePaintFrames()
}

function startScheduling() {
  if (phase === 'done' || waiters.size === 0) return
  if (!loadListening) {
    window.addEventListener('load', handleLoad)
    loadListening = true
  }
  if (!visibilityListening) {
    document.addEventListener('visibilitychange', handleVisibilityChange)
    visibilityListening = true
  }
  phase = 'waiting'
  schedulePaintFrames()
}

export function scheduleDeferredFonts(): () => void {
  if (phase === 'done' || findFontLink()) {
    if (findFontLink()) phase = 'done'
    return () => {}
  }

  const waiter: Waiter = { active: true }
  waiters.add(waiter)

  if (phase === 'idle') {
    startScheduling()
  } else {
    schedulePaintFrames()
  }

  return () => {
    if (!waiter.active) return
    waiter.active = false
    waiters.delete(waiter)
    if (phase === 'done') return
    if (waiters.size === 0) {
      cancelFrames()
      removeListeners()
      phase = 'idle'
    }
  }
}
