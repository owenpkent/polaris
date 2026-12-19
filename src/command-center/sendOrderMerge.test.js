// The client's queue order run through the real server merge: the dashboard's own queue and flush
// on one side, the server's store (node:sqlite, in memory) and applyOutbox on the other, so the
// test is of which title the task ends on and not of a timestamp. The same op shapes are checked
// on the server side in command-center/src/core/outbox.test.ts.
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest'
import { MY_TASKS_QUERY, REQUEST_TIMEOUT_MS, abortReads, createApiClient } from './api'
import { cacheGet, memoryBackend, setCacheBackend } from './offlineCache'
import { getOfflineState, resetOfflineStatus } from './offlineStatus'
import { flushOutbox, setOutboxBackend } from './outbox'
import { resetServerClock } from './serverClock'
import { applyOnlineOnce, applyOutbox, openStore } from '../../command-center/src/core/index.ts'

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body), json: async () => body }
}

beforeEach(() => {
  global.fetch = vi.fn()
  setCacheBackend(memoryBackend())
  setOutboxBackend(memoryBackend())
  resetOfflineStatus()
  localStorage.clear()
  resetServerClock()
})

afterEach(() => {
  abortReads()
  vi.useRealTimers()
})

describe('queue order against the real merge', () => {
  test('save A (hangs), save B (fails at once): the task ends on B with no conflict', async () => {
    const store = openStore(':memory:')
    const task = store.createTask({ title: 'Original' })
    const client = createApiClient('http://x', 'tok')
    global.fetch.mockResolvedValueOnce(jsonResponse(200, { tasks: [task], total: 1 }))
    await client.listTasks(MY_TASKS_QUERY)
    global.fetch.mockResolvedValueOnce(jsonResponse(200, { task, subtasks: [], comments: [] }))
    await client.getTask(task.id)
    await vi.waitFor(async () => expect(await cacheGet(`http://x/api/tasks/${task.id}`)).not.toBeNull())

    vi.useFakeTimers()
    vi.setSystemTime(new Date(Date.parse(task.updatedAt) + 60 * 1000))
    let patches = 0
    const results = []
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
        const applied = applyOutbox(store, sent.ops.map((o) => ({ ...o, deviceId: sent.deviceId })))
        results.push(...applied)
        return Promise.resolve(jsonResponse(200, { results: applied }))
      }
      return Promise.resolve(jsonResponse(200, { events: [], headId: 1, now: new Date().toISOString() }))
    })

    const a = client.updateTask(task.id, { title: 'A' })
    await vi.advanceTimersByTimeAsync(5000)
    await client.updateTask(task.id, { title: 'B' })
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS)
    await a
    await flushOutbox('http://x', 'tok')

    expect(results.map((r) => r.status)).toEqual(['applied', 'applied'])
    expect(store.requireTask(task.id).title).toBe('B')
    expect(store.taskHistory(task.id).filter((e) => e.kind === 'task.sync_conflict')).toHaveLength(0)
  })

  // Four saves, two of them hanging, with a request that reaches the server in between: A at +1s
  // (hangs), B at +3s (queued), the request at +4s, C at +12s (hangs), D at +14s (queued). D is the
  // last thing the owner typed, and must be what the task ends on. The flush the request starts
  // waits for A, then for C, which started while it waited; one that gave up on C and sent D
  // ahead of it left the task on C.
  test('staggered saves around a flush: the task ends on the last one, D', async () => {
    const store = openStore(':memory:')
    const task = store.createTask({ title: 'Original' })
    const client = createApiClient('http://x', 'tok')
    global.fetch.mockResolvedValueOnce(jsonResponse(200, { tasks: [task], total: 1 }))
    await client.listTasks(MY_TASKS_QUERY)
    global.fetch.mockResolvedValueOnce(jsonResponse(200, { task, subtasks: [], comments: [] }))
    await client.getTask(task.id)
    await vi.waitFor(async () => expect(await cacheGet(`http://x/api/tasks/${task.id}`)).not.toBeNull())

    vi.useFakeTimers()
    vi.setSystemTime(new Date(Date.parse(task.updatedAt) + 60 * 1000))
    const hangs = new Set(['A', 'C'])
    const batches = []
    global.fetch = vi.fn((url, init) => {
      if (init?.method === 'PATCH') {
        if (!hangs.has(JSON.parse(init.body).title)) return Promise.reject(new TypeError('Failed to fetch'))
        return new Promise((resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')), { once: true })
        })
      }
      if (url === 'http://x/api/outbox') {
        const sent = JSON.parse(init.body)
        const applied = applyOutbox(store, sent.ops.map((o) => ({ ...o, deviceId: sent.deviceId })))
        batches.push(sent.ops.map((o) => o.body.title))
        return Promise.resolve(jsonResponse(200, { results: applied }))
      }
      return Promise.resolve(jsonResponse(200, { events: [], headId: 1, now: new Date().toISOString() }))
    })
    const save = (title) => client.updateTask(task.id, { title })
    const at = async (seconds, from) => { await vi.advanceTimersByTimeAsync((seconds - from) * 1000) }

    await at(1, 0)
    const a = save('A')
    await at(3, 1)
    await save('B')
    await at(4, 3)
    const probe = client.getEvents()
    await at(12, 4)
    const c = save('C')
    await at(14, 12)
    await save('D')
    await at(24, 14) // A ran out of time at +16s and is queued, in its place
    await a
    expect(batches).toEqual([]) // D is behind C, which is still out, so nothing has gone
    await at(28, 24) // C ran out of time at +27s
    await c
    await probe
    expect(batches).toEqual([['A', 'B', 'C', 'D']])

    expect(store.requireTask(task.id).title).toBe('D')
    expect(store.taskHistory(task.id).filter((e) => e.kind === 'task.sync_conflict')).toHaveLength(0)
  })
})

// The rest use a server whose clock is the test's, so "which edit is newer" is what it says it is.
const START = Date.parse('2026-12-18T10:00:00.000Z')
const conflictsOf = (store, id) => store.taskHistory(id).filter((e) => e.kind === 'task.sync_conflict')
const hang = (init) => new Promise((resolve, reject) => {
  init.signal.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')), { once: true })
})

function replay(store, init, results) {
  const sent = JSON.parse(init.body)
  const applied = applyOutbox(store, sent.ops.map((o) => ({ ...o, deviceId: sent.deviceId })))
  results.push(...applied)
  return Promise.resolve(jsonResponse(200, { results: applied }))
}

// What rest.ts does with an edit: the op id and device in the query name the change it makes.
function liveEdit(store, url, taskId, write, set = ['priority']) {
  const q = new URL(url).searchParams
  return applyOnlineOnce(store, { opId: q.get('opId'), deviceId: q.get('deviceId'), after: q.get('after')?.split(',') }, () => { const t = write(taskId); return { task: t, value: t, set } }, (id) => store.requireTask(id))
}

describe('a create the server saved, whose answer was lost', () => {
  // +1s create (201, the body never comes), +10s a poll reads the list and the task, +16s the
  // create is queued, +19s the title is edited offline, +21s it is edited on the PC, +24s back online.
  test('keeps the version a poll read, so a later offline edit does not overwrite a newer one', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(START)
    const store = openStore(':memory:', { now: () => new Date().toISOString() })
    const client = createApiClient('http://x', 'tok')
    let up = true
    const results = []
    global.fetch = vi.fn((url, init) => {
      if (!up) return Promise.reject(new TypeError('Failed to fetch'))
      if (url === 'http://x/api/outbox') return replay(store, init, results)
      if (init?.method === 'POST' && url === 'http://x/api/tasks') {
        const { opId, deviceId, id, ...body } = JSON.parse(init.body)
        applyOnlineOnce(store, { opId, deviceId }, () => { const t = store.createTask(body, 'human', { id }); return { task: t, value: t } }, (tid) => store.requireTask(tid))
        return Promise.resolve({ ok: true, status: 201, text: () => hang(init) })
      }
      if (url.startsWith('http://x/api/tasks?')) return Promise.resolve(jsonResponse(200, { tasks: store.searchTasks({}), total: 1 }))
      if (url.startsWith('http://x/api/tasks/')) {
        const id = url.split('/').pop()
        return Promise.resolve(jsonResponse(200, { task: store.requireTask(id), subtasks: [], comments: [], history: store.taskHistory(id) }))
      }
      return Promise.resolve(jsonResponse(200, { events: [], headId: 1, now: new Date().toISOString() }))
    })
    const at = (s) => vi.advanceTimersByTimeAsync(START + s * 1000 - Date.now())

    await client.listTasks(MY_TASKS_QUERY)
    await at(1)
    const creating = client.createTask({ title: 'Made here' })
    await at(10)
    const [{ id }] = (await client.listTasks(MY_TASKS_QUERY)).tasks
    const saved = (await client.getTask(id)).task
    await at(11)
    up = false
    await at(17)
    await creating

    const listed = (await client.listTasks(MY_TASKS_QUERY)).tasks
    expect(listed.filter((t) => t.id === id)).toHaveLength(1)
    const detail = await client.getTask(id)
    expect(detail.task).toEqual(saved)
    expect(detail.history).toHaveLength(1)

    await at(19)
    await client.updateTask(id, { title: 'Phone' })
    await at(21)
    store.updateTask(id, { title: 'PC' }, 'human')
    await at(24)
    up = true
    await flushOutbox('http://x', 'tok')

    expect(results.map((r) => r.status)).toEqual(['duplicate', 'conflict'])
    expect(store.requireTask(id).title).toBe('PC')
    expect(conflictsOf(store, id)).toHaveLength(1)
  })

  // The same with no poll in between, so the copy has no version of the task to keep.
  test('is weighed against a newer change even when nothing read the task since', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(START)
    const store = openStore(':memory:', { now: () => new Date().toISOString() })
    const client = createApiClient('http://x', 'tok')
    let up = true
    const results = []
    global.fetch = vi.fn((url, init) => {
      if (!up) return Promise.reject(new TypeError('Failed to fetch'))
      if (url === 'http://x/api/outbox') return replay(store, init, results)
      if (init?.method === 'POST') {
        const { opId, deviceId, id, ...body } = JSON.parse(init.body)
        applyOnlineOnce(store, { opId, deviceId }, () => { const t = store.createTask(body, 'human', { id }); return { task: t, value: t } }, (tid) => store.requireTask(tid))
        return Promise.resolve({ ok: true, status: 201, text: () => hang(init) })
      }
      return Promise.resolve(jsonResponse(200, { events: [], headId: 1, now: new Date().toISOString() }))
    })
    const at = (s) => vi.advanceTimersByTimeAsync(START + s * 1000 - Date.now())
    await at(1)
    const creating = client.createTask({ title: 'Made here' })
    await at(2)
    up = false
    await at(17)
    const { id } = (await creating).task
    await at(19)
    await client.updateTask(id, { title: 'Phone' })
    await at(21)
    store.updateTask(id, { title: 'PC' }, 'human')
    await at(24)
    up = true
    await flushOutbox('http://x', 'tok')
    expect(results.map((r) => r.status)).toEqual(['duplicate', 'conflict'])
    expect(store.requireTask(id).title).toBe('PC')
    expect(conflictsOf(store, id)).toHaveLength(1)
  })
})

describe('a live save and a queued one to the same field', () => {
  // Low is sent at +1s and High at +2s. The server takes Low at +3s, and High fails without
  // reaching it. `highFailsAt` is before or after Low is answered; `between` is another device.
  // `lowBody: false` sends the status for Low and never its body, so its answer is lost.
  async function lowThenHigh({ highFailsAt, between, high = { priority: 'high' }, lowBody = true, flushAt = 5000, oldServer = false, since }) {
    vi.useFakeTimers()
    vi.setSystemTime(START - 60000)
    const store = openStore(':memory:', { now: () => new Date().toISOString() })
    const task = store.createTask({ title: 'Original' })
    const client = createApiClient('http://x', 'tok')
    global.fetch.mockResolvedValueOnce(jsonResponse(200, { task, subtasks: [], comments: [] }))
    await client.getTask(task.id)
    await vi.advanceTimersByTimeAsync(START - Date.now())

    const later = (ms, fn) => new Promise((resolve, reject) => { setTimeout(() => { try { resolve(fn()) } catch (e) { reject(e) } }, START + ms - Date.now()) })
    const results = []
    let patches = 0
    global.fetch = vi.fn((url, init) => {
      if (init?.method === 'PATCH') {
        patches += 1
        if (patches > 1) return later(highFailsAt, () => { throw new TypeError('Failed to fetch') })
        return later(3000, () => {
          const write = (id) => store.updateTask(id, JSON.parse(init.body), 'human')
          const body = { task: oldServer ? write(task.id) : liveEdit(store, url, task.id, write) }
          return lowBody ? jsonResponse(200, body) : { ok: true, status: 200, text: () => hang(init) }
        })
      }
      if (url === 'http://x/api/outbox') {
        if (oldServer && JSON.parse(init.body).ops.some((o) => 'after' in o)) {
          return Promise.resolve(jsonResponse(400, { error: { code: 'ValidationError', message: 'ops.0: Unrecognized key: "after"' } }))
        }
        // It takes a moment to get there, as it does on a network.
        return new Promise((resolve) => { setTimeout(() => resolve(replay(store, init, results)), 20) })
      }
      return Promise.resolve(jsonResponse(200, { events: [], headId: 1, now: new Date().toISOString() }))
    })
    const at = (ms) => vi.advanceTimersByTimeAsync(START + ms - Date.now())
    await at(1000)
    const low = client.updateTask(task.id, { priority: 'low' })
    await at(2000)
    const second = client.updateTask(task.id, high)
    if (between) {
      await at(2500)
      store.updateTask(task.id, between, 'human')
    }
    if (since) {
      await at(flushAt - 500)
      store.updateTask(task.id, since, 'human')
    }
    await at(flushAt)
    await Promise.all([low, second])
    const flushed = flushOutbox('http://x', 'tok')
    await vi.advanceTimersByTimeAsync(100)
    await flushed
    return { store, id: task.id, results }
  }

  test.each([['after', 4000], ['before', 2200]])('the later one stands when it fails %s the earlier one is answered', async (_when, highFailsAt) => {
    const { store, id, results } = await lowThenHigh({ highFailsAt })
    expect(results.map((r) => r.status)).toEqual(['applied'])
    expect(store.requireTask(id).priority).toBe('high')
    expect(conflictsOf(store, id)).toHaveLength(0)
  })

  // The server saves Low, and the rest of its answer never comes. Low is replayed and is a
  // duplicate; High is still the later of the two.
  test('the later one stands when the body of the earlier answer is lost', async () => {
    const { store, id, results } = await lowThenHigh({ highFailsAt: 4000, lowBody: false, flushAt: 18000 })
    expect(results.map((r) => r.status)).toEqual(['duplicate', 'applied'])
    expect(store.requireTask(id).priority).toBe('high')
    expect(conflictsOf(store, id)).toHaveLength(0)
  })

  // A server from before edits had an identity reads Low as somebody else's change, and refuses to
  // be told otherwise. High still stands, and what it replaced is on the record.
  test.each([
    ['High fails after Low is answered', { highFailsAt: 4000 }],
    ['High fails before Low is answered', { highFailsAt: 2200 }],
    ["the body of Low's answer is lost", { highFailsAt: 4000, lowBody: false, flushAt: 18000 }],
  ])('with an older server the later one stands too: %s', async (_name, timing) => {
    const { store, id } = await lowThenHigh({ ...timing, oldServer: true })
    expect(store.requireTask(id).priority).toBe('high')
    expect(conflictsOf(store, id).map((e) => e.payload.discarded)).toEqual(['low'])
  })

  test('with an older server a change made on another device since still wins', async () => {
    const { store, id } = await lowThenHigh({ highFailsAt: 4000, flushAt: 9000, since: { priority: 'medium' }, oldServer: true })
    expect(store.requireTask(id).priority).toBe('medium')
    expect(conflictsOf(store, id)).toHaveLength(1)
  })

  // The app is closed with both edits queued, so what the page knew of A's earlier save is gone.
  // A's edit is timed after that save by the time stored with it, and B's, which follows nothing, is
  // sent with the time it was made: the PC's newer change to B stands.
  test.each([['', false], [', and one that hung', true]])("with an older server, after a restart, an edit does not move another task's%s", async (_name, hung) => {
    vi.useFakeTimers()
    vi.setSystemTime(START - 600000)
    const store = openStore(':memory:', { now: () => new Date().toISOString() })
    const [a, b] = ['A', 'B'].map((title) => store.createTask({ title }))
    const client = createApiClient('http://x', 'tok')
    const queue = memoryBackend()
    setOutboxBackend(queue)
    let away = false
    const sent = []
    const results = []
    global.fetch = vi.fn((url, init) => {
      if (url === 'http://x/api/outbox') {
        const { ops } = JSON.parse(init.body)
        if (ops.some((o) => 'after' in o)) return Promise.resolve(jsonResponse(400, { error: { message: 'ops.0: Unrecognized key: "after"' } }))
        sent.push(...ops)
        return replay(store, init, results)
      }
      if (away === 'hangs') return hang(init)
      if (away) return Promise.reject(new TypeError('Failed to fetch'))
      const id = new URL(url).pathname.split('/')[3]
      if (init?.method === 'PATCH') return Promise.resolve(jsonResponse(200, { task: store.updateTask(id, JSON.parse(init.body), 'human') }))
      if (id) return Promise.resolve(jsonResponse(200, { task: store.requireTask(id), subtasks: [], comments: [] }))
      return Promise.resolve(jsonResponse(200, { events: [], headId: 1, now: new Date().toISOString() }))
    })
    const at = (ms) => vi.advanceTimersByTimeAsync(START + ms - Date.now())
    await client.updateTask(a.id, { title: 'A again' })
    for (const t of [a, b]) await client.getTask(t.id)
    await at(0)
    away = hung ? 'hangs' : true
    const first = hung ? client.updateTask(a.id, { title: 'A hangs' }) : null
    if (hung) await at(100)
    away = true
    await client.updateTask(a.id, { priority: 'low' })
    await at(1000)
    await client.updateTask(b.id, { priority: 'high' })
    await at(10000)
    store.updateTask(b.id, { priority: 'medium' }, 'human')
    await at(20000)
    await first
    setOutboxBackend(queue)
    await at(300000)
    away = false
    await flushOutbox('http://x', 'tok')
    const of = (id) => sent.filter((o) => o.taskId === id && o.body.priority)
    expect(of(b.id).map((o) => o.at)).toEqual([new Date(START + 1000).toISOString()])
    expect(store.requireTask(b.id).priority).toBe('medium')
    expect(store.requireTask(a.id).priority).toBe('low')
    // Only an edit made while another save of the same task was still out is timed later.
    expect(Date.parse(of(a.id)[0].at) - START).toBe(hung ? 16100 : 0)
    expect(sent.some((o) => 'overAt' in o)).toBe(false)
  })

  // Two Notes edits too big for one request. A's follows a title save that hung, so it is timed
  // after that save. The batch with B's fails once, and B's is sent again with its own time.
  test('with an older server, sending a second batch again does not move its edit', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(START - 60000)
    const store = openStore(':memory:', { now: () => new Date().toISOString() })
    const [a, b] = ['A', 'B'].map((title) => store.createTask({ title }))
    const client = createApiClient('http://x', 'tok')
    const big = (c) => c.repeat(470 * 1024)
    const sent = []
    let refuseB = true
    let away = false
    global.fetch = vi.fn((url, init) => {
      if (url === 'http://x/api/outbox') {
        const { ops } = JSON.parse(init.body)
        if (ops.some((o) => 'after' in o)) return Promise.resolve(jsonResponse(400, { error: { message: 'ops.0: Unrecognized key: "after"' } }))
        sent.push(...ops)
        if (ops.some((o) => o.taskId === b.id) && refuseB) { refuseB = false; return Promise.resolve(jsonResponse(503, {})) }
        return replay(store, init, [])
      }
      if (away && init?.body?.includes('A again')) return new Promise((_resolve, reject) => { setTimeout(() => reject(new TypeError('Failed to fetch')), 14000) })
      if (away) return Promise.reject(new TypeError('Failed to fetch'))
      const id = new URL(url).pathname.split('/')[3]
      if (id) return Promise.resolve(jsonResponse(200, { task: store.requireTask(id), subtasks: [], comments: [] }))
      return Promise.resolve(jsonResponse(200, { events: [], headId: 1, now: new Date().toISOString() }))
    })
    const at = (ms) => vi.advanceTimersByTimeAsync(START + ms - Date.now())
    for (const t of [a, b]) await client.getTask(t.id)
    await at(0)
    away = true
    const title = client.updateTask(a.id, { title: 'A again' })
    await at(100)
    await client.updateTask(a.id, { notes: big('a') })
    await at(1000)
    await client.updateTask(b.id, { notes: big('b') })
    await at(10000)
    store.updateTask(b.id, { notes: 'PC' }, 'human')
    await at(60000)
    await title
    away = false
    await flushOutbox('http://x', 'tok')
    await flushOutbox('http://x', 'tok')
    const timesOf = (id) => sent.filter((o) => o.taskId === id && o.body.notes).map((o) => Date.parse(o.at) - START)
    expect(timesOf(a.id)).toEqual([15000])
    expect(timesOf(b.id)).toEqual([1000, 1000])
    expect(store.requireTask(b.id).notes).toBe('PC')
    expect(getOfflineState().pending).toBe(0)
  })

  // None, Low, and back to None. Low never reaches the server. None does, finds None there, and
  // its answer is lost, so both are queued. None is the last thing the owner chose.
  test('going back to the value the task had is kept when the save before it is replayed', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(START - 60000)
    const store = openStore(':memory:', { now: () => new Date().toISOString() })
    const task = store.createTask({ title: 'Original' })
    const client = createApiClient('http://x', 'tok')
    global.fetch.mockResolvedValueOnce(jsonResponse(200, { task, subtasks: [], comments: [] }))
    await client.getTask(task.id)
    await vi.advanceTimersByTimeAsync(START - Date.now())
    const failIn = (ms) => new Promise((_resolve, reject) => { setTimeout(() => reject(new TypeError('Failed to fetch')), ms) })
    const results = []
    let patches = 0
    global.fetch = vi.fn((url, init) => {
      if (init?.method === 'PATCH') {
        patches += 1
        if (patches === 1) return failIn(3000)
        liveEdit(store, url, task.id, (id) => store.updateTask(id, JSON.parse(init.body), 'human'))
        return failIn(3000)
      }
      if (url === 'http://x/api/outbox') return replay(store, init, results)
      return Promise.resolve(jsonResponse(200, { events: [], headId: 1, now: new Date().toISOString() }))
    })
    await vi.advanceTimersByTimeAsync(1000)
    const low = client.updateTask(task.id, { priority: 'low' })
    await vi.advanceTimersByTimeAsync(1000)
    const none = client.updateTask(task.id, { priority: 'none' })
    await vi.advanceTimersByTimeAsync(5000)
    await Promise.all([low, none])
    await flushOutbox('http://x', 'tok')
    expect(results.map((r) => r.status)).toEqual(['conflict', 'duplicate'])
    expect(store.requireTask(task.id).priority).toBe('none')
  })

  // The PC sets the same value the delayed Low asks for, so Low changes nothing when it arrives.
  // That change is the PC's, and it is newer than High.
  test.each([['after', 4000], ['before', 2200]])('a save that changed nothing takes no credit for another device\'s change (%s)', async (_when, highFailsAt) => {
    const { store, id, results } = await lowThenHigh({ highFailsAt, between: { priority: 'low' } })
    expect(results.map((r) => r.status)).toEqual(['conflict'])
    expect(store.requireTask(id).priority).toBe('low')
    expect(conflictsOf(store, id)).toHaveLength(1)
  })

  // Low hangs and is queued; High, made after it, gets through live. Low must not land on top.
  test('an earlier save replayed after a later live one does not overwrite it', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(START - 60000)
    const store = openStore(':memory:', { now: () => new Date().toISOString() })
    const task = store.createTask({ title: 'Original' })
    const client = createApiClient('http://x', 'tok')
    global.fetch.mockResolvedValueOnce(jsonResponse(200, { task, subtasks: [], comments: [] }))
    await client.getTask(task.id)
    const results = []
    let patches = 0
    global.fetch = vi.fn((url, init) => {
      if (init?.method === 'PATCH') {
        patches += 1
        if (patches === 1) return hang(init)
        return Promise.resolve(jsonResponse(200, { task: liveEdit(store, url, task.id, (id) => store.updateTask(id, JSON.parse(init.body), 'human')) }))
      }
      if (url === 'http://x/api/outbox') return replay(store, init, results)
      return Promise.resolve(jsonResponse(200, { events: [], headId: 1, now: new Date().toISOString() }))
    })
    await vi.advanceTimersByTimeAsync(1000)
    const low = client.updateTask(task.id, { priority: 'low' })
    await vi.advanceTimersByTimeAsync(1000)
    await client.updateTask(task.id, { priority: 'high' })
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS)
    await low
    await flushOutbox('http://x', 'tok')
    expect(results.map((r) => r.status)).toEqual(['conflict'])
    expect(store.requireTask(task.id).priority).toBe('high')
  })

  // The live save's answer also carries a title another device changed. The queued edit never saw
  // that title, so it is still weighed by when it was made, and loses to it on the record.
  test.each([['after', 4000], ['before', 2200]])('a newer edit from another device is still weighed (%s)', async (_when, highFailsAt) => {
    const { store, id, results } = await lowThenHigh({ highFailsAt, between: { title: 'PC' }, high: { title: 'Phone' } })
    expect(results.map((r) => r.status)).toEqual(['conflict'])
    expect(store.requireTask(id)).toMatchObject({ title: 'PC', priority: 'low' })
    expect(conflictsOf(store, id)).toHaveLength(1)
  })
})
