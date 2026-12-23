import { useCallback, useEffect, useRef, useState } from 'react'
import { abortReads } from './api'
import { useConnection } from './ConnectionContext'
import { subscribeAppResume } from './nativeApp'
import { getOfflineState, subscribeOffline, useOfflineStatus } from './offlineStatus'

// Getting back to the server without closing the app.
//
// On a phone the route to the server can change under the app (Tailscale switched on, wifi to
// mobile data). A request already started on the old route can hang instead of failing, and
// nothing else tells the page the network changed, so without this the Offline strip stayed until
// the app was closed and opened again. reconnectNow asks the server directly; useReconnect asks
// whenever something suggests it may be back; the strip's Try again button asks on demand. Pull to
// refresh (usePullToRefresh.js, the Android app only) is a shortcut to the same call, and never the
// only way: the button and the poll below do the same with no gesture.

// The probe gives up sooner than an ordinary request (api.js REQUEST_TIMEOUT_MS): it is one small
// read, and a person is waiting for the answer.
export const PROBE_TIMEOUT_MS = 8000
// While offline and visible, ask this often, so a view that does not poll (Settings) comes back too.
export const OFFLINE_POLL_MS = 10000

const refreshListeners = new Set()

/**
 * Calls `listener()` when the owner asked for fresh data and the server was reachable all along.
 * useEventRefresh listens, so the open view reloads. Returns the unsubscribe.
 */
export function subscribeRefresh(listener) {
  refreshListeners.add(listener)
  return () => refreshListeners.delete(listener)
}

/**
 * For a card that loads its own server data once and does not poll (the Settings cards): calls
 * `callback()` when the owner asked for a refresh and when the app comes back from offline, so
 * the card shows what the server has now. The callback must itself leave alone any field holding
 * unsaved input and any save in flight, and must not show a loading state over data it has.
 */
export function useRefreshSignal(callback) {
  const callbackRef = useRef(callback)
  callbackRef.current = callback
  useEffect(() => {
    let wasOffline = getOfflineState().offline
    const unsubscribeRefresh = subscribeRefresh(() => callbackRef.current?.())
    const unsubscribeOffline = subscribeOffline(() => {
      const { offline } = getOfflineState()
      if (wasOffline && !offline) callbackRef.current?.()
      wasOffline = offline
    })
    return () => {
      unsubscribeRefresh()
      unsubscribeOffline()
    }
  }, [])
}

let running = null

/**
 * Asks the server whether it is there. Resolves to true when it answered. Calls made while one is
 * running share it. The probe goes through the api client, so an answer sends the outbox and ends
 * offline mode exactly as any request does. Never rejects and never writes anything itself.
 */
export function reconnectNow(api, { abort = true } = {}) {
  if (!running) {
    running = probe(api, abort).finally(() => { running = null })
  }
  return running
}

async function probe(api, abort) {
  const wasOffline = getOfflineState().offline
  // Reads that were started on the old route may be hung: free their sockets (each is answered
  // from the stored copy) so the probe is not queued behind them. Only when something says the
  // route may have changed, or the owner asked: the timed check below passes `abort: false`, so
  // on a slow link it does not cut a read every ten seconds that was about to be answered.
  if (wasOffline && abort) abortReads()
  try {
    await api.getEvents(undefined, 1, { timeoutMs: PROBE_TIMEOUT_MS })
  } catch {
    // Either the server could not be reached (and the status says so) or it answered with an
    // error, which still means it is there.
  }
  const online = !getOfflineState().offline
  // Offline to online is already a change to every view (useEventRefresh watches for it). An
  // online app that was asked to refresh has no such signal, so give it one.
  if (online && !wasOffline) refreshListeners.forEach((listener) => listener())
  return online
}

/**
 * Mount once, inside the connection (OfflineBanner does). While a saved connection exists and the
 * app is offline, probes when the network comes back (`online`), the page becomes visible, or the
 * Android app resumes, and every OFFLINE_POLL_MS besides. Never while the page is hidden, and
 * never in local mode. Returns what the Offline strip needs for its Try again button.
 */
export function useReconnect() {
  const { connected, local, api } = useConnection()
  const { offline } = useOfflineStatus()
  const active = connected && !local
  const apiRef = useRef(api)
  apiRef.current = api
  const [checking, setChecking] = useState(false)
  const [failed, setFailed] = useState(false)
  const aliveRef = useRef(true)

  useEffect(() => {
    aliveRef.current = true
    return () => { aliveRef.current = false }
  }, [])

  // A failed attempt is only worth saying while the strip is up.
  useEffect(() => {
    if (!offline) setFailed(false)
  }, [offline])

  const retry = useCallback(async () => {
    if (!active) return false
    setChecking(true)
    setFailed(false)
    const ok = await reconnectNow(apiRef.current)
    if (aliveRef.current) {
      setChecking(false)
      setFailed(!ok)
    }
    return ok
  }, [active])

  useEffect(() => {
    if (!active) return undefined

    const maybeProbe = (options) => {
      if (document.hidden || !getOfflineState().offline) return
      reconnectNow(apiRef.current, options)
    }
    const onEvent = () => maybeProbe()
    const onTimer = () => maybeProbe({ abort: false })
    const onVisibility = () => {
      if (!document.hidden) maybeProbe()
    }
    window.addEventListener('online', onEvent)
    document.addEventListener('visibilitychange', onVisibility)
    const unsubscribeResume = subscribeAppResume(onEvent)

    let timer = null
    const syncTimer = () => {
      const isOffline = getOfflineState().offline
      if (isOffline && timer === null) timer = setInterval(onTimer, OFFLINE_POLL_MS)
      else if (!isOffline && timer !== null) {
        clearInterval(timer)
        timer = null
      }
    }
    const unsubscribeOffline = subscribeOffline(syncTimer)
    syncTimer()

    return () => {
      window.removeEventListener('online', onEvent)
      document.removeEventListener('visibilitychange', onVisibility)
      unsubscribeResume()
      unsubscribeOffline()
      if (timer !== null) clearInterval(timer)
    }
  }, [active])

  return { retry, checking, failed: failed && offline }
}
