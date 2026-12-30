import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TEST_TOKEN, api, fakeApp, withServer } from './test-support.ts';
import { openStore } from '../core/index.ts';
import { nextOccurrence } from '../automation/index.ts';
import { memorySecretStore } from '../ingest/secrets.ts';
import type { App } from '../app.ts';

test('GET /api/health reports counts for the seeded store', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  app.store.createTask({ title: 'inbox item', status: 'inbox' }, 'human');
  app.store.createTask({ title: 'overdue item', dueAt: '2020-01-01' }, 'human');
  await withServer(app, {}, async (base) => {
    const { status, json } = await api(base, 'GET', '/api/health');
    assert.equal(status, 200);
    assert.equal(json.ok, true);
    assert.equal(json.today, '2026-09-12');
    assert.equal(json.counts.inbox, 1);
    assert.equal(json.counts.overdue, 1);
    assert.equal(typeof json.version, 'string');
  });
});

test('GET/PATCH /api/settings/agent: fallback, round trip, 400 on invalid', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  await withServer(app, {}, async (base) => {
    const initial = await api(base, 'GET', '/api/settings/agent');
    assert.equal(initial.status, 200);
    assert.deepEqual(initial.json, { defaultAgentName: 'claude-code' });

    const saved = await api(base, 'PATCH', '/api/settings/agent', { defaultAgentName: 'scribe' });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.json, { defaultAgentName: 'scribe' });

    const reread = await api(base, 'GET', '/api/settings/agent');
    assert.deepEqual(reread.json, { defaultAgentName: 'scribe' });

    assert.equal((await api(base, 'PATCH', '/api/settings/agent', { defaultAgentName: '' })).status, 400);
    assert.equal((await api(base, 'PATCH', '/api/settings/agent', { defaultAgentName: 'x'.repeat(41) })).status, 400);
    assert.equal((await api(base, 'PATCH', '/api/settings/agent', { defaultAgentName: '<script>' })).status, 400);
    assert.equal((await api(base, 'PATCH', '/api/settings/agent', { defaultAgentName: 42 })).status, 400);
    // A rejected PATCH must not clobber the last good value.
    assert.deepEqual((await api(base, 'GET', '/api/settings/agent')).json, { defaultAgentName: 'scribe' });
  });
});

test('GET /api/projects returns counts per project', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  const project = app.store.upsertProject({ slug: 'nimbus', name: 'Project Nimbus' });
  app.store.createTask({ title: 'open task', projectId: project.id }, 'human');
  app.store.createTask({ title: 'inbox task', projectId: project.id, status: 'inbox' }, 'human');
  await withServer(app, {}, async (base) => {
    const { status, json } = await api(base, 'GET', '/api/projects');
    assert.equal(status, 200);
    const row = json.projects.find((p: { id: string }) => p.id === project.id);
    assert.equal(row.counts.open, 1);
    assert.equal(row.counts.inbox, 1);
  });
});

test('GET /api/projects/:ref resolves by slug, name, or id and lists sections/tasks in position order', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  const project = app.store.upsertProject({ slug: 'nimbus', name: 'Project Nimbus' });
  const section = app.store.ensureSection(project.id, 'Backlog');
  app.store.createTask({ title: 'older', projectId: project.id, sectionId: section.id }, 'human');
  // A new task goes first, so the one made last leads the list.
  const first = app.store.createTask({ title: 'newer', projectId: project.id, sectionId: section.id }, 'human');
  const dropped = app.store.createTask({ title: 'dropped one', projectId: project.id }, 'human');
  app.store.updateTask(dropped.id, { status: 'dropped' }, 'human');

  await withServer(app, {}, async (base) => {
    for (const ref of ['nimbus', 'Project Nimbus', project.id]) {
      const { status, json } = await api(base, 'GET', `/api/projects/${encodeURIComponent(ref)}`);
      assert.equal(status, 200, ref);
      assert.equal(json.project.id, project.id);
      assert.equal(json.sections.length, 1);
      assert.equal(json.sections[0].id, section.id);
      const titles = json.tasks.map((t: { id: string; title: string }) => t.title);
      assert.ok(!titles.includes('dropped one'));
      assert.equal(json.tasks[0].id, first.id);
      assert.deepEqual(titles, ['newer', 'older']);
    }
    const missing = await api(base, 'GET', '/api/projects/does-not-exist');
    assert.equal(missing.status, 404);
  });
});

test('POST /api/tasks creates a task, resolving a project ref and creating a section', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  const project = app.store.upsertProject({ slug: 'nimbus', name: 'Project Nimbus' });
  const blocker = app.store.createTask({ title: 'blocker' }, 'human');
  await withServer(app, {}, async (base) => {
    const { status, json } = await api(base, 'POST', '/api/tasks', {
      title: 'New task', project: 'nimbus', section: 'Backlog', priority: 'high', blockedBy: [blocker.id],
    });
    assert.equal(status, 201);
    assert.equal(json.task.title, 'New task');
    assert.equal(json.task.projectId, project.id);
    assert.equal(json.task.priority, 'high');
    const section = app.store.listSections(project.id).find((s) => s.name === 'Backlog');
    assert.ok(section);
    assert.equal(json.task.sectionId, section!.id);
    assert.equal(app.store.blockersOf(json.task.id).length, 1);
  });
});

test('GET /api/tasks filters by status/project/text and rejects an invalid enum value', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  const project = app.store.upsertProject({ slug: 'nimbus', name: 'Project Nimbus' });
  app.store.createTask({ title: 'alpha widget', projectId: project.id, status: 'open' }, 'human');
  app.store.createTask({ title: 'beta gadget', status: 'inbox' }, 'human');
  await withServer(app, {}, async (base) => {
    const byProject = await api(base, 'GET', `/api/tasks?project=nimbus`);
    assert.equal(byProject.json.tasks.length, 1);
    assert.equal(byProject.json.total, 1);

    const byText = await api(base, 'GET', `/api/tasks?text=widget`);
    assert.equal(byText.json.tasks.length, 1);
    assert.equal(byText.json.tasks[0].title, 'alpha widget');

    const byStatus = await api(base, 'GET', `/api/tasks?status=inbox`);
    assert.equal(byStatus.json.tasks.length, 1);

    const bad = await api(base, 'GET', `/api/tasks?status=not-a-status`);
    assert.equal(bad.status, 400);
    assert.equal(bad.json.error.code, 'ValidationError');
  });
});

test('GET /api/tasks/:id returns the full detail shape', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  const blocker = app.store.createTask({ title: 'blocker' }, 'human');
  const task = app.store.createTask({ title: 'child' }, 'human');
  app.store.addDependency(blocker.id, task.id, 'human');
  app.store.addComment(task.id, 'a comment', 'human');
  app.store.addLink(task.id, 'https://example.com', 'Example', 'doc');
  await withServer(app, {}, async (base) => {
    const { status, json } = await api(base, 'GET', `/api/tasks/${task.id}`);
    assert.equal(status, 200);
    assert.equal(json.task.id, task.id);
    assert.equal(json.blockers.length, 1);
    assert.equal(json.blockers[0].id, blocker.id);
    assert.equal(json.comments.length, 1);
    assert.equal(json.links.length, 1);
    assert.ok(json.history.length >= 1);
    assert.deepEqual(json.subtasks, []);
  });
});

test('PATCH /api/tasks/:id updates fields', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  const task = app.store.createTask({ title: 'before' }, 'human');
  await withServer(app, {}, async (base) => {
    const { status, json } = await api(base, 'PATCH', `/api/tasks/${task.id}`, { title: 'after', priority: 'urgent' });
    assert.equal(status, 200);
    assert.equal(json.task.title, 'after');
    assert.equal(json.task.priority, 'urgent');
  });
});

test('complete/reopen round trip, including the next occurrence of a recurring task', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  const task = app.store.createTask({ title: 'weekly sync', dueAt: '2026-09-10', recurrence: 'FREQ=WEEKLY' }, 'human');
  await withServer(app, {}, async (base) => {
    const completed = await api(base, 'POST', `/api/tasks/${task.id}/complete`);
    assert.equal(completed.status, 200);
    assert.equal(completed.json.task.status, 'done');
    assert.ok(completed.json.next);
    assert.equal(completed.json.next.dueAt, '2026-09-17');

    const reopened = await api(base, 'POST', `/api/tasks/${task.id}/reopen`);
    assert.equal(reopened.status, 200);
    assert.equal(reopened.json.task.status, 'open');
  });
});

// The completed toast's Undo drops a repeat's next copy only while nothing has changed it. The
// check and the write are one transaction, so an edit cannot land between them.
test('PATCH /api/tasks/:id with ifUpdatedAt writes only while the task is unchanged, and is a 409 otherwise', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  const task = app.store.createTask({ title: 'weekly sync', dueAt: '2026-09-10', recurrence: 'FREQ=WEEKLY' }, 'human');
  await withServer(app, {}, async (base) => {
    const { next } = (await api(base, 'POST', `/api/tasks/${task.id}/complete`)).json;
    // As made: the stamp the complete call returned still holds, comment and all.
    const dropped = await api(base, 'PATCH', `/api/tasks/${next.id}`, { status: 'dropped', ifUpdatedAt: next.updatedAt });
    assert.equal(dropped.status, 200);
    assert.equal(dropped.json.task.status, 'dropped');

    // The Undo's own case: the copy is renamed after it was made, then the drop arrives with the
    // stamp from the complete call. Refused, and nothing is written.
    const again = app.store.createTask({ title: 'water plants', dueAt: '2026-09-10', recurrence: 'FREQ=WEEKLY' }, 'human');
    const made = (await api(base, 'POST', `/api/tasks/${again.id}/complete`)).json.next;
    const renamed = (await api(base, 'PATCH', `/api/tasks/${made.id}`, { title: 'water the plants' })).json.task;
    assert.notEqual(renamed.updatedAt, made.updatedAt);
    const refused = await api(base, 'PATCH', `/api/tasks/${made.id}`, { status: 'dropped', ifUpdatedAt: made.updatedAt });
    assert.equal(refused.status, 409);
    assert.equal(refused.json.error.code, 'Conflict');
    assert.equal(app.store.requireTask(made.id).status, 'open');
    assert.equal(app.store.requireTask(made.id).title, 'water the plants');
    // With the stamp it has now, the same write goes through.
    assert.equal((await api(base, 'PATCH', `/api/tasks/${made.id}`, { status: 'dropped', ifUpdatedAt: renamed.updatedAt })).status, 200);

    // The condition is not a field: it is never stored or echoed in the history.
    const events = app.store.taskHistory(next.id);
    assert.ok(!JSON.stringify(events).includes('ifUpdatedAt'));
  });
});

// Neither a subtask nor a comment moves the copy's updatedAt, so the server checks them itself.
test('a conditional drop is refused when the copy got a subtask or a human comment, and the copy stays open', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  await withServer(app, {}, async (base) => {
    for (const work of ['subtask', 'comment'] as const) {
      const task = app.store.createTask({ title: `weekly ${work}`, dueAt: '2026-09-10', recurrence: 'FREQ=WEEKLY' }, 'human');
      const { next } = (await api(base, 'POST', `/api/tasks/${task.id}/complete`)).json;
      if (work === 'subtask') app.store.createTask({ title: 'step', parentId: next.id }, 'human');
      else app.store.addComment(next.id, 'remember the agenda', 'human');
      const refused = await api(base, 'PATCH', `/api/tasks/${next.id}`, { status: 'dropped', ifUpdatedAt: next.updatedAt });
      assert.equal(refused.status, 409);
      assert.equal(refused.json.error.code, 'Conflict');
      assert.equal(app.store.requireTask(next.id).status, 'open');
    }
    // Untouched, apart from recurrence's own comment: still dropped.
    const plain = app.store.createTask({ title: 'weekly plain', dueAt: '2026-09-10', recurrence: 'FREQ=WEEKLY' }, 'human');
    const { next } = (await api(base, 'POST', `/api/tasks/${plain.id}/complete`)).json;
    assert.equal((await api(base, 'PATCH', `/api/tasks/${next.id}`, { status: 'dropped', ifUpdatedAt: next.updatedAt })).status, 200);
  });
});

test('POST /api/tasks/:id/restore puts back a history entry, and the history says which can be', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  const task = app.store.createTask({ title: 'Before' }, 'human');
  app.store.updateTask(task.id, { title: 'After' }, 'human');
  await withServer(app, {}, async (base) => {
    const detail = await api(base, 'GET', `/api/tasks/${task.id}`);
    const entries = detail.json.history as { id: number; kind: string; restore: Record<string, unknown> | null }[];
    assert.equal(entries.find((e) => e.kind === 'task.created')?.restore, null);
    const edit = entries.find((e) => e.kind === 'task.updated')!;
    assert.deepEqual(edit.restore, { title: 'Before' });

    const restored = await api(base, 'POST', `/api/tasks/${task.id}/restore`, { eventId: edit.id });
    assert.equal(restored.status, 200);
    assert.equal(restored.json.task.title, 'Before');
    const refused = await api(base, 'POST', `/api/tasks/${task.id}/restore`, { eventId: entries[0].id });
    assert.equal(refused.status, 400);
  });
});

test('POST /api/tasks/:id/move moves a task between projects and sections', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  const projectA = app.store.upsertProject({ slug: 'a', name: 'Project A' });
  const projectB = app.store.upsertProject({ slug: 'b', name: 'Project B' });
  const task = app.store.createTask({ title: 'movable', projectId: projectA.id }, 'human');
  await withServer(app, {}, async (base) => {
    const { status, json } = await api(base, 'POST', `/api/tasks/${task.id}/move`, { project: 'b', section: 'Doing' });
    assert.equal(status, 200);
    assert.equal(json.task.projectId, projectB.id);
    const section = app.store.listSections(projectB.id).find((s) => s.name === 'Doing');
    assert.equal(json.task.sectionId, section!.id);
    // A reorder is a move with only a position, which may be the midpoint of two neighbours.
    const reorder = await api(base, 'POST', `/api/tasks/${task.id}/move`, { position: 0.5 });
    assert.equal(reorder.status, 200);
    assert.equal(reorder.json.task.position, 0.5);
    assert.equal(reorder.json.task.projectId, projectB.id);
  });
});

test('comments and dependencies endpoints', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  const a = app.store.createTask({ title: 'a' }, 'human');
  const b = app.store.createTask({ title: 'b' }, 'human');
  await withServer(app, {}, async (base) => {
    const commented = await api(base, 'POST', `/api/tasks/${a.id}/comments`, { body: 'hello' });
    assert.equal(commented.status, 201);
    assert.equal(commented.json.comment.body, 'hello');

    const added = await api(base, 'POST', `/api/tasks/${b.id}/dependencies`, { blockerId: a.id });
    assert.equal(added.status, 201);
    assert.equal(app.store.blockersOf(b.id).length, 1);

    const removeRes = await fetch(`${base}/api/tasks/${b.id}/dependencies/${a.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${TEST_TOKEN}` },
    });
    assert.equal(removeRes.status, 204);
    assert.equal(app.store.blockersOf(b.id).length, 0);
  });
});

test('inbox: list, accept, reject', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  const project = app.store.upsertProject({ slug: 'nimbus', name: 'Project Nimbus' });
  const accepted = app.store.createTask({ title: 'to accept', status: 'inbox' }, 'system');
  const rejected = app.store.createTask({ title: 'to reject', status: 'inbox' }, 'system');
  await withServer(app, {}, async (base) => {
    const list = await api(base, 'GET', '/api/inbox');
    assert.equal(list.json.tasks.length, 2);

    const acceptRes = await api(base, 'POST', `/api/inbox/${accepted.id}/accept`, { project: 'nimbus', priority: 'high' });
    assert.equal(acceptRes.status, 200);
    assert.equal(acceptRes.json.task.status, 'open');
    assert.equal(acceptRes.json.task.projectId, project.id);

    const rejectRes = await api(base, 'POST', `/api/inbox/${rejected.id}/reject`, { reason: 'not needed' });
    assert.equal(rejectRes.status, 200);
    assert.equal(rejectRes.json.task.status, 'dropped');
  });
});

test('views: list and run a builtin view, 404 for an unknown view', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  app.store.createTask({ title: 'due today', dueAt: '2026-09-12' }, 'human');
  await withServer(app, {}, async (base) => {
    const list = await api(base, 'GET', '/api/views');
    assert.ok(list.json.views.some((v: { name: string; builtin: boolean }) => v.name === 'today' && v.builtin));

    const view = await api(base, 'GET', '/api/views/today');
    assert.equal(view.status, 200);
    assert.equal(view.json.view.name, 'today');
    assert.ok(view.json.tasks.some((t: { title: string }) => t.title === 'due today'));

    const missing = await api(base, 'GET', '/api/views/not-a-real-view');
    assert.equal(missing.status, 404);
  });
});

test('views: ready and blocked are listed, and blocked carries each task\'s blockers', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  const free = app.store.createTask({ title: 'free' }, 'human');
  const blocker = app.store.createTask({ title: 'blocker' }, 'human');
  const held = app.store.createTask({ title: 'held' }, 'human');
  app.store.addDependency(blocker.id, held.id);
  await withServer(app, {}, async (base) => {
    const list = await api(base, 'GET', '/api/views');
    const names = list.json.views.filter((v: { builtin: boolean }) => v.builtin).map((v: { name: string }) => v.name);
    assert.ok(names.includes('ready') && names.includes('blocked'));

    const ready = await api(base, 'GET', '/api/views/ready');
    assert.equal(ready.status, 200);
    const readyIds = ready.json.tasks.map((x: { id: string }) => x.id);
    assert.ok(readyIds.includes(free.id) && readyIds.includes(blocker.id) && !readyIds.includes(held.id));
    assert.equal(ready.json.blockers, undefined);

    const blocked = await api(base, 'GET', '/api/views/blocked');
    assert.equal(blocked.status, 200);
    assert.deepEqual(blocked.json.tasks.map((x: { id: string }) => x.id), [held.id]);
    assert.deepEqual(blocked.json.blockers[held.id].map((b: { id: string }) => b.id), [blocker.id]);
  });
});

test('rules: create (disabled by default), enable via PATCH, run dry, then delete', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  const definition = {
    trigger: { type: 'schedule', condition: 'overdue' },
    conditions: [],
    actions: [{ type: 'notify', message: 'overdue: {title}' }],
  };
  await withServer(app, {}, async (base) => {
    const created = await api(base, 'POST', '/api/rules', { name: 'notify overdue', definition });
    assert.equal(created.status, 201);
    assert.equal(created.json.rule.enabled, false);
    const ruleId = created.json.rule.id;

    const list = await api(base, 'GET', '/api/rules');
    assert.ok(list.json.rules.some((r: { id: string }) => r.id === ruleId));

    const enabled = await api(base, 'PATCH', `/api/rules/${ruleId}`, { enabled: true });
    assert.equal(enabled.status, 200);
    assert.equal(enabled.json.rule.enabled, true);

    app.store.createTask({ title: 'late task', dueAt: '2020-01-01' }, 'human');
    const ran = await api(base, 'POST', '/api/rules/run', { ruleId, dryRun: true });
    assert.equal(ran.status, 200);
    assert.equal(ran.json.dryRun, true);
    assert.ok(ran.json.fired.length >= 1);

    const invalid = await api(base, 'POST', '/api/rules', { name: 'bad', definition: { trigger: { type: 'nope' } } });
    assert.equal(invalid.status, 400);

    const deleted = await fetch(`${base}/api/rules/${ruleId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${TEST_TOKEN}` },
    });
    assert.equal(deleted.status, 204);
    assert.equal(app.store.getRule(ruleId), undefined);
  });
});

test('a human can enable a rule at creation, unlike the MCP tool', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  const definition = { trigger: { type: 'schedule', condition: 'overdue' }, conditions: [], actions: [{ type: 'notify', message: 'hi' }] };
  await withServer(app, {}, async (base) => {
    const created = await api(base, 'POST', '/api/rules', { name: 'r', definition, enabled: true });
    assert.equal(created.json.rule.enabled, true);
  });
});

test('GET /api/digest builds a digest for today', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  app.store.createTask({ title: 'due today', dueAt: '2026-09-12' }, 'human');
  await withServer(app, {}, async (base) => {
    const { status, json } = await api(base, 'GET', '/api/digest');
    assert.equal(status, 200);
    assert.equal(json.date, '2026-09-12');
    assert.match(json.markdown, /Command Center Digest/);
  });
});

test('GET /api/events polls forward with a stable lastId when there is nothing new', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  const task = app.store.createTask({ title: 'x' }, 'human');
  await withServer(app, {}, async (base) => {
    const first = await api(base, 'GET', '/api/events?after=0');
    assert.ok(first.json.events.length >= 1);
    const lastId = first.json.lastId;
    assert.equal(lastId, app.store.lastEventId());

    const second = await api(base, 'GET', `/api/events?after=${lastId}`);
    assert.equal(second.json.events.length, 0);
    assert.equal(second.json.lastId, lastId);

    app.store.addComment(task.id, 'more', 'human');
    const third = await api(base, 'GET', `/api/events?after=${lastId}`);
    assert.ok(third.json.events.length >= 1);
    assert.ok(third.json.lastId > lastId);
  });
});

test('GET /api/events reports headId, the newest event, even when the page is capped', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  const task = app.store.createTask({ title: 'x' }, 'human');
  app.store.addComment(task.id, 'one', 'human');
  app.store.addComment(task.id, 'two', 'human');
  await withServer(app, {}, async (base) => {
    const capped = await api(base, 'GET', '/api/events?limit=1');
    assert.equal(capped.json.events.length, 1);
    assert.ok(capped.json.lastId < app.store.lastEventId());
    assert.equal(capped.json.headId, app.store.lastEventId());
    // now is the store's clock as an ISO string, which a device uses to measure its own offset.
    assert.match(capped.json.now, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    // The test app injects a ticking clock, so it is the store's clock, not the wall clock.
    assert.ok(Date.parse(capped.json.now) < Date.parse(app.store.timestamp()));
    assert.equal(Date.parse(capped.json.now) > Date.UTC(2026, 8, 12), true);

    const empty = await api(base, 'GET', `/api/events?after=${capped.json.headId}&limit=1`);
    assert.equal(empty.json.events.length, 0);
    assert.equal(empty.json.headId, capped.json.headId);
  });
});

test('sync: no jobs configured reports an empty status and 404s any job name', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  await withServer(app, {}, async (base) => {
    const status = await api(base, 'GET', '/api/sync');
    assert.deepEqual(status.json.jobs, {});

    const trigger = await api(base, 'POST', '/api/sync/github');
    assert.equal(trigger.status, 404);
  });
});

test('sync: the status carries warnings for a failing job and a backup that has gone quiet, and none when all is well', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  const fresh = new Date().toISOString();
  const healthy = { import: { lastRunAt: fresh, lastError: null, running: false }, backup: { lastRunAt: fresh, lastError: null, running: false } };
  await withServer(app, { getJobStatus: () => healthy }, async (base) => {
    const status = await api(base, 'GET', '/api/sync');
    assert.deepEqual(status.json.warnings, []);
  });
  const troubled = {
    github: { lastRunAt: fresh, lastError: 'rate limited\nsecond line', running: false },
    backup: { lastRunAt: '2026-01-01T03:15:00Z', lastError: null, running: false },
  };
  await withServer(app, { getJobStatus: () => troubled }, async (base) => {
    const status = await api(base, 'GET', '/api/sync');
    assert.deepEqual(Object.keys(status.json.jobs), ['github', 'backup']);
    assert.deepEqual(status.json.warnings.map((w: { job: string }) => w.job), ['github', 'backup']);
    assert.equal(status.json.warnings[0].message, 'The github job is failing: rate limited');
    assert.match(status.json.warnings[1].message, /backup is \d+ day\(s\) old/);
  });
});

test('sync: with no jobs configured the warnings are an empty list, not missing', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  await withServer(app, {}, async (base) => {
    assert.deepEqual((await api(base, 'GET', '/api/sync')).json.warnings, []);
  });
});

test('sync: triggers a configured job in the background and 202s immediately, 409s if already running', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  let running = false;
  let resolveJob: () => void = () => {};
  const jobPromise = new Promise<void>((r) => { resolveJob = r; });
  const jobs = {
    github: async () => {
      running = true;
      await jobPromise;
      running = false;
    },
  };
  await withServer(app, { jobs, getJobStatus: () => ({ github: { lastRunAt: null, lastError: null, running } }) }, async (base) => {
    const first = await api(base, 'POST', '/api/sync/github');
    assert.equal(first.status, 202);
    assert.equal(first.json.started, true);

    // give the fire-and-forget job a tick to actually start
    await new Promise((r) => setTimeout(r, 10));
    const second = await api(base, 'POST', '/api/sync/github');
    assert.equal(second.status, 409);

    resolveJob();
    await new Promise((r) => setTimeout(r, 10));
  });
});

// ---- bounds and atomicity on the write paths ----

test('GET /api/events refuses a negative or zero limit rather than serialising the whole table', async (t) => {
  // SQLite reads LIMIT -1 as "no limit", and events only ever grow.
  const app = fakeApp();
  t.after(() => app.close());
  for (let i = 0; i < 12; i++) app.store.createTask({ title: `task ${i}` }, 'human');
  await withServer(app, {}, async (base) => {
    for (const bad of ['-1', '0']) {
      const { status, json } = await api(base, 'GET', `/api/events?limit=${bad}`);
      assert.equal(status, 400, `limit=${bad} should be refused`);
      assert.equal(json.error.code, 'ValidationError');
    }
    assert.equal((await api(base, 'GET', '/api/events?after=-1')).status, 400);

    // An absurdly large limit is accepted but clamped by the store, not honoured.
    const { status, json } = await api(base, 'GET', '/api/events?limit=100000');
    assert.equal(status, 200);
    assert.ok(json.events.length <= 1000, `got ${json.events.length} events`);
  });
});

test('POST /api/sync/:job does not treat inherited Object properties as registered jobs', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  await withServer(app, { jobs: {} }, async (base) => {
    for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      const { status, json } = await api(base, 'POST', `/api/sync/${name}`);
      assert.equal(status, 404, `${name} should be a plain 404, not a 500`);
      assert.equal(json.error.message, `job not found: ${name}`);
    }
  });
});

test('a malformed percent escape in a path parameter is a 400, not a server error', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  await withServer(app, {}, async (base) => {
    const { status, json } = await api(base, 'GET', '/api/tasks/%E0%A4%A');
    assert.equal(status, 400);
    assert.equal(json.error.code, 'ValidationError');
  });
});

test('POST /api/tasks with an unknown blocker creates nothing at all', async (t) => {
  // The task used to be committed before blockedBy was resolved, so a caller told the
  // create had failed still had a task, and a retry produced a second one.
  const app = fakeApp();
  t.after(() => app.close());
  await withServer(app, {}, async (base) => {
    const { status } = await api(base, 'POST', '/api/tasks', { title: 'partial', blockedBy: ['does-not-exist'] });
    assert.equal(status, 404);
    assert.deepEqual(app.store.searchTasks({ status: ['open'] }).map((t2) => t2.title), []);
  });
});

test('POST /api/tasks with a good blocker still creates the task and the dependency', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  const blocker = app.store.createTask({ title: 'blocker' }, 'human');
  await withServer(app, {}, async (base) => {
    const { status, json } = await api(base, 'POST', '/api/tasks', { title: 'blocked', blockedBy: [blocker.id] });
    assert.equal(status, 201);
    assert.deepEqual(app.store.blockersOf(json.task.id).map((b) => b.id), [blocker.id]);
  });
});

test('POST /api/outbox replays offline edits once, and refuses an op kind that is not on the list', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  const task = app.store.createTask({ title: 'Edited on the train' }, 'human');
  await withServer(app, {}, async (base) => {
    const batch = {
      deviceId: 'device-rest-test',
      ops: [
        { opId: 'rest_op_00000001', kind: 'create_task', taskId: 't_resttest01', at: '2026-09-12T11:00:00.000Z', base: null, body: { title: 'Made offline' } },
        { opId: 'rest_op_00000002', kind: 'update_task', taskId: task.id, at: '2026-09-12T11:00:00.000Z', base: task.updatedAt, body: { priority: 'high' } },
        { opId: 'rest_op_00000003', kind: 'move_task', taskId: task.id, at: '2026-09-12T11:00:00.000Z', base: task.updatedAt, body: { section: 'no such section' } },
      ],
    };
    const first = await api(base, 'POST', '/api/outbox', batch);
    assert.equal(first.status, 200);
    assert.deepEqual(first.json.results.map((r: { status: string }) => r.status), ['applied', 'applied', 'rejected']);
    assert.equal(typeof first.json.headId, 'number');
    assert.equal(app.store.requireTask(task.id).priority, 'high');
    assert.equal(app.store.requireTask('t_resttest01').title, 'Made offline');

    const again = await api(base, 'POST', '/api/outbox', batch);
    assert.deepEqual(again.json.results.map((r: { status: string }) => r.status), ['duplicate', 'duplicate', 'duplicate']);
    assert.equal(app.store.searchTasks({ text: 'Made offline' }).length, 1);

    const forbidden = await api(base, 'POST', '/api/outbox', {
      deviceId: 'device-rest-test',
      ops: [{ opId: 'rest_op_00000004', kind: 'accept_inbox_item', taskId: task.id, at: '2026-09-12T11:00:00.000Z', base: null, body: {} }],
    });
    assert.equal(forbidden.status, 400);
  });
});

test('a create or comment whose answer was lost is not applied again by the replay', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  const task = app.store.createTask({ title: 'Commented on' }, 'human');
  await withServer(app, {}, async (base) => {
    const ident = { deviceId: 'device-rest-test' };
    // The server commits both. The dashboard never sees the answers, so it queues the same ops.
    const created = await api(base, 'POST', '/api/tasks', { title: 'Submitted once', id: 't_lostanswer', opId: 'lost_op_00000001', ...ident });
    assert.equal(created.status, 201);
    assert.equal(created.json.task.id, 't_lostanswer');
    const commented = await api(base, 'POST', `/api/tasks/${task.id}/comments`, { body: 'Said once', opId: 'lost_op_00000002', ...ident });
    assert.equal(commented.status, 201);

    const replay = await api(base, 'POST', '/api/outbox', {
      ...ident,
      ops: [
        { opId: 'lost_op_00000001', kind: 'create_task', taskId: 't_lostanswer', at: '2026-09-21T11:00:00.000Z', base: null, body: { title: 'Submitted once' } },
        { opId: 'lost_op_00000002', kind: 'add_comment', taskId: task.id, at: '2026-09-21T11:00:00.000Z', base: task.updatedAt, body: { body: 'Said once' } },
      ],
    });
    assert.deepEqual(replay.json.results.map((r: { status: string }) => r.status), ['duplicate', 'duplicate']);
    assert.equal(app.store.searchTasks({ text: 'Submitted once' }).length, 1);
    assert.equal(app.store.listComments(task.id).length, 1);

    // The same online request sent twice answers with what was saved the first time.
    const again = await api(base, 'POST', '/api/tasks', { title: 'Submitted once', id: 't_lostanswer', opId: 'lost_op_00000001', ...ident });
    assert.equal(again.json.task.id, 't_lostanswer');
    const commentAgain = await api(base, 'POST', `/api/tasks/${task.id}/comments`, { body: 'Said once', opId: 'lost_op_00000002', ...ident });
    assert.equal(commentAgain.json.comment.id, commented.json.comment.id);
    assert.equal(app.store.searchTasks({ text: 'Submitted once' }).length, 1);
    assert.equal(app.store.listComments(task.id).length, 1);

    // A create that fails leaves no op behind, so the corrected request can use the id again.
    const bad = await api(base, 'POST', '/api/tasks', { title: 'Bad blocker', opId: 'lost_op_00000003', blockedBy: ['t_nosuchtask'], ...ident });
    assert.notEqual(bad.status, 201);
    assert.equal(app.store.getAppliedOp('lost_op_00000003'), null);

    const taken = await api(base, 'POST', '/api/tasks', { title: 'Same id, no op', id: 't_lostanswer' });
    assert.equal(taken.status, 400);
  });
});

test('assignee travels through POST, PATCH, and GET /api/tasks like the other editable fields', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  app.store.createTask({ title: 'left alone' }, 'human');
  await withServer(app, {}, async (base) => {
    const created = await api(base, 'POST', '/api/tasks', { title: 'Draft the digest', assignee: 'scribe' });
    assert.equal(created.status, 201);
    assert.equal(created.json.task.assignee, 'scribe');

    const byName = await api(base, 'GET', '/api/tasks?assignee=scribe');
    assert.deepEqual(byName.json.tasks.map((x: { id: string }) => x.id), [created.json.task.id]);
    const unassigned = await api(base, 'GET', '/api/tasks?unassigned=true');
    assert.deepEqual(unassigned.json.tasks.map((x: { title: string }) => x.title), ['left alone']);
    const assigned = await api(base, 'GET', '/api/tasks?unassigned=false');
    assert.deepEqual(assigned.json.tasks.map((x: { title: string }) => x.title), ['Draft the digest']);
    const bad = await api(base, 'GET', '/api/tasks?unassigned=maybe');
    assert.equal(bad.status, 400);

    const renamed = await api(base, 'PATCH', `/api/tasks/${created.json.task.id}`, { assignee: 'reviewer' });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.json.task.assignee, 'reviewer');
    const cleared = await api(base, 'PATCH', `/api/tasks/${created.json.task.id}`, { assignee: null });
    assert.equal(cleared.json.task.assignee, null);
    const fetched = await api(base, 'GET', `/api/tasks/${created.json.task.id}`);
    assert.equal(fetched.json.task.assignee, null);
    const tooLong = await api(base, 'PATCH', `/api/tasks/${created.json.task.id}`, { assignee: 'x'.repeat(201) });
    assert.equal(tooLong.status, 400);
  });
});

test('POST /api/tasks/import: dry run previews and creates nothing', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  app.store.upsertProject({ slug: 'nimbus', name: 'Project Nimbus' });
  await withServer(app, {}, async (base) => {
    const { status, json } = await api(base, 'POST', '/api/tasks/import', { text: '- one\n  - two', project: 'nimbus', dryRun: true });
    assert.equal(status, 200);
    assert.equal(json.format, 'lines');
    assert.equal(json.rows.length, 2);
    assert.equal(json.rows[1].parentIndex, 0);
    assert.equal(json.rows[0].projectSlug, 'nimbus');
    assert.equal(app.store.countTasks({}), 0);
  });
});

test('POST /api/tasks/import: creates tasks with subtasks as open, owner-trusted tasks', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  const project = app.store.upsertProject({ slug: 'nimbus', name: 'Project Nimbus' });
  await withServer(app, {}, async (base) => {
    const { status, json } = await api(base, 'POST', '/api/tasks/import', { text: '- [ ] Parent\n  - [x] Child\n- Other', project: 'Project Nimbus' });
    assert.equal(status, 201);
    assert.equal(json.count, 3);
    const [parent, child, other] = json.created;
    assert.equal(parent.status, 'open');
    assert.equal(parent.untrustedText, false);
    assert.equal(parent.projectId, project.id);
    assert.equal(child.parentId, parent.id);
    assert.equal(child.status, 'done');
    assert.equal(child.projectId, project.id);
    assert.equal(other.parentId, null);
  });
});

test('POST /api/tasks/import: a bad row creates nothing and reports its line', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  await withServer(app, {}, async (base) => {
    const { status, json } = await api(base, 'POST', '/api/tasks/import', { text: 'title,due\nfine,2026-10-01\nbroken,someday' });
    assert.equal(status, 400);
    assert.equal(json.error.code, 'ValidationError');
    assert.equal(json.errors.length, 1);
    assert.equal(json.errors[0].line, 3);
    assert.equal(app.store.countTasks({}), 0);
  });
});

test('POST /api/tasks/import: an unterminated quoted CSV field creates no tasks or sections', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  const project = app.store.upsertProject({ slug: 'nimbus', name: 'Project Nimbus' });
  await withServer(app, {}, async (base) => {
    const text = 'title,notes,section\nFirst,"unterminated,Backlog\nSecond,notes,Review\n';
    const dry = await api(base, 'POST', '/api/tasks/import', { text, project: 'nimbus', dryRun: true });
    assert.equal(dry.status, 200);
    assert.deepEqual(dry.json.rows, []);
    assert.deepEqual(dry.json.errors.map((e: { line: number }) => e.line), [2]);
    assert.match(dry.json.errors[0].message, /quoted field is never closed/);
    const real = await api(base, 'POST', '/api/tasks/import', { text, project: 'nimbus' });
    assert.equal(real.status, 400);
    assert.equal(real.json.error.code, 'ValidationError');
    assert.deepEqual(real.json.errors.map((e: { line: number }) => e.line), [2]);
    assert.equal(app.store.countTasks({}), 0);
    assert.equal(app.store.listSections(project.id).length, 0);
  });
});

test('POST /api/tasks/import: an unknown project is a row error', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  await withServer(app, {}, async (base) => {
    const bad = await api(base, 'POST', '/api/tasks/import', { text: 'title,project\nx,ghost' });
    assert.equal(bad.status, 400);
    assert.deepEqual(bad.json.errors, [{ line: 2, message: 'project not found: ghost' }]);
    const badDefault = await api(base, 'POST', '/api/tasks/import', { text: 'one', project: 'ghost' });
    assert.equal(badDefault.status, 400);
    assert.equal(app.store.countTasks({}), 0);
  });
});

test('POST /api/tasks/import: CSV project and section columns override the default project', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  const a = app.store.upsertProject({ slug: 'alpha', name: 'Alpha' });
  const b = app.store.upsertProject({ slug: 'beta', name: 'Beta' });
  await withServer(app, {}, async (base) => {
    const text = 'title,project,section,priority\nfirst,,Backlog,high\nsecond,beta,Review,p4';
    const dry = await api(base, 'POST', '/api/tasks/import', { text, project: 'alpha', dryRun: true });
    assert.equal(dry.status, 200);
    assert.equal(app.store.listSections(a.id).length, 0);
    const { status, json } = await api(base, 'POST', '/api/tasks/import', { text, project: 'alpha' });
    assert.equal(status, 201);
    assert.equal(json.format, 'csv');
    assert.equal(json.created[0].projectId, a.id);
    assert.equal(json.created[0].priority, 'high');
    assert.equal(json.created[1].projectId, b.id);
    assert.equal(json.created[1].priority, 'low');
    assert.equal(app.store.listSections(b.id)[0].name, 'Review');
    assert.equal(json.created[0].sectionId, app.store.listSections(a.id)[0].id);
  });
});

test('POST /api/tasks/:id/skip moves the due date, and refuses what cannot be skipped', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  const task = app.store.createTask({ title: 'weekly sync', dueAt: '2026-09-10', recurrence: 'FREQ=WEEKLY' }, 'human');
  const plain = app.store.createTask({ title: 'once', dueAt: '2026-09-10' }, 'human');
  await withServer(app, {}, async (base) => {
    const ok = await api(base, 'POST', `/api/tasks/${task.id}/skip`);
    assert.equal(ok.status, 200);
    assert.equal(ok.json.task.dueAt, '2026-09-17');
    assert.equal(ok.json.task.status, 'open');
    const bad = await api(base, 'POST', `/api/tasks/${plain.id}/skip`);
    assert.equal(bad.status, 400);
  });
});

// An app whose clock is `nowIso` (UTC) and whose configured local day is `today`, with the real
// recurrence calculation, so preview and Skip are checked against each other across midnight.
function clockApp(nowIso: string, today: string): App {
  const store = openStore(':memory:', {
    now: () => nowIso,
    nextOccurrence: (rule, prev) => nextOccurrence(rule, prev, today),
    today: () => today,
  });
  return {
    config: { repoRoot: '', dbPath: ':memory:', timezone: 'UTC', dashboardDir: '' },
    store,
    secrets: memorySecretStore(),
    today: () => today,
    close: () => store.db.close(),
  };
}

test('an undated repeating task skips and completes to the day the preview names, on both sides of UTC midnight', async (t) => {
  // Denver evening (UTC already the next day), then Tokyo morning (UTC still the day before).
  for (const [nowIso, today, expected] of [['2026-09-13T01:00:00Z', '2026-09-12', '2026-09-13'], ['2026-09-12T23:00:00Z', '2026-09-13', '2026-09-14']]) {
    const app = clockApp(nowIso, today);
    t.after(() => app.close());
    const skipped = app.store.createTask({ title: 'water the plants', recurrence: 'daily' }, 'human');
    const completed = app.store.createTask({ title: 'stretch', recurrence: 'daily' }, 'human');
    await withServer(app, {}, async (base) => {
      const preview = await api(base, 'GET', '/api/recurrence/preview?rule=daily&count=1');
      assert.deepEqual(preview.json.dates, [expected], `preview at ${nowIso}`);
      const skip = await api(base, 'POST', `/api/tasks/${skipped.id}/skip`);
      assert.equal(skip.json.task.dueAt, expected, `skip at ${nowIso}`);
      const done = await api(base, 'POST', `/api/tasks/${completed.id}/complete`);
      assert.equal(done.json.next.dueAt, expected, `next occurrence at ${nowIso}`);
    });
  }
});

test('GET /api/recurrence/preview lists the next dates, and answers 400 for a bad rule or count', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  await withServer(app, {}, async (base) => {
    const ok = await api(base, 'GET', '/api/recurrence/preview?rule=weekly&from=2026-09-10&count=2');
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.json, { dates: ['2026-09-17', '2026-09-24'] });
    const dflt = await api(base, 'GET', '/api/recurrence/preview?rule=daily');
    assert.deepEqual(dflt.json.dates, ['2026-09-13', '2026-09-14', '2026-09-15']);
    const ended = await api(base, 'GET', '/api/recurrence/preview?rule=FREQ%3DWEEKLY%3BUNTIL%3D20260901&from=2026-09-10');
    assert.deepEqual(ended.json, { dates: [] });
    const bad = await api(base, 'GET', '/api/recurrence/preview?rule=every%20other%20tuesday');
    assert.equal(bad.status, 400);
    assert.ok(bad.json.message || bad.json.error);
    assert.equal((await api(base, 'GET', '/api/recurrence/preview?rule=daily&count=11')).status, 400);
    assert.equal((await api(base, 'GET', '/api/recurrence/preview')).status, 400);
  });
});

test('GET /api/tasks reads dueAfter and dueBefore as a due is stored, so the value a task was created with finds it', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  await withServer(app, {}, async (base) => {
    const zoned = '2026-10-20T14:00:00Z';
    const created = await api(base, 'POST', '/api/tasks', { title: 'Zoned due', dueAt: zoned });
    assert.equal(created.status, 201);
    assert.equal(created.json.task.dueAt, '2026-10-20T14:00', 'stored as local time (the fake app is in UTC)');
    const ids = (r: { json: { tasks: { id: string }[] } }) => r.json.tasks.map((x) => x.id);
    const after = await api(base, 'GET', '/api/tasks?dueAfter=' + encodeURIComponent(zoned));
    assert.ok(ids(after).includes(created.json.task.id), 'the lower bound is inclusive at the exact due');
    const before = await api(base, 'GET', '/api/tasks?dueBefore=' + encodeURIComponent(zoned));
    assert.ok(!ids(before).includes(created.json.task.id), 'the upper bound is exclusive at the exact due');
    const later = await api(base, 'GET', '/api/tasks?dueBefore=' + encodeURIComponent('2026-10-20T14:01:00Z'));
    assert.ok(ids(later).includes(created.json.task.id));
  });
});

test('GET /api/tasks reads completedAfter and completedBefore as the bounds of when a task was finished', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  await withServer(app, {}, async (base) => {
    const made = await api(base, 'POST', '/api/tasks', { title: 'Finish me' });
    const other = await api(base, 'POST', '/api/tasks', { title: 'Leave me open' });
    assert.equal((await api(base, 'POST', `/api/tasks/${made.json.task.id}/complete`, {})).status, 200);
    const ids = (r: { json: { tasks: { id: string }[] } }) => r.json.tasks.map((x) => x.id);
    const past = encodeURIComponent('2000-01-01T00:00:00Z');
    const future = encodeURIComponent('2999-01-01T00:00:00Z');
    const since = await api(base, 'GET', `/api/tasks?status=done&completedAfter=${past}&completedBefore=${future}`);
    assert.deepEqual(ids(since), [made.json.task.id]);
    assert.ok(!ids(since).includes(other.json.task.id));
    assert.deepEqual(ids(await api(base, 'GET', `/api/tasks?status=done&completedAfter=${future}`)), []);
    assert.deepEqual(ids(await api(base, 'GET', `/api/tasks?status=done&completedBefore=${past}`)), []);
  });
});

test('an edit whose answer was lost is not applied again by the replay, over a change made since', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  const task = app.store.createTask({ title: 'Edited once' }, 'human');
  await withServer(app, {}, async (base) => {
    const ident = { deviceId: 'device-rest-test' };
    const q = (opId: string) => `?opId=${opId}&deviceId=${ident.deviceId}`;
    const url = `/api/tasks/${task.id}`;
    assert.equal((await api(base, 'PATCH', `${url}${q('edit_op_00000001')}`, { title: 'From the phone' })).json.task.title, 'From the phone');
    assert.equal((await api(base, 'POST', `${url}/move${q('edit_op_00000002')}`, { position: 7 })).json.task.position, 7);
    assert.equal((await api(base, 'POST', `${url}/complete${q('edit_op_00000003')}`)).json.task.status, 'done');
    assert.equal((await api(base, 'POST', `${url}/reopen${q('edit_op_00000004')}`)).json.task.status, 'open');
    app.store.updateTask(task.id, { title: 'From the PC' }, 'human');

    const at = '2026-09-21T11:00:00.000Z';
    const replay = await api(base, 'POST', '/api/outbox', {
      ...ident,
      ops: [
        { opId: 'edit_op_00000001', kind: 'update_task', taskId: task.id, at, base: task.updatedAt, body: { title: 'From the phone' } },
        { opId: 'edit_op_00000003', kind: 'complete_task', taskId: task.id, at, base: task.updatedAt, body: {}, after: ['edit_op_00000001', 'edit_op_00000002'] },
      ],
    });
    assert.deepEqual(replay.json.results.map((r: { status: string }) => r.status), ['duplicate', 'duplicate']);
    assert.ok(replay.json.results.every((r: object) => !('live' in r) && !('held' in r)));
    assert.equal(app.store.requireTask(task.id).title, 'From the PC');
    assert.equal(app.store.requireTask(task.id).status, 'open');

    // The live request itself arriving after its replay changes nothing either.
    const late = await api(base, 'PATCH', `${url}${q('edit_op_00000001')}`, { title: 'From the phone' });
    assert.equal(late.json.task.title, 'From the PC');
    // A refused edit leaves no op behind, an edit with no identity is an ordinary one, and a bad id is refused.
    assert.equal((await api(base, 'PATCH', `${url}${q('edit_op_00000005')}`, { title: 5 })).status, 400);
    assert.equal(app.store.getAppliedOp('edit_op_00000005'), null);
    assert.equal((await api(base, 'PATCH', url, { title: 'Plain' })).json.task.title, 'Plain');
    assert.equal((await api(base, 'PATCH', `${url}?opId=short`, { title: 'x' })).status, 400);
  });
});

test('a live edit that names an earlier one in `after` stands when that one is replayed, whatever the times say', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  const task = app.store.createTask({ title: 'Reordered' }, 'human');
  await withServer(app, {}, async (base) => {
    const deviceId = 'device-rest-test';
    const replayLow = async (opId: string, query: string) => {
      const before = app.store.requireTask(task.id).updatedAt;
      assert.equal((await api(base, 'PATCH', `/api/tasks/${task.id}?deviceId=${deviceId}&opId=${query}`, { priority: 'none' })).status, 200);
      // Made first, and timed after it by a clock that is off.
      const at = new Date(Date.now() + 60_000).toISOString();
      return (await api(base, 'POST', '/api/outbox', { deviceId, ops: [{ opId, kind: 'update_task', taskId: task.id, at, base: before, body: { priority: 'low' }, after: [] }] })).json.results[0].status;
    };
    assert.equal(await replayLow('edit_op_low_0001', 'edit_op_none_001&after=edit_op_low_0001'), 'conflict');
    assert.equal(app.store.requireTask(task.id).priority, 'none');
    assert.equal((await api(base, 'PATCH', `/api/tasks/${task.id}?after=short`, { title: 'x' })).status, 400);
  });
});

test('a live edit that arrives after a later one leaves the fields that one set alone', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  const { store } = app;
  const a = store.createProject({ name: 'A' }, 'human');
  const b = store.createProject({ name: 'B' }, 'human');
  const inA = store.ensureSection(a.id, 'In A');
  const task = store.createTask({ title: 'Overtaken', projectId: a.id }, 'human');
  let n = 0;
  await withServer(app, {}, async (base) => {
    // Sends the later edit first, naming the earlier one, then the earlier one.
    const reversed = async (earlier: [string, string, object?], later: [string, string, object?]) => {
      const ids = [`edit_op_early_${++n}`, `edit_op_later_${n}`];
      const send = async ([method, path, body]: [string, string, object?], query: string) => {
        const r = await api(base, method, `/api/tasks/${task.id}${path}?deviceId=device-rest-test&${query}`, body);
        assert.equal(r.status, 200, JSON.stringify(r.json));
        return r.json;
      };
      await send(later, `opId=${ids[1]}&after=${ids[0]}`);
      return await send(earlier, `opId=${ids[0]}`);
    };
    const now = () => store.requireTask(task.id);

    await reversed(['PATCH', '', { priority: 'low', title: 'Renamed' }], ['PATCH', '', { priority: 'high' }]);
    assert.deepEqual([now().priority, now().title], ['high', 'Renamed']);
    // The later one changed nothing, and still stands.
    await reversed(['PATCH', '', { priority: 'low' }], ['PATCH', '', { priority: 'high' }]);
    assert.equal(now().priority, 'high');
    assert.equal((await reversed(['POST', '/complete'], ['POST', '/reopen'])).task.status, 'open');
    await reversed(['POST', '/move', { position: 3, section: inA.id }], ['POST', '/move', { position: 9 }]);
    assert.deepEqual([now().position, now().sectionId], [9, inA.id]);
    // A section goes with its project: one picked before the project changed must not bring it back.
    await reversed(['POST', '/move', { section: inA.id }], ['PATCH', '', { projectId: b.id, sectionId: null }]);
    assert.deepEqual([now().projectId, now().sectionId], [b.id, null]);
    await reversed(['PATCH', '', { customFields: { one: 1 } }], ['PATCH', '', { customFields: { two: 2 } }]);
    assert.deepEqual(now().customFields, { one: 1, two: 2 });
    // Another device's edit is not this device's later one, whatever it names.
    await api(base, 'PATCH', `/api/tasks/${task.id}?deviceId=device-other-one&opId=edit_op_other_01&after=edit_op_mine_001`, { priority: 'medium' });
    await api(base, 'PATCH', `/api/tasks/${task.id}?deviceId=device-rest-test&opId=edit_op_mine_001`, { priority: 'low' });
    assert.equal(now().priority, 'low');
  });
});

test('a project change that arrives after a later choice of section does not split the two', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  const { store } = app;
  const [a, b] = ['A', 'B'].map((name) => store.createProject({ name }, 'human'));
  const b1 = store.ensureSection(b.id, 'B1');
  await withServer(app, {}, async (base) => {
    for (const how of ['delayed', 'replayed', 'from another device'] as const) {
      const task = store.createTask({ title: how, projectId: b.id }, 'human');
      const id = how.replaceAll(' ', '_');
      const deviceId = 'device-rest-test';
      const at = store.timestamp();
      const body = { projectId: a.id, sectionId: null, priority: 'high' };
      const moved = await api(base, 'POST', `/api/tasks/${task.id}/move?deviceId=${deviceId}&opId=move_op_${id}&after=patch_op_${id}`, { section: b1.id });
      assert.equal(moved.status, 200);
      if (how === 'delayed') {
        assert.equal((await api(base, 'PATCH', `/api/tasks/${task.id}?deviceId=${deviceId}&opId=patch_op_${id}`, body)).status, 200);
      } else {
        const opId = how === 'replayed' ? `patch_op_${id}` : 'tablet_op_0001';
        const ops = [{ opId, kind: 'update_task', taskId: task.id, at, base: task.updatedAt, body }];
        const [r] = (await api(base, 'POST', '/api/outbox', { deviceId: how === 'replayed' ? deviceId : 'device-tablet-1', ops })).json.results;
        assert.deepEqual([r.status, r.conflicts.map((c: { field: string }) => c.field)], ['conflict', ['projectId', 'sectionId']]);
      }
      const now = store.requireTask(task.id);
      assert.deepEqual([now.projectId, now.sectionId, now.priority], [b.id, b1.id, 'high'], how);
    }
    // Project B, its section B1, then no section, arriving the other way round: a section that was
    // itself replaced says nothing about the project.
    const three = store.createTask({ title: 'Three', projectId: a.id }, 'human');
    const path = `/api/tasks/${three.id}`;
    await api(base, 'POST', `${path}/move?deviceId=device-rest-test&opId=three_op_03&after=three_op_01,three_op_02`, { section: null });
    await api(base, 'POST', `${path}/move?deviceId=device-rest-test&opId=three_op_02&after=three_op_01`, { section: b1.id });
    await api(base, 'PATCH', `${path}?deviceId=device-rest-test&opId=three_op_01`, { projectId: b.id, sectionId: null });
    assert.deepEqual([store.requireTask(three.id).projectId, store.requireTask(three.id).sectionId], [b.id, null]);
    // A newer project change wins the place whole, and only the section somebody chose is a conflict.
    const task = store.createTask({ title: 'Newer', projectId: b.id }, 'human');
    store.moveTask(task.id, { sectionId: b1.id }, 'human');
    const ops = [{ opId: 'newer_op_0001', kind: 'update_task', taskId: task.id, at: store.timestamp(), base: task.updatedAt, body: { projectId: a.id, sectionId: null } }];
    const [r] = (await api(base, 'POST', '/api/outbox', { deviceId: 'device-tablet-1', ops })).json.results;
    assert.deepEqual(r.conflicts, [{ field: 'sectionId', kept: null, discarded: b1.id }]);
    assert.deepEqual([store.requireTask(task.id).projectId, store.requireTask(task.id).sectionId], [a.id, null]);
    // The Board's section, picked before the task was given another project elsewhere: the task goes
    // there, and no section called after its id is made in the other project.
    const back = await api(base, 'POST', `/api/tasks/${task.id}/move`, { section: b1.id });
    assert.deepEqual([back.json.task.projectId, back.json.task.sectionId], [b.id, b1.id]);
    assert.deepEqual(store.listSections(a.id), []);
    // With no word on the section, a project change still leaves the old project's section behind.
    store.updateTask(task.id, { projectId: b.id, sectionId: b1.id }, 'human');
    await api(base, 'PATCH', `/api/tasks/${task.id}`, { projectId: a.id });
    assert.equal(store.requireTask(task.id).sectionId, null);
  });
});

// Issue #252. The PC selects project A again and then moves the task to No section, and the move
// overtakes the PATCH. The PATCH then finds the project as it asked and its section already set by
// the move, so it holds the project alone. A phone's offline edit to another project and one of
// its sections, made between the two arrivals, is newer than the move and older than the PATCH:
// its project loses, and its section must lose with it, not land in a project it is not part of.
test('a queued edit whose project loses does not leave its section behind in the other project', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  const { store } = app;
  const [a, b] = ['A', 'B'].map((name) => store.createProject({ name }, 'human'));
  const a1 = store.ensureSection(a.id, 'A1');
  const b1 = store.ensureSection(b.id, 'B1');
  await withServer(app, {}, async (base) => {
    for (const kind of ['update_task', 'move_task'] as const) {
      const task = store.createTask({ title: kind, projectId: a.id, sectionId: a1.id }, 'human');
      const pc = `deviceId=device-pc-0001&opId=pc_${kind}`;
      const moved = await api(base, 'POST', `/api/tasks/${task.id}/move?${pc}_02&after=pc_${kind}_01`, { section: null });
      assert.equal(moved.status, 200);
      const at = store.timestamp();
      const again = await api(base, 'PATCH', `/api/tasks/${task.id}?${pc}_01`, { projectId: a.id, sectionId: null });
      assert.equal(again.status, 200);
      assert.deepEqual([again.json.task.projectId, again.json.task.sectionId], [a.id, null]);
      const body = kind === 'update_task' ? { projectId: b.id, sectionId: b1.id } : { project: b.id, section: b1.id };
      const ops = [{ opId: `phone_${kind}_01`, kind, taskId: task.id, at, base: task.updatedAt, body }];
      const [r] = (await api(base, 'POST', '/api/outbox', { deviceId: 'device-phone-01', ops })).json.results;
      const now = store.requireTask(task.id);
      assert.deepEqual([now.projectId, now.sectionId], [a.id, null], `${kind}: the place is whole`);
      assert.equal(r.status, 'conflict', kind);
      assert.deepEqual(
        r.conflicts.filter((c: { field: string }) => c.field === 'projectId' || c.field === 'sectionId'),
        [{ field: 'projectId', kept: a.id, discarded: b.id }, { field: 'sectionId', kept: null, discarded: b1.id }],
        `${kind}: both halves are reported as lost`,
      );
    }
  });
});

// The same guarantee with no race in it: the store refuses a section of a project the task is not
// in and is not being given, whoever asks, so no caller's sums can leave the two apart.
test('a section of another project is refused: live, replayed, and in the store', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  const { store } = app;
  const [a, b] = ['A', 'B'].map((name) => store.createProject({ name }, 'human'));
  const a1 = store.ensureSection(a.id, 'A1');
  const b1 = store.ensureSection(b.id, 'B1');
  const task = store.createTask({ title: 'Placed', projectId: a.id, sectionId: a1.id }, 'human');
  const place = () => [store.requireTask(task.id).projectId, store.requireTask(task.id).sectionId];
  await withServer(app, {}, async (base) => {
    for (const body of [{ sectionId: b1.id }, { projectId: a.id, sectionId: b1.id }, { projectId: b.id, sectionId: a1.id }]) {
      const live = await api(base, 'PATCH', `/api/tasks/${task.id}`, body);
      assert.equal(live.status, 400, JSON.stringify(body));
      assert.match(live.json.error.message, /section does not belong/);
      assert.deepEqual(place(), [a.id, a1.id]);
    }
    // Replayed, a pair that does not go together is refused whole, with the reason.
    const ops = [{ opId: 'pair_op_0001', kind: 'update_task', taskId: task.id, at: store.timestamp(), base: task.updatedAt, body: { projectId: b.id, sectionId: a1.id, priority: 'high' } }];
    const [r] = (await api(base, 'POST', '/api/outbox', { deviceId: 'device-phone-01', ops })).json.results;
    assert.equal(r.status, 'rejected');
    assert.match(r.error, /section does not belong/);
    assert.deepEqual([...place(), store.requireTask(task.id).priority], [a.id, a1.id, 'none']);
    // So is a section that does not exist (a stale id in a queue), with a project or alone: nothing
    // of the edit is applied, the task is as it was to the last field, and sent again it is a duplicate
    // of the refusal, with the reason.
    // Review of #265: the unknown section once looked like a choice that lost, and the rest was applied.
    const whole = store.requireTask(task.id);
    for (const [n, body] of [{ projectId: b.id, sectionId: 's_missing', priority: 'high' }, { sectionId: 's_missing', priority: 'high' }].entries()) {
      const stale = [{ opId: `stale_op_000${n}`, kind: 'update_task', taskId: task.id, at: store.timestamp(), base: task.updatedAt, body }];
      for (const status of ['rejected', 'duplicate']) {
        const [answer] = (await api(base, 'POST', '/api/outbox', { deviceId: 'device-phone-01', ops: stale })).json.results;
        assert.deepEqual([answer.status, answer.error], [status, 'section s_missing not found'], JSON.stringify(body));
        assert.deepEqual(store.requireTask(task.id), whole);
      }
      assert.equal((await api(base, 'PATCH', `/api/tasks/${task.id}`, body)).status, 404);
      assert.deepEqual(store.requireTask(task.id), whole);
    }
  });
  assert.throws(() => store.updateTask(task.id, { sectionId: b1.id }, 'human'), /section does not belong/);
  assert.throws(() => store.updateTask(task.id, { sectionId: 's_missing' }, 'human'), /section s_missing not found/);
  // A section that goes with the project asked for, or with the one the task has, is taken.
  assert.deepEqual([store.updateTask(task.id, { projectId: b.id, sectionId: b1.id }, 'human').sectionId, store.updateTask(task.id, { sectionId: null }, 'human').projectId], [b1.id, b.id]);
});

test("a queued Board move weighs its section's project against another device's choice of project", async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  const { store } = app;
  const [a, b] = ['A', 'B'].map((name) => store.createProject({ name }, 'human'));
  const [b1, b2] = ['B1', 'B2'].map((name) => store.ensureSection(b.id, name));
  let n = 0;
  await withServer(app, {}, async (base) => {
    // The PC's edit carries an op id, or none (a dashboard from before they had one).
    const replayed = async (pcFirst: boolean, query: string, pc: object) => {
      const task = store.createTask({ title: 'Placed twice', projectId: b.id }, 'human');
      const patch = () => api(base, 'PATCH', `/api/tasks/${task.id}${query && `${query}${++n}`}`, pc);
      if (pcFirst) await patch();
      const at = store.timestamp();
      if (!pcFirst) await patch();
      const ops = [{ opId: `board_op_${++n}`, kind: 'move_task', taskId: task.id, at, base: task.updatedAt, body: { section: b1.id }, after: [] }];
      const [r] = (await api(base, 'POST', '/api/outbox', { deviceId: 'device-phone-01', ops })).json.results;
      const now = store.requireTask(task.id);
      const history = store.taskHistory(task.id).filter((e) => e.kind === 'task.sync_conflict').length;
      assert.equal(history, r.conflicts.length);
      return { r, place: [now.projectId, now.sectionId] };
    };
    const toA = { projectId: a.id, sectionId: null };
    for (const query of ['', '?deviceId=device-pc-0001&opId=pc_op_000']) {
      const newer = await replayed(true, query, toA);
      assert.deepEqual(newer.place, [b.id, b1.id]);
      assert.equal(newer.r.status, 'conflict');
      assert.deepEqual(newer.r.conflicts.find((c: { field: string }) => c.field === 'projectId'), { field: 'projectId', kept: b.id, discarded: a.id });
      const older = await replayed(false, query, toA);
      assert.deepEqual(older.place, [a.id, null]);
      assert.deepEqual(older.r.conflicts.find((c: { field: string }) => c.field === 'projectId'), { field: 'projectId', kept: a.id, discarded: b.id });
      // Within the project there is no word about the project.
      for (const pcFirst of [true, false]) {
        const same = await replayed(pcFirst, query, { sectionId: b2.id });
        assert.deepEqual(same.place, [b.id, pcFirst ? b1.id : b2.id]);
        assert.deepEqual(same.r.conflicts.map((c: { field: string }) => c.field), ['sectionId']);
      }
      assert.deepEqual((await replayed(true, query, { priority: 'high' })).r.conflicts, []);
    }
  });
});

test('a queued move that loses in one part reports what the task kept, in every part', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  const { store } = app;
  const [a, b] = ['A', 'B'].map((name) => store.createProject({ name }, 'human'));
  const a1 = store.ensureSection(a.id, 'A1');
  const b1 = store.ensureSection(b.id, 'B1');
  await withServer(app, {}, async (base) => {
    for (const query of ['', '?deviceId=device-pc-0001&opId=pc_op_']) {
      const task = store.createTask({ title: 'Cleared since', projectId: b.id }, 'human');
      let n = 0;
      const pc = (path: string, method: string, body: object) => api(base, method, `/api/tasks/${task.id}${path}${query && `${query}000${++n}`}`, body);
      await pc('', 'PATCH', { projectId: a.id, sectionId: null });
      await pc('/move', 'POST', { section: a1.id });
      const at = store.timestamp();
      await pc('/move', 'POST', { section: null });
      // The project on its own is newer than the PC's, the section is not, so the move is lost whole.
      const ops = [{ opId: `board_op_${query.length}00`, kind: 'move_task', taskId: task.id, at, base: task.updatedAt, body: { section: b1.id, position: 99 }, after: [] }];
      const [r] = (await api(base, 'POST', '/api/outbox', { deviceId: 'device-phone-01', ops })).json.results;
      const now = store.requireTask(task.id);
      assert.deepEqual([now.projectId, now.sectionId, now.position], [a.id, null, task.position]);
      const byField = (x: { field: string }, y: { field: string }) => x.field.localeCompare(y.field);
      const want = [
        { field: 'position', kept: task.position, discarded: 99 },
        { field: 'projectId', kept: a.id, discarded: b.id },
        { field: 'sectionId', kept: null, discarded: b1.id },
      ];
      assert.deepEqual(r.conflicts.sort(byField), want);
      const saved = store.taskHistory(task.id).filter((e) => e.kind === 'task.sync_conflict').map(({ payload: { field, kept, discarded } }) => ({ field: field as string, kept, discarded }));
      assert.deepEqual(saved.sort(byField), want);
    }
  });
});

test('a queued project change takes the old section with it, and says so, when a newer edit had cleared that', async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  const { store } = app;
  const [a, b] = ['A', 'B'].map((name) => store.createProject({ name }, 'human'));
  const a1 = store.ensureSection(a.id, 'A1');
  const task = store.createTask({ title: 'Cleared, then set late', projectId: a.id, sectionId: a1.id }, 'human');
  await withServer(app, {}, async (base) => {
    const move = (query: string, section: string | null) => api(base, 'POST', `/api/tasks/${task.id}/move?${query}`, { section });
    const at = store.timestamp();
    await move('deviceId=device-tablet-1&opId=tablet_op_001', null);
    // The phone's own earlier save, which took its time.
    await move('deviceId=device-phone-01&opId=phone_op_0001', a1.id);
    const ops = [{ opId: 'phone_op_0002', kind: 'update_task', taskId: task.id, at, base: task.updatedAt, body: { projectId: b.id, sectionId: null }, after: ['phone_op_0001'] }];
    const [r] = (await api(base, 'POST', '/api/outbox', { deviceId: 'device-phone-01', ops })).json.results;
    const now = store.requireTask(task.id);
    assert.deepEqual([now.projectId, now.sectionId], [b.id, null]);
    assert.deepEqual(r.conflicts, [{ field: 'sectionId', kept: null, discarded: a1.id }]);
  });
});

test("a Reopen that leaves the status as it is does not hold it against another device's edit", async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  await withServer(app, {}, async (base) => {
    // Waiting: a stale panel still showed Done. Done: a real return to Open.
    for (const [status, after, result, final] of [['waiting', 'waiting', 'applied', 'in_progress'], ['done', 'open', 'conflict', 'open']] as const) {
      const task = app.store.updateTask(app.store.createTask({ title: `Was ${status}` }, 'human').id, { status }, 'human');
      const queuedAt = app.store.timestamp();
      const reopened = await api(base, 'POST', `/api/tasks/${task.id}/reopen?deviceId=device-phone-01&opId=edit_op_${status}_1`);
      assert.equal(reopened.json.task.status, after);
      const ops = [{ opId: `queued_op_${status}`, kind: 'update_task', taskId: task.id, at: queuedAt, base: task.updatedAt, body: { status: 'in_progress' } }];
      const replay = await api(base, 'POST', '/api/outbox', { deviceId: 'device-tablet-1', ops });
      assert.equal(replay.json.results[0].status, result);
      assert.equal(app.store.requireTask(task.id).status, final);
    }
  });
});

test("a comment's id follows from its op id, live and replayed", async (t) => {
  const app = fakeApp();
  t.after(() => app.close());
  const task = app.store.createTask({ title: 'Commented on' }, 'human');
  await withServer(app, {}, async (base) => {
    const deviceId = 'device-rest-test';
    const live = await api(base, 'POST', `/api/tasks/${task.id}/comments`, { body: 'Same words', opId: 'op_aaaaaaaaaaaaaaaa', deviceId });
    assert.equal(live.json.comment.id, 'c_aaaaaaaaaaaaaaaa');
    await api(base, 'POST', '/api/outbox', { deviceId, ops: [{ opId: 'op_bbbbbbbbbbbbbbbb', kind: 'add_comment', taskId: task.id, at: '2026-09-21T11:00:00.000Z', base: task.updatedAt, body: { body: 'Same words' } }] });
    assert.deepEqual(app.store.listComments(task.id).map((c) => c.id).sort(), ['c_aaaaaaaaaaaaaaaa', 'c_bbbbbbbbbbbbbbbb']);
    const again = await api(base, 'POST', `/api/tasks/${task.id}/comments`, { body: 'Same words', opId: 'op_aaaaaaaaaaaaaaaa', deviceId });
    assert.equal(again.json.comment.id, 'c_aaaaaaaaaaaaaaaa');
  });
});
