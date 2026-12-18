// Runs one request with a deadline. `run(signal)` makes the fetch and reads whatever it needs from
// the answer, so the deadline covers the wait for the headers and the body both. When the time is
// up (or the controller is aborted from outside, through `track`) the signal is aborted and the
// returned promise rejects at once, even if the fetch in use ignores the signal. The timer is
// always cleared, so a normal answer leaves nothing behind.
//
// Why this exists: on a phone whose Tailscale is off, a request to the tailnet address can hang
// for minutes without failing. It holds one of the WebView's few sockets, and everything that
// waits behind it (the outbox flush, the next request) waits too, so the app never noticed the
// server was back.
//
// `track` is an optional Set: the controller is in it while the request is in flight, so the
// caller can abort every one of them (api.js abortReads).
export function withTimeout(timeoutMs, run, { track } = {}) {
  const controller = new AbortController()
  if (track) track.add(controller)
  let timer
  let onAbort
  let timedOut = false
  // The rejection says whether the deadline ran out (`timedOut`) or the controller was aborted
  // from outside. `run` should ignore its own late results once `signal.aborted` is true: the
  // caller has by then dealt with the outcome.
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(Object.assign(new Error('The request was cancelled.'), { timedOut }))
    controller.signal.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)
  })
  const attempt = (async () => run(controller.signal))()
  // If the deadline wins, whatever the fetch later does with its answer is not an unhandled error.
  attempt.catch(() => {})
  return Promise.race([attempt, aborted]).finally(() => {
    clearTimeout(timer)
    controller.signal.removeEventListener('abort', onAbort)
    if (track) track.delete(controller)
  })
}
