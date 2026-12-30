// A task's section always belongs to its project, whatever order the edits that move it arrive in:
// two devices changing the project or the section, live or replayed, each naming its own earlier
// edits, over the real routes and the real merge. And a replay that takes the task from where the
// other device put it, or that does not get its way, says so.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { api, fakeApp, withServer } from './test-support.ts';
import { RUNS, SEED } from '../dev/property.ts';

const edit = fc.record({
  device: fc.constantFrom('device-phone-01', 'device-tablet-1'),
  what: fc.constantFrom('project', 'project only', 'project and section', 'section', 'no section', 'position'),
  project: fc.nat(1),
  section: fc.nat(1),
  replayed: fc.boolean(),
  /** When it gets there: edits are delivered in this order, and made in the order listed. */
  arrives: fc.nat(100),
  /** A replayed edit was made offline after this many of the deliveries, and never after its own. */
  made: fc.nat(6),
});

test('the stored section belongs to the stored project after every delivery', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  const { store } = app;
  const projects = ['A', 'B'].map((name) => store.createProject({ name }, 'human'));
  const sections = projects.map((p) => ['1', '2'].map((name) => store.ensureSection(p.id, name)));
  const owner = new Map(sections.flat().map((s) => [s.id, s.projectId]));
  let n = 0;
  await withServer(app, {}, async (base) => {
    const onePage = fc.array(edit.map((e) => ({ ...e, device: 'device-phone-01', replayed: false })), { minLength: 2, maxLength: 5 });
    // Two saves of one page that overtake each other, and an edit another device made offline
    // between their arrivals: newer than the one that got there first, older than the other (#252).
    const overtaken = fc.tuple(edit, edit, edit).map(([first, second, offline]) => [
      { ...first, device: 'device-phone-01', replayed: false, arrives: 1 },
      { ...second, device: 'device-phone-01', replayed: false, arrives: 0 },
      { ...offline, device: 'device-tablet-1', replayed: true, arrives: 2, made: 1 },
    ]);
    await fc.assert(fc.asyncProperty(fc.oneof(fc.array(edit, { minLength: 2, maxLength: 6 }), onePage, overtaken), fc.nat(1), async (edits, start) => {
      const task = store.createTask({ title: 'Placed', projectId: projects[start].id, sectionId: sections[start][0].id }, 'human');
      const made = edits.map((e) => {
        const projectId = projects[e.project].id;
        const sectionId = sections[e.project][e.section].id;
        const patch = { project: { projectId, sectionId: null }, 'project only': { projectId }, 'project and section': { projectId, sectionId }, section: null, 'no section': null, position: null }[e.what];
        const move = { section: { section: sectionId }, 'no section': { section: null }, position: { position: 1 + e.section } }[e.what as 'section'];
        return { ...e, opId: `place_op_${++n}`, at: store.timestamp(), patch, move };
      });
      // A queue is sent in order, after the saves its device made before it were over.
      made.forEach((e, i) => { if (e.replayed) e.arrives = Math.max(e.arrives, ...made.slice(0, i).filter((x) => x.device === e.device).map((x) => x.arrives)); });
      const order = made.map((e, i) => ({ e, i })).sort((x, y) => x.e.arrives - y.e.arrives || x.i - y.i);
      // When each replayed edit was made: before the delivery of that number. A device makes its
      // edits in the order listed, so one is never made before an earlier one of its queue.
      const madeBefore = made.map((e, i) => Math.min(e.made, order.findIndex((o) => o.i === i)));
      made.forEach((e, i) => { madeBefore[i] = Math.max(madeBefore[i], ...made.slice(0, i).map((x, j) => (x.replayed && x.device === e.device ? madeBefore[j] : 0))); });
      // The device that last changed each half of the place.
      const by: Record<'projectId' | 'sectionId', string | null> = { projectId: null, sectionId: null };
      for (const [step, { e, i }] of order.entries()) {
        made.forEach((x, j) => { if (x.replayed && madeBefore[j] === step) x.at = store.timestamp(); });
        const before = store.requireTask(task.id);
        let conflicts: { field: string; kept: unknown; discarded: unknown }[] | null = null;
        const after = made.slice(0, i).filter((x) => x.device === e.device).map((x) => x.opId);
        if (e.replayed) {
          const op = { opId: e.opId, kind: e.patch ? 'update_task' : 'move_task', taskId: task.id, at: e.at, base: task.updatedAt, body: e.patch ?? e.move, after };
          const r = await api(base, 'POST', '/api/outbox', { deviceId: e.device, ops: [op] });
          assert.equal(r.status, 200);
          conflicts = r.json.results[0].conflicts;
        } else {
          const query = `?deviceId=${e.device}&opId=${e.opId}${after.length ? `&after=${after.join(',')}` : ''}`;
          const r = e.patch ? await api(base, 'PATCH', `/api/tasks/${task.id}${query}`, e.patch) : await api(base, 'POST', `/api/tasks/${task.id}/move${query}`, e.move);
          assert.equal(r.status, 200);
        }
        const now = store.requireTask(task.id);
        for (const f of ['projectId', 'sectionId'] as const) {
          if (now[f] === before[f]) continue;
          if (conflicts && by[f] && by[f] !== e.device) assert.ok(conflicts.some((c) => c.field === f && c.discarded === before[f]), `${f} replaced unsaid by ${e.opId}`);
          by[f] = e.device;
        }
        for (const c of conflicts ?? []) assert.equal(c.kept, now[c.field as 'projectId'], `${c.field} reported by ${e.opId} is not what was kept`);
        if (conflicts && e.patch && now.projectId !== e.patch.projectId) assert.ok(conflicts.some((c) => c.field === 'projectId'), `project of ${e.opId} lost unsaid`);
        if (conflicts && e.what === 'project and section' && now.sectionId !== sections[e.project][e.section].id) assert.ok(conflicts.some((c) => c.field === 'sectionId'), `section of ${e.opId} lost unsaid`);
        if (conflicts && e.what === 'section' && now.sectionId !== e.move?.section) assert.ok(conflicts.some((c) => c.field === 'sectionId'), `section of ${e.opId} lost unsaid`);
        if (now.sectionId) assert.equal(owner.get(now.sectionId), now.projectId, `after ${e.opId}`);
      }
      // One page's live edits, as the dashboard sends them: the last place chosen stands. A page
      // offers only the sections of the project it shows the task in.
      if (made.some((e) => e.replayed || e.device !== made[0].device || e.what === 'project only')) return;
      let place: [string, string | null] = [projects[start].id, sections[start][0].id];
      for (const e of made) {
        if (e.what === 'project') place = [projects[e.project].id, null];
        if (e.what === 'project and section') place = [projects[e.project].id, sections[e.project][e.section].id];
        if (e.what === 'section' && projects[e.project].id !== place[0]) return;
        if (e.what === 'section') place = [projects[e.project].id, sections[e.project][e.section].id];
        if (e.what === 'no section') place = [place[0], null];
      }
      const last = store.requireTask(task.id);
      assert.deepEqual([last.projectId, last.sectionId], place);
    }), { seed: SEED, numRuns: RUNS });
  });
});
