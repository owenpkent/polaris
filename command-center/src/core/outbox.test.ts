import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyOnlineOnce, applyOutbox, openStore, type OutboxOp, type Store } from './index.ts';
import { nextOccurrence, todayIn } from '../automation/index.ts';

// A clock the test moves by hand, so "who edited last" is stated rather than implied.
function storeAt(start: string): { store: Store; setNow: (iso: string) => void } {
  let now = start;
  const store = openStore(':memory:', { now: () => now });
  return { store, setNow: (iso) => { now = iso; } };
}

let seq = 0;
function op(partial: Partial<OutboxOp> & Pick<OutboxOp, 'kind' | 'taskId'>): OutboxOp {
  return { opId: `op_${String(++seq).padStart(8, '0')}`, deviceId: 'device-phone', at: '2026-09-21T10:00:00.000Z', base: null, body: {}, ...partial };
}

test('an edit nobody else touched applies, with no conflict', () => {
  const { store, setNow } = storeAt('2026-09-21T08:00:00.000Z');
  const task = store.createTask({ title: 'Write the plan' });
  setNow('2026-09-21T12:00:00.000Z');
  const [r] = applyOutbox(store, [op({ kind: 'update_task', taskId: task.id, base: task.updatedAt, body: { title: 'Write the plan today' } })]);
  assert.equal(r.status, 'applied');
  assert.equal(store.requireTask(task.id).title, 'Write the plan today');
});

test('a task created offline keeps the id the device gave it, and a replay adds nothing', () => {
  const { store } = storeAt('2026-09-21T12:00:00.000Z');
  const create = op({ kind: 'create_task', taskId: 't_abc123def4', body: { title: 'Made on the train', priority: 'high' } });
  assert.equal(applyOutbox(store, [create])[0].status, 'applied');
  assert.equal(store.requireTask('t_abc123def4').priority, 'high');
  assert.equal(applyOutbox(store, [create])[0].status, 'duplicate');
  assert.equal(store.searchTasks({ text: 'Made on the train' }).length, 1);
});

test('a task created offline keeps the number its device showed it at, so a move made beside it holds after replay', () => {
  const { store, setNow } = storeAt('2026-09-21T12:00:00.000Z');
  // Numbered as the device's copy showed them (a new task now goes first, so the numbers are set).
  const a = store.createTask({ title: 'A' }, 'human', { position: 1 });
  const b = store.createTask({ title: 'B' }, 'human', { position: 2 });
  assert.deepEqual([a.position, b.position], [1, 2]);
  // The device's copy showed A(1), B(2). Offline, it made C after the last (3) and moved A below C (4).
  // Meanwhile the PC made E, which took 3 on the server: numbered afresh at replay, C would land on 4
  // beside A and the tie would put A back above it. C shares 3 with E instead and, made later, sorts after it.
  const e = store.createTask({ title: 'E' }, 'human', { position: 3 });
  assert.equal(e.position, 3);
  setNow('2026-09-21T12:30:00.000Z');
  const results = applyOutbox(store, [
    op({ kind: 'create_task', taskId: 't_offline0c1', body: { title: 'C', position: 3 } }),
    op({ kind: 'move_task', taskId: a.id, base: a.updatedAt, body: { position: 4 } }),
  ]);
  assert.deepEqual(results.map((r) => r.status), ['applied', 'applied']);
  assert.equal(store.requireTask('t_offline0c1').position, 3);
  assert.equal(store.requireTask(a.id).position, 4);
  const titles = store.searchTasks({ orderBy: 'position' }).map((t) => t.title);
  assert.ok(titles.indexOf('C') < titles.indexOf('A'), `A stays below C: ${titles.join(', ')}`);
  assert.deepEqual(titles.slice(0, 2), ['B', 'E']);
  // Without a number the created task goes first, as it does online.
  const [r] = applyOutbox(store, [op({ kind: 'create_task', taskId: 't_offline0d1', body: { title: 'D' } })]);
  assert.equal(r.status, 'applied');
  assert.equal(store.requireTask('t_offline0d1').position, 1, 'one before B, the first task now');
});

test('a create whose answer was lost keeps the number the device sent with it, so a move made beside it holds', () => {
  const { store, setNow } = storeAt('2026-09-21T12:00:00.000Z');
  const a = store.createTask({ title: 'A' }, 'human', { position: 1 });
  store.createTask({ title: 'B' }, 'human', { position: 2 });
  // The device's copy showed A(1), B(2); the PC made E(3) unseen. The device's create of C carried
  // 3 (api.js sends the copy's next number with the first attempt) and was saved, but the answer
  // was lost. It then moved A below C (4), and replays both: the create is a duplicate, and must
  // leave C where the device showed it, or A would come out above C again.
  store.createTask({ title: 'E' }, 'human', { position: 3 });
  setNow('2026-09-21T12:30:00.000Z');
  const ident = { opId: 'op_lost_c0000001', deviceId: 'device-phone' };
  applyOnlineOnce(store, ident, () => {
    const task = store.createTask({ title: 'C' }, 'human', { id: 't_lostc00001', position: 3 });
    return { task, value: task };
  }, (id) => store.requireTask(id));
  const results = applyOutbox(store, [
    op({ ...ident, kind: 'create_task', taskId: 't_lostc00001', body: { title: 'C', position: 3 } }),
    op({ kind: 'move_task', taskId: a.id, base: a.updatedAt, body: { position: 4 } }),
  ]);
  assert.deepEqual(results.map((r) => r.status), ['duplicate', 'applied']);
  assert.equal(store.requireTask('t_lostc00001').position, 3);
  assert.deepEqual(store.searchTasks({ orderBy: 'position' }).map((t) => t.title), ['B', 'E', 'C', 'A']);
});

test('a Board move and a reorder of the same task, made on two devices, both hold in either replay order', () => {
  for (const order of ['reorder first', 'board first']) {
    const { store, setNow } = storeAt('2026-09-21T08:00:00.000Z');
    const project = store.createProject({ name: 'P' });
    const oldSection = store.ensureSection(project.id, 'Old');
    const newSection = store.ensureSection(project.id, 'New');
    const task = store.createTask({ title: 'T', projectId: project.id, sectionId: oldSection.id });
    store.createTask({ title: 'Other', projectId: project.id, sectionId: oldSection.id });
    setNow('2026-09-21T12:00:00.000Z');
    // From the same copy, the PC moved it to New at 10:00 and the phone gave it number 2 at 11:00.
    // Neither touched the other's field, so neither is a conflict, whichever reaches the server first.
    const board = op({ kind: 'move_task', taskId: task.id, deviceId: 'device-pc', base: task.updatedAt, at: '2026-09-21T10:00:00.000Z', body: { sectionId: newSection.id } });
    const reorder = op({ kind: 'move_task', taskId: task.id, deviceId: 'device-phone', base: task.updatedAt, at: '2026-09-21T11:00:00.000Z', body: { position: 2 } });
    const results = applyOutbox(store, order === 'reorder first' ? [reorder, board] : [board, reorder]);
    assert.deepEqual(results.map((r) => [r.status, r.conflicts]), [['applied', []], ['applied', []]], order);
    const after = store.requireTask(task.id);
    assert.deepEqual([after.sectionId, after.position], [newSection.id, 2], order);
  }
});

test('when both sides changed a field, the newer edit wins and the older value goes to history', () => {
  const { store, setNow } = storeAt('2026-09-21T08:00:00.000Z');
  const task = store.createTask({ title: 'Original' });
  // The PC edits at 11:00. The phone had edited at 10:00 while offline and reconnects at 12:00.
  setNow('2026-09-21T11:00:00.000Z');
  store.updateTask(task.id, { title: 'From the PC' });
  setNow('2026-09-21T12:00:00.000Z');
  const [r] = applyOutbox(store, [op({ kind: 'update_task', taskId: task.id, base: task.updatedAt, at: '2026-09-21T10:00:00.000Z', body: { title: 'From the phone' } })]);

  assert.equal(r.status, 'conflict');
  assert.deepEqual(r.conflicts, [{ field: 'title', kept: 'From the PC', discarded: 'From the phone' }]);
  assert.equal(store.requireTask(task.id).title, 'From the PC');
  const conflict = store.taskHistory(task.id).find((e) => e.kind === 'task.sync_conflict');
  assert.equal(conflict?.payload.discarded, 'From the phone');
});

test('the offline edit wins when it was made after the other change', () => {
  const { store, setNow } = storeAt('2026-09-21T08:00:00.000Z');
  const task = store.createTask({ title: 'Original' });
  setNow('2026-09-21T09:00:00.000Z');
  store.updateTask(task.id, { title: 'From the PC' });
  setNow('2026-09-21T12:00:00.000Z');
  const [r] = applyOutbox(store, [op({ kind: 'update_task', taskId: task.id, base: task.updatedAt, at: '2026-09-21T10:00:00.000Z', body: { title: 'From the phone' } })]);

  assert.equal(r.status, 'conflict');
  assert.equal(store.requireTask(task.id).title, 'From the phone');
  assert.deepEqual(r.conflicts, [{ field: 'title', kept: 'From the phone', discarded: 'From the PC' }]);
});

test('fields that did not collide merge cleanly', () => {
  const { store, setNow } = storeAt('2026-09-21T08:00:00.000Z');
  const task = store.createTask({ title: 'Original' });
  setNow('2026-09-21T11:00:00.000Z');
  store.updateTask(task.id, { priority: 'urgent' });
  setNow('2026-09-21T12:00:00.000Z');
  const [r] = applyOutbox(store, [op({ kind: 'update_task', taskId: task.id, base: task.updatedAt, body: { dueAt: '2026-09-25' } })]);
  assert.equal(r.status, 'applied');
  const merged = store.requireTask(task.id);
  assert.equal(merged.priority, 'urgent');
  assert.equal(merged.dueAt, '2026-09-25');
});

test('two offline devices are ordered by when they edited, not by who reconnected first', () => {
  const { store, setNow } = storeAt('2026-09-21T08:00:00.000Z');
  const task = store.createTask({ title: 'Original' });
  // The laptop edited at 11:00 and reconnects first. The phone edited at 10:00 and reconnects later.
  setNow('2026-09-21T12:00:00.000Z');
  applyOutbox(store, [op({ kind: 'update_task', taskId: task.id, deviceId: 'device-laptop', base: task.updatedAt, at: '2026-09-21T11:00:00.000Z', body: { title: 'Laptop' } })]);
  setNow('2026-09-21T13:00:00.000Z');
  const [r] = applyOutbox(store, [op({ kind: 'update_task', taskId: task.id, base: task.updatedAt, at: '2026-09-21T10:00:00.000Z', body: { title: 'Phone' } })]);
  assert.equal(r.status, 'conflict');
  assert.equal(store.requireTask(task.id).title, 'Laptop');
});

test('two edits made in the same millisecond end the same whichever arrives first', () => {
  const at = '2026-09-21T10:00:00.000Z';
  const replay = (order: 'laptop-first' | 'phone-first') => {
    const { store, setNow } = storeAt('2026-09-21T08:00:00.000Z');
    const task = store.createTask({ title: 'Original' });
    const laptop = op({ opId: 'op_aaaaaaaa', kind: 'update_task', taskId: task.id, deviceId: 'device-laptop', base: task.updatedAt, at, body: { title: 'Laptop' } });
    const phone = op({ opId: 'op_bbbbbbbb', kind: 'update_task', taskId: task.id, base: task.updatedAt, at, body: { title: 'Phone' } });
    const [first, second] = order === 'laptop-first' ? [laptop, phone] : [phone, laptop];
    setNow('2026-09-21T12:00:00.000Z');
    applyOutbox(store, [first]);
    setNow('2026-09-21T13:00:00.000Z');
    const [r] = applyOutbox(store, [second]);
    assert.equal(r.status, 'conflict');
    return store.requireTask(task.id).title;
  };
  // The larger op id wins the tie, in both orders.
  assert.equal(replay('laptop-first'), 'Phone');
  assert.equal(replay('phone-first'), 'Phone');
});

function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items];
  return items.flatMap((item, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]));
}

test('equally stamped edits converge in every order, even when one repeats the current value', () => {
  // Three devices, one base, one edit time. C asks for the value A already set, so in the order
  // A, C, B it changes nothing, yet it is still the newest edit and B must lose to it.
  const at = '2026-09-21T10:00:00.000Z';
  const wants = [
    { opId: 'op_aaaaaaaa', deviceId: 'device-a', title: 'Shared' },
    { opId: 'op_bbbbbbbb', deviceId: 'device-b', title: 'Other' },
    { opId: 'op_cccccccc', deviceId: 'device-c', title: 'Shared' },
  ];
  const results = permutations(wants).map((order) => {
    const { store, setNow } = storeAt('2026-09-21T08:00:00.000Z');
    const task = store.createTask({ title: 'Original' });
    order.forEach((w, i) => {
      setNow(`2026-09-21T1${2 + i}:00:00.000Z`);
      applyOutbox(store, [op({ opId: w.opId, deviceId: w.deviceId, kind: 'update_task', taskId: task.id, base: task.updatedAt, at, body: { title: w.title } })]);
    });
    return `${order.map((w) => w.opId.slice(-1)).join('')}: ${store.requireTask(task.id).title}`;
  });
  assert.deepEqual(results, ['abc: Shared', 'acb: Shared', 'bac: Shared', 'bca: Shared', 'cab: Shared', 'cba: Shared']);
});

test('a same-value op is not reported back to the device as holding anything', () => {
  const { store } = storeAt('2026-09-21T12:00:00.000Z');
  const task = store.createTask({ title: 'Same' });
  const same = op({ kind: 'update_task', taskId: task.id, base: task.updatedAt, body: { title: 'Same' } });
  const [first] = applyOutbox(store, [same]);
  const [again] = applyOutbox(store, [same]);
  assert.equal('held' in first, false);
  assert.equal('held' in again, false);
  assert.equal(again.status, 'duplicate');
});

test('a device never conflicts with its own earlier edits', () => {
  const { store, setNow } = storeAt('2026-09-21T08:00:00.000Z');
  const task = store.createTask({ title: 'Original' });
  setNow('2026-09-21T12:00:00.000Z');
  const results = applyOutbox(store, [
    op({ kind: 'update_task', taskId: task.id, base: task.updatedAt, at: '2026-09-21T10:00:00.000Z', body: { title: 'First try' } }),
    op({ kind: 'update_task', taskId: task.id, base: task.updatedAt, at: '2026-09-21T10:05:00.000Z', body: { title: 'Second try' } }),
  ]);
  assert.deepEqual(results.map((r) => r.status), ['applied', 'applied']);
  assert.equal(store.requireTask(task.id).title, 'Second try');
});

test('completing offline loses to a later reopen, and an edit time in the future is clamped', () => {
  const { store, setNow } = storeAt('2026-09-21T08:00:00.000Z');
  const task = store.createTask({ title: 'Ship it' });
  setNow('2026-09-21T11:00:00.000Z');
  store.updateTask(task.id, { status: 'waiting' });
  setNow('2026-09-21T12:00:00.000Z');
  const [lost] = applyOutbox(store, [op({ kind: 'complete_task', taskId: task.id, base: task.updatedAt, at: '2026-09-21T10:00:00.000Z' })]);
  assert.equal(lost.status, 'conflict');
  assert.equal(store.requireTask(task.id).status, 'waiting');

  // A phone whose clock runs a year ahead cannot win every merge forever.
  const base = store.requireTask(task.id).updatedAt;
  setNow('2026-09-21T13:00:00.000Z');
  store.updateTask(task.id, { title: 'Ship it soon' });
  setNow('2026-09-21T13:00:00.000Z');
  const [clamped] = applyOutbox(store, [op({ kind: 'update_task', taskId: task.id, base, at: '2027-09-21T10:00:00.000Z', body: { title: 'Clock is wrong' } })]);
  assert.equal(clamped.status, 'conflict');
  assert.equal(store.requireTask(task.id).title, 'Ship it soon');
});

test('a comment always lands, and a refused op does not stop the ones after it', () => {
  const { store } = storeAt('2026-09-21T12:00:00.000Z');
  const task = store.createTask({ title: 'Talk about it' });
  const results = applyOutbox(store, [
    op({ kind: 'update_task', taskId: 't_doesnotexi', body: { title: 'x' } }),
    op({ kind: 'update_task', taskId: task.id, base: task.updatedAt, body: { sourceType: 'github' } }),
    op({ kind: 'add_comment', taskId: task.id, base: task.updatedAt, body: { body: 'Noted on the train' } }),
  ]);
  assert.deepEqual(results.map((r) => r.status), ['rejected', 'rejected', 'applied']);
  assert.equal(store.listComments(task.id)[0].body, 'Noted on the train');
});

test('assignee is an offline-editable field: it applies, clears, merges per field, and loses to a newer live edit', () => {
  const { store, setNow } = storeAt('2026-09-21T08:00:00.000Z');
  const task = store.createTask({ title: 'Hand this off' });
  setNow('2026-09-21T12:00:00.000Z');
  const [set] = applyOutbox(store, [op({ kind: 'update_task', taskId: task.id, base: task.updatedAt, body: { assignee: 'scribe' } })]);
  assert.equal(set.status, 'applied');
  assert.equal(store.requireTask(task.id).assignee, 'scribe');

  // Cleared offline with null, like dueAt.
  const after = store.requireTask(task.id);
  setNow('2026-09-21T12:30:00.000Z');
  const [cleared] = applyOutbox(store, [op({ kind: 'update_task', taskId: task.id, base: after.updatedAt, at: '2026-09-21T12:10:00.000Z', body: { assignee: null } })]);
  assert.equal(cleared.status, 'applied');
  assert.equal(store.requireTask(task.id).assignee, null);

  // The PC assigns at 13:00; the phone had assigned someone else at 12:45 while offline. Newer wins,
  // and the title the phone also changed still lands, because the merge is per field.
  const base = store.requireTask(task.id).updatedAt;
  setNow('2026-09-21T13:00:00.000Z');
  store.updateTask(task.id, { assignee: 'reviewer' });
  setNow('2026-09-21T14:00:00.000Z');
  const [r] = applyOutbox(store, [op({ kind: 'update_task', taskId: task.id, base, at: '2026-09-21T12:45:00.000Z', body: { assignee: 'scribe', title: 'Hand this off today' } })]);
  assert.equal(r.status, 'conflict');
  assert.deepEqual(r.conflicts, [{ field: 'assignee', kept: 'reviewer', discarded: 'scribe' }]);
  const final = store.requireTask(task.id);
  assert.equal(final.assignee, 'reviewer');
  assert.equal(final.title, 'Hand this off today');
});

test('a task created offline keeps the assignee the device gave it', () => {
  const { store } = storeAt('2026-09-21T12:00:00.000Z');
  const [r] = applyOutbox(store, [op({ kind: 'create_task', taskId: 't_assign0001', body: { title: 'Made on the train', assignee: 'scribe' } })]);
  assert.equal(r.status, 'applied');
  assert.equal(store.requireTask('t_assign0001').assignee, 'scribe');
});

test('a task created offline from a share keeps its link and stays the owner\'s own text', () => {
  const { store } = storeAt('2026-09-21T12:00:00.000Z');
  const body = { title: 'Read this later', sourceUrl: 'https://example.com/post', sourceType: 'github' };
  const [r] = applyOutbox(store, [op({ kind: 'create_task', taskId: 't_share00001', body })]);
  assert.equal(r.status, 'applied');
  const task = store.requireTask('t_share00001');
  assert.equal(task.sourceUrl, 'https://example.com/post');
  // sourceType is not an offline field: the link alone never makes a task external or untrusted.
  assert.equal(task.sourceType, null);
  assert.equal(task.untrustedText, false);
  assert.notEqual(task.status, 'inbox');
});

test('a due time set offline is replayed as written, a create carries one too, and a replay changes nothing', () => {
  const { store, setNow } = storeAt('2026-09-21T08:00:00.000Z');
  const task = store.createTask({ title: 'Call the garage', dueAt: '2026-09-22' });
  setNow('2026-09-21T12:00:00.000Z');
  const edit = op({ kind: 'update_task', taskId: task.id, base: task.updatedAt, body: { dueAt: '2026-09-23T09:30' } });
  assert.equal(applyOutbox(store, [edit])[0].status, 'applied');
  assert.equal(store.requireTask(task.id).dueAt, '2026-09-23T09:30');
  assert.equal(applyOutbox(store, [edit])[0].status, 'duplicate');
  assert.equal(store.requireTask(task.id).dueAt, '2026-09-23T09:30');

  const create = op({ kind: 'create_task', taskId: 't_due0time01', body: { title: 'Made offline with a time', dueAt: '2026-09-24T17:15' } });
  assert.equal(applyOutbox(store, [create])[0].status, 'applied');
  assert.equal(store.requireTask('t_due0time01').dueAt, '2026-09-24T17:15');
});

test('a due time edited on both sides keeps the newer one and puts the other in history', () => {
  const { store, setNow } = storeAt('2026-09-21T08:00:00.000Z');
  const task = store.createTask({ title: 'Dentist', dueAt: '2026-09-22T09:00' });
  setNow('2026-09-21T11:00:00.000Z');
  store.updateTask(task.id, { dueAt: '2026-09-22T10:00' });
  setNow('2026-09-21T12:00:00.000Z');
  const [r] = applyOutbox(store, [op({ kind: 'update_task', taskId: task.id, base: task.updatedAt, at: '2026-09-21T10:00:00.000Z', body: { dueAt: '2026-09-22T08:00' } })]);
  assert.equal(r.status, 'conflict');
  assert.deepEqual(r.conflicts, [{ field: 'dueAt', kept: '2026-09-22T10:00', discarded: '2026-09-22T08:00' }]);
  assert.equal(store.requireTask(task.id).dueAt, '2026-09-22T10:00');
});

// A store with the real recurrence engine, its calendar on the given timezone, as app.ts wires it.
function recurringStoreAt(start: string, timezone = 'UTC'): { store: Store; setNow: (iso: string) => void } {
  let now = start;
  const store = openStore(':memory:', {
    now: () => now,
    today: () => todayIn(timezone, new Date(now)),
    dayOf: (iso) => todayIn(timezone, new Date(iso)),
    nextOccurrence: (rule, prev, context) => nextOccurrence(rule, prev, todayIn(timezone, new Date(now)), context),
  });
  return { store, setNow: (iso) => { now = iso; } };
}

const openSuccessor = (store: Store, title: string) => store.searchTasks({ text: title }).find((t) => t.status === 'open');

test('a completion replayed from the outbox counts the next occurrence from the day it was made, not the day it synced', () => {
  const { store, setNow } = recurringStoreAt('2026-10-14T08:00:00.000Z');
  const plants = store.createTask({ title: 'Water the plants', dueAt: '2026-10-14', recurrence: 'FREQ=DAILY;INTERVAL=3;X-FROM=COMPLETION' });
  const short = store.createTask({ title: 'Short series', dueAt: '2026-10-14', recurrence: 'FREQ=DAILY;INTERVAL=3;X-FROM=COMPLETION;UNTIL=20261017' });
  // Completed on the phone on the 14th, synced on the 16th.
  setNow('2026-10-16T09:00:00.000Z');
  const results = applyOutbox(store, [
    op({ kind: 'complete_task', taskId: plants.id, base: plants.updatedAt, at: '2026-10-14T18:00:00.000Z' }),
    op({ kind: 'complete_task', taskId: short.id, base: short.updatedAt, at: '2026-10-14T18:00:00.000Z' }),
  ]);
  assert.deepEqual(results.map((r) => r.status), ['applied', 'applied']);
  assert.equal(openSuccessor(store, 'Water the plants')?.dueAt, '2026-10-17', 'three days after the 14th, not the 16th');
  assert.equal(openSuccessor(store, 'Short series')?.dueAt, '2026-10-17', 'UNTIL the 17th still has room for it');
});

test('the offline completion day is read in the calendar timezone, and an online completion counts from today', () => {
  // 13:00 UTC on the 14th is already the 15th in Auckland.
  const { store, setNow } = recurringStoreAt('2026-10-14T08:00:00.000Z', 'Pacific/Auckland');
  const offline = store.createTask({ title: 'Offline in Auckland', dueAt: '2026-10-14', recurrence: 'FREQ=DAILY;INTERVAL=3;X-FROM=COMPLETION' });
  const online = store.createTask({ title: 'Online in Auckland', dueAt: '2026-10-14', recurrence: 'FREQ=DAILY;INTERVAL=3;X-FROM=COMPLETION' });
  setNow('2026-10-16T09:00:00.000Z');
  applyOutbox(store, [op({ kind: 'complete_task', taskId: offline.id, base: offline.updatedAt, at: '2026-10-14T13:00:00.000Z' })]);
  assert.equal(openSuccessor(store, 'Offline in Auckland')?.dueAt, '2026-10-18');
  store.completeTask(online.id);
  assert.equal(openSuccessor(store, 'Online in Auckland')?.dueAt, '2026-10-19', 'the 16th at 09:00 UTC is the 16th in Auckland, plus three');
});

test('a reorder made offline (a move with only a position) is applied on replay', () => {
  const { store, setNow } = storeAt('2026-09-21T08:00:00.000Z');
  // Numbered a, b, c from the top (a new task goes first, so the numbers are set).
  const a = store.createTask({ title: 'a' }, 'human', { position: 1 });
  const b = store.createTask({ title: 'b' }, 'human', { position: 2 });
  const c = store.createTask({ title: 'c' }, 'human', { position: 3 });
  setNow('2026-09-21T12:00:00.000Z');
  const [r] = applyOutbox(store, [op({ kind: 'move_task', taskId: c.id, base: c.updatedAt, body: { position: (a.position + b.position) / 2 } })]);
  assert.equal(r.status, 'applied');
  assert.deepEqual(store.searchTasks({ orderBy: 'position' }).map((t) => t.title), ['a', 'c', 'b']);
});

test('an offline reorder loses to a newer move of the same task, and wins over an older one', () => {
  const { store, setNow } = storeAt('2026-09-21T08:00:00.000Z');
  const a = store.createTask({ title: 'a' }, 'human', { position: 1 });
  const b = store.createTask({ title: 'b' }, 'human', { position: 2 });
  const c = store.createTask({ title: 'c' }, 'human', { position: 3 });
  // The PC puts c first at 11:00; the phone had put it between a and b at 10:00.
  setNow('2026-09-21T11:00:00.000Z');
  store.moveTask(c.id, { position: a.position - 1 });
  setNow('2026-09-21T12:00:00.000Z');
  const [lost] = applyOutbox(store, [op({ kind: 'move_task', taskId: c.id, base: c.updatedAt, at: '2026-09-21T10:00:00.000Z', body: { position: (a.position + b.position) / 2 } })]);
  assert.equal(lost.status, 'conflict');
  assert.deepEqual(store.searchTasks({ orderBy: 'position' }).map((t) => t.title), ['c', 'a', 'b']);

  // The phone's reorder at 11:30 is newer than the PC's move, so it wins.
  const [won] = applyOutbox(store, [op({ kind: 'move_task', taskId: c.id, base: c.updatedAt, at: '2026-09-21T11:30:00.000Z', body: { position: (a.position + b.position) / 2 } })]);
  assert.equal(won.status, 'conflict');
  assert.deepEqual(won.conflicts.map((x) => x.field), ['position']);
  assert.deepEqual(store.searchTasks({ orderBy: 'position' }).map((t) => t.title), ['a', 'c', 'b']);
});

test('a replay of an edit the server already took changes nothing, and a newer edit made after it is kept', () => {
  const { store, setNow } = storeAt('2026-09-21T08:00:00.000Z');
  const task = store.createTask({ title: 'Original' });
  // The phone's live write is applied at 10:00, but its answer never arrives, so it is queued as it was made.
  setNow('2026-09-21T10:00:00.000Z');
  store.updateTask(task.id, { title: 'From the phone' });
  const replay = (opId: string) => op({ opId, kind: 'update_task', taskId: task.id, base: task.updatedAt, at: '2026-09-21T10:00:00.000Z', body: { title: 'From the phone' } });

  setNow('2026-09-21T10:00:15.000Z');
  const [same] = applyOutbox(store, [replay('op_replay_one')]);
  assert.notEqual(same.status, 'conflict');
  assert.equal(store.requireTask(task.id).title, 'From the phone');
  assert.equal(store.taskHistory(task.id).filter((e) => e.kind === 'task.sync_conflict').length, 0);

  // Another device then changes the title. A second replay of the old edit, with its own time
  // and base, loses to it as a recorded conflict, however late it arrives.
  setNow('2026-09-21T10:00:20.000Z');
  store.updateTask(task.id, { title: 'From the PC' });
  setNow('2026-09-21T10:00:40.000Z');
  const [late] = applyOutbox(store, [replay('op_replay_two')]);
  assert.equal(late.status, 'conflict');
  assert.equal(store.requireTask(task.id).title, 'From the PC');
  assert.equal(store.taskHistory(task.id).filter((e) => e.kind === 'task.sync_conflict').length, 1);
});

test('two edits from one device, sent in the order they were made with the same base, end on the later one', () => {
  // What the dashboard queues for "save title A, then save title B" while offline: one device, both
  // edits made against the version before either, A at +0s and B at +5s, sent A then B.
  const { store, setNow } = storeAt('2026-09-21T08:00:00.000Z');
  const task = store.createTask({ title: 'Original' });
  setNow('2026-09-21T12:00:00.000Z');
  const edit = (opId: string, at: string, title: string) => op({ opId, kind: 'update_task', taskId: task.id, base: task.updatedAt, at, body: { title } });
  const results = applyOutbox(store, [
    edit('op_aaaaaaaa', '2026-09-21T10:00:00.000Z', 'A'),
    edit('op_bbbbbbbb', '2026-09-21T10:00:05.000Z', 'B'),
  ]);
  assert.deepEqual(results.map((r) => r.status), ['applied', 'applied']);
  assert.equal(store.requireTask(task.id).title, 'B');
  assert.equal(store.taskHistory(task.id).filter((e) => e.kind === 'task.sync_conflict').length, 0);
});

// Edits a device sends live carry the op id they would be replayed under (http/rest.ts).
const edit = (store: Store, opId: string, taskId: string, patch: Parameters<Store['updateTask']>[1], deviceId = 'device-phone') =>
  applyOnlineOnce(store, { opId, deviceId }, () => { const t = store.updateTask(taskId, patch, 'human'); return { task: t, value: t, set: Object.keys(patch) }; }, (id) => store.requireTask(id));

test("an edit is not weighed against the device's own earlier live edit, only when it names it", () => {
  for (const [after, status, priority] of [[['op_low00001'], 'applied', 'high'], [undefined, 'conflict', 'low']] as const) {
    const { store, setNow } = storeAt('2026-09-21T08:00:00.000Z');
    const task = store.createTask({ title: 'Overlapping saves' });
    setNow('2026-09-21T10:00:03.000Z');
    edit(store, 'op_low00001', task.id, { priority: 'low' });
    // Made a second before Low arrived.
    const [r] = applyOutbox(store, [op({ kind: 'update_task', taskId: task.id, base: task.updatedAt, at: '2026-09-21T10:00:02.000Z', body: { priority: 'high' }, after: after ? [...after] : undefined })]);
    assert.equal(r.status, status);
    assert.equal(store.requireTask(task.id).priority, priority);
  }
});

test("naming an earlier edit that changed nothing does not hide another device's change", () => {
  const { store, setNow } = storeAt('2026-09-21T08:00:00.000Z');
  const task = store.createTask({ title: 'A no-op save' });
  setNow('2026-09-21T10:00:02.500Z');
  store.updateTask(task.id, { priority: 'low' }, 'human'); // the PC
  setNow('2026-09-21T10:00:03.000Z');
  edit(store, 'op_low00002', task.id, { priority: 'low' });
  const [r] = applyOutbox(store, [op({ kind: 'update_task', taskId: task.id, base: task.updatedAt, at: '2026-09-21T10:00:02.000Z', body: { priority: 'high' }, after: ['op_low00002'] })]);
  assert.equal(r.status, 'conflict');
  assert.equal(store.requireTask(task.id).priority, 'low');
  assert.equal(store.taskHistory(task.id).filter((e) => e.kind === 'task.sync_conflict').length, 1);
});

test('a live edit weighs the same for another device as it did before it had an identity', () => {
  const { store, setNow } = storeAt('2026-09-21T08:00:00.000Z');
  const task = store.createTask({ title: 'Two devices' });
  setNow('2026-09-21T10:00:00.000Z');
  edit(store, 'op_phone0001', task.id, { title: 'Phone, live' });
  setNow('2026-09-21T12:00:00.000Z');
  // The same instant: the live edit still wins the tie.
  const [tie] = applyOutbox(store, [op({ opId: 'op_zzzzzzzz', deviceId: 'device-tablet', kind: 'update_task', taskId: task.id, base: task.updatedAt, at: '2026-09-21T10:00:00.000Z', body: { title: 'Tablet' } })]);
  assert.equal(tie.status, 'conflict');
  assert.equal(store.requireTask(task.id).title, 'Phone, live');
});

test('a task the device made is weighed against what changed since, when the edit has no version', () => {
  const { store, setNow } = storeAt('2026-09-21T08:00:00.000Z');
  const ident = { opId: 'op_create001', deviceId: 'device-phone' };
  const task = applyOnlineOnce(store, ident, () => { const t = store.createTask({ title: 'Made here' }); return { task: t, value: t }; }, (id) => store.requireTask(id));
  setNow('2026-09-21T10:00:00.000Z');
  store.updateTask(task.id, { title: 'PC' }, 'human');
  setNow('2026-09-21T12:00:00.000Z');
  const older = op({ kind: 'update_task', taskId: task.id, at: '2026-09-21T09:00:00.000Z', body: { title: 'Phone' } });
  assert.equal(applyOutbox(store, [older])[0].status, 'conflict');
  assert.equal(store.requireTask(task.id).title, 'PC');
  const newer = op({ kind: 'update_task', taskId: task.id, at: '2026-09-21T11:00:00.000Z', body: { title: 'Phone again' } });
  applyOutbox(store, [newer]);
  assert.equal(store.requireTask(task.id).title, 'Phone again');
});

test('a live edit that asked for the value already there still holds the field against an earlier edit', () => {
  for (const deviceId of ['device-phone', 'device-tablet']) {
    const { store, setNow } = storeAt('2026-09-21T08:00:00.000Z');
    const task = store.createTask({ title: 'Back to none' });
    setNow('2026-09-21T10:00:02.000Z');
    edit(store, 'op_none00001', task.id, { priority: 'none', title: 'Renamed' });
    const held = store.getAppliedOp('op_none00001')?.result;
    assert.deepEqual([held?.live, held?.held], [true, ['priority']]);
    setNow('2026-09-21T10:00:10.000Z');
    const low = op({ deviceId, kind: 'update_task', taskId: task.id, base: task.updatedAt, at: '2026-09-21T10:00:01.000Z', body: { priority: 'low' } });
    assert.equal(applyOutbox(store, [low])[0].status, 'conflict');
    assert.equal(store.requireTask(task.id).priority, 'none');
    // One made after it applies as usual.
    applyOutbox(store, [op({ deviceId, kind: 'update_task', taskId: task.id, base: task.updatedAt, at: '2026-09-21T10:00:05.000Z', body: { priority: 'high' } })]);
    assert.equal(store.requireTask(task.id).priority, 'high');
  }
});

// The CLI is another process on the same file. It commits while the daemon waits for the write lock.
test("a change the CLI commits just before an edit's transaction is not taken for the edit's own", () => {
  const dir = mkdtempSync(join(tmpdir(), 'cc-outbox-'));
  const path = join(dir, 'polaris.db');
  let now = '2026-09-21T08:00:00.000Z';
  const daemon = openStore(path, { now: () => now });
  const cli = openStore(path, { now: () => now });
  try {
    const gate = (before: () => void) => {
      const real = daemon.db.transaction;
      daemon.db.transaction = ((fn: () => unknown) => {
        daemon.db.transaction = real;
        before();
        return real.call(daemon.db, fn);
      }) as typeof real;
    };
    const run = (send: (taskId: string, base: string) => void) => {
      now = '2026-09-21T08:00:00.000Z';
      const task = daemon.createTask({ title: 'Two processes' });
      now = '2026-09-21T10:00:03.000Z';
      gate(() => { cli.completeTask(task.id); });
      send(task.id, task.updatedAt);
      now = '2026-09-21T12:00:00.000Z';
      const [r] = applyOutbox(daemon, [op({ kind: 'update_task', taskId: task.id, base: task.updatedAt, at: '2026-09-21T10:00:02.000Z', body: { status: 'waiting' }, after: ['op_title0001'] })]);
      assert.equal(r.status, 'conflict');
      assert.equal(daemon.requireTask(task.id).status, 'done');
    };
    run((id) => { edit(daemon, 'op_title0001', id, { title: 'Live' }); });
    const row = daemon.getAppliedOp('op_title0001')!;
    assert.equal(row.lastEventId - row.firstEventId, 1);
    run((id, base) => { applyOutbox(daemon, [op({ kind: 'update_task', taskId: id, base, at: '2026-09-21T10:00:01.000Z', body: { title: 'Replayed' } })]); });
  } finally {
    cli.db.close();
    daemon.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a live edit reads only the events it made, not the whole history of the task', () => {
  const { store } = storeAt('2026-09-21T08:00:00.000Z');
  const task = store.createTask({ title: 'Long history' });
  for (let i = 0; i < 5; i++) store.updateTask(task.id, { notes: `Draft ${i}` }, 'human');
  const read: number[] = [];
  const real = store.taskHistory.bind(store);
  store.taskHistory = (id, afterId) => {
    const events = real(id, afterId);
    read.push(events.length);
    return events;
  };
  edit(store, 'op_short0001', task.id, { priority: 'low' });
  assert.deepEqual(read, [1]);
  assert.equal(real(task.id).length, 7);
});
