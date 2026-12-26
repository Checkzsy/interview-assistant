import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const FONT_URL = 'https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500&family=Noto+Sans+SC:wght@400;500;600;700&display=swap'

let frames: Map<number, FrameRequestCallback>
let nextFrameId: number

async function loadDeferredFonts() {
  vi.resetModules()
  return import('./deferredFonts')
}

function setReadyState(state: DocumentReadyState) {
  Object.defineProperty(document, 'readyState', { configurable: true, get: () => state })
}

function setVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
}

function flushFrame() {
  const next = frames.entries().next().value as [number, FrameRequestCallback] | undefined
  expect(next).toBeDefined()
  frames.delete(next![0])
  next![1](performance.now())
}

function fontLinks() {
  return document.head.querySelectorAll(`#${'deferred-google-fonts'}`)
}

beforeEach(() => {
  document.head.innerHTML = ''
  setReadyState('loading')
  setVisibility('visible')
  frames = new Map()
  nextFrameId = 1
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    const id = nextFrameId++
    frames.set(id, callback)
    return id
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    frames.delete(id)
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  document.head.innerHTML = ''
})

describe('deferredFonts', () => {
  it('waits for load, visibility, and two animation frames before adding the original stylesheet', async () => {
    setVisibility('hidden')
    const { scheduleDeferredFonts } = await loadDeferredFonts()

    const cancel = scheduleDeferredFonts()
    expect(fontLinks()).toHaveLength(0)
    expect(frames.size).toBe(0)

    setReadyState('complete')
    window.dispatchEvent(new Event('load'))
    expect(frames.size).toBe(0)

    setVisibility('visible')
    document.dispatchEvent(new Event('visibilitychange'))
    expect(frames.size).toBe(1)
    flushFrame()
    expect(fontLinks()).toHaveLength(0)
    expect(frames.size).toBe(1)

    flushFrame()
    const link = document.head.querySelector('#deferred-google-fonts') as HTMLLinkElement | null
    expect(link).not.toBeNull()
    expect(link?.rel).toBe('stylesheet')
    expect(link?.getAttribute('href')).toBe(FONT_URL)
    expect(frames.size).toBe(0)
    cancel()
  })

  it('schedules immediately when load already completed and the document is visible', async () => {
    setReadyState('complete')
    const { scheduleDeferredFonts } = await loadDeferredFonts()

    scheduleDeferredFonts()
    expect(frames.size).toBe(1)
    flushFrame()
    expect(fontLinks()).toHaveLength(0)
    flushFrame()
    expect(fontLinks()).toHaveLength(1)
  })

  it('pauses the frame sequence if the document becomes hidden and resumes when visible', async () => {
    setReadyState('complete')
    const { scheduleDeferredFonts } = await loadDeferredFonts()

    scheduleDeferredFonts()
    setVisibility('hidden')
    document.dispatchEvent(new Event('visibilitychange'))
    expect(frames.size).toBe(0)

    setVisibility('visible')
    document.dispatchEvent(new Event('visibilitychange'))
    expect(frames.size).toBe(1)
    flushFrame()
    flushFrame()
    expect(fontLinks()).toHaveLength(1)
  })

  it('cancels pending listeners and frames on cleanup', async () => {
    const { scheduleDeferredFonts } = await loadDeferredFonts()

    const cancel = scheduleDeferredFonts()
    cancel()
    setReadyState('complete')
    window.dispatchEvent(new Event('load'))
    expect(frames.size).toBe(0)

    setReadyState('complete')
    const secondCancel = scheduleDeferredFonts()
    flushFrame()
    secondCancel()
    expect(frames.size).toBe(0)
    setReadyState('complete')
    window.dispatchEvent(new Event('load'))
    expect(fontLinks()).toHaveLength(0)
  })

  it('survives StrictMode setup, cleanup, and setup again', async () => {
    const { scheduleDeferredFonts } = await loadDeferredFonts()

    const firstCancel = scheduleDeferredFonts()
    firstCancel()
    const secondCancel = scheduleDeferredFonts()
    setReadyState('complete')
    window.dispatchEvent(new Event('load'))
    flushFrame()
    flushFrame()
    expect(fontLinks()).toHaveLength(1)
    secondCancel()
  })

  it('deduplicates concurrent schedules and never removes an installed shared stylesheet', async () => {
    setReadyState('complete')
    const { scheduleDeferredFonts } = await loadDeferredFonts()

    const cancelFirst = scheduleDeferredFonts()
    const cancelSecond = scheduleDeferredFonts()
    expect(frames.size).toBe(1)
    flushFrame()
    flushFrame()
    expect(fontLinks()).toHaveLength(1)

    cancelFirst()
    cancelSecond()
    expect(fontLinks()).toHaveLength(1)
  })

  it('keeps fallback usable and does not retry when the stylesheet fails', async () => {
    setReadyState('complete')
    const { scheduleDeferredFonts } = await loadDeferredFonts()

    scheduleDeferredFonts()
    flushFrame()
    flushFrame()
    const link = fontLinks()[0]
    expect(link).toBeDefined()

    expect(() => link.dispatchEvent(new Event('error'))).not.toThrow()
    expect(fontLinks()).toHaveLength(1)
    expect(frames.size).toBe(0)

    const laterCancel = scheduleDeferredFonts()
    expect(frames.size).toBe(0)
    expect(fontLinks()).toHaveLength(1)
    laterCancel()
  })
})
