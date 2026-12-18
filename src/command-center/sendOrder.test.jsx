import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest'
import { MY_TASKS_QUERY, REQUEST_TIMEOUT_MS, abortReads, createApiClient } from './api'
import { cacheGet, memoryBackend, setCacheBackend } from './offlineCache'
import { resetOfflineStatus } from './offlineStatus'
import { flushOutbox, setOutboxBackend } from './outbox'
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

  test('a flush asked for while the first write is still out sends nothing and does not wait, and the next one sends A and B in order', async () => {
    const client = createApiClient('http://x', 'tok')
    await seed(client)
    vi.useFakeTimers()
    vi.setSystemTime(new Date(START))
    const posted = serverWithHangingFirstPatch()

    const first = client.updateTask(TASK.id, { title: 'A' })
    await vi.advanceTimersByTimeAsync(5000)
    await client.updateTask(TASK.id, { title: 'B' })
    // B is queued behind A, which is still out and holds its place.
    // The flush comes straight back with B left in the queue: no request is held for A.
    await flushOutbox('http://x', 'tok')
    expect(posted).toHaveLength(0)
    expect(global.fetch.mock.calls.filter(([url]) => String(url).includes('/api/events'))).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS)
    await first
    await flushOutbox('http://x', 'tok')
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

  // Two writes are out with a third queued behind them. The first is answered and flushes, which
  // sends nothing while the second still holds its place. The second is answered and flushes in
  // its turn: its own place must not hold that flush back, or its send would never end.
  test('a write that is answered does not hold back its own flush', async () => {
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
    expect(posted).toHaveLength(0) // B is behind the second write, which is still out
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
})
