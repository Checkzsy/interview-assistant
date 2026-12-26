import fs from 'node:fs'
import path from 'node:path'
import { test, expect } from '@playwright/test'
import { installMocks, COMMON_WS_BOOTSTRAP } from './fixtures/setup.mjs'

const FONT_URL =
  'https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500&family=Noto+Sans+SC:wght@400;500;600;700&display=swap'

const FALLBACK_FONT_CSS = `
@font-face { font-family: 'Plus Jakarta Sans'; font-weight: 400; font-display: swap; src: local('Plus Jakarta Sans'); }
@font-face { font-family: 'Plus Jakarta Sans'; font-weight: 500; font-display: swap; src: local('Plus Jakarta Sans'); }
@font-face { font-family: 'Plus Jakarta Sans'; font-weight: 600; font-display: swap; src: local('Plus Jakarta Sans'); }
@font-face { font-family: 'Plus Jakarta Sans'; font-weight: 700; font-display: swap; src: local('Plus Jakarta Sans'); }
@font-face { font-family: 'JetBrains Mono'; font-weight: 400; font-display: swap; src: local('JetBrains Mono'); }
@font-face { font-family: 'JetBrains Mono'; font-weight: 500; font-display: swap; src: local('JetBrains Mono'); }
@font-face { font-family: 'Noto Sans SC'; font-weight: 400; font-display: swap; src: local('Noto Sans SC'); }
@font-face { font-family: 'Noto Sans SC'; font-weight: 500; font-display: swap; src: local('Noto Sans SC'); }
@font-face { font-family: 'Noto Sans SC'; font-weight: 600; font-display: swap; src: local('Noto Sans SC'); }
@font-face { font-family: 'Noto Sans SC'; font-weight: 700; font-display: swap; src: local('Noto Sans SC'); }
`

function fontCss() {
  return process.env.PHASEB_FONT_CSS_FILE
    ? fs.readFileSync(process.env.PHASEB_FONT_CSS_FILE, 'utf8')
    : FALLBACK_FONT_CSS
}

async function screenshotIfConfigured(page, name) {
  const dir = process.env.PHASEB_SCREENSHOT_DIR
  if (!dir) return
  fs.mkdirSync(dir, { recursive: true })
  await page.screenshot({ path: path.join(dir, `${name}.png`) })
}

test.describe('startup loading', () => {
  test('defers the global font stylesheet until after load and two paint frames', async ({ context, page }) => {
    const fontRequests = []
    await installMocks(context, { messages: COMMON_WS_BOOTSTRAP })
    await context.addInitScript(() => {
      const state = { loadAt: null, linkAt: null, framesAfterLoad: 0, linkState: null }
      window.__phasebStartup = state
      const nativeRaf = window.requestAnimationFrame.bind(window)
      window.requestAnimationFrame = (callback) => nativeRaf((timestamp) => {
        if (state.loadAt !== null) state.framesAfterLoad += 1
        callback(timestamp)
      })
      window.addEventListener('load', () => {
        state.loadAt = performance.now()
      })
      const observe = () => {
        const observer = new MutationObserver(() => {
          const link = document.getElementById('deferred-google-fonts')
          if (link && state.linkAt === null) {
            state.linkAt = performance.now()
            state.linkState = {
              readyState: document.readyState,
              visibilityState: document.visibilityState,
            }
          }
        })
        observer.observe(document.documentElement, { childList: true, subtree: true })
      }
      if (document.documentElement) observe()
      else document.addEventListener('DOMContentLoaded', observe, { once: true })
    })

    await page.route('https://fonts.googleapis.com/**', async (route) => {
      fontRequests.push(route.request().url())
      await route.fulfill({ status: 200, contentType: 'text/css', body: 'body {}' })
    })

    await page.goto('/')
    await expect(page.getByRole('heading', { name: 'Peanuts DS' })).toBeVisible({ timeout: 5000 })
    await expect.poll(() => fontRequests.length).toBe(1)

    expect(fontRequests[0]).toBe(FONT_URL)
    const linkInfo = await page.evaluate(() => {
      const link = document.getElementById('deferred-google-fonts')
      const state = window.__phasebStartup
      return {
        href: link?.getAttribute('href') ?? null,
        loadAt: state.loadAt,
        linkAt: state.linkAt,
        framesAfterLoad: state.framesAfterLoad,
        linkState: state.linkState,
      }
    })
    expect(linkInfo.href).toBe(FONT_URL)
    expect(linkInfo.loadAt).not.toBeNull()
    expect(linkInfo.linkAt).not.toBeNull()
    expect(linkInfo.linkAt).toBeGreaterThanOrEqual(linkInfo.loadAt)
    expect(linkInfo.framesAfterLoad).toBeGreaterThanOrEqual(2)
    expect(linkInfo.linkState).toEqual({ readyState: 'complete', visibilityState: 'visible' })
  })

  test('keeps the main UI operable while font CSS is held and after it fails', async ({ context, page }) => {
    const pageErrors = []
    let heldRoute = null
    let resolveRequested
    const fontRequested = new Promise((resolve) => { resolveRequested = resolve })
    page.on('pageerror', (error) => pageErrors.push(error.message))

    await installMocks(context, { messages: COMMON_WS_BOOTSTRAP })
    await page.route('https://fonts.googleapis.com/**', (route) => {
      heldRoute = route
      resolveRequested()
    })

    await page.goto('/', { waitUntil: 'load', timeout: 10000 })
    await expect(page.getByRole('heading', { name: 'Peanuts DS' })).toBeVisible({ timeout: 5000 })
    await fontRequested

    const settingsDialog = page.getByRole('dialog', { name: '设置中心' })
    const settingsButton = page.getByRole('button', { name: '打开设置' })
    await settingsButton.click()
    await expect(settingsDialog).toBeVisible()
    await settingsDialog.getByRole('button', { name: '关闭', exact: true }).click()
    await expect(settingsDialog).toHaveCount(0)

    await heldRoute.abort('failed')
    await page.waitForTimeout(100)

    await settingsButton.click()
    await expect(settingsDialog).toBeVisible()
    await settingsDialog.getByRole('button', { name: '关闭', exact: true }).click()
    expect(pageErrors).toEqual([])
  })

  test('applies the original font CSS rules and final font-family stack on normal load', async ({ context, page }) => {
    const expectedWeights = {
      'Plus Jakarta Sans': ['400', '500', '600', '700'],
      'JetBrains Mono': ['400', '500'],
      'Noto Sans SC': ['400', '500', '600', '700'],
    }
    const expectedFamilies = Object.keys(expectedWeights)
    const fontRequests = []
    let releaseCss
    const cssGate = new Promise((resolve) => { releaseCss = resolve })
    let resolveRequested
    const fontRequested = new Promise((resolve) => { resolveRequested = resolve })

    await installMocks(context, { messages: COMMON_WS_BOOTSTRAP })
    await page.route('https://fonts.googleapis.com/**', async (route) => {
      fontRequests.push(route.request().url())
      resolveRequested()
      await cssGate
      await route.fulfill({ status: 200, contentType: 'text/css', body: fontCss() })
    })

    await page.goto('/', { waitUntil: 'load' })
    await expect(page.getByRole('heading', { name: 'Peanuts DS' })).toBeVisible({ timeout: 5000 })
    await fontRequested

    const readFontState = () => page.evaluate(() => {
      const code = document.createElement('code')
      document.body.appendChild(code)
      const codeFamily = getComputedStyle(code).fontFamily
      code.remove()
      return {
        bodyFamily: getComputedStyle(document.body).fontFamily,
        codeFamily,
        faces: [...document.fonts].map((face) => ({
          family: face.family.replace(/^["']|["']$/g, ''),
          weight: String(face.weight),
          display: face.display,
        })),
      }
    })

    const before = await readFontState()
    expect(before.faces.filter((face) => expectedFamilies.includes(face.family))).toHaveLength(0)
    expect(before.bodyFamily).toContain('Plus Jakarta Sans')
    expect(before.codeFamily).toContain('JetBrains Mono')
    await screenshotIfConfigured(page, 'font-before')

    releaseCss()
    await expect.poll(async () => {
      const state = await readFontState()
      return expectedFamilies.every((family) => state.faces.some((face) => face.family === family))
    }, { timeout: 5000 }).toBe(true)

    const after = await readFontState()
    expect(fontRequests).toEqual([FONT_URL])
    for (const [family, weights] of Object.entries(expectedWeights)) {
      const faces = after.faces.filter((face) => face.family === family)
      for (const weight of weights) {
        expect(faces.some((face) => face.weight === weight)).toBe(true)
      }
      expect(faces.every((face) => face.display === 'swap')).toBe(true)
    }
    expect(after.bodyFamily).toBe(before.bodyFamily)
    expect(after.codeFamily).toBe(before.codeFamily)
    expect(after.bodyFamily).toContain('Plus Jakarta Sans')
    expect(after.codeFamily).toContain('JetBrains Mono')
    await screenshotIfConfigured(page, 'font-after')
  })

  test('loads PreferencesTab only after the settings drawer is opened', async ({ context, page }) => {
    const requests = []
    page.on('request', (request) => requests.push(request.url()))
    await installMocks(context, { messages: COMMON_WS_BOOTSTRAP })
    await page.route('https://fonts.googleapis.com/**', (route) => route.fulfill({
      status: 200,
      contentType: 'text/css',
      body: 'body {}',
    }))

    await page.goto('/')
    await expect(page.getByRole('heading', { name: 'Peanuts DS' })).toBeVisible({ timeout: 5000 })
    await page.waitForTimeout(150)
    expect(requests.some((url) => /\/assets\/PreferencesTab-[^/]+\.js$/.test(url))).toBe(false)

    await page.getByRole('button', { name: '打开设置' }).click()
    const dialog = page.getByRole('dialog', { name: '设置中心' })
    await expect(dialog).toBeVisible()
    await dialog.getByRole('button', { name: '常用', exact: true }).click()
    await expect(dialog.getByTestId('settings-drawer-content').getByText('常用偏好', { exact: true })).toBeVisible({ timeout: 5000 })
    expect(requests.some((url) => /\/assets\/PreferencesTab-[^/]+\.js$/.test(url))).toBe(true)
  })
})
