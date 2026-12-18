// The queue and the server's merge under random timing: saves of one field that overlap, with
// requests that never arrive and answers that are lost whole or in part. Each case in
// sendOrderMerge.test.js was one of these once; this looks for the next one.
import { test, expect, vi, beforeEach, afterEach } from 'vitest'
import fc from '../../command-center/node_modules/fast-check'
import { REQUEST_TIMEOUT_MS, abortReads, createApiClient } from './api'
import { memoryBackend, setCacheBackend } from './offlineCache'
import { getOfflineState, resetOfflineStatus } from './offlineStatus'
import { flushOutbox, setOutboxBackend } from './outbox'
import { resetServerClock } from './serverClock'
import { applyOnlineOnce, applyOutbox, openStore } from '../../command-center/src/core/index.ts'

// A fixed seed, so every push runs the same cases; set both to look further.
const RUNS = Number(process.env.CC_PROPERTY_RUNS) || 150
const SEED = Number(process.env.CC_PROPERTY_SEED) || 20261218
const START = Date.parse('2026-12-18T10:00:00.000Z')
const json = (status, body) => ({ ok: status < 300, status, text: async () => JSON.stringify(body), json: async () => body })

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { abortReads(); vi.useRealTimers() })

// `saves`: each starts `gap` ms after the one before, reaches the server after `delay` ms or never,
// and is answered, cut off after the status, or dropped `back` ms later. Requests reach the server in
// the order they were sent. `other` is one change by another device, `at` ms in.
async function run({ saves, other, oldServer }) {
  vi.setSystemTime(START - 60000)
  setCacheBackend(memoryBackend())
  setOutboxBackend(memoryBackend())
  resetOfflineStatus()
  localStorage.clear()
  resetServerClock()
  const store = openStore(':memory:', { now: () => new Date().toISOString() })
  const task = store.createTask({ title: 'T' })
  const client = createApiClient('http://x', 'tok')
  global.fetch = vi.fn(async () => json(200, { task, subtasks: [], comments: [] }))
  await client.getTask(task.id)
  await vi.advanceTimersByTimeAsync(START - Date.now())

  const reached = []
  let sent = 0
  let lastArrival = 0
  global.fetch = vi.fn((url, init) => new Promise((resolve, reject) => {
    const abort = () => reject(new DOMException('', 'AbortError'))
    init?.signal?.addEventListener('abort', abort, { once: true })
    if (init?.method === 'PATCH') {
      const plan = saves[sent]
      sent += 1
      if (!plan.arrives) { setTimeout(() => reject(new TypeError('Failed to fetch')), plan.delay + plan.back); return }
      const body = JSON.parse(init.body)
      lastArrival = Math.max(lastArrival + 1, Date.now() + plan.delay)
      setTimeout(() => {
        const q = new URL(url).searchParams
        const write = () => { const t = store.updateTask(task.id, body, 'human'); return { task: t, value: t, set: Object.keys(body) } }
        const saved = oldServer ? write().value : applyOnlineOnce(store, { opId: q.get('opId'), deviceId: q.get('deviceId'), after: q.get('after')?.split(',') }, write, (id) => store.requireTask(id))
        reached.push({ at: Date.now(), value: body.priority })
        setTimeout(() => {
          if (plan.answer === 'drop') reject(new TypeError('Failed to fetch'))
          else if (plan.answer === 'cut') resolve({ ok: true, status: 200, text: () => new Promise((_r, no) => { init.signal.addEventListener('abort', () => no(new DOMException('', 'AbortError')), { once: true }) }) })
          else resolve(json(200, { task: saved }))
        }, plan.back)
      }, lastArrival - Date.now())
      return
    }
    if (url !== 'http://x/api/outbox') {
      // The clock is read when the request gets there. One that is slow in one direction only is
      // read wrong by half of it. An older server has only the times to go by, so it gets an even one.
      setTimeout(() => {
        const now = new Date().toISOString()
        setTimeout(() => resolve(json(200, { events: [], headId: 1, now })), oldServer ? 20 : 0)
      }, oldServer ? 20 : 600)
      return
    }
    setTimeout(() => {
      const { ops, deviceId } = JSON.parse(init.body)
      if (oldServer && ops.some((o) => 'after' in o)) { resolve(json(400, { error: { message: 'Unrecognized key: "after"' } })); return }
      resolve(json(200, { results: applyOutbox(store, ops.map((o) => ({ ...o, deviceId }))) }))
    }, 20)
  }))

  if (other) setTimeout(() => { store.updateTask(task.id, { priority: other.value }, 'human') }, other.at)
  const made = []
  for (const s of saves) {
    await vi.advanceTimersByTimeAsync(s.gap)
    made.push(client.updateTask(task.id, { priority: s.value }))
  }
  const lastMade = Date.now()
  await vi.advanceTimersByTimeAsync(4 * REQUEST_TIMEOUT_MS)
  await Promise.all(made)
  const flushed = flushOutbox('http://x', 'tok')
  await vi.advanceTimersByTimeAsync(1000)
  await flushed
  expect(getOfflineState().pending).toBe(0)
  return {
    final: store.requireTask(task.id).priority,
    conflicts: store.taskHistory(task.id).filter((e) => e.kind === 'task.sync_conflict').length,
    reached, lastMade, lastValue: saves.at(-1).value,
  }
}

const priority = fc.constantFrom('none', 'low', 'high')
const save = fc.record({
  gap: fc.integer({ min: 1, max: 6000 }), value: priority, arrives: fc.boolean(),
  delay: fc.integer({ min: 5, max: 4000 }), back: fc.integer({ min: 5, max: 4000 }), answer: fc.constantFrom('ok', 'cut', 'drop'),
})
const saves = fc.array(save, { minLength: 1, maxLength: 5 })
const check = (arb, prop) => fc.assert(fc.asyncProperty(arb, prop), { numRuns: RUNS, seed: SEED })

test('with nobody else editing, the task ends on the last value the owner chose', async () => {
  await check(fc.record({ saves, oldServer: fc.boolean() }), async (c) => {
    const r = await run(c)
    expect(r.final).toBe(r.lastValue)
  })
}, 60000)

test("another device's change is kept, or overwritten by a save that came after it, or on the record", async () => {
  await check(fc.record({ saves, oldServer: fc.boolean(), other: fc.record({ at: fc.integer({ min: 1, max: 30000 }), value: fc.constant('medium') }) }), async (c) => {
    const r = await run(c)
    const changedAt = START + c.other.at
    if (r.final === 'medium') return
    const overwrittenLive = r.reached.some((x) => x.at >= changedAt)
    expect(overwrittenLive || r.conflicts > 0, 'lost with nothing on the record').toBe(true)
    // Made after everything the owner did and everything that arrived: nothing may replace it. An
    // older server goes by times alone, and a save that hung is timed at its deadline there, so for
    // that one being on the record is all that is promised.
    if (!c.oldServer && changedAt > r.lastMade + 10000 && !overwrittenLive) expect(r.final).toBe('medium')
  })
}, 60000)

// What the properties above found, shrunk.
const took = (value, over = {}) => ({ gap: 1, value, arrives: true, delay: 5, back: 5, answer: 'ok', ...over })
const lost = (value) => took(value, { arrives: false })
test.each([
  ['a save that never arrived, then one back to the value it had', false, [lost('low'), took('none')]],
  ['the same with an older server', true, [lost('low'), took('none')]],
  ['an older server, and a later save still out when the queue is sent', true, [took('none', { back: 6 }), lost('none'), took('high', { back: 65 })]],
])('the last value stands: %s', async (_name, oldServer, list) => {
  const r = await run({ saves: list, oldServer })
  expect(r.final).toBe(r.lastValue)
})
