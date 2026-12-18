// The client's queue order run through the real server merge: the dashboard's own queue and flush
// on one side, the server's store (node:sqlite, in memory) and applyOutbox on the other, so the
// test is of which title the task ends on and not of a timestamp. The same op shapes are checked
// on the server side in command-center/src/core/outbox.test.ts.
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest'
import { MY_TASKS_QUERY, REQUEST_TIMEOUT_MS, abortReads, createApiClient } from './api'
import { cacheGet, memoryBackend, setCacheBackend } from './offlineCache'
import { resetOfflineStatus } from './offlineStatus'
import { flushOutbox, setOutboxBackend } from './outbox'
import { resetServerClock } from './serverClock'
import { applyOutbox, openStore } from '../../command-center/src/core/index.ts'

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

  // Four saves, two of them hanging, with a flush between: A at +1s (hangs), B at +3s (queued),
  // C at +12s (hangs), D at +14s (queued), and a request that reaches the server at +4s, +24s and
  // +28s. D is the last thing the owner typed, and must be what the task ends on. A flush that
  // gave up waiting for C and sent D ahead of it left the task on C.
  test('staggered saves across two flushes: the task ends on the last one, D', async () => {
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
    await client.getEvents()
    expect(batches).toEqual([]) // B is behind A, which is still out
    await at(12, 4)
    const c = save('C')
    await at(14, 12)
    await save('D')
    await at(24, 14) // A ran out of time at +16s and is queued, in its place
    await a
    await client.getEvents()
    expect(batches).toEqual([['A', 'B']]) // D is behind C, which is still out
    expect(store.requireTask(task.id).title).toBe('B')
    await at(28, 24) // C ran out of time at +27s
    await c
    await client.getEvents()
    expect(batches).toEqual([['A', 'B'], ['C', 'D']])

    expect(store.requireTask(task.id).title).toBe('D')
    expect(store.taskHistory(task.id).filter((e) => e.kind === 'task.sync_conflict')).toHaveLength(0)
  })
})
