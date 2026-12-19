// Small fetch client for the Polaris Command Center API.
// Base URL and token are supplied by ConnectionContext; every call here is a
// thin, typed-ish wrapper around one endpoint from the API contract.

import { cacheGet, cachePut } from './offlineCache'
import { getOfflineState, markOffline, markOnline } from './offlineStatus'
import { LOCAL_ORIGIN, beginSend, captureBase, connectionOrigin, deviceId, endSend, flushOutbox, holdsTaskData, markArrived, newOpId, newTaskId, nextCachedPosition, pendingEdits, queueOfflineWrite, showPendingOver, unansweredEdits } from './outbox'
import { noteServerTime } from './serverClock'
import { isNativeApp } from './nativeApp'
import { notifyTaskChanges } from './taskChanges'
import { withTimeout } from './fetchTimeout'

const DEV_SERVER_DEFAULT = 'http://127.0.0.1:8788'

// How long a request waits for its answer (headers and body) before it counts as unreachable.
// Generous for a phone on a slow link, short enough that a dead route does not hold a socket for
// minutes.
export const REQUEST_TIMEOUT_MS = 15000
// For calls where the server itself does network or disk work before it answers: a sync job or a
// GitHub call goes out to GitHub, a backup check or a change of backup encryption reads and
// re-encrypts files, an import writes a whole batch, and running the rules walks every task. A
// slow answer there is not a dead route.
export const LONG_REQUEST_TIMEOUT_MS = 120000

// The GETs now waiting for an answer, so abortReads can free their sockets. Writes are not here.
const readsInFlight = new Set()

/**
 * Aborts every read in flight. Each one then follows the unreachable path: answered from the
 * stored copy when there is one, an error when there is not. Called when the app suspects the
 * route changed under it (reconnect.js), since a request on the old route may never fail by
 * itself. Writes are left alone: they end at their own timeout.
 */
export function abortReads() {
  for (const controller of [...readsInFlight]) controller.abort()
}

// Answers that must describe the server as it is right now, so they are never kept or replayed:
// health is the connection test, events is the change detector, and update says whether a newer
// release exists and what the updater is doing, which a saved copy would misreport.
const NEVER_CACHED = ['/api/health', '/api/events', '/api/update']

// A proxy in front of a stopped daemon (tailscale serve) answers for it with one of these, so
// they mean "unreachable" just as a failed fetch does.
const GATEWAY_STATUSES = new Set([502, 503, 504])

const UNREACHABLE_MESSAGE = 'Could not reach the Command Center server. Check the URL and make sure it is running.'
const OFFLINE_WRITE_MESSAGE = 'Offline. This change was not saved. Try again once the server is reachable.'
// A write that got no answer by its deadline may have reached the server. These say so in plain
// words and never suggest doing it again, since for a live-only write (no offline queue) that can
// make a second copy.
const TIMEOUT_MESSAGE = 'The server did not answer in time. This change may or may not have been saved. Check before doing it again.'
const ANSWER_LOST_MESSAGE = 'The server saved this change, but its answer did not arrive. Do not repeat it.'
// For a POST that changes nothing (`readOnly`, such as an import preview): a lost answer there is
// safe to try again, so it must not claim the server saved anything.
const NOTHING_CHANGED_MESSAGE = 'The server did not answer in time. Nothing was changed, so this can be tried again.'
const LOCAL_MESSAGE = 'Not connected yet. Connect to a server to use this.'

// What a device with no connection shows before it has a copy: an empty task list, which the
// tasks it makes are added to. Every other read waits for a connection.
const LOCAL_EMPTY = { '/api/tasks': () => ({ tasks: [] }), '/api/projects': () => ({ projects: [] }) }

// The query My tasks loads with. useMirrorWarm requests the same one, so the copy it keeps is
// stored under the URL My tasks will ask for offline.
export const MY_TASKS_QUERY = { status: 'open,in_progress,waiting', orderBy: 'due', limit: 1000 }

// A production build is served by the Command Center server itself, so the API is on the
// page's own origin whatever host the page was opened from (127.0.0.1 on the PC, or the
// tailnet name through tailscale serve). The Vite dev server is not the Command Center
// server, so a dev build keeps the server's default address. Inside the Android app the origin
// is the app's own bundled files, not a server, so there is no default: the connect form starts
// empty and the owner types the server's address.
export function defaultBaseUrl() {
  if (import.meta.env.DEV || typeof window === 'undefined') return DEV_SERVER_DEFAULT
  if (isNativeApp()) return ''
  return window.location.origin
}

export const DEFAULT_BASE_URL = defaultBaseUrl()

export class ApiError extends Error {
  constructor(message, code, status) {
    super(message)
    this.name = 'ApiError'
    this.code = code || 'unknown_error'
    this.status = status || 0
  }
}

// The 400 a daemon from before manual ordering gives a create that carries a number: its body
// schema is strict, and the message names the field it did not know (`Unrecognized key:
// "position"` from the current zod, `Unrecognized key(s) in object: 'position'` from the old).
function refusesPosition(err) {
  return err instanceof ApiError && err.status === 400 && /unrecognized key.*\bposition\b/i.test(err.message)
}

function buildUrl(baseUrl, path, query) {
  const trimmed = (baseUrl || '').replace(/\/+$/, '')
  let url = `${trimmed}${path}`
  if (query) {
    const params = new URLSearchParams()
    Object.entries(query).forEach(([key, value]) => {
      if (value === undefined || value === null || value === '') return
      params.set(key, String(value))
    })
    const qs = params.toString()
    if (qs) url += `?${qs}`
  }
  return url
}

// Writes sent and not yet answered. A background tab reloads itself onto a new build only when
// none is out (newBuild.js): a write in flight is not in the outbox, which takes it only once the
// network has failed it, so a reload then would lose it and whatever the page shows of its fate.
let writesInFlight = 0
export function writesPending() {
  return writesInFlight > 0
}

// `offline` marks a task write that outbox.js can queue: { kind, taskId, opId, body }.
// `replay: false` is for the connection test: it may be aimed at a server that is not the
// connection yet, so it must not send anything.
// `local` is a device with no saved connection: nothing is fetched, and task writes are queued
// for whichever server it connects to first (outbox.js, LOCAL_ORIGIN).
async function request(baseUrl, token, path, options = {}) {
  if ((options.method || 'GET') === 'GET') return send(baseUrl, token, path, options)
  writesInFlight += 1
  try {
    return await send(baseUrl, token, path, options)
  } finally {
    writesInFlight -= 1
  }
}

// A queueable write takes a ticket when its request starts, so its place in the offline queue is
// the order the requests started in (outbox.js beginSend). The ticket is handed back only after
// sendOnce has settled, which is after any queueing has finished: a send that is queued behind
// another has to be in the queue before the one in front of it counts as done.
async function send(baseUrl, token, path, options = {}) {
  const ticket = (options.method || 'GET') !== 'GET' && options.offline && !options.local
    ? beginSend({ origin: connectionOrigin(baseUrl), taskId: options.offline.taskId, kind: options.offline.kind, opId: options.offline.opId, body: options.offline.body })
    : null
  try {
    return await sendOnce(ticket, baseUrl, token, path, options)
  } finally {
    endSend(ticket)
  }
}

async function sendOnce(ticket, baseUrl, token, path, { method = 'GET', body, query, offline, replay = true, local = false, timeoutMs = REQUEST_TIMEOUT_MS, readOnly = false } = {}) {
  const url = buildUrl(baseUrl, path, query)
  const trimmedBase = connectionOrigin(baseUrl)
  // A text search is typed a letter at a time: keeping each one would fill the copy with noise.
  const cacheable = method === 'GET' && !NEVER_CACHED.includes(path) && !query?.text
  if (local) return localRequest(path, { query, cacheable, offline })
  const isWrite = method !== 'GET'
  // A queued write must describe the edit as it was made, not as it stands when the deadline runs
  // out: the time it started, and the task's version as the copy had it then (outbox.js
  // captureBase). The read runs beside the request and never delays it.
  const startedAt = Date.now()
  const capture = isWrite && offline && offline.kind !== 'create_task' && offline.kind !== 'add_comment'
    ? captureBase(trimmedBase, offline.taskId)
    : null
  const queueNow = async () => {
    let base
    if (capture) {
      // A copy that does not answer must not hold the write: fall back to working it out at queue time.
      let timer
      base = await Promise.race([capture, new Promise((resolve) => { timer = setTimeout(resolve, 2000) })])
      clearTimeout(timer)
    }
    return queueOfflineWrite(
      { ...offline, baseUrl: trimmedBase, myTasksUrl: buildUrl(baseUrl, '/api/tasks', MY_TASKS_QUERY) },
      startedAt,
      { base, ticket },
    )
  }

  let response = null
  let text = ''
  // The response once its headers arrived, kept apart from the body: a status that came back says
  // the server took the request, whatever happens to the rest of the answer.
  let arrived = null
  let bodyLost = false
  let noAnswer = false
  try {
    // The wait for the answer is bounded, and the body is read inside the same bound. A request
    // that is not answered in time, or is aborted by abortReads, counts as unreachable. A write
    // that timed out may still have reached the server: a queued one is sent again under its op
    // id (or, for an edit, its original base and time), which makes the repeat harmless.
    // Requests with `replay: false` (the connection test) are not tracked: a test of another
    // server must not be cancelled by a reconnect check of this one.
    ;[response, text] = await withTimeout(timeoutMs, async (signal) => {
      const res = await fetch(url, {
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal,
      })
      // A fetch that ignores the signal and settles after the deadline was dealt with changes nothing.
      if (!signal.aborted) arrived = res
      return [res, await res.text()]
    }, { track: method === 'GET' && replay ? readsInFlight : undefined })
  } catch (err) {
    const got = arrived
    if (got && isWrite && !GATEWAY_STATUSES.has(got.status)) {
      // The server answered with a status and the body did not follow.
      response = got
      bodyLost = true
    } else {
      response = null
      noAnswer = !got && err?.timedOut === true
    }
  }

  if (!response || GATEWAY_STATUSES.has(response.status)) {
    markOffline()
    if (cacheable) {
      const cached = await cacheGet(url)
      if (cached) return fromCopy(path, query, cached.data)
    }
    if (offline) return queueNow()
    if (isWrite && noAnswer && readOnly) throw new ApiError(NOTHING_CHANGED_MESSAGE, 'timeout', 0)
    if (isWrite && noAnswer) throw new ApiError(TIMEOUT_MESSAGE, 'timeout', 0)
    throw new ApiError(method === 'GET' ? UNREACHABLE_MESSAGE : OFFLINE_WRITE_MESSAGE, 'network_error', 0)
  }
  // The server is back. Send what was queued before anything reloads: a view that refetched
  // first would show the server's older state and the offline edits would flicker away.
  // A batch the server refused is not retried on every request. The banner offers Try again.
  // An edit the server took, whose answer did not finish arriving, is queued as it was made:
  // replaying it is a no-op, and it loses to a newer edit as a recorded conflict. It goes into the
  // queue here, in its own place and before anything waiting on this write is let go, so a write
  // queued behind it is still sent after it. This send does not flush: the next request does, and
  // a connection that has just dropped an answer is not asked to carry the queue as well.
  const savedUnheard = bodyLost && response.ok && Boolean(offline)
  const queuedUnheard = savedUnheard ? await queueNow() : undefined
  // `text` was read above, inside the deadline.
  let data = null
  if (text && !bodyLost) {
    try {
      data = JSON.parse(text)
    } catch {
      data = null
    }
  }
  // This write has its answer, so a flush must not wait for it (it may be the one flushing).
  markArrived(ticket, { queued: savedUnheard, landed: response.ok && !savedUnheard })
  let unsent = false
  let waiting = []
  const showsTasks = cacheable && response.ok && holdsTaskData(data)
  if (replay && !savedUnheard) {
    const { offline: wasOffline, pending, lastSync } = getOfflineState()
    if (wasOffline || (pending > 0 && !lastSync?.failed)) {
      if (showsTasks) waiting = await pendingEdits(trimmedBase)
      await flushOutbox(trimmedBase, token)
      // Edits that are still waiting to be sent (the route dropped again, or the flush was put
      // off) and will be tried again. Ones the server refused are the owner's to deal with, and
      // do not count here.
      const after = getOfflineState()
      unsent = after.pending > 0 && !after.lastSync?.failed
    }
  }
  markOnline()
  // This answer was read before the flush, so it is the server's state without those edits, and
  // storing it as it is would wipe them from every view until they are sent (a task made offline,
  // a new title). So they are shown over it, and only they: a save to another task that the server
  // has taken shows at once. The edits are those waiting before the flush too, since the answer is
  // from before any part of it was applied. Only for what the queue can have changed, which is
  // tasks: anything else (the backup status, the projects) is the server's fresh answer as always.
  if (unsent && showsTasks) {
    const edits = new Map(waiting)
    const copy = (await cacheGet(url))?.data ?? null
    let shown = data
    // An edit queued while this is being stored would be missing from it, so look again after.
    for (let round = 0; round < 3; round += 1) {
      const known = edits.size
      for (const [key, op] of await pendingEdits(trimmedBase)) edits.set(key, op)
      if (round > 0 && edits.size === known) break
      shown = showPendingOver(data, copy, [...edits].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      await cachePut(url, shown)
    }
    return fromCopy(path, query, shown)
  }

  if (bodyLost) {
    // The server answered, and its answer did not finish arriving.
    if (!response.ok) throw new ApiError(`Request failed (${response.status})`, 'unknown_error', response.status)
    // Queued above. The queue is not a sign the server is away.
    if (savedUnheard) return queuedUnheard
    // A POST that changes nothing (a preview) has nothing to repeat by mistake.
    if (readOnly) throw new ApiError(NOTHING_CHANGED_MESSAGE, 'timeout', 0)
    // Nothing queues a live-only write, and the server did it: say so, so it is not done twice.
    if (path.startsWith('/api/tasks') && !path.endsWith('/comments')) notifyTaskChanges()
    throw new ApiError(ANSWER_LOST_MESSAGE, 'answer_lost', response.status)
  }

  if (!response.ok) {
    const message = data?.error?.message || `Request failed (${response.status})`
    const code = data?.error?.code || 'unknown_error'
    throw new ApiError(message, code, response.status)
  }

  if (cacheable) cachePut(url, data)
  // A task write the server took. A queued one raises the same signal from outbox.js.
  if (method !== 'GET' && path.startsWith('/api/tasks') && !path.endsWith('/comments')) notifyTaskChanges()
  return data
}

// A stored answer, with the query's status filter applied again. The queued writes patch a task
// in every stored list it is in (outbox.js), so a task completed with no server to refresh from
// stays in the copy of the open list with status done. The server would have left it out, and
// so does this; the task itself, and the queued completion, are untouched, so Reopen still works.
function fromCopy(path, query, data) {
  if (path !== '/api/tasks' || typeof query?.status !== 'string' || !Array.isArray(data?.tasks)) return data
  const statuses = query.status.split(',')
  return { ...data, tasks: data.tasks.filter((t) => statuses.includes(t.status)) }
}

// Local mode keeps its copy under LOCAL_ORIGIN, never under the address the client was made with.
// That address is whatever the settings form last held, and a reload starts it at the default, so
// a copy keyed by it would be unreadable after Disconnect from a server with another address.
// The queued previews use the same keys, so a task made here is listed until a server adopts it.
async function localRequest(path, { query, cacheable, offline }) {
  markOffline()
  const key = buildUrl(LOCAL_ORIGIN, path, query)
  if (cacheable) {
    const cached = await cacheGet(key)
    if (cached) return fromCopy(path, query, cached.data)
    if (LOCAL_EMPTY[path]) {
      const data = LOCAL_EMPTY[path]()
      await cachePut(key, data)
      return data
    }
  }
  if (offline) {
    return queueOfflineWrite({ ...offline, baseUrl: LOCAL_ORIGIN, myTasksUrl: buildUrl(LOCAL_ORIGIN, '/api/tasks', MY_TASKS_QUERY) })
  }
  throw new ApiError(LOCAL_MESSAGE, 'not_connected', 0)
}

export function createApiClient(baseUrl, token, { local = false } = {}) {
  const call = (path, opts) => request(baseUrl, token, path, { ...opts, local })
  // An edit to a task that can be queued names itself on the first attempt, with the op id it would
  // be replayed under, so the server knows the change it made as this device's (core/outbox.ts). In
  // the query, not the body: a daemon from before this ignores it there, and refuses a body field.
  const edit = (path, taskId, kind, method, body) => {
    const ident = { opId: newOpId(), deviceId: deviceId() }
    const after = unansweredEdits(baseUrl, taskId).join(',')
    return call(path, { method, body, query: { ...ident, after }, offline: { kind, taskId, opId: ident.opId, body } })
  }

  return {
    health: () => call('/api/health', { replay: false }),

    listProjects: (opts) => call('/api/projects', { query: opts?.includeArchived ? { includeArchived: 1 } : undefined }),
    getProject: (ref) => call(`/api/projects/${encodeURIComponent(ref)}`),
    createProject: (payload) => call('/api/projects', { method: 'POST', body: payload }),
    updateProject: (ref, patch) => call(`/api/projects/${encodeURIComponent(ref)}`, { method: 'PATCH', body: patch }),

    listTasks: (query) => call('/api/tasks', { query }),
    getTask: (id) => call(`/api/tasks/${encodeURIComponent(id)}`),
    // The task writes carry an `offline` description, so they are queued when the server is away.
    // A create or a comment is not safe to apply twice, so it names itself on the first attempt
    // too: if the server saved it and only the answer was lost, the replay is a duplicate.
    // The copy's number for a new task (before the first, or after the last for a subtask;
    // nextCachedPosition) goes with the first attempt too, not only with
    // the queued copy: if the server saved the task and only the answer was lost, the replay is
    // a duplicate and keeps what the server has, which must be the number the owner saw it at,
    // or a move made beside it would come out reversed. No number goes when the copy cannot be
    // read (the server places it), or to a daemon from before manual ordering, which refuses the
    // field: that create is sent again without it, under the same op id and task id.
    createTask: async (payload) => {
      const ident = { opId: newOpId(), deviceId: deviceId() }
      const taskId = newTaskId()
      // A caller's own number wins (My tasks puts a task it adds at the end of its group); otherwise
      // the next one first in the stored copy, as the server would.
      const own = typeof payload?.position === 'number' && Number.isFinite(payload.position)
      const position = own ? payload.position : await nextCachedPosition({ subtask: Boolean(payload?.parentId) })
      const { position: _ignored, ...rest } = payload || {}
      const send = (body) => call('/api/tasks', { method: 'POST', body: { ...body, ...ident, id: taskId }, offline: { kind: 'create_task', taskId, opId: ident.opId, body } })
      try {
        return await send(position === undefined ? rest : { ...rest, position })
      } catch (err) {
        if (position !== undefined && refusesPosition(err)) return send(rest)
        throw err
      }
    },
    updateTask: (id, payload) => edit(`/api/tasks/${encodeURIComponent(id)}`, id, 'update_task', 'PATCH', payload),
    completeTask: (id) => edit(`/api/tasks/${encodeURIComponent(id)}/complete`, id, 'complete_task', 'POST'),
    reopenTask: (id) => edit(`/api/tasks/${encodeURIComponent(id)}/reopen`, id, 'reopen_task', 'POST'),
    // A write the server makes only while the task's updatedAt is still `updatedAt` (409 otherwise).
    // Live only, never queued: by the time a queued one was sent the task could be anything.
    updateTaskIfUnchanged: (id, payload, updatedAt) => call(`/api/tasks/${encodeURIComponent(id)}`, { method: 'PATCH', body: { ...payload, ifUpdatedAt: updatedAt } }),
    // Live only, with no `offline` kind (outbox.js has a closed list of op kinds): the server works
    // out the next date, so a skip made offline would have nothing to move the task to.
    skipOccurrence: (id) => call(`/api/tasks/${encodeURIComponent(id)}/skip`, { method: 'POST' }),
    // The next dates a repeat rule gives after `from` (the rule builder's preview, and a task's
    // "Next" line). A plain read with no side effect.
    previewRecurrence: (rule, from, count = 3) => call('/api/recurrence/preview', { query: { rule, count, ...(from ? { from } : {}) } }),
    // Not queued offline: it reads the server's history, so it has no offline op kind.
    restoreTask: (id, eventId) => call(`/api/tasks/${encodeURIComponent(id)}/restore`, { method: 'POST', body: { eventId } }),
    // Bulk import from pasted text or a file (POST /api/tasks/import). dryRun answers with the
    // parsed rows and any problems and creates nothing. Live only, with no `offline` kind: a
    // batch of new tasks is not something to replay against a server that may have moved on.
    importTasks: (payload) => call('/api/tasks/import', { method: 'POST', body: payload, timeoutMs: LONG_REQUEST_TIMEOUT_MS, readOnly: payload?.dryRun === true }),
    moveTask: (id, payload) => edit(`/api/tasks/${encodeURIComponent(id)}/move`, id, 'move_task', 'POST', payload),
    addComment: (id, body) => {
      const ident = { opId: newOpId(), deviceId: deviceId() }
      return call(`/api/tasks/${encodeURIComponent(id)}/comments`, { method: 'POST', body: { body, ...ident }, offline: { kind: 'add_comment', taskId: id, opId: ident.opId, body: { body } } })
    },

    // A task's thread (docs/agent-threads-proposal.md): typed posts that agents and the owner
    // write about one hard problem. A task with no thread answers 404, which reads as null here.
    // The writes have no `offline` kind, on purpose: a post is a live move in an argument that
    // may have moved on, so one typed with no server to tell is not worth replaying later.
    getThread: (taskId) => call(`/api/tasks/${encodeURIComponent(taskId)}/thread`).catch((err) => {
      if (err?.status === 404) return null
      throw err
    }),
    createThread: (taskId, title) => call(`/api/tasks/${encodeURIComponent(taskId)}/thread`, { method: 'POST', body: title ? { title } : {} }),
    getThreadPosts: (threadId, after) => call(`/api/threads/${encodeURIComponent(threadId)}`, { query: after ? { after } : undefined }),
    addPost: (threadId, fields) => call(`/api/threads/${encodeURIComponent(threadId)}/posts`, { method: 'POST', body: fields }),
    // Stage 2: the owner's judgement on a thread. Every one of these is a live move, never queued.
    getThreads: (status) => call('/api/threads', { query: status ? { status } : undefined }),
    patchThread: (threadId, fields) => call(`/api/threads/${encodeURIComponent(threadId)}`, { method: 'PATCH', body: fields }),
    closeThread: (threadId) => call(`/api/threads/${encodeURIComponent(threadId)}/close`, { method: 'POST' }),
    reopenThread: (threadId) => call(`/api/threads/${encodeURIComponent(threadId)}/reopen`, { method: 'POST' }),
    forkThread: (threadId, title) => call(`/api/threads/${encodeURIComponent(threadId)}/fork`, { method: 'POST', body: { title } }),
    setPostStatus: (postId, status) => call(`/api/posts/${encodeURIComponent(postId)}`, { method: 'PATCH', body: { status } }),

    // Reusable checklists. None of these has an `offline` kind: a checklist write is a live
    // click, and the dashboard turns the controls off without a server. Starting one creates
    // ordinary tasks, so the task lists hear about it like any other task write.
    listChecklists: () => call('/api/checklists'),
    getChecklist: (id) => call(`/api/checklists/${encodeURIComponent(id)}`),
    createChecklist: (payload) => call('/api/checklists', { method: 'POST', body: payload }),
    updateChecklist: (id, patch) => call(`/api/checklists/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch }),
    deleteChecklist: (id) => call(`/api/checklists/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    startChecklist: async (id, payload) => {
      const res = await call(`/api/checklists/${encodeURIComponent(id)}/start`, { method: 'POST', body: payload || {} })
      notifyTaskChanges()
      return res
    },
    saveTaskAsChecklist: (taskId, name) => call(`/api/tasks/${encodeURIComponent(taskId)}/save-as-checklist`, { method: 'POST', body: name ? { name } : {} }),

    listInbox: () => call('/api/inbox'),
    acceptInboxItem: (id, payload) => call(`/api/inbox/${encodeURIComponent(id)}/accept`, { method: 'POST', body: payload || {} }),
    rejectInboxItem: (id, payload) => call(`/api/inbox/${encodeURIComponent(id)}/reject`, { method: 'POST', body: payload || {} }),

    listViews: () => call('/api/views'),
    getView: (name) => call(`/api/views/${encodeURIComponent(name)}`),

    listRules: () => call('/api/rules'),
    createRule: (payload) => call('/api/rules', { method: 'POST', body: payload }),
    updateRule: (id, payload) => call(`/api/rules/${encodeURIComponent(id)}`, { method: 'PATCH', body: payload }),
    deleteRule: (id) => call(`/api/rules/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    runRules: (payload) => call('/api/rules/run', { method: 'POST', body: payload, timeoutMs: LONG_REQUEST_TIMEOUT_MS, readOnly: payload?.dryRun === true }),

    getDigest: () => call('/api/digest'),

    listGoals: (includeClosed) => call('/api/goals', { query: includeClosed ? { includeClosed: 1 } : undefined }),
    getGoal: (id) => call(`/api/goals/${encodeURIComponent(id)}`),
    createGoal: (payload) => call('/api/goals', { method: 'POST', body: payload }),
    updateGoal: (id, payload) => call(`/api/goals/${encodeURIComponent(id)}`, { method: 'PATCH', body: payload }),
    deleteGoal: (id) => call(`/api/goals/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    linkGoal: (id, target) => call(`/api/goals/${encodeURIComponent(id)}/links`, { method: 'POST', body: target }),
    unlinkGoal: (id, target) => call(`/api/goals/${encodeURIComponent(id)}/unlink`, { method: 'POST', body: target }),
    setGoalVision: (text) => call('/api/goal-vision', { method: 'PATCH', body: { text } }),
    // `timeoutMs` is for the reconnect probe (reconnect.js), which gives up sooner than a poll.
    getEvents: async (after, limit, { timeoutMs } = {}) => {
      const query = {}
      if (after) query.after = after
      if (limit) query.limit = limit
      // A reading of the server's clock (serverClock.js). Only when no flush can run inside this
      // request: send() sends the queue before it returns, and that wait is not network delay.
      // /api/events is never answered from the copy, and an error throws before the note.
      const { offline, pending } = getOfflineState()
      const timed = !local && !offline && pending === 0
      const t0 = Date.now()
      const data = await call('/api/events', { query: Object.keys(query).length ? query : undefined, ...(timeoutMs ? { timeoutMs } : {}) })
      if (timed && typeof data?.now === 'string') noteServerTime(connectionOrigin(baseUrl), data.now, t0, Date.now())
      return data
    },

    getSync: () => call('/api/sync'),
    // A sync job runs to the end before the server answers (a GitHub read can take a while).
    runSync: (job) => call(`/api/sync/${encodeURIComponent(job)}`, { method: 'POST', timeoutMs: LONG_REQUEST_TIMEOUT_MS }),

    // Backup settings. None of these has an `offline` kind: a passphrase is never queued on a
    // device, and the server never sends one back.
    getBackup: () => call('/api/backup'),
    // Changing encryption and checking a backup read and rewrite the backup files, and the key
    // derivation is slow on purpose, so these answer late.
    setBackupEncryption: (passphrase, replace = false) => call('/api/backup/encryption', { method: 'POST', body: replace ? { passphrase, replace: true } : { passphrase }, timeoutMs: LONG_REQUEST_TIMEOUT_MS }),
    disableBackupEncryption: () => call('/api/backup/encryption', { method: 'DELETE', timeoutMs: LONG_REQUEST_TIMEOUT_MS }),
    // A POST that only inspects the newest copy and writes nothing, so a lost answer is safe to ask again.
    checkBackup: () => call('/api/backup/check', { method: 'POST', timeoutMs: LONG_REQUEST_TIMEOUT_MS, readOnly: true }),

    // The update icon (docs/update-proposal.md, section 4B). A request names the release version
    // the server reported and nothing else. None of these has an `offline` kind: a request is a
    // live click, and the status is never served from a copy (NEVER_CACHED).
    getUpdate: () => call('/api/update'),
    requestUpdate: (version) => call('/api/update/requests', { method: 'POST', body: { version } }),
    cancelUpdateRequest: (id) => call(`/api/update/requests/${encodeURIComponent(id)}/cancel`, { method: 'POST' }),

    // The owner's default agent name (command-center/src/http/rest.ts): who "Assign to AI" claims a task for,
    // and the name history lines show next to "agent" (docs/assign-to-ai-options.md, stage 5B).
    // The PATCH has no `offline` kind: it is live-only, so a name typed with no server to tell
    // never sits in the outbox describing a decision the server never saw.
    getAgentSettings: () => call('/api/settings/agent'),
    updateAgentSettings: (payload) => call('/api/settings/agent', { method: 'PATCH', body: payload }),

    // The GitHub routes call GitHub's own API before they answer (installations, every repo of
    // each, a token refresh), so they get the long wait.
    githubStatus: () => call('/api/github/status', { timeoutMs: LONG_REQUEST_TIMEOUT_MS }),
    githubAppManifest: () => call('/api/github/app/manifest', { method: 'POST', body: {}, timeoutMs: LONG_REQUEST_TIMEOUT_MS }),
    githubLogin: () => call('/api/github/login', { method: 'POST', body: {}, timeoutMs: LONG_REQUEST_TIMEOUT_MS }),
    githubLogout: () => call('/api/github/logout', { method: 'POST', timeoutMs: LONG_REQUEST_TIMEOUT_MS }),
    githubForgetApp: () => call('/api/github/app/forget', { method: 'POST', timeoutMs: LONG_REQUEST_TIMEOUT_MS }),
    githubRepos: () => call('/api/github/repos', { timeoutMs: LONG_REQUEST_TIMEOUT_MS }),
    updateGithubRepo: (fullName, patch) => {
      const slash = String(fullName).indexOf('/')
      const owner = slash === -1 ? fullName : fullName.slice(0, slash)
      const repo = slash === -1 ? '' : fullName.slice(slash + 1)
      return call(
        `/api/github/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
        { method: 'PATCH', body: patch }
      )
    },
  }
}
