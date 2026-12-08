import { describe, test, expect, afterEach, beforeEach, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { DEFAULT_BASE_URL, MY_TASKS_QUERY } from './api'
import { ConnectionProvider, NEEDS_TOKEN_MESSAGE, isAllowedHandoffUrl, useConnection } from './ConnectionContext'
import { memoryBackend, setCacheBackend } from './offlineCache'
import { getOfflineState, resetOfflineStatus } from './offlineStatus'
import { setOutboxBackend } from './outbox'

// mockup.mjs opens the dashboard with #cc-url=...&cc-token=... so it can connect without a
// paste. Anyone else can append the same fragment to a link, so the url it names is only honoured
// when it points at the machine the dashboard is already talking to.
function atOrigin(origin, fn) {
  vi.stubGlobal('location', new URL(origin))
  try {
    return fn()
  } finally {
    vi.unstubAllGlobals()
  }
}

describe('isAllowedHandoffUrl', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  test('accepts loopback, which is what mockup.mjs sends', () => {
    atOrigin('http://127.0.0.1:8788/', () => {
      expect(isAllowedHandoffUrl('http://127.0.0.1:8790')).toBe(true)
      expect(isAllowedHandoffUrl('http://localhost:8790')).toBe(true)
    })
  })

  test('accepts the origin the dashboard is served from, which is how the tailnet reaches it', () => {
    atOrigin('http://cc.tailnet.ts.net/', () => {
      expect(isAllowedHandoffUrl('http://cc.tailnet.ts.net/')).toBe(true)
    })
  })

  test('refuses another host', () => {
    // Accepting this would repoint the dashboard at the attacker, persist it over the saved
    // connection, and keep sending the owner's edits there until they retyped the real URL in Settings.
    atOrigin('http://cc.tailnet.ts.net/', () => {
      expect(isAllowedHandoffUrl('https://attacker.example')).toBe(false)
      expect(isAllowedHandoffUrl('http://127.0.0.1.attacker.example')).toBe(false)
    })
  })

  test('refuses a non-http scheme', () => {
    atOrigin('http://127.0.0.1:8788/', () => {
      expect(isAllowedHandoffUrl('javascript:alert(1)')).toBe(false)
      expect(isAllowedHandoffUrl('data:text/html,x')).toBe(false)
      expect(isAllowedHandoffUrl('file:///etc/passwd')).toBe(false)
    })
  })

  test('refuses anything that is not a url', () => {
    atOrigin('http://127.0.0.1:8788/', () => {
      expect(isAllowedHandoffUrl('')).toBe(false)
      expect(isAllowedHandoffUrl('not a url at all')).toBe(false)
    })
  })
})

// The fragment is read as the module loads, so the module is loaded again with one in place.
describe('the handoff from mockup.mjs', () => {
  async function openWith(fragment) {
    vi.resetModules()
    localStorage.setItem('cc-connection-v1', JSON.stringify({ baseUrl: 'http://127.0.0.1:8788', token: 'old', connected: true }))
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})))
    window.history.replaceState(null, '', `/#${new URLSearchParams(fragment)}`)
    const fresh = await import('./ConnectionContext')
    let ctx = null
    const Probe = () => { ctx = fresh.useConnection(); return null }
    await act(async () => { render(<fresh.ConnectionProvider><Probe /></fresh.ConnectionProvider>) })
    return ctx
  }

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    localStorage.clear()
    window.history.replaceState(null, '', '/')
  })

  test('connects to the server it names, over a saved connection, and leaves the address bar', async () => {
    const ctx = await openWith({ 'cc-url': 'http://127.0.0.1:8790', 'cc-token': 'scratch' })
    expect(ctx.baseUrl).toBe('http://127.0.0.1:8790')
    expect(ctx.token).toBe('scratch')
    expect(window.location.hash).toBe('')
  })

  test('to another host is refused, and the saved connection stays', async () => {
    const ctx = await openWith({ 'cc-url': 'https://attacker.example', 'cc-token': 'scratch' })
    expect(ctx.baseUrl).toBe('http://127.0.0.1:8788')
    expect(ctx.token).toBe('old')
    expect(window.location.hash).toBe('')
  })
})

describe('ConnectionProvider with no saved connection', () => {
  let ctx = null
  function Probe() {
    ctx = useConnection()
    return null
  }

  beforeEach(() => {
    localStorage.clear()
    setCacheBackend(memoryBackend())
    setOutboxBackend(memoryBackend())
    resetOfflineStatus()
    global.fetch = vi.fn()
  })

  afterEach(() => {
    cleanup()
    localStorage.clear()
  })

  test('starts local, and the first server it connects to gets what was made before', async () => {
    render(<ConnectionProvider><Probe /></ConnectionProvider>)
    expect(ctx).toMatchObject({ connected: false, local: true })
    await act(() => ctx.api.createTask({ title: 'Before connecting' }))
    expect(global.fetch).not.toHaveBeenCalled()

    global.fetch.mockResolvedValue({ ok: true, status: 200, text: async () => JSON.stringify({ version: '1', today: '2026-09-26', counts: { inbox: 0 } }) })
    await act(() => ctx.saveSettings('http://cc.test', 'tok'))
    expect(ctx).toMatchObject({ connected: true, local: false })
    expect(ctx.testResult.message).toMatch(/Sending 1 change made before connecting\./)
    expect(getOfflineState().pending).toBe(1)
  })

  test('tasks made after Disconnect from another address are still there after a reload', async () => {
    // Disconnect leaves the old address in the provider, and a reload starts at the default. The
    // local copy must be found under both, or the task vanishes while the banner still counts it.
    const cache = memoryBackend()
    setCacheBackend(cache)
    global.fetch.mockResolvedValue({ ok: true, status: 200, text: async () => JSON.stringify({ version: '1', today: '2026-09-26', counts: { inbox: 0 } }) })
    const { unmount } = render(<ConnectionProvider><Probe /></ConnectionProvider>)
    await act(() => ctx.saveSettings('http://cc.test:9000', 'tok'))
    expect(ctx).toMatchObject({ connected: true, baseUrl: 'http://cc.test:9000' })
    await act(async () => ctx.disconnect())
    expect(ctx).toMatchObject({ connected: false, local: true, baseUrl: 'http://cc.test:9000' })

    // Back on My tasks, which lists first, then a task due today and a comment on it.
    expect((await ctx.api.listTasks(MY_TASKS_QUERY)).tasks).toEqual([])
    let made = null
    await act(async () => { made = (await ctx.api.createTask({ title: 'Made after disconnecting', dueAt: '2026-09-26' })).task })
    await act(() => ctx.api.addComment(made.id, 'a note'))
    expect(getOfflineState().pending).toBe(2)

    // The reload: a fresh provider on the same browser storage, with nothing saved.
    unmount()
    render(<ConnectionProvider><Probe /></ConnectionProvider>)
    expect(ctx).toMatchObject({ local: true, baseUrl: DEFAULT_BASE_URL })
    expect((await ctx.api.listTasks(MY_TASKS_QUERY)).tasks.map((t) => t.id)).toEqual([made.id])
    expect((await ctx.api.getTask(made.id)).comments.map((c) => c.body)).toEqual(['a note'])
    await vi.waitFor(() => expect(getOfflineState().pending).toBe(2))
  })

  test('Connect with no token says what to paste when the server wants one, and keeps the server\'s words for a wrong token', async () => {
    global.fetch.mockResolvedValue({ ok: false, status: 401, text: async () => JSON.stringify({ error: { code: 'Unauthorized', message: 'missing or invalid bearer token' } }) })
    render(<ConnectionProvider><Probe /></ConnectionProvider>)
    await act(() => ctx.saveSettings('http://cc.test', ''))
    expect(ctx.connected).toBe(false)
    expect(ctx.testResult).toEqual({ ok: false, message: NEEDS_TOKEN_MESSAGE })
    expect(global.fetch.mock.calls[0][1].headers.Authorization).toBeUndefined()
    await act(() => ctx.saveSettings('http://cc.test', 'wrong'))
    expect(ctx.testResult).toEqual({ ok: false, message: 'missing or invalid bearer token' })
  })

  test('Connect with no token connects, stores no token, and says how it got in', async () => {
    global.fetch.mockResolvedValue({ ok: true, status: 200, text: async () => JSON.stringify({ version: '1', today: '2026-11-03', counts: { inbox: 2 }, auth: { via: 'tailscale', login: 'owner@example.com' } }) })
    render(<ConnectionProvider><Probe /></ConnectionProvider>)
    await act(() => ctx.saveSettings('https://cc.tailnet.ts.net', ''))
    expect(ctx).toMatchObject({ connected: true, baseUrl: 'https://cc.tailnet.ts.net', token: '' })
    expect(ctx.health.auth).toEqual({ via: 'tailscale', login: 'owner@example.com' })
    expect(ctx.testResult.ok).toBe(true)
    expect(JSON.parse(localStorage.getItem('cc-connection-v1'))).toEqual({ baseUrl: 'https://cc.tailnet.ts.net', token: '', connected: true })
  })

  test('a saved connection that fails its test is not local', async () => {
    localStorage.setItem('cc-connection-v1', JSON.stringify({ baseUrl: 'http://cc.test', token: 'old', connected: true }))
    global.fetch.mockResolvedValue({ ok: false, status: 401, text: async () => JSON.stringify({ error: { code: 'unauthorized', message: 'no' } }) })
    render(<ConnectionProvider><Probe /></ConnectionProvider>)
    await act(() => ctx.saveSettings('http://cc.test', 'wrong'))
    expect(ctx).toMatchObject({ connected: false, local: false })
  })
})

describe('ConnectionProvider opened through the tailnet with nothing saved', () => {
  let ctx = null
  function Probe() {
    ctx = useConnection()
    return null
  }
  const TAILNET = 'https://cc.tailnet.ts.net'
  const healthAnswer = (auth) => ({ ok: true, status: 200, text: async () => JSON.stringify({ version: '1', today: '2026-09-26', counts: { inbox: 0 }, auth }) })

  beforeEach(() => {
    localStorage.clear()
    setCacheBackend(memoryBackend())
    setOutboxBackend(memoryBackend())
    resetOfflineStatus()
    global.fetch = vi.fn()
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  test('connects with no token when the server takes the Tailscale sign-in, and stores none', async () => {
    vi.stubGlobal('location', new URL(`${TAILNET}/`))
    global.fetch.mockResolvedValue(healthAnswer({ via: 'tailscale', login: 'owner@example.com' }))
    render(<ConnectionProvider><Probe /></ConnectionProvider>)
    await vi.waitFor(() => expect(ctx.connected).toBe(true))
    expect(ctx).toMatchObject({ baseUrl: TAILNET, token: '', local: false, testResult: null })
    expect(ctx.health.auth).toEqual({ via: 'tailscale', login: 'owner@example.com' })
    const [url, init] = global.fetch.mock.calls[0]
    expect(url).toBe(`${TAILNET}/api/health`)
    expect(init.headers.Authorization).toBeUndefined()
    expect(JSON.parse(localStorage.getItem('cc-connection-v1'))).toEqual({ baseUrl: TAILNET, token: '', connected: true })
  })

  test('stays local, with no result shown, when the server wants a token', async () => {
    vi.stubGlobal('location', new URL(`${TAILNET}/`))
    global.fetch.mockResolvedValue({ ok: false, status: 401, text: async () => JSON.stringify({ error: { code: 'Unauthorized', message: 'missing or invalid bearer token' } }) })
    render(<ConnectionProvider><Probe /></ConnectionProvider>)
    await vi.waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(ctx.testing).toBe(false))
    expect(ctx).toMatchObject({ connected: false, local: true, testResult: null })
    expect(localStorage.getItem('cc-connection-v1')).toBeNull()
  })

  test('asks nothing on the host itself, where the token is the way in', async () => {
    vi.stubGlobal('location', new URL('http://127.0.0.1:8788/'))
    render(<ConnectionProvider><Probe /></ConnectionProvider>)
    await act(async () => {})
    expect(global.fetch).not.toHaveBeenCalled()
    expect(ctx).toMatchObject({ connected: false, local: true })
  })
})
