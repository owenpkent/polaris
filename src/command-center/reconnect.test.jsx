import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react'
import { markOffline, markOnline, resetOfflineStatus } from './offlineStatus'

let connection
const resumeHandlers = new Set()
const abortReads = vi.fn()

vi.mock('./ConnectionContext', () => ({ useConnection: () => connection }))
vi.mock('./useMirrorWarm', () => ({ useMirrorWarm: () => {} }))
vi.mock('./nativeApp', () => ({
  isNativeApp: () => false,
  subscribeAppResume: (cb) => {
    resumeHandlers.add(cb)
    return () => resumeHandlers.delete(cb)
  },
}))
vi.mock('./api', async (importOriginal) => ({ ...(await importOriginal()), abortReads: () => abortReads() }))

const { OFFLINE_POLL_MS, PROBE_TIMEOUT_MS, reconnectNow, subscribeRefresh, useReconnect } = await import('./reconnect')
const { default: OfflineBanner } = await import('../OfflineBanner')

function setHidden(value) {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => value })
}

function deferred() {
  let resolve
  const promise = new Promise((r) => { resolve = r })
  return { promise, resolve }
}

let api

beforeEach(() => {
  api = { getEvents: vi.fn().mockResolvedValue({ headId: 1 }) }
  connection = { connected: true, local: false, baseUrl: 'http://x', token: 'tok', api }
  resumeHandlers.clear()
  abortReads.mockClear()
  resetOfflineStatus()
  setHidden(false)
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  setHidden(false)
})

describe('reconnectNow', () => {
  test('calls made while one is running share it', async () => {
    markOffline()
    const answer = deferred()
    api.getEvents.mockReturnValue(answer.promise)
    const first = reconnectNow(api)
    const second = reconnectNow(api)
    expect(second).toBe(first)
    expect(api.getEvents).toHaveBeenCalledTimes(1)
    answer.resolve({})
    await first
    // A finished run is not remembered: the next call asks again.
    await reconnectNow(api)
    expect(api.getEvents).toHaveBeenCalledTimes(2)
  })

  test('offline: frees the reads in flight, probes with the short timeout, and says whether it answered', async () => {
    markOffline()
    api.getEvents.mockImplementation(async () => { markOnline() })
    const refreshed = vi.fn()
    const unsubscribe = subscribeRefresh(refreshed)

    expect(await reconnectNow(api)).toBe(true)
    expect(abortReads).toHaveBeenCalledTimes(1)
    expect(api.getEvents).toHaveBeenCalledWith(undefined, 1, { timeoutMs: PROBE_TIMEOUT_MS })
    // Offline to online already tells every view to reload (useEventRefresh), so no signal.
    expect(refreshed).not.toHaveBeenCalled()
    unsubscribe()
  })

  test('offline and still unreachable: false, and nothing is refreshed', async () => {
    markOffline()
    api.getEvents.mockImplementation(async () => { markOffline(); throw new Error('network_error') })
    const refreshed = vi.fn()
    const unsubscribe = subscribeRefresh(refreshed)
    expect(await reconnectNow(api)).toBe(false)
    expect(refreshed).not.toHaveBeenCalled()
    unsubscribe()
  })

  test('online all along: no reads are aborted, it answers true and asks the views to refresh', async () => {
    const refreshed = vi.fn()
    const unsubscribe = subscribeRefresh(refreshed)
    expect(await reconnectNow(api)).toBe(true)
    expect(abortReads).not.toHaveBeenCalled()
    expect(refreshed).toHaveBeenCalledTimes(1)
    unsubscribe()
  })

  test('an error answer from the server still means it is there', async () => {
    markOffline()
    api.getEvents.mockImplementation(async () => { markOnline(); throw new Error('Request failed (401)') })
    expect(await reconnectNow(api)).toBe(true)
  })
})

describe('useReconnect', () => {
  test('probes when the network comes back, only while offline', async () => {
    renderHook(() => useReconnect())
    await act(async () => { window.dispatchEvent(new Event('online')) })
    expect(api.getEvents).not.toHaveBeenCalled()

    act(() => markOffline())
    await act(async () => { window.dispatchEvent(new Event('online')) })
    expect(api.getEvents).toHaveBeenCalledTimes(1)
    // The route may have changed, so reads started on the old one are let go.
    expect(abortReads).toHaveBeenCalledTimes(1)
  })

  test('probes when the page becomes visible, not when it is hidden', async () => {
    markOffline()
    renderHook(() => useReconnect())
    setHidden(true)
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(api.getEvents).not.toHaveBeenCalled()

    setHidden(false)
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(api.getEvents).toHaveBeenCalledTimes(1)
  })

  test('probes when the Android app resumes, only while offline', async () => {
    renderHook(() => useReconnect())
    await act(async () => { resumeHandlers.forEach((cb) => cb()) })
    expect(api.getEvents).not.toHaveBeenCalled()

    act(() => markOffline())
    await act(async () => { resumeHandlers.forEach((cb) => cb()) })
    expect(api.getEvents).toHaveBeenCalledTimes(1)
  })

  test('probes on an interval while offline and visible, never while hidden', async () => {
    vi.useFakeTimers()
    markOffline()
    renderHook(() => useReconnect())
    await act(async () => { await vi.advanceTimersByTimeAsync(OFFLINE_POLL_MS) })
    expect(api.getEvents).toHaveBeenCalledTimes(1)
    // The timed check leaves reads in flight alone: on a slow link one may be about to answer.
    expect(abortReads).not.toHaveBeenCalled()

    setHidden(true)
    await act(async () => { await vi.advanceTimersByTimeAsync(OFFLINE_POLL_MS * 3) })
    expect(api.getEvents).toHaveBeenCalledTimes(1)

    setHidden(false)
    await act(async () => { await vi.advanceTimersByTimeAsync(OFFLINE_POLL_MS) })
    expect(api.getEvents).toHaveBeenCalledTimes(2)
  })

  test('the interval stops when the server is back and when the component goes', async () => {
    vi.useFakeTimers()
    markOffline()
    const { unmount } = renderHook(() => useReconnect())
    act(() => markOnline())
    await act(async () => { await vi.advanceTimersByTimeAsync(OFFLINE_POLL_MS * 3) })
    expect(api.getEvents).not.toHaveBeenCalled()

    act(() => markOffline())
    unmount()
    await act(async () => { await vi.advanceTimersByTimeAsync(OFFLINE_POLL_MS * 3) })
    expect(api.getEvents).not.toHaveBeenCalled()
  })

  test('never probes in local mode or with no connection', async () => {
    vi.useFakeTimers()
    markOffline()
    connection = { ...connection, connected: false, local: true }
    renderHook(() => useReconnect())
    await act(async () => {
      window.dispatchEvent(new Event('online'))
      resumeHandlers.forEach((cb) => cb())
      await vi.advanceTimersByTimeAsync(OFFLINE_POLL_MS * 3)
    })
    expect(api.getEvents).not.toHaveBeenCalled()
  })
})

describe('the Offline strip', () => {
  test('Try again reads Checking while the check runs, and the strip stays with one more sentence when the server did not answer', async () => {
    markOffline()
    const answer = deferred()
    api.getEvents.mockReturnValue(answer.promise)
    render(<OfflineBanner now={Date.now()} />)

    const button = screen.getByRole('button', { name: 'Try again' })
    expect(button.getAttribute('aria-busy')).toBeNull()
    fireEvent.click(button)
    const busy = await screen.findByRole('button', { name: 'Checking' })
    expect(busy.disabled).toBe(true)
    expect(busy.getAttribute('aria-busy')).toBeNull()

    await act(async () => { answer.resolve({}) })
    const again = await screen.findByRole('button', { name: 'Try again' })
    expect(again.disabled).toBe(false)
    expect(screen.getByRole('status').textContent).toContain('The server did not answer just now.')

    // The next attempt drops the sentence while it runs.
    const second = deferred()
    api.getEvents.mockReturnValue(second.promise)
    fireEvent.click(again)
    await screen.findByRole('button', { name: 'Checking' })
    expect(screen.getByRole('status').textContent).not.toContain('did not answer')
    await act(async () => { second.resolve({}) })
  })

  test('the strip goes away when the check reaches the server', async () => {
    markOffline()
    api.getEvents.mockImplementation(async () => { markOnline() })
    render(<OfflineBanner now={Date.now()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await act(async () => {})
    expect(screen.queryByText('Offline.')).toBeNull()
  })

  test('local mode has Connect and no Try again', () => {
    connection = { ...connection, connected: false, local: true }
    render(<OfflineBanner now={Date.now()} onConnect={() => {}} />)
    expect(screen.getByRole('button', { name: 'Connect' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
  })
})
