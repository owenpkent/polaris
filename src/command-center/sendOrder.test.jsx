import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest'
import { MY_TASKS_QUERY, REQUEST_TIMEOUT_MS, abortReads, createApiClient } from './api'
import { cacheGet, memoryBackend, setCacheBackend } from './offlineCache'
import { getOfflineState, resetOfflineStatus } from './offlineStatus'
import { SENDS_OUT_WAIT_MS, discardOutbox, flushOutbox, queueOfflineWrite, setOutboxBackend } from './outbox'
import { resetServerClock } from './serverClock'

const TASK = { id: 't_aaaaaaaaaa', title: 'Original', status: 'open', priority: 'none', updatedAt: '2026-09-21T08:00:00.000Z' }
const START = '2026-09-21T10:00:00.000Z'

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body), json: async () => body }
}

let queue
beforeEach(() => {
  global.fetch = vi.fn()
  setCacheBackend(memoryBackend())
  queue = memoryBackend()
  setOutboxBackend(queue)
  resetOfflineStatus()
  localStorage.clear()
  resetServerClock()
})

afterEach(() => {
  abortReads()
  vi.useRealTimers()
})

async function seed(client) {
  global.fetch.mockResolvedValueOnce(jsonResponse(200, { tasks: [TASK], total: 1 }))
  await client.listTasks(MY_TASKS_QUERY)
  global.fetch.mockResolvedValueOnce(jsonResponse(200, { task: TASK, subtasks: [], comments: [] }))
  await client.getTask(TASK.id)
  await vi.waitFor(async () => expect(await cacheGet(`http://x/api/tasks/${TASK.id}`)).not.toBeNull())
}

// The server as the test needs it: the first PATCH never answers (it ends when aborted), later ones
// fail at once, the clock reading and the outbox answer as a healthy server does. Every body posted
// to /api/outbox is kept.
function serverWithHangingFirstPatch() {
  const posted = []
  let patches = 0
  global.fetch = vi.fn((url, init) => {
    if (init?.method === 'PATCH') {
      patches += 1
      if (patches > 1) return Promise.reject(new TypeError('Failed to fetch'))
      return new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')), { once: true })
      })
    }
    if (url === 'http://x/api/outbox') {
      const sent = JSON.parse(init.body)
      posted.push(sent)
      return Promise.resolve(jsonResponse(200, { results: sent.ops.map((o) => ({ opId: o.opId, taskId: o.taskId, status: 'applied', conflicts: [] })) }))
    }
    return Promise.resolve(jsonResponse(200, { events: [], headId: 1, now: new Date().toISOString() }))
  })
  return posted
}

// Save title A (its request hangs), then 5 s later title B (fails at once, so it is queued first).
async function saveAThenB(client) {
  const a = client.updateTask(TASK.id, { title: 'A' })
  await vi.advanceTimersByTimeAsync(5000)
  const b = client.updateTask(TASK.id, { title: 'B' })
  await vi.advanceTimersByTimeAsync(0)
  await b
  return a
}

describe('the order writes are queued in', () => {
  test('a write that hangs and is queued after a later one is still sent first', async () => {
    const client = createApiClient('http://x', 'tok')
    await seed(client)
    vi.useFakeTimers()
    vi.setSystemTime(new Date(START))
    const posted = serverWithHangingFirstPatch()

    const a = await (async () => {
      const pending = saveAThenB(client)
      await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS)
      return pending
    })()
    expect(a.task).toMatchObject({ title: 'A' })

    await flushOutbox('http://x', 'tok')
    expect(posted).toHaveLength(1)
    const ops = posted[0].ops
    expect(ops.map((o) => o.body.title)).toEqual(['A', 'B'])
    expect(Date.parse(ops[0].at)).toBeLessThan(Date.parse(ops[1].at))
  })

  test('a flush asked for while the first write is still out sends nothing until it settles, then A and B in order', async () => {
    const client = createApiClient('http://x', 'tok')
    await seed(client)
    vi.useFakeTimers()
    vi.setSystemTime(new Date(START))
    const posted = serverWithHangingFirstPatch()

    const first = client.updateTask(TASK.id, { title: 'A' })
    await vi.advanceTimersByTimeAsync(5000)
    await client.updateTask(TASK.id, { title: 'B' })
    // B is queued behind A, which is still out and holds its place.
    const flushed = flushOutbox('http://x', 'tok')
    await vi.advanceTimersByTimeAsync(5000)
    expect(posted).toHaveLength(0)
    expect(global.fetch.mock.calls.filter(([url]) => String(url).includes('/api/events'))).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS)
    await first
    await flushed
    expect(posted).toHaveLength(1)
    expect(posted[0].ops.map((o) => o.body.title)).toEqual(['A', 'B'])
  })

  test('a write that was answered live leaves the one queued behind it to go alone', async () => {
    const client = createApiClient('http://x', 'tok')
    await seed(client)
    vi.useFakeTimers()
    vi.setSystemTime(new Date(START))
    let patches = 0
    let answerA
    const posted = []
    global.fetch = vi.fn((url, init) => {
      if (init?.method === 'PATCH') {
        patches += 1
        if (patches > 1) return Promise.reject(new TypeError('Failed to fetch'))
        return new Promise((resolve) => { answerA = () => resolve(jsonResponse(200, { task: { ...TASK, title: 'A' } })) })
      }
      if (url === 'http://x/api/outbox') {
        const sent = JSON.parse(init.body)
        posted.push(sent)
        return Promise.resolve(jsonResponse(200, { results: sent.ops.map((o) => ({ opId: o.opId, taskId: o.taskId, status: 'applied', conflicts: [] })) }))
      }
      return Promise.resolve(jsonResponse(200, { events: [], headId: 1, now: new Date().toISOString() }))
    })

    const a = client.updateTask(TASK.id, { title: 'A' })
    await vi.advanceTimersByTimeAsync(5000)
    await client.updateTask(TASK.id, { title: 'B' })
    answerA()
    await vi.advanceTimersByTimeAsync(0)
    await a
    await flushOutbox('http://x', 'tok')
    expect(posted).toHaveLength(1)
    expect(posted[0].ops.map((o) => o.body.title)).toEqual(['B'])
  })

  // The server took A and its answer stopped part of the way: A is queued as it was made. It has
  // to go into its own place, ahead of B, or the replay of A would land on top of B.
  test('an edit the server took, whose answer was lost, is still sent ahead of the one queued behind it', async () => {
    const client = createApiClient('http://x', 'tok')
    await seed(client)
    vi.useFakeTimers()
    vi.setSystemTime(new Date(START))
    let patches = 0
    const posted = []
    global.fetch = vi.fn((url, init) => {
      if (init?.method === 'PATCH') {
        patches += 1
        if (patches > 1) return Promise.reject(new TypeError('Failed to fetch'))
        return Promise.resolve({ ok: true, status: 200, text: () => new Promise(() => {}) })
      }
      if (url === 'http://x/api/outbox') {
        const sent = JSON.parse(init.body)
        posted.push(sent)
        return Promise.resolve(jsonResponse(200, { results: sent.ops.map((o) => ({ opId: o.opId, taskId: o.taskId, status: 'applied', conflicts: [] })) }))
      }
      return Promise.resolve(jsonResponse(200, { events: [], headId: 1, now: new Date().toISOString() }))
    })

    const a = saveAThenB(client)
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS)
    await a
    // The send that lost its answer does not carry the queue itself.
    expect(posted).toHaveLength(0)
    await flushOutbox('http://x', 'tok')
    expect(posted).toHaveLength(1)
    expect(posted[0].ops.map((o) => o.body.title)).toEqual(['A', 'B'])
    expect(Date.parse(posted[0].ops[0].at)).toBeLessThan(Date.parse(posted[0].ops[1].at))
  })

  // Two writes are out with a third queued behind them. The first is answered and starts the
  // flush, which waits for the second. When the second is answered it waits for that same flush,
  // so the flush has to be let go by the answer, not by the send being over.
  test('a flush waiting for a write is let go when that write is answered', async () => {
    const client = createApiClient('http://x', 'tok')
    await seed(client)
    vi.useFakeTimers()
    vi.setSystemTime(new Date(START))
    let patches = 0
    const answers = []
    const posted = []
    global.fetch = vi.fn((url, init) => {
      if (init?.method === 'PATCH') {
        patches += 1
        if (patches > 2) return Promise.reject(new TypeError('Failed to fetch'))
        const body = JSON.parse(init.body)
        return new Promise((resolve) => { answers.push(() => resolve(jsonResponse(200, { task: { ...TASK, ...body } }))) })
      }
      if (url === 'http://x/api/outbox') {
        const sent = JSON.parse(init.body)
        posted.push(sent)
        return Promise.resolve(jsonResponse(200, { results: sent.ops.map((o) => ({ opId: o.opId, taskId: o.taskId, status: 'applied', conflicts: [] })) }))
      }
      return Promise.resolve(jsonResponse(200, { events: [], headId: 1, now: new Date().toISOString() }))
    })

    let done = 0
    const first = client.updateTask(TASK.id, { title: 'A' }).then(() => { done += 1 })
    const second = client.updateTask(TASK.id, { notes: 'N' }).then(() => { done += 1 })
    await vi.advanceTimersByTimeAsync(1000)
    await client.updateTask(TASK.id, { title: 'B' })
    answers[0]()
    await vi.advanceTimersByTimeAsync(100)
    expect(posted).toHaveLength(0) // the flush is waiting for the second write
    answers[1]()
    await vi.advanceTimersByTimeAsync(100)
    expect(posted).toHaveLength(1)
    expect(posted[0].ops.map((o) => o.body.title)).toEqual(['B'])
    expect(done).toBe(2)
    await Promise.all([first, second])
  })

  // A is queued last and so is shown in the copy last, but B was made after it: the copy has to
  // end on B, as the server will, or the task reopens offline on the older title.
  test('the stored copy ends on the later edit when the earlier one is queued after it', async () => {
    const client = createApiClient('http://x', 'tok')
    await seed(client)
    vi.useFakeTimers()
    vi.setSystemTime(new Date(START))
    let patches = 0
    global.fetch = vi.fn((url, init) => {
      if (init?.method === 'PATCH') {
        patches += 1
        if (patches > 1) return Promise.reject(new TypeError('Failed to fetch'))
        return new Promise((resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')), { once: true })
        })
      }
      // Every read fails, so each one is answered from the copy.
      return Promise.reject(new TypeError('Failed to fetch'))
    })
    const titles = async () => [
      (await client.getTask(TASK.id)).task.title,
      (await client.listTasks(MY_TASKS_QUERY)).tasks.find((t) => t.id === TASK.id).title,
    ]

    const first = client.updateTask(TASK.id, { title: 'A', notes: 'from A' })
    await vi.advanceTimersByTimeAsync(5000)
    await client.updateTask(TASK.id, { title: 'B' })
    expect(await titles()).toEqual(['B', 'B'])
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS)
    await first
    expect(await titles()).toEqual(['B', 'B'])
    // What only the earlier edit touched is kept.
    expect((await client.getTask(TASK.id)).task.notes).toBe('from A')
  })

  // An edit to one task hangs, a new task is made offline behind it, and the route comes back for
  // two seconds. Nothing may reload the list from the server while the new task is still only
  // here: the server's list does not have it, and would replace the copy that does.
  test('a task made offline stays in the list through a brief reconnect while an earlier write is still out', async () => {
    const client = createApiClient('http://x', 'tok')
    await seed(client)
    const listUrl = global.fetch.mock.calls[0][0]
    vi.useFakeTimers()
    vi.setSystemTime(new Date(START))
    let up = false
    const posted = []
    const listReads = []
    global.fetch = vi.fn((url, init) => {
      if (init?.method === 'PATCH') {
        return new Promise((resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')), { once: true })
        })
      }
      if (!up) return Promise.reject(new TypeError('Failed to fetch'))
      if (url === 'http://x/api/outbox') {
        posted.push(JSON.parse(init.body))
        return Promise.resolve(jsonResponse(200, { results: [] }))
      }
      if (url === listUrl) {
        listReads.push(url)
        return Promise.resolve(jsonResponse(200, { tasks: [TASK], total: 1 }))
      }
      return Promise.resolve(jsonResponse(200, { events: [], headId: 1, now: new Date().toISOString() }))
    })
    const listed = async () => (await cacheGet(listUrl)).data.tasks.map((t) => t.title)

    const edit = client.updateTask(TASK.id, { priority: 'high' })
    await vi.advanceTimersByTimeAsync(3000)
    await client.createTask({ title: 'Made offline' })
    expect(await listed()).toContain('Made offline')

    up = true
    await vi.advanceTimersByTimeAsync(1000)
    let probed = false
    const probe = client.getEvents().then(() => { probed = true })
    await vi.advanceTimersByTimeAsync(1000)
    // The route is back and the probe was answered, but it is held with the flush, so the app does
    // not yet count as online and no view reloads: nothing was sent past the edit that is still
    // out, and the list was not read from the server.
    expect(probed).toBe(false)
    expect(getOfflineState().offline).toBe(true)
    expect(posted).toHaveLength(0)
    expect(listReads).toHaveLength(0)
    expect(await listed()).toContain('Made offline')

    up = false
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS)
    await edit
    await probe
    expect(await listed()).toContain('Made offline')
    expect((await client.listTasks(MY_TASKS_QUERY)).tasks.map((t) => t.title)).toContain('Made offline')
    expect(getOfflineState().pending).toBe(2)
  })

  // The same, but it is My tasks being reopened that finds the route back: its list is read from
  // the server before the flush, which then fails because the route has gone again. That list has
  // neither the new title nor the new task, and must not replace the copy that has both.
  test('a list read before a flush that fails does not replace the copy that shows the unsent edits', async () => {
    const client = createApiClient('http://x', 'tok')
    await seed(client)
    const listUrl = global.fetch.mock.calls[0][0]
    vi.useFakeTimers()
    vi.setSystemTime(new Date(START))
    let up = false
    global.fetch = vi.fn((url, init) => {
      if (init?.method === 'PATCH') {
        return new Promise((resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')), { once: true })
        })
      }
      if (!up) return Promise.reject(new TypeError('Failed to fetch'))
      if (url === listUrl) return Promise.resolve(jsonResponse(200, { tasks: [TASK], total: 1 }))
      return Promise.resolve(jsonResponse(200, { events: [], headId: 1, now: new Date().toISOString() }))
    })
    const titles = (data) => data.tasks.map((t) => t.title).sort()

    const edit = client.updateTask(TASK.id, { title: 'A' })
    await vi.advanceTimersByTimeAsync(2000)
    await client.createTask({ title: 'Made offline' })

    up = true
    await vi.advanceTimersByTimeAsync(1000)
    const reopened = client.listTasks(MY_TASKS_QUERY)
    await vi.advanceTimersByTimeAsync(2000)
    up = false
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS)
    await edit
    expect(titles(await reopened)).toEqual(['A', 'Made offline'])
    expect(titles(await client.listTasks(MY_TASKS_QUERY))).toEqual(['A', 'Made offline'])
    expect(titles((await cacheGet(listUrl)).data)).toEqual(['A', 'Made offline'])
    expect(getOfflineState().pending).toBe(2)
  })

  // The copy answers only for tasks. With a title edit that cannot be sent yet (the server is
  // answering 503 to writes), a read of something the queue never touches is the server's fresh
  // answer, used and stored: the backup status must not stay on what it was before.
  test('with an edit still unsent, a read of something that is not a task is the fresh answer', async () => {
    const client = createApiClient('http://x', 'tok')
    await seed(client)
    global.fetch.mockResolvedValueOnce(jsonResponse(200, { encryption: true }))
    expect((await client.getBackup()).encryption).toBe(true)
    const backupUrl = global.fetch.mock.calls.at(-1)[0]
    await vi.waitFor(async () => expect(await cacheGet(backupUrl)).not.toBeNull())

    global.fetch = vi.fn(() => Promise.reject(new TypeError('Failed to fetch')))
    await client.updateTask(TASK.id, { title: 'B' })
    const listUrl = 'http://x/api/tasks'
    global.fetch = vi.fn((url, init) => {
      if (url === 'http://x/api/outbox') return Promise.resolve(jsonResponse(503, { error: { code: 'Updating', message: 'Polaris is being updated.' } }))
      if (init?.method && init.method !== 'GET') return Promise.reject(new TypeError('Failed to fetch'))
      if (url === backupUrl) return Promise.resolve(jsonResponse(200, { encryption: false }))
      if (String(url).startsWith(listUrl)) return Promise.resolve(jsonResponse(200, { tasks: [TASK], total: 1 }))
      return Promise.resolve(jsonResponse(200, { events: [], headId: 1, now: new Date().toISOString() }))
    })

    expect((await client.getBackup()).encryption).toBe(false)
    await vi.waitFor(async () => expect((await cacheGet(backupUrl)).data.encryption).toBe(false))
    // The task list still shows the unsent title.
    expect((await client.listTasks(MY_TASKS_QUERY)).tasks.map((t) => t.title)).toEqual(['B'])
    expect(getOfflineState().pending).toBe(1)
  })

  // A was edited offline and cannot be sent yet (the server answers 503 to the queue, and takes
  // ordinary saves). B is renamed on the server, and both reads after it must say so: the waiting
  // edit to A is shown over the server's answer, and the rest of the answer is the server's.
  test('with an edit to one task unsent, a save to another task shows at once', async () => {
    const OTHER = { ...TASK, id: 't_bbbbbbbbbb', title: 'B' }
    const client = createApiClient('http://x', 'tok')
    await seed(client)
    global.fetch.mockResolvedValueOnce(jsonResponse(200, { tasks: [TASK, OTHER], total: 2 }))
    await client.listTasks(MY_TASKS_QUERY)
    const listUrl = global.fetch.mock.calls.at(-1)[0]
    global.fetch.mockResolvedValueOnce(jsonResponse(200, { task: OTHER, subtasks: [], comments: [] }))
    await client.getTask(OTHER.id)

    global.fetch = vi.fn(() => Promise.reject(new TypeError('Failed to fetch')))
    await client.updateTask(TASK.id, { title: 'A offline' })
    await client.addComment(TASK.id, 'Said offline')
    const made = (await client.createTask({ title: 'Made offline' })).task

    let other = OTHER
    global.fetch = vi.fn((url, init) => {
      if (url === 'http://x/api/outbox') return Promise.resolve(jsonResponse(503, { error: { code: 'Updating', message: 'Polaris is being updated.' } }))
      if (init?.method === 'PATCH') {
        other = { ...other, ...JSON.parse(init.body), updatedAt: '2026-09-21T11:00:00.000Z' }
        return Promise.resolve(jsonResponse(200, { task: other }))
      }
      if (url === listUrl) return Promise.resolve(jsonResponse(200, { tasks: [TASK, other], total: 2 }))
      if (url.endsWith(OTHER.id)) return Promise.resolve(jsonResponse(200, { task: other, subtasks: [], comments: [] }))
      if (url.endsWith(TASK.id)) return Promise.resolve(jsonResponse(200, { task: TASK, subtasks: [], comments: [{ id: 'c_1', author: 'human', body: 'Earlier', createdAt: TASK.updatedAt }] }))
      return Promise.resolve(jsonResponse(200, { events: [], headId: 1, now: new Date().toISOString() }))
    })
    expect((await client.updateTask(OTHER.id, { title: 'B1' })).task.title).toBe('B1')
    expect((await client.getTask(OTHER.id)).task).toEqual(other)
    const rows = (data) => data.tasks.map((t) => [t.id, t.title])
    const want = [[made.id, 'Made offline'], [TASK.id, 'A offline'], [OTHER.id, 'B1']]
    expect(rows(await client.listTasks(MY_TASKS_QUERY))).toEqual(want)
    const a = await client.getTask(TASK.id)
    expect(a.task.title).toBe('A offline')
    expect(a.comments.map((c) => c.body)).toEqual(['Earlier', 'Said offline'])
    expect(getOfflineState()).toMatchObject({ offline: false, pending: 3 })

    // The same from the copy, with the server gone again.
    global.fetch = vi.fn(() => Promise.reject(new TypeError('Failed to fetch')))
    expect(rows(await client.listTasks(MY_TASKS_QUERY))).toEqual(want)
    expect((await client.getTask(OTHER.id)).task.title).toBe('B1')
  })

  // The server saved the comment and the rest of its answer never came; the panel's poll has read
  // the task since. The waiting comment and the saved one are the same one, known by its id and not
  // by its words or the clock, and a second comment with the same words is a second comment.
  test.each([['right', 0], ['five minutes ahead', 300000]])('a comment whose answer was lost shows once, with a clock that is %s', async (_clock, aheadMs) => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(Date.parse(START) + aheadMs))
    const client = createApiClient('http://x', 'tok')
    const comments = []
    let up = true
    let outbox = 503
    global.fetch = vi.fn((url, init) => {
      if (!up) return Promise.reject(new TypeError('Failed to fetch'))
      if (url === 'http://x/api/outbox') return Promise.resolve(jsonResponse(outbox, {}))
      if (init?.method === 'POST') {
        const { opId, body } = JSON.parse(init.body)
        comments.push({ id: `c_${opId.slice(3)}`, taskId: TASK.id, author: 'human', body, createdAt: new Date(Date.now() - aheadMs).toISOString() })
        return Promise.resolve({ ok: true, status: 201, text: () => new Promise((resolve, reject) => { init.signal.addEventListener('abort', () => reject(new DOMException('', 'AbortError')), { once: true }) }) })
      }
      if (url.endsWith(TASK.id)) return Promise.resolve(jsonResponse(200, { task: TASK, subtasks: [], comments: [...comments] }))
      return Promise.resolve(jsonResponse(200, { events: [], headId: 1, now: new Date().toISOString() }))
    })
    const said = async () => (await client.getTask(TASK.id)).comments.map((c) => c.body)

    await said()
    const posting = client.addComment(TASK.id, 'Called them')
    await vi.advanceTimersByTimeAsync(9000)
    expect(await said()).toEqual(['Called them'])
    up = false
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS)
    await posting
    expect(await said()).toEqual(['Called them'])
    await client.addComment(TASK.id, 'Called them')
    expect(await said()).toEqual(['Called them', 'Called them'])
    up = true
    expect(await said()).toEqual(['Called them', 'Called them'])
  })

  // A server from before edits had an identity refuses the field that names the earlier ones.
  test('a server that does not know `after` is sent the edits without it', async () => {
    const client = createApiClient('http://x', 'tok')
    await seed(client)
    global.fetch = vi.fn(() => Promise.reject(new TypeError('Failed to fetch')))
    await client.updateTask(TASK.id, { title: 'A' })
    await client.updateTask(TASK.id, { title: 'B' })
    const posted = []
    global.fetch = vi.fn((url, init) => {
      if (url !== 'http://x/api/outbox') return Promise.resolve(jsonResponse(200, { events: [], headId: 1, now: new Date().toISOString() }))
      const { ops } = JSON.parse(init.body)
      posted.push(ops)
      if (ops.some((o) => 'after' in o)) return Promise.resolve(jsonResponse(400, { error: { code: 'ValidationError', message: 'ops.1: Unrecognized key: "after"' } }))
      return Promise.resolve(jsonResponse(200, { results: ops.map((o) => ({ opId: o.opId, taskId: o.taskId, status: 'applied', conflicts: [] })) }))
    })
    expect(await flushOutbox('http://x', 'tok')).toBe(true)
    expect(posted).toHaveLength(2)
    expect(posted[0][1].after).toEqual([posted[0][0].opId])
    expect(posted[1].map((o) => o.body.title)).toEqual(['A', 'B'])
    expect(getOfflineState().pending).toBe(0)
  })

  // Reopened offline, so the server's list of open tasks does not have it yet.
  test('a task reopened offline stays in the open list while it waits, and one completed stays out', async () => {
    const DONE = { ...TASK, id: 't_bbbbbbbbbb', title: 'Finished' }
    const client = createApiClient('http://x', 'tok')
    global.fetch.mockResolvedValueOnce(jsonResponse(200, { tasks: [TASK, DONE], total: 2 }))
    await client.listTasks(MY_TASKS_QUERY)
    const listUrl = global.fetch.mock.calls[0][0]
    global.fetch = vi.fn(() => Promise.reject(new TypeError('Failed to fetch')))
    await client.completeTask(DONE.id)
    await client.reopenTask(DONE.id)
    await client.completeTask(TASK.id)
    global.fetch = vi.fn((url) => {
      if (url === 'http://x/api/outbox') return Promise.resolve(jsonResponse(503, {}))
      if (url === listUrl) return Promise.resolve(jsonResponse(200, { tasks: [TASK], total: 1 }))
      return Promise.resolve(jsonResponse(200, { events: [], headId: 1, now: new Date().toISOString() }))
    })
    expect((await client.listTasks(MY_TASKS_QUERY)).tasks.map((t) => t.title)).toEqual(['Finished'])
  })

  // One edit too big to send, a write that is answered late, and a small edit queued behind that
  // write. The refusal of the big one is reported only once the small one has been sent, so
  // Discard, which drops what is left, cannot take an edit that was never tried.
  test('an edit held behind a write that is still out is sent before a refusal is reported, so Discard does not take it', async () => {
    const client = createApiClient('http://x', 'tok')
    await seed(client)
    vi.useFakeTimers()
    vi.setSystemTime(new Date(START))
    await queueOfflineWrite({ baseUrl: 'http://x', kind: 'update_task', taskId: TASK.id, body: { notes: 'n'.repeat(925000) } })
    let answerLate
    const posted = []
    global.fetch = vi.fn((url, init) => {
      if (init?.method === 'PATCH') {
        const body = JSON.parse(init.body)
        if (body.title) return Promise.reject(new TypeError('Failed to fetch'))
        return new Promise((resolve) => { answerLate = () => resolve(jsonResponse(200, { task: { ...TASK, ...body } })) })
      }
      if (url === 'http://x/api/outbox') {
        const sent = JSON.parse(init.body)
        posted.push(sent)
        return Promise.resolve(jsonResponse(200, { results: sent.ops.map((o) => ({ opId: o.opId, taskId: o.taskId, status: 'applied', conflicts: [] })) }))
      }
      return Promise.resolve(jsonResponse(200, { events: [], headId: 1, now: new Date().toISOString() }))
    })

    const late = client.updateTask(TASK.id, { priority: 'high' })
    await vi.advanceTimersByTimeAsync(1000)
    await client.updateTask(TASK.id, { title: 'B' })
    const probe = client.getEvents()
    await vi.advanceTimersByTimeAsync(1000)
    // Nothing is reported while the small edit is still held.
    expect(posted).toHaveLength(0)
    expect(getOfflineState().lastSync?.failed).toBeFalsy()

    answerLate()
    await vi.advanceTimersByTimeAsync(100)
    await Promise.all([late, probe])
    expect(posted.flatMap((sent) => sent.ops.map((o) => o.body.title))).toEqual(['B'])
    expect(getOfflineState()).toMatchObject({ pending: 1, lastSync: { failed: true, status: 413, count: 1 } })
    await discardOutbox('http://x')
    expect(getOfflineState().pending).toBe(0)
    expect(posted).toHaveLength(1)
  })

  // Hanging writes that overlap for longer than a flush waits: when the wait runs out with a write
  // still out and others behind it, nothing is sent, and nothing is reported.
  test('a flush whose wait runs out sends nothing', async () => {
    const client = createApiClient('http://x', 'tok')
    await seed(client)
    vi.useFakeTimers()
    vi.setSystemTime(new Date(START))
    const posted = []
    global.fetch = vi.fn((url, init) => {
      if (init?.method === 'PATCH') {
        if (JSON.parse(init.body).title.startsWith('queued')) return Promise.reject(new TypeError('Failed to fetch'))
        return new Promise((resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')), { once: true })
        })
      }
      if (url === 'http://x/api/outbox') {
        const sent = JSON.parse(init.body)
        posted.push(sent)
        return Promise.resolve(jsonResponse(200, { results: sent.ops.map((o) => ({ opId: o.opId, taskId: o.taskId, status: 'applied', conflicts: [] })) }))
      }
      return Promise.resolve(jsonResponse(200, { events: [], headId: 1, now: new Date().toISOString() }))
    })

    // A new pair every 10 s: one that hangs for its 15 s, and one queued behind it a second
    // later, so there is always a write out with another behind it.
    const hanging = []
    let flushed
    for (let i = 0; i * 10000 <= SENDS_OUT_WAIT_MS; i += 1) {
      hanging.push(client.updateTask(TASK.id, { title: `hangs ${i}` }))
      await vi.advanceTimersByTimeAsync(1000)
      await client.updateTask(TASK.id, { title: `queued ${i}` })
      if (i === 0) flushed = flushOutbox('http://x', 'tok')
      await vi.advanceTimersByTimeAsync(9000)
    }
    // The wait has run out, with the last pair's hanging write still out.
    expect(await flushed).toBe(true)
    expect(posted).toHaveLength(0)
    expect(getOfflineState().lastSync?.failed).toBeFalsy()

    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS)
    await Promise.all(hanging)
    await flushOutbox('http://x', 'tok')
    const sent = posted.flatMap((batch) => batch.ops.map((o) => o.body.title))
    expect(sent).toEqual(hanging.flatMap((_, i) => [`hangs ${i}`, `queued ${i}`]))
  })
})
