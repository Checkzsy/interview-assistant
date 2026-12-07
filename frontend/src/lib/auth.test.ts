import { beforeEach, describe, expect, it, vi } from 'vitest'

const STORAGE_KEY = 'ia_auth_token'

async function importAuthWithUrl(path: string) {
  window.history.replaceState({}, '', path)
  vi.resetModules()
  return import('./auth')
}

describe('auth token storage', () => {
  beforeEach(() => {
    sessionStorage.clear()
    localStorage.clear()
    window.history.replaceState({}, '', '/')
  })

  it('persists a URL token to both storages and falls back to localStorage', async () => {
    const auth = await importAuthWithUrl('/?t=query-token')

    expect(sessionStorage.getItem(STORAGE_KEY)).toBe('query-token')
    expect(localStorage.getItem(STORAGE_KEY)).toBe('query-token')
    expect(auth.getAuthToken()).toBe('query-token')
    expect(window.location.search).toBe('')

    sessionStorage.clear()

    expect(auth.getAuthToken()).toBe('query-token')
  })

  it('clears the token from both storages', async () => {
    const auth = await importAuthWithUrl('/#t=hash-token')

    expect(sessionStorage.getItem(STORAGE_KEY)).toBe('hash-token')
    expect(localStorage.getItem(STORAGE_KEY)).toBe('hash-token')

    auth.clearAuthToken()

    expect(sessionStorage.getItem(STORAGE_KEY)).toBeNull()
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
    expect(auth.getAuthToken()).toBeNull()
  })
})
