// Edits made while the server is unreachable (initiatives/offline-clone.md, phase 2).
//
// api.js hands a task write here when it cannot reach the server. The edit is queued in IndexedDB,
// shown at once by patching the local copy, and replayed through POST /api/outbox when the server
// answers again. The server does the merge (command-center/src/core/outbox.ts): this side only has
// to say what was changed, when, and which version of the task it was looking at.
//
// Order and time are kept apart. Edits are sent in the order they were made, which a counter in
// the queue's own store decides (nextQueueKey), so a device clock set back while offline cannot
// reorder them. Each edit keeps the device's own reading as `at` while queued (that is what the
// local copy shows); when the queue is sent, serverClock.js measures the server's clock and the
// times go out in the server's time, rising in queue order. The merge on the server is unchanged.
//
// Every queued edit is stamped with the server it was made against (`origin`) and is only ever
// sent there. The browser's storage is shared by every connection this dashboard has had, so
// without the stamp, testing a second server would hand it the first one's edits.
//
// A device with no saved connection has no server to stamp with. Its edits are stamped
// LOCAL_ORIGIN, and the first server it connects to adopts them (adoptLocalOutbox): the one time
// an edit changes servers. Decided 2026-09-26, see initiatives/offline-clone.md.
//
// Only task edits and comments are queued. Inbox decisions, rules, goals, projects, and GitHub
// switches are never written offline, and the server has no op for them either.

import { cacheGet, cachePatchAll, cachePut, cacheScan, indexedDbBackend, memoryBackend } from './offlineCache'
import { setPending, setLastSync } from './offlineStatus'
import { correctedTimes, lastSentAt, measureServerTime, noteSent, storedOffset } from './serverClock'
import { notifyTaskChanges } from './taskChanges'
import { withTimeout } from './fetchTimeout'

// How long one batch of queued edits may take to be answered. The server replays up to 500 edits
// per batch, so this is longer than an ordinary request (api.js REQUEST_TIMEOUT_MS).
export const OUTBOX_TIMEOUT_MS = 45000

const DEVICE_KEY = 'cc-device-id-v1'
const ID_ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz'
// POST /api/outbox takes at most 500 ops (http/schemas.ts) in a body of at most 1 MiB
// (http/server.ts). The byte budget leaves room for the envelope around the ops.
const MAX_BATCH_OPS = 500
const MAX_BATCH_BYTES = 900 * 1024
const CREATE_FIELDS = ['title', 'notes', 'projectId', 'sectionId', 'parentId', 'priority', 'dueAt', 'startAt', 'recurrence', 'assignee', 'sourceUrl']

// The ops that change a task's fields.
const EDIT_KINDS = new Set(['update_task', 'complete_task', 'reopen_task', 'move_task'])

/** The stamp on edits made before this device was ever connected. Never a fetchable address. */
export const LOCAL_ORIGIN = 'local:'

let queue = null

function getQueue() {
  if (!queue) queue = typeof indexedDB === 'undefined' ? memoryBackend() : indexedDbBackend('cc-outbox-v1')
  return queue
}

export function setOutboxBackend(next) {
  queue = next
  sentEdits.length = 0
}

function randomId(length) {
  // Rejection sampling: 252 = 7 * 36, so bytes below it map to the alphabet without bias.
  let out = ''
  while (out.length < length) {
    for (const b of crypto.getRandomValues(new Uint8Array(length))) {
      if (b < 252 && out.length < length) out += ID_ALPHABET[b % 36]
    }
  }
  return out
}

/** The form of a base URL that queued edits are stamped with and matched against. */
export function connectionOrigin(baseUrl) {
  return (baseUrl || '').replace(/\/+$/, '')
}

/** The id a write carries on its first attempt and again if it is replayed, so it applies once. */
export function newOpId() {
  return `op_${randomId(16)}`
}

/**
 * The id of the comment an op makes, here and on the server (core/outbox.ts commentIdForOp), so a
 * waiting comment and its saved copy are known as one by id, never by their words or their times.
 */
export function commentIdFor(opId) {
  return `c_${opId.replace(/^op_/, '')}`
}

/** Same shape as the server's newId('t'), so a task made offline keeps its id for good. */
export function newTaskId() {
  return `t_${randomId(10)}`
}

export function deviceId() {
  try {
    let id = localStorage.getItem(DEVICE_KEY)
    if (!id) {
      id = `dev_${randomId(16)}`
      localStorage.setItem(DEVICE_KEY, id)
    }
    return id
  } catch {
    return `dev_${randomId(16)}`
  }
}

// Order comes from the key, which has the shape the first version of the queue used (15 digits of
// milliseconds, a dash, a 6-digit sequence), so a dashboard tab left open across an update, which
// still makes keys that way from its own clock, sorts into the same order as this one: the key
// strings of both writers interleave in the order the edits were made. The milliseconds here are
// never lower than the last key issued from this store, and the sequence breaks ties, so a device
// clock set back while offline cannot reorder the edits made by this version, and a counter that
// restarts with the page cannot either. A short id for this page ends the key: an old tab numbers
// its keys from its own counter, so without it an old tab and this one could make the same key in
// the same millisecond and the second write would replace the first. A key with the id sorts just
// after the old-format key with the same milliseconds and sequence, and can never equal one.
const COUNTER_KEY = '!counter'
let pageKeyId = null

async function nextQueueKey() {
  let ms = 0
  let seq = 0
  // update() reads and writes in one step, so tabs and calls started together get different keys.
  await getQueue().update(COUNTER_KEY, (record) => {
    const last = Number.isFinite(record?.ms) ? record.ms : 0
    const lastSeq = Number.isFinite(record?.seq) ? record.seq : -1
    ms = Math.max(Date.now(), last)
    seq = ms === last ? lastSeq + 1 : 0
    return { ms, seq }
  })
  if (!pageKeyId) pageKeyId = randomId(8)
  return `${String(ms).padStart(15, '0')}-${String(seq).padStart(6, '0')}-${pageKeyId}`
}

// Writes that have started and not settled, in the order they started (api.js send). A write's
// place in the queue follows when its request STARTED, not when it gave up: when an earlier write
// is still out (hanging until its deadline) and a later one fails at once and is queued, the later
// one reserves the earlier one's place first, so the earlier one is sent first and the newer edit
// wins on the server. Places are only reserved when something is being queued behind a write that
// is still out, so an ordinary online save touches no storage here. A flush waits for a write that
// is still out with others queued behind it, and never sends past its place (doFlush).
let sendCounter = 0
const sendsOut = new Set()
// Keys are issued one after the other in call order, so a place reserved first sorts first. The
// chain survives a rejection, so one failed storage write does not block the ones after it.
let keyChain = Promise.resolve()
// The longest a flush waits for writes that are still out with others queued behind them. Each
// ends within the request deadline (15 s, api.js REQUEST_TIMEOUT_MS), but a new one can start
// while the flush waits for the last, so this is several deadlines long. When it runs out the
// flush sends nothing (doFlush): it is put off, never sent out of order.
export const SENDS_OUT_WAIT_MS = 60000

function issueKey() {
  const next = keyChain.then(nextQueueKey)
  keyChain = next.catch(() => {})
  return next
}

/** Marks the start of a write's request to one task. Returns the ticket to give queueOfflineWrite and endSend. */
export function beginSend({ origin = null, taskId = null, kind = null, opId = null, body } = {}) {
  // `key` is the promise of a reserved place and `place` the key itself once it is known.
  // `overtaken` says a later write was queued first, so the copy already shows that later edit.
  // `settled` ends when the write no longer holds anything back: answered, or over.
  let done
  const settled = new Promise((resolve) => { done = resolve })
  const ticket = { n: ++sendCounter, key: null, place: null, arrived: false, overtaken: false, settled, done, origin, taskId }
  sendsOut.add(ticket)
  if (opId && EDIT_KINDS.has(kind)) {
    ticket.sent = { n: ticket.n, origin, taskId, opId, fields: fieldsSet(kind, body), overAt: null, mayReplay: true, landed: false }
    sentEdits.push(ticket.sent)
    if (sentEdits.length > SENT_KEPT) sentEdits.shift()
  }
  return ticket
}

/** The send is over: the write was answered, refused, or its queueing has finished. */
export function endSend(ticket) {
  if (!ticket) return
  sendsOut.delete(ticket)
  if (ticket.sent) ticket.sent.overAt ??= Date.now()
  ticket.done()
}

/**
 * The server answered this write, and anything it had to queue is queued (api.js send). Its place
 * no longer holds back what is queued behind it, and a flush waiting for it is let go here, not
 * when the send is over: the send that owns this ticket is about to wait for that same flush, and
 * neither would move. endSend still follows once the send is over.
 */
export function markArrived(ticket, { queued = false, landed = false } = {}) {
  if (!ticket) return
  ticket.arrived = true
  if (ticket.sent) Object.assign(ticket.sent, { overAt: Date.now(), mayReplay: queued, landed })
  ticket.done()
}

// The edits this page has sent, oldest first. Each went out under the op id it would be replayed
// with, and the server keeps that id with the change it made (core/outbox.ts). An edit that is
// queued names the ones made before it to the same task (`after`), so the server knows those
// changes as the owner's earlier ones, whether their answers came back or not, and weighs the edit
// only against everybody else's. Without it, a save that took a second to arrive would look newer
// than the one the owner made right after it. The order is known within this page only.
const sentEdits = []
const SENT_KEPT = 2000
// The server takes at most this many per op (http/schemas.ts).
const MAX_AFTER = 20

// A server from before edits had an identity cannot be told any of that: it takes this page's own
// earlier save for somebody else's change, made when it arrived. So for it an edit is timed no
// earlier than the moment the last of the saves it follows was over, by when that save had reached
// the server or never would. It then wins over them, and the server records what it replaced. A
// save that was over when the edit was queued has its time stored with the edit (`overAt`), for a
// page that was reloaded since. One that was still out then was over within a request's deadline of
// the edit, since it started first. The margin is for the server's clock, which is known only to within
// the time a request takes; the server puts a time that is still to come at its own now.
const LONGEST_SEND_MS = 15000
const CLOCK_MARGIN_MS = 1000
// The last time a Date can hold: sending must never fail on a clock.
const MAX_DATE_MS = 8.64e15
const overAtOf = (opId) => sentEdits.find((s) => s.opId === opId)?.overAt ?? null
function timeAfterOwnSaves(op) {
  const at = Date.parse(op.at)
  if (!op.after || Number.isNaN(at)) return -Infinity
  return Math.max(...op.after.map((opId, i) => (overAtOf(opId) ?? op.overAt?.[i] ?? at + LONGEST_SEND_MS) + CLOCK_MARGIN_MS))
}

// Moves entries that are already timed to after the saves they follow. Only an edit that follows one
// moves, and the later edits to the same task with it: another task's edit keeps the time it was
// made, or it would win over a change made since that it never came after. The time before the move
// stays beside it, for what is shared by every task (doFlush, noteSent).
function afterOwnSaves(entries, offsetMs) {
  const lastOf = new Map()
  return entries.map(([key, op, at]) => {
    const own = Date.parse(at)
    if (Number.isNaN(own)) return [key, op, at]
    const t = Math.min(Math.max(own, timeAfterOwnSaves(op) + (Number.isFinite(offsetMs) ? offsetMs : 0), (lastOf.get(op.taskId) ?? -Infinity) + 1), MAX_DATE_MS)
    lastOf.set(op.taskId, t)
    return [key, op, new Date(t).toISOString(), at]
  })
}

// A move names the project and the section by ref; the task has their ids.
const fieldOf = (key) => (key === 'project' || key === 'section' ? `${key}Id` : key)
// The fields an edit is about. The project and the section are one place, as in core/outbox.ts
// editedFields: a project takes the section with it, and so does picking a section the project.
function fieldsSet(kind, body) {
  if (kind === 'complete_task' || kind === 'reopen_task') return ['status']
  const fields = new Set(Object.keys(body ?? {}).map(fieldOf))
  if (fields.has('projectId')) fields.add('sectionId')
  if (body?.section || body?.sectionId) fields.add('projectId')
  return [...fields]
}

// Times cannot help with a later save that changed nothing: such a server keeps no trace of it, so
// an earlier edit replayed after it (None, then Low that never arrived, then None again) would
// land on top. This page knows that save was taken, so the fields it set are left out of the
// earlier edit. Returns the op as it should go, or null when nothing of it is left.
function withoutReplaced(op) {
  const own = sentEdits.find((s) => s.opId === op.opId)
  if (!own) return op
  const replaced = new Set(sentEdits.filter((s) => s.landed && s.n > own.n && s.origin === own.origin && s.taskId === own.taskId).flatMap((s) => s.fields))
  if (!own.fields.some((f) => replaced.has(f))) return op
  const left = Object.keys(op.body ?? {}).filter((k) => !replaced.has(fieldOf(k)))
  if (!left.length) return null
  // A move is one thing: its place means nothing without its project.
  return op.kind === 'update_task' ? { ...op, body: Object.fromEntries(left.map((f) => [f, op.body[f]])) } : op
}

/**
 * The edits to a task that this page has sent and has no answer to, for a new one to name on its
 * way out: any of them may still be queued and replayed after it, and the server then knows that
 * the new one was made later.
 */
export function unansweredEdits(baseUrl, taskId) {
  const origin = connectionOrigin(baseUrl)
  return sentEdits.filter((s) => s.mayReplay && s.origin === origin && s.taskId === taskId).slice(-MAX_AFTER).map((s) => s.opId)
}

function sentBefore(ticket) {
  if (!ticket) return []
  return sentEdits.filter((s) => s.n < ticket.n && s.origin === ticket.origin && s.taskId === ticket.taskId).slice(-MAX_AFTER).map((s) => s.opId)
}

function reserveKey(ticket) {
  if (ticket.key === null) {
    ticket.key = issueKey()
    // Noted as soon as it is known, which is before any write queued behind it is stored: the
    // keys come off one chain in order, and this was asked for first.
    ticket.key.then((key) => { ticket.place = key }, () => {})
  }
  return ticket.key
}

// Waits until no write is still out with others queued behind it, or until `waitUntil`. Looks
// again after each wait: a write can start, and be overtaken, while the last one is waited for.
// `which` picks other writes to wait for instead.
async function sendsOutSettled(waitUntil, which = (t) => t.key !== null) {
  for (;;) {
    const out = [...sendsOut].filter((t) => which(t) && !t.arrived)
    const left = waitUntil - Date.now()
    if (!out.length || left <= 0) return
    let timer
    await Promise.race([Promise.all(out.map((t) => t.settled)), new Promise((resolve) => { timer = setTimeout(resolve, left) })])
    clearTimeout(timer)
  }
}

// The earliest place kept for a write that is still out, or null. Entries from there on must not
// be sent yet: they were made after that write, and sending them first would let it land on top.
function heldFrom() {
  let first = null
  for (const t of sendsOut) {
    if (t.place !== null && !t.arrived && (first === null || t.place < first)) first = t.place
  }
  return first
}

// The key for a write being queued. Every write still out that started before it (all of them when
// `ticket` is undefined) is given its key first, in start order, then this write takes its own.
// All of that happens before the first await, so two writes queued together keep this order.
async function placeFor(ticket) {
  const earlier = [...sendsOut].filter((t) => !ticket || t.n < ticket.n).sort((a, b) => a.n - b.n)
  for (const t of earlier) {
    reserveKey(t)
    t.overtaken = true
  }
  if (!ticket) return issueKey()
  const reserved = reserveKey(ticket)
  try {
    return await reserved
  } catch {
    // A reserved place that could not be made is not a reason to lose the write.
    return issueKey()
  }
}

// An entry with no origin was queued before edits were stamped. Nothing says where it belongs,
// so it is never sent. The counter record has no origin either, which is what keeps it out of
// the list.
async function listOps(origin) {
  const entries = await getQueue().entries()
  return entries
    .filter(([, op]) => op?.origin === origin)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
}

/** Counts the edits waiting for the server at `baseUrl`. Another server's edits are not this one's to show. */
export async function refreshPendingCount(baseUrl) {
  try {
    setPending((await listOps(connectionOrigin(baseUrl))).length)
  } catch {
    setPending(0)
  }
}

async function findCachedTask(baseUrl, id) {
  const detail = await cacheGet(`${baseUrl}/api/tasks/${encodeURIComponent(id)}`)
  if (detail?.data?.task) return detail.data.task
  let found = null
  await cachePatchAll((data) => {
    for (const key of ['tasks', 'subtasks']) {
      if (!found && Array.isArray(data?.[key])) found = data[key].find((t) => t?.id === id) || null
    }
    return undefined
  })
  return found
}

/**
 * Whether a stored answer is one a queued write can have changed: a task, or a list of tasks or
 * subtasks. These are the shapes patchTaskEverywhere and addCreatedTask write to, and nothing else
 * in the copy is touched by the queue (api.js uses this to tell which answers the unsent edits
 * have to be shown over).
 */
export function holdsTaskData(data) {
  if (!data || typeof data !== 'object') return false
  return Boolean(data.task) || Array.isArray(data.tasks) || Array.isArray(data.subtasks)
}

function patchTaskEverywhere(id, fields) {
  return cachePatchAll((data) => {
    if (!data || typeof data !== 'object') return undefined
    let changed = false
    const next = { ...data }
    if (data.task?.id === id) {
      next.task = { ...data.task, ...fields }
      changed = true
    }
    for (const key of ['tasks', 'subtasks']) {
      if (Array.isArray(data[key]) && data[key].some((t) => t?.id === id)) {
        next[key] = data[key].map((t) => (t?.id === id ? { ...t, ...fields } : t))
        changed = true
      }
    }
    return changed ? next : undefined
  })
}

/**
 * Where a new task goes, from the copy, as Store.nextPosition answers on the server: the number
 * before the first task in the copy, so it shows at the top, or for a subtask (`subtask` true) the
 * number after the last, so a parent's steps keep the order they were added in. A create carries
 * it (api.js), on the first attempt and in the queued copy alike, so the task shows in its place
 * under the manual sort at once and stays where the owner saw it whether the create is saved now,
 * replayed later, or saved now with its answer lost. A copy with no numbered task gives 1, as the
 * server would for an empty list.
 *
 * Undefined when the copy cannot be read (storage denied or failing, which offlineCache.js
 * swallows so that the dashboard keeps working online). The tasks the owner sees were loaded all
 * the same, so a number made up from a copy that could not be read could put the new task among
 * them. With no number the server places it, which is what the number stands for.
 */
export async function nextCachedPosition({ subtask = false } = {}) {
  let min = Infinity
  let max = -Infinity
  const readable = await cacheScan((data) => {
    if (!data || typeof data !== 'object') return
    const seen = [data.task, ...(Array.isArray(data.tasks) ? data.tasks : []), ...(Array.isArray(data.subtasks) ? data.subtasks : [])]
    for (const t of seen) {
      if (typeof t?.position !== 'number' || !Number.isFinite(t.position)) continue
      if (t.position < min) min = t.position
      if (t.position > max) max = t.position
    }
  })
  if (!readable) return undefined
  if (min === Infinity) return 1
  return subtask ? max + 1 : min - 1
}

async function addCreatedTask(baseUrl, myTasksUrl, task) {
  const projectUrl = task.projectId ? `${baseUrl}/api/projects/${encodeURIComponent(task.projectId)}` : null
  const parentUrl = task.parentId ? `${baseUrl}/api/tasks/${encodeURIComponent(task.parentId)}` : null
  // A list the task is in already (the server saved it, its answer was lost, and a poll read the
  // list meanwhile) is left as it is, and so is its stored detail.
  const has = (rows) => rows.some((t) => t?.id === task.id)
  await cachePatchAll((data, key) => {
    if ((key === myTasksUrl || key === projectUrl) && Array.isArray(data?.tasks) && !has(data.tasks)) return { ...data, tasks: [task, ...data.tasks] }
    if (key === parentUrl && Array.isArray(data?.subtasks) && !has(data.subtasks)) return { ...data, subtasks: [...data.subtasks, task] }
    return undefined
  })
  const detailUrl = `${baseUrl}/api/tasks/${encodeURIComponent(task.id)}`
  if (await cacheGet(detailUrl)) return
  await cachePut(detailUrl, {
    task, subtasks: [], blockers: [], blocking: [], comments: [], links: [], history: [],
  })
}

/** The edits waiting for the server at `baseUrl`, as `[key, op]` in the order they will be sent. */
export async function pendingEdits(baseUrl) {
  try {
    return await listOps(connectionOrigin(baseUrl))
  } catch {
    return []
  }
}

/**
 * A fresh answer from the server with the edits it does not have yet shown over it. `copy` is the
 * stored answer to the same request, or null: a row that is in it only because of a waiting edit
 * (a task made offline, one reopened offline) is carried over, since the server left it out.
 * Everything no waiting edit touches is the server's, so a save to another task shows at once.
 */
export function showPendingOver(data, copy, entries) {
  const ops = entries.map(([, op]) => op)
  const edits = ops.filter((op) => EDIT_KINDS.has(op.kind)).map((op) => ({ id: op.taskId, fields: shownFields(op.kind, op.body ?? {}, op.at) }))
  const edited = (task) => edits.reduce((t, e) => (t?.id === e.id ? { ...t, ...e.fields } : t), task)
  const kept = new Set(ops.filter((op) => op.kind === 'create_task' || op.kind === 'reopen_task' || (op.kind === 'update_task' && op.body?.status !== undefined)).map((op) => op.taskId))
  const next = { ...data }
  if (data.task) next.task = edited(data.task)
  for (const key of ['tasks', 'subtasks']) {
    if (!Array.isArray(data[key])) continue
    const there = new Set(data[key].map((t) => t?.id))
    const carried = (Array.isArray(copy?.[key]) ? copy[key] : []).filter((t) => kept.has(t?.id) && !there.has(t.id))
    next[key] = (key === 'tasks' ? [...carried, ...data[key]] : [...data[key], ...carried]).map(edited)
  }
  if (data.task && Array.isArray(data.comments)) {
    // One the server took, whose answer was lost, is in its answer already.
    const saved = new Set(data.comments.map((c) => c?.id))
    const waiting = ops.filter((op) => op.kind === 'add_comment' && op.taskId === data.task.id && !saved.has(commentIdFor(op.opId)))
    next.comments = [...data.comments, ...waiting.map((op) => ({ id: commentIdFor(op.opId), taskId: op.taskId, author: 'human', body: op.body?.body, createdAt: op.at }))]
  }
  return next
}

// Writes on their way into the queue. A write takes its place first and is stored a moment later,
// after its lookups. A send that starts in between waits for it (doFlush), so it does not go
// out after writes that were made later.
const queuing = new Set()
const QUEUING_WAIT_MS = 2000

/**
 * Queues one task write and returns what the server would have answered, built from the local
 * copy, so the caller carries on exactly as it does online.
 */
export function queueOfflineWrite(write, now = Date.now(), { base, ticket } = {}) {
  const queued = queueWrite(write, now, base, ticket)
  const settled = queued.then(() => {}, () => {})
  queuing.add(settled)
  settled.then(() => queuing.delete(settled))
  return queued
}

/**
 * The server version of a task as this device has it right now: the `base` an edit made now
 * would carry. A send that may end up queued after its deadline reads this when it STARTS, in
 * parallel with the request, and hands it to queueOfflineWrite with the start time. Otherwise
 * the op would carry the version and time of the moment the deadline ran out: if the server had
 * taken the edit and another device changed the field meanwhile (and a poll cached that), the
 * replay would claim to have seen the newer change and to be later than it, and overwrite it.
 * Resolves to undefined when the copy cannot be read, which queueing treats as "work it out then".
 * A write's place in the queue is the order its request started (beginSend, placeFor), so
 * serverClock.js, which makes times rise in queue order, only ever lifts an op above ops made
 * before it. The limit that remains: the order is known within this page only. A write made by
 * another tab of the same device is ordered by the key it was given when it was queued.
 */
export async function captureBase(baseUrl, taskId) {
  try {
    const existing = await findCachedTask(baseUrl, taskId)
    return versionOf(existing)
  } catch {
    return undefined
  }
}

// A task this device made offline has no server version to compare against yet.
function versionOf(task) {
  return task && !task.offlineCreated ? task.updatedAt ?? null : null
}

async function queueWrite({ baseUrl, origin = connectionOrigin(baseUrl), myTasksUrl, kind, taskId, opId = newOpId(), body = {} }, now, capturedBase, ticket) {
  const at = new Date(now).toISOString()
  // The place in the queue is taken first, before anything else is awaited, so two writes are
  // sent in the order they were made even when the second one's lookups below finish first. Writes
  // that started earlier and are still out take their places before this one (placeFor).
  const key = await placeFor(ticket)
  // For a create this finds one the server did save: its answer was lost, and a poll has read the
  // task since. The copy then has the server's own version of it, which is kept (showInCopy).
  const existing = await findCachedTask(baseUrl, taskId)
  // A version read when the edit was made (captureBase) beats the one in the copy now. The preview
  // below still uses the copy as it is now.
  const base = capturedBase !== undefined ? capturedBase : versionOf(kind === 'create_task' ? null : existing)
  const after = EDIT_KINDS.has(kind) ? sentBefore(ticket) : []

  let opBody = body
  if (kind === 'create_task') {
    opBody = {}
    for (const field of CREATE_FIELDS) if (body[field] !== undefined) opBody[field] = body[field]
    // The number the first attempt carried, so the two agree; a caller that chose none gets the
    // copy's next, and none at all when the copy cannot be read (the server then places it).
    const position = typeof body.position === 'number' && Number.isFinite(body.position) ? body.position : await nextCachedPosition({ subtask: Boolean(body.parentId) })
    if (position !== undefined) opBody.position = position
  }
  await getQueue().put(key, { origin, opId, kind, taskId, at, base, body: opBody, ...(after.length ? { after, overAt: after.map(overAtOf) } : {}) })
  // The count ("2 changes waiting") is published once the copy shows the edit too, not between
  // the two: a reload in that gap found the edit queued and the copy without it, so a task
  // completed in local mode came back open (the weekly UI run of 2026-11-23). It is published
  // even when the copy cannot be written, since the edit is queued all the same.
  try {
    const shown = await showInCopy({ baseUrl, myTasksUrl, opId, kind, taskId, body, opBody, existing, at })
    if (ticket?.overtaken && kind !== 'add_comment') await showLaterEdits({ baseUrl, myTasksUrl, origin, key, taskId })
    return shown
  } finally {
    await refreshPendingCount(origin)
  }
}

// A write queued into a place kept for it comes after edits the copy already shows: later ones,
// made while it was out. Showing it last would leave the copy on the older value (title A over the
// newer B) until the next reload from the server, and give the next edit a stale start. So the
// later edits to the same task are shown again over it, in queue order, which is the order the
// server will apply them in. A failure here leaves the copy as it was; the queue is right all the same.
async function showLaterEdits({ baseUrl, myTasksUrl, origin, key, taskId }) {
  try {
    for (const [laterKey, op] of await listOps(origin)) {
      if (laterKey <= key || op.taskId !== taskId || !EDIT_KINDS.has(op.kind)) continue
      await showInCopy({ baseUrl, myTasksUrl, kind: op.kind, taskId, body: op.body ?? {}, opBody: op.body ?? {}, existing: null, at: op.at })
    }
  } catch {
    // The copy keeps what it has.
  }
}

// What a queued edit changes on the task as the copy shows it.
function shownFields(kind, body, at) {
  if (kind === 'complete_task') return { status: 'done', completedAt: at }
  if (kind === 'reopen_task') return { status: 'open', completedAt: null }
  if (kind === 'update_task') return body
  let fields = {}
  if (kind === 'move_task') {
    // The board sends a section id (or null for "No section"). A name could not be resolved
    // here, so anything else waits for the server to place it.
    if (body.section === null || /^s_[0-9a-z]+$/.test(String(body.section))) fields = { sectionId: body.section }
    // A reorder (the list's manual sort) carries the task's new number, which the local copy shows.
    if (typeof body.position === 'number' && Number.isFinite(body.position)) fields = { ...fields, position: body.position }
  }
  return fields
}

// What a queued write looks like in the stored copy, so every view shows it before it is sent.
async function showInCopy({ baseUrl, myTasksUrl, opId, kind, taskId, body, opBody, existing, at }) {
  if (kind === 'create_task') {
    // The server has this task, and the copy has the server's version of it. A made-up one in its
    // place would lose that version, and an edit made next could then overwrite a newer change
    // from another device without either of them being told.
    if (existing && !existing.offlineCreated) {
      await addCreatedTask(baseUrl, myTasksUrl, existing)
      notifyTaskChanges()
      return { task: existing }
    }
    // A subtask made with no project of its own takes its parent's, as Store.createTask does on
    // the server (and will again when this op is replayed), so the copy shows it under the
    // parent's project at once: in My tasks, in the project's board, and in its own Project
    // field. Only the project is inherited there; the section is not.
    const parent = opBody.parentId && opBody.projectId == null ? await findCachedTask(baseUrl, opBody.parentId) : null
    const task = {
      notes: '', priority: 'none', dueAt: null, startAt: null, sectionId: null, parentId: null,
      recurrence: null, assignee: null, ...opBody, projectId: opBody.projectId ?? parent?.projectId ?? null,
      id: taskId, status: 'open', sourceType: null, sourceUrl: opBody.sourceUrl ?? null, untrustedText: false, customFields: {},
      createdAt: at, updatedAt: at, completedAt: null, offlineCreated: true,
    }
    await addCreatedTask(baseUrl, myTasksUrl, task)
    notifyTaskChanges()
    return { task }
  }

  if (kind === 'add_comment') {
    const comment = { id: commentIdFor(opId), taskId, author: 'human', body: body.body, createdAt: at }
    await cachePatchAll((data) => (
      data?.task?.id === taskId && Array.isArray(data.comments) && !data.comments.some((c) => c?.id === comment.id) ? { ...data, comments: [...data.comments, comment] } : undefined
    ))
    return { comment }
  }

  const fields = shownFields(kind, body, at)
  await patchTaskEverywhere(taskId, fields)
  notifyTaskChanges()
  const task = { ...(existing || { id: taskId }), ...fields }
  return kind === 'complete_task' ? { task, next: null } : { task }
}

/**
 * Hands the edits made before any connection to the server at `baseUrl`, so the next request
 * sends them. Called once that server has answered a connection test. Resolves to how many moved.
 */
export async function adoptLocalOutbox(baseUrl) {
  const origin = connectionOrigin(baseUrl)
  let moved = 0
  try {
    for (const [key] of await listOps(LOCAL_ORIGIN)) {
      // The list above is a snapshot, and another tab may have connected meanwhile. Each entry is
      // read again, checked, and restamped in one step, so it goes to exactly one server: one
      // already claimed is left with its server, and one already sent and deleted is not
      // brought back.
      const claimed = await getQueue().update(key, (op) => (op?.origin === LOCAL_ORIGIN ? { ...op, origin } : undefined))
      if (claimed) moved += 1
    }
  } catch {
    // Whatever did not move stays local and is adopted on the next connection.
  }
  return moved
}

const flushing = new Map()
// How old a stored reading of the server's clock may be to stand in for one that could not be taken.
const MAX_FALLBACK_AGE_MS = 60 * 60 * 1000

/**
 * Sends everything queued for the server at `baseUrl`. Resolves to true when none of it is left.
 * Never throws: a failure leaves the unsent edits queued and is reported through offlineStatus.
 */
export function flushOutbox(baseUrl, token) {
  const origin = connectionOrigin(baseUrl)
  if (!flushing.has(origin)) {
    flushing.set(origin, doFlush(origin, token).catch(() => false).finally(() => flushing.delete(origin)))
  }
  return flushing.get(origin)
}

const encoder = new TextEncoder()

// The op as the server takes it: `origin` and `overAt` are this side's bookkeeping and the schema is strict.
function wireOp({ origin, overAt, ...op }) {
  return op
}

// What is sent for an entry: the stored op with its time corrected (serverClock.js). Entries are
// `[key, op, at]` once doFlush has worked the times out.
function sentOp([, op, at]) {
  return wireOp(at === undefined ? op : { ...op, at })
}

/** The longest run from the front of `entries` that fits one request. Empty when the first op alone is too big. */
function takeBatch(entries) {
  const batch = []
  let bytes = 0
  for (const entry of entries) {
    const size = encoder.encode(JSON.stringify(sentOp(entry))).length + 1
    if (batch.length >= MAX_BATCH_OPS || bytes + size > MAX_BATCH_BYTES) break
    batch.push(entry)
    bytes += size
  }
  return batch
}

function summarize(results) {
  return {
    failed: false,
    synced: results.filter((r) => r.status === 'applied' || r.status === 'conflict' || r.status === 'duplicate').length,
    conflicts: results.filter((r) => r.status === 'conflict')
      .map((r) => ({ taskId: r.taskId, title: r.title, fields: (r.conflicts || []).map((c) => c.field) })),
    rejected: results.filter((r) => r.status === 'rejected').map((r) => ({ taskId: r.taskId, error: r.error })),
  }
}

async function doFlush(origin, token) {
  // A write that has its place but is not stored yet goes with this send, not the next one. The
  // wait is short and bounded: a store that never answers must not hold the queue.
  if (queuing.size) {
    let timer
    await Promise.race([Promise.all([...queuing]), new Promise((resolve) => { timer = setTimeout(resolve, QUEUING_WAIT_MS) })])
    clearTimeout(timer)
  }
  // A write still out with others queued behind it (they keep its place) goes first, so the flush
  // waits for it: it is answered, or it runs out of time and is queued, within the request
  // deadline. Every request waits for this flush in turn (api.js), which is what keeps a view from
  // reloading the server's state while edits it does not have yet are still here: the reload would
  // replace the copy that shows them, and a task made offline would drop out of the list.
  // The queue is sent whole or not at all. If a write is still out when the wait runs out, or one
  // started while the list was being read, and something in the list is behind its place, nothing
  // is sent: part of the queue would go ahead of it (the later edit, then the earlier one on top),
  // and a refusal reported for a part would offer to discard edits that were never tried. The next
  // request flushes again. The place is read right after the list with nothing awaited between:
  // every entry in the list was stored after the places before it were known.
  const waitUntil = Date.now() + SENDS_OUT_WAIT_MS
  let entries
  for (;;) {
    await sendsOutSettled(waitUntil)
    try {
      entries = await listOps(origin)
    } catch {
      return true
    }
    const held = heldFrom()
    if (held === null || !entries.some(([key]) => key > held)) break
    if (Date.now() >= waitUntil) return true
  }
  if (!entries.length) return true

  // Learn the server's time now, so the times sent are in it. A measurement that fails or times
  // out falls back to the last stored one if it is recent (an old one says little about a clock
  // that may have been corrected since), then to the device's own readings: it never blocks or
  // fails the send. Worked out once for the whole queue so every batch agrees.
  const fresh = await measureServerTime(origin, token)
  const offsetMs = (fresh ? storedOffset(origin) : storedOffset(origin, { maxAgeMs: MAX_FALLBACK_AGE_MS }))?.offsetMs
  const timed = (list) => {
    const times = correctedTimes(list, { offsetMs, floorMs: lastSentAt(origin), now: Date.now() })
    return list.map(([key, op], i) => [key, op, times[i]])
  }
  entries = timed(entries)

  const results = []
  // Set when the server is from before `after`, which its strict schema refuses. It does not keep
  // the ids of live edits either, so the order is told in the times instead (timeAfterOwnSaves).
  // Every edit carries the field, empty or not, so that such a server always shows itself.
  let withoutAfter = false
  // An edit too big for any request can never be sent. It is set aside so the ones behind it
  // still go, and reported at the end as refused, where the owner can discard it.
  const tooBig = []
  // What was sent before a later batch failed is still worth reporting.
  const stop = async (failure) => {
    await refreshPendingCount(origin)
    if (failure) setLastSync(failure)
    else if (results.length) setLastSync(summarize(results))
    return false
  }

  while (entries.length) {
    const batch = takeBatch(entries)
    if (!batch.length) {
      tooBig.push(entries.shift())
      continue
    }

    let response
    let data
    const sentAtMs = Date.now()
    try {
      // Bounded, answer and body both: every request waits for this flush (api.js), so one that
      // hung on a dead route would hold them all. A batch can be up to 900 KB of edits, hence the
      // generous limit. Running out of time is a network failure: the batch stays queued and is
      // sent again, and the op ids make a repeat of one the server did take harmless.
      ;({ response, data } = await withTimeout(OUTBOX_TIMEOUT_MS, async (signal) => {
        const res = await fetch(`${origin}/api/outbox`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
          body: JSON.stringify({ deviceId: deviceId(), ops: batch.map(sentOp).map(({ after, ...op }) => (EDIT_KINDS.has(op.kind) && !withoutAfter ? { ...op, after: after ?? [] } : op)) }),
          signal,
        })
        return { response: res, data: res.ok || res.status === 400 ? await res.json().catch(() => ({})) : null }
      }))
    } catch {
      return stop(null)
    }
    if (!response.ok) {
      if (response.status === 400 && !withoutAfter && batch.some(([, op]) => EDIT_KINDS.has(op.kind)) && /unrecognized key.*\bafter\b/i.test(data?.error?.message || '')) {
        withoutAfter = true
        // An edit made after these and still out has to be known to have been taken, or not, first.
        const edited = new Set(entries.map(([, op]) => op.taskId))
        await sendsOutSettled(Date.now() + SENDS_OUT_WAIT_MS, (t) => t.sent && edited.has(t.taskId))
        const left = []
        for (const [key, op] of entries) {
          const still = withoutReplaced(op)
          if (still) left.push([key, still])
          else await getQueue().delete(key)
        }
        entries = afterOwnSaves(timed(left), offsetMs)
        continue
      }
      // A gateway error means still offline. Anything else is the server refusing the batch, which
      // the owner has to see: the changes are still here, and only the owner can decide to drop them.
      if ([502, 503, 504].includes(response.status)) return stop(null)
      return stop({ failed: true, status: response.status, count: entries.length + tooBig.length })
    }

    // Only what the server says it dealt with leaves the queue. The op ids make sending the
    // rest again harmless.
    const answered = Array.isArray(data?.results) ? data.results : []
    const acknowledged = new Set(answered.map((r) => r.opId))
    results.push(...answered)
    let latest = -Infinity
    for (const [key, op, at, unmoved = at] of batch) {
      if (!acknowledged.has(op.opId)) continue
      await getQueue().delete(key)
      const sent = sentEdits.find((s) => s.opId === op.opId)
      if (sent) sent.mayReplay = false
      const ms = Date.parse(unmoved)
      if (ms > latest) latest = ms
    }
    // The next flush starts above what this one sent, but never above what the server could have
    // applied: it clamps a time to its own clock, so a later time was applied as the server's now
    // at that moment, and keeping the wire time would push later edits above their true place. Nor
    // does it start above a time one task's edit was moved to (afterOwnSaves): the next flush may
    // carry another task's.
    if (Number.isFinite(latest)) noteSent(origin, Math.min(latest, sentAtMs + (Number.isFinite(offsetMs) ? offsetMs : 0)))
    if (batch.some(([, op]) => !acknowledged.has(op.opId))) {
      return stop({ failed: true, status: response.status, count: (await listOps(origin)).length })
    }
    entries = entries.slice(batch.length)
  }

  await refreshPendingCount(origin)
  if (tooBig.length) {
    setLastSync({ failed: true, status: 413, count: tooBig.length })
    return false
  }
  setLastSync(summarize(results))
  return true
}

/** Drops the edits queued for the server at `baseUrl`. Another server's edits stay for it. */
export async function discardOutbox(baseUrl) {
  try {
    for (const [key] of await listOps(connectionOrigin(baseUrl))) await getQueue().delete(key)
  } catch {
    // Nothing queued that can be dropped.
  }
  setPending(0)
  setLastSync(null)
}
