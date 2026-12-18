import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest'
import { LONG_REQUEST_TIMEOUT_MS, MY_TASKS_QUERY, REQUEST_TIMEOUT_MS, abortReads, createApiClient } from './api'
import { cacheGet, cachePut, memoryBackend, setCacheBackend } from './offlineCache'
import { getOfflineState, resetOfflineStatus } from './offlineStatus'
import { OUTBOX_TIMEOUT_MS, setOutboxBackend } from './outbox'
import { resetServerClock } from './serverClock'

const TASK = { id: 't_aaaaaaaaaa', title: 'Write the plan', status: 'open', priority: 'none', updatedAt: '2026-09-21T08:00:00.000Z' }

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body), json: async () => body }
}

// A fetch that never answers on its own and ends when its signal is aborted, as a real one does.
function hangingFetch() {
  return vi.fn((url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')), { once: true })
  }))
}

let queue
// What is waiting in the outbox (the counter record has no kind).
async function queuedOps() {
  return (await queue.entries()).map(([, op]) => op).filter((op) => op?.kind)
}

// Loads one inbox answer and one task while online (real timers), so the copy holds them.
async function seed(client) {
  global.fetch.mockResolvedValueOnce(jsonResponse(200, { items: [{ id: 'i_1' }] }))
  await client.listInbox()
  global.fetch.mockResolvedValueOnce(jsonResponse(200, { tasks: [TASK], total: 1 }))
  await client.listTasks(MY_TASKS_QUERY)
  global.fetch.mockResolvedValueOnce(jsonResponse(200, { task: TASK, subtasks: [], comments: [] }))
  await client.getTask(TASK.id)
  await vi.waitFor(async () => expect(await cacheGet(`http://x/api/tasks/${TASK.id}`)).not.toBeNull())
  await vi.waitFor(async () => expect(await cacheGet('http://x/api/inbox')).not.toBeNull())
}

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

describe('request timeout', () => {
  test('a read nobody answers is aborted at the timeout and answered from the stored copy', async () => {
    const client = createApiClient('http://x', 'tok')
    await seed(client)
    vi.useFakeTimers()
    global.fetch = hangingFetch()

    const read = client.listInbox()
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS - 1)
    expect(getOfflineState().offline).toBe(false)
    expect(global.fetch.mock.calls[0][1].signal.aborted).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    expect(await read).toEqual({ items: [{ id: 'i_1' }] })
    expect(global.fetch.mock.calls[0][1].signal.aborted).toBe(true)
    expect(getOfflineState().offline).toBe(true)
  })

  test('the wait for the body is inside the deadline too', async () => {
    const client = createApiClient('http://x', 'tok')
    await seed(client)
    vi.useFakeTimers()
    global.fetch = vi.fn(async () => ({ ok: true, status: 200, text: () => new Promise(() => {}) }))

    const read = client.listInbox()
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS)
    expect(await read).toEqual({ items: [{ id: 'i_1' }] })
    expect(getOfflineState().offline).toBe(true)
  })

  test('a task edit that times out is queued, as one that failed to connect is', async () => {
    const client = createApiClient('http://x', 'tok')
    await seed(client)
    vi.useFakeTimers()
    global.fetch = hangingFetch()

    const write = client.updateTask(TASK.id, { priority: 'high' })
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS)
    const res = await write
    expect(res.task).toMatchObject({ id: TASK.id, priority: 'high' })
    expect(getOfflineState()).toMatchObject({ offline: true, pending: 1 })
  })

  test('a write that cannot be queued and was never answered says it may or may not have been saved', async () => {
    vi.useFakeTimers()
    global.fetch = hangingFetch()
    const write = createApiClient('http://x', 'tok').createRule({ name: 'r' })
    const caught = write.catch((err) => err)
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS)
    const err = await caught
    expect(err).toMatchObject({ code: 'timeout', message: expect.stringContaining('may or may not have been saved') })
    expect(err.message).not.toMatch(/try again/i)
  })

  test('a write that failed at once, with no connection, is plainly not saved', async () => {
    global.fetch.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    await expect(createApiClient('http://x', 'tok').createRule({ name: 'r' })).rejects.toMatchObject({
      code: 'network_error',
      message: expect.stringContaining('not saved'),
    })
  })

  test('a live-only write answered with a success whose body never arrives is reported as saved, not offline', async () => {
    vi.useFakeTimers()
    global.fetch = vi.fn(async () => ({ ok: true, status: 201, text: () => new Promise(() => {}) }))
    const caught = createApiClient('http://x', 'tok').startChecklist('cl_1', {}).catch((err) => err)
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS)
    const err = await caught
    expect(err).toMatchObject({ code: 'answer_lost', status: 201, message: expect.stringContaining('Do not repeat') })
    expect(err.message).not.toMatch(/try again/i)
    expect(getOfflineState().offline).toBe(false)
  })

  test('an import preview whose answer body never arrives says nothing was changed and can be tried again', async () => {
    vi.useFakeTimers()
    global.fetch = vi.fn(async () => ({ ok: true, status: 200, text: () => new Promise(() => {}) }))
    const caught = createApiClient('http://x', 'tok').importTasks({ text: 'a', format: 'text', dryRun: true }).catch((err) => err)
    await vi.advanceTimersByTimeAsync(LONG_REQUEST_TIMEOUT_MS)
    const err = await caught
    expect(err).toMatchObject({ code: 'timeout', message: expect.stringContaining('Nothing was changed') })
    expect(err.message).not.toMatch(/do not repeat|saved/i)
  })

  test('an import preview nobody answers says nothing was changed', async () => {
    vi.useFakeTimers()
    global.fetch = hangingFetch()
    const caught = createApiClient('http://x', 'tok').importTasks({ text: 'a', format: 'text', dryRun: true }).catch((err) => err)
    await vi.advanceTimersByTimeAsync(LONG_REQUEST_TIMEOUT_MS)
    expect(await caught).toMatchObject({ code: 'timeout', message: expect.stringContaining('Nothing was changed') })
  })

  test('a backup check whose answer body never arrives says nothing was changed and can be tried again', async () => {
    vi.useFakeTimers()
    global.fetch = vi.fn(async () => ({ ok: true, status: 200, text: () => new Promise(() => {}) }))
    const caught = createApiClient('http://x', 'tok').checkBackup().catch((err) => err)
    await vi.advanceTimersByTimeAsync(LONG_REQUEST_TIMEOUT_MS)
    const err = await caught
    expect(err).toMatchObject({ code: 'timeout', message: expect.stringContaining('Nothing was changed') })
    expect(err.message).not.toMatch(/do not repeat|saved/i)
  })

  test('a real import whose answer body never arrives still says it was saved', async () => {
    vi.useFakeTimers()
    global.fetch = vi.fn(async () => ({ ok: true, status: 200, text: () => new Promise(() => {}) }))
    const caught = createApiClient('http://x', 'tok').importTasks({ text: 'a', format: 'text', dryRun: false }).catch((err) => err)
    await vi.advanceTimersByTimeAsync(LONG_REQUEST_TIMEOUT_MS)
    expect(await caught).toMatchObject({ code: 'answer_lost', message: expect.stringContaining('Do not repeat') })
  })

  test('a task edit answered with a success whose body never arrives is queued once, as it was made', async () => {
    const client = createApiClient('http://x', 'tok')
    await seed(client)
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-21T10:00:00.000Z'))
    global.fetch = vi.fn(async () => ({ ok: true, status: 200, text: () => new Promise(() => {}) }))

    const write = client.updateTask(TASK.id, { priority: 'high' })
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS)
    expect((await write).task).toMatchObject({ id: TASK.id, priority: 'high' })
    const ops = await queuedOps()
    expect(ops).toHaveLength(1)
    expect(ops[0]).toMatchObject({ kind: 'update_task', at: '2026-09-21T10:00:00.000Z', base: TASK.updatedAt })
    // The server answered, so the app is not offline.
    expect(getOfflineState().offline).toBe(false)
  })

  test('a task edit the server refused, whose body never arrives, is not queued', async () => {
    const client = createApiClient('http://x', 'tok')
    await seed(client)
    vi.useFakeTimers()
    global.fetch = vi.fn(async () => ({ ok: false, status: 400, text: () => new Promise(() => {}) }))

    const caught = client.updateTask(TASK.id, { priority: 'high' }).catch((err) => err)
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS)
    expect(await caught).toMatchObject({ status: 400, message: 'Request failed (400)' })
    expect(await queuedOps()).toHaveLength(0)
  })

  test('a fetch that ignores the abort and answers after the deadline changes nothing', async () => {
    vi.useFakeTimers()
    let answer
    global.fetch = vi.fn(() => new Promise((resolve) => { answer = resolve }))
    const caught = createApiClient('http://x', 'tok').startChecklist('cl_1', {}).catch((err) => err)
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS)
    const err = await caught
    expect(err.code).toBe('timeout')
    answer({ ok: true, status: 201, text: async () => '{}' })
    await vi.advanceTimersByTimeAsync(0)
    expect(err.code).toBe('timeout')
  })

  test('a delayed answer is queued with the time and the version of the edit, not of the deadline', async () => {
    const client = createApiClient('http://x', 'tok')
    await seed(client)
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-21T10:00:00.000Z'))
    global.fetch = hangingFetch()

    const write = client.updateTask(TASK.id, { priority: 'high' })
    await vi.advanceTimersByTimeAsync(5000)
    // Another device changed the task and a poll cached it before the deadline.
    await cachePut(`http://x/api/tasks/${TASK.id}`, {
      task: { ...TASK, priority: 'low', updatedAt: '2026-09-21T10:00:04.000Z' }, subtasks: [], comments: [],
    })
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS)
    await write

    const ops = await queuedOps()
    expect(ops).toHaveLength(1)
    expect(ops[0].at).toBe('2026-09-21T10:00:00.000Z')
    expect(ops[0].base).toBe(TASK.updatedAt)
  })

  test('an edit that fails at once is queued with sensible values', async () => {
    const client = createApiClient('http://x', 'tok')
    await seed(client)
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-21T10:00:00.000Z'))
    global.fetch = vi.fn(() => Promise.reject(new TypeError('Failed to fetch')))
    await client.updateTask(TASK.id, { priority: 'high' })
    const ops = await queuedOps()
    expect(ops).toHaveLength(1)
    expect(ops[0]).toMatchObject({ at: '2026-09-21T10:00:00.000Z', base: TASK.updatedAt })
  })

  test('a call with a long timeout is not cut at the default one', async () => {
    vi.useFakeTimers()
    global.fetch = vi.fn((url, init) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(jsonResponse(200, { ok: true })), 60000)
      init.signal.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('aborted')) }, { once: true })
    }))
    const job = createApiClient('http://x', 'tok').runSync('github')
    await vi.advanceTimersByTimeAsync(60000)
    expect(await job).toEqual({ ok: true })
    expect(getOfflineState().offline).toBe(false)
    expect(LONG_REQUEST_TIMEOUT_MS).toBeGreaterThan(60000)
  })

  test('a long call still ends at its own, longer, timeout', async () => {
    vi.useFakeTimers()
    global.fetch = hangingFetch()
    const caught = createApiClient('http://x', 'tok').runSync('github').catch((err) => err)
    await vi.advanceTimersByTimeAsync(LONG_REQUEST_TIMEOUT_MS)
    expect(await caught).toMatchObject({ code: 'timeout' })
  })

  test('the timer is cleared when the answer arrives', async () => {
    vi.useFakeTimers()
    global.fetch = vi.fn(async () => jsonResponse(200, { ok: true }))
    await createApiClient('http://x', 'tok').health()
    expect(vi.getTimerCount()).toBe(0)
  })

  test('a call may name its own timeout', async () => {
    vi.useFakeTimers()
    global.fetch = hangingFetch()
    const caught = createApiClient('http://x', 'tok').getEvents(undefined, 1, { timeoutMs: 8000 }).catch((err) => err)
    await vi.advanceTimersByTimeAsync(8000)
    expect(await caught).toMatchObject({ code: 'network_error' })
    expect(getOfflineState().offline).toBe(true)
  })
})

describe('abortReads', () => {
  test('ends the reads in flight at once, answered from the copy, and leaves a write waiting', async () => {
    const client = createApiClient('http://x', 'tok')
    await seed(client)
    vi.useFakeTimers()
    global.fetch = hangingFetch()

    const read = client.listInbox()
    let writeSettled = false
    const write = client.createRule({ name: 'r' }).catch((err) => err).finally(() => { writeSettled = true })
    await vi.advanceTimersByTimeAsync(0)

    abortReads()
    expect(await read).toEqual({ items: [{ id: 'i_1' }] })
    expect(getOfflineState().offline).toBe(true)
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS - 1)
    expect(writeSettled).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    expect(await write).toMatchObject({ code: 'timeout' })
  })
})

describe('abortReads and the connection test', () => {
  test('a pending connection test (replay false) survives, an ordinary read does not', async () => {
    const client = createApiClient('http://x', 'tok')
    await seed(client)
    vi.useFakeTimers()
    global.fetch = vi.fn((url, init) => new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')), { once: true })
      if (String(url).endsWith('/api/health')) setTimeout(() => resolve(jsonResponse(200, { ok: true, version: '9' })), 3000)
    }))

    const check = client.health()
    const read = client.listInbox()
    await vi.advanceTimersByTimeAsync(0)
    abortReads()
    expect(await read).toEqual({ items: [{ id: 'i_1' }] })
    await vi.advanceTimersByTimeAsync(3000)
    expect(await check).toEqual({ ok: true, version: '9' })
  })
})

describe('a hung outbox flush', () => {
  test('times out, leaves the queue as it was, and the next request sends it', async () => {
    const client = createApiClient('http://x', 'tok')
    await seed(client)
    global.fetch.mockRejectedValue(new TypeError('Failed to fetch'))
    await client.updateTask(TASK.id, { priority: 'high' })
    expect(getOfflineState()).toMatchObject({ offline: true, pending: 1 })

    vi.useFakeTimers()
    let outboxCalls = 0
    let outboxAnswers = false
    global.fetch = vi.fn((url, init) => {
      if (String(url).endsWith('/api/outbox')) {
        outboxCalls += 1
        if (outboxAnswers) {
          const sent = JSON.parse(init.body)
          return Promise.resolve(jsonResponse(200, { results: sent.ops.map((o) => ({ opId: o.opId, taskId: o.taskId, status: 'applied', conflicts: [] })) }))
        }
        return new Promise((resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')), { once: true })
        })
      }
      return Promise.resolve(jsonResponse(200, { events: [], headId: 9, now: new Date().toISOString() }))
    })

    const first = client.getEvents()
    await vi.advanceTimersByTimeAsync(OUTBOX_TIMEOUT_MS + 100)
    await first
    expect(outboxCalls).toBe(1)
    // Nothing was sent, nothing was lost, and nothing says the server refused it.
    expect(getOfflineState()).toMatchObject({ pending: 1, lastSync: null })

    outboxAnswers = true
    const second = client.getEvents()
    await vi.advanceTimersByTimeAsync(10)
    await second
    expect(outboxCalls).toBe(2)
    expect(getOfflineState()).toMatchObject({ offline: false, pending: 0 })
    expect(getOfflineState().lastSync).toMatchObject({ failed: false, synced: 1 })
  })
})
