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
})
