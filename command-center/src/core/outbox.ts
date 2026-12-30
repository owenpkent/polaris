// Replays the edits a dashboard made while the server was unreachable (initiatives/offline-clone.md).
//
// The merge is the KeePass one, per field: if nobody else changed a field since the device last
// saw the task, the edit applies. If somebody did, the newer of the two edits wins and the losing
// value is written to the task's history as task.sync_conflict, so nothing vanishes without a
// trace. "When" is when the edit was made, not when it arrived: a change that itself came through
// here is weighed by its recorded edit time (applied_ops.edited_at), so two devices that were
// both offline are ordered by their clocks rather than by who reconnected first (the dashboard sends
// those times in the server's time, measured when it reconnects). Two edits made in
// the same millisecond are ordered by op id, so the result never depends on arrival order either.
//
// What an op may do is a closed list: create a task of the owner's own, edit one, complete, reopen or
// move it, and comment on it. There is no op that accepts or rejects an inbox suggestion, touches
// a rule, a goal or a project, or deletes anything, and an op aimed at a task still in the inbox
// is refused. Those decisions stay a live click (src/invariants.test.ts).
import { NotFoundError, ValidationError, type Store } from './store.ts';
import type { AppliedOp, CcEvent, Json, Task, TaskPatch, TaskStatus } from './types.ts';

export const OUTBOX_OP_KINDS = ['create_task', 'update_task', 'complete_task', 'reopen_task', 'move_task', 'add_comment'] as const;
export type OutboxOpKind = typeof OUTBOX_OP_KINDS[number];

/** The task fields an offline edit may set. Source fields and `inbox` are deliberately absent. */
export const OUTBOX_PATCH_FIELDS = ['title', 'notes', 'priority', 'dueAt', 'startAt', 'recurrence', 'status', 'estimateMinutes', 'projectId', 'sectionId', 'assignee'] as const;
const OUTBOX_STATUSES: TaskStatus[] = ['open', 'in_progress', 'waiting', 'done', 'dropped'];

export interface OutboxOp {
  opId: string;
  deviceId: string;
  kind: OutboxOpKind;
  taskId: string;
  /** When the edit was made on the device. */
  at: string;
  /** The task's updatedAt as the device last saw it. Null for a task the device created itself. */
  base: string | null;
  body: Record<string, Json>;
  /**
   * Op ids of this device's own earlier edits to the task, which it sent live before making this
   * one. Their changes are the owner's earlier ones, however late they reached the server.
   */
  after?: string[];
}

export interface OutboxConflict {
  field: string;
  kept: Json;
  discarded: Json;
}

export interface OutboxResult {
  opId: string;
  taskId: string;
  title: string | null;
  /** applied: done in full. conflict: at least one field lost to a newer edit. duplicate: seen before. rejected: refused. */
  status: 'applied' | 'conflict' | 'duplicate' | 'rejected';
  conflicts: OutboxConflict[];
  error: string | null;
}

export type MoveTarget = { projectId?: string | null; sectionId?: string | null; parentId?: string | null; position?: number };

export interface ApplyOutboxOptions {
  /** Turns a move op's body (project ref, section name or id) into ids. REST passes its own resolver. */
  resolveMove?: (task: Task, body: Record<string, Json>) => MoveTarget;
}

/**
 * When an edit was made, and a key that breaks a tie between two edits made in the same
 * millisecond: the op id, or LIVE_KEY for a live edit, which has none. Device clocks are not
 * synchronized, so an equal time is not the same edit, and the order has to come from something
 * both replays see alike rather than from which arrived first.
 */
interface EditStamp {
  at: string;
  key: string;
}

// For a live edit its own device says was made after the op: no clock has a say in that.
const CERTAINLY_LATER = '~';
// Sorts above every op id, so a live edit wins a tie: its time is when the server saw it, while an
// op's is only what the device claims, and may have been clamped to now.
const LIVE_KEY = '￿';

function isNewer(a: EditStamp, b: EditStamp): boolean {
  return a.at > b.at || (a.at === b.at && a.key > b.key);
}

/**
 * A task's project and section are one place: a section belongs to a project. So a choice of project
 * is also one about the section, and picking a section is also one about the project. Taking a task
 * out of its section says nothing about the project. Returns the fields an edit is about, given the
 * values it asks for.
 */
export function editedFields(values: Record<string, unknown>): string[] {
  const out = new Set(Object.keys(values).filter((f) => values[f] !== undefined));
  if (out.has('projectId')) out.add('sectionId');
  if (values.sectionId) out.add('projectId');
  return [...out];
}

/** The fields an event's change is about: those it changed, and the other half of a place. */
function fieldsOfChange(event: CcEvent): string[] {
  const { changes, to } = event.payload as { changes?: Record<string, Json[]>; to?: Record<string, Json> };
  return editedFields(Object.fromEntries(changedFields(event).map((f) => [f, changes?.[f]?.[1] ?? to?.[f] ?? null])));
}

/** The task fields an event changed, by the names the task has them under. */
function changedFields(event: CcEvent): string[] {
  if (event.kind === 'task.updated') return Object.keys((event.payload.changes ?? {}) as Record<string, Json>);
  if (event.kind === 'task.completed' || event.kind === 'task.reopened') return ['status'];
  if (event.kind !== 'task.moved') return [];
  // Only what the move changed competes: a reorder leaves the section alone, and a Board move
  // leaves the number alone, so neither robs the other of a field it never touched. An event
  // from before moves recorded where the task came from counts as a change to every field,
  // rather than letting an offline edit win over a move it never saw.
  const moved = event.payload as { from?: Record<string, Json>; to?: Record<string, Json> };
  return (['projectId', 'sectionId', 'parentId', 'position'] as const)
    .filter((f) => !moved.from || moved.from[f] === undefined || moved.from[f] !== moved.to?.[f]);
}

/**
 * The latest change to each field, since the device last saw the task, that is not one of its own
 * made before this op, with when it was made. A replayed op of its own is always earlier: a queue is
 * sent in order. A live edit of its own is earlier when the op names it in `after`, and later when it
 * names the op in its own: the op hung, the owner saved again, and that save got through. The times
 * cannot settle that, since a device knows the server's clock only to within the time a request
 * takes. When neither names the other (another tab, or the page was reloaded) time decides.
 * `changed` are the fields somebody did change or hold, without those that only go with one (editedFields).
 */
function competingChanges(store: Store, taskId: string, { opId, base, deviceId, after = [] }: OutboxOp): { stamps: Map<string, EditStamp>; changed: Set<string> } {
  const out = new Map<string, EditStamp>();
  const changed = new Set<string>();
  const ops = store.appliedOpsForTask(taskId);
  const history = store.taskHistory(taskId);
  const madeAfterThis = (o: AppliedOp) => o.deviceId === deviceId && Array.isArray(o.result.after) && (o.result.after as string[]).includes(opId);
  const opOf = (eventId: number) => ops.find((o) => eventId > o.firstEventId && eventId <= o.lastEventId);
  // With no version, the device made the task itself and has seen nothing of it since: everything
  // after its own create competes. If it did not make the task, nothing says what it had seen.
  const created = history.find((e) => e.kind === 'task.created');
  const made = base === null && created ? opOf(created.id) : undefined;
  if (base === null && made?.deviceId !== deviceId) return { stamps: out, changed };
  for (const event of history) {
    const op = opOf(event.id);
    const live = op?.result.live === true;
    if (op?.deviceId === deviceId && (!live || after.includes(op.opId))) continue;
    // It competes only if it reached the server after this device last looked. Its weight is
    // when it was made, which for another device's offline edit is earlier than when it arrived.
    if (base === null ? event.id <= made!.lastEventId : event.at <= base) continue;
    const stamp: EditStamp = op && !live ? { at: op.editedAt, key: op.opId } : { at: op && madeAfterThis(op) ? CERTAINLY_LATER : event.at, key: LIVE_KEY };
    for (const f of fieldsOfChange(event)) hold(out, f, stamp);
    for (const f of changedFields(event)) changed.add(f);
  }
  // An op that asked for the value a field already had changed nothing, so it left no event, but
  // it still holds the field from then on: a later edit has to be newer than it, not only newer
  // than whoever set the value first. Its fields are kept in its recorded result as `held`. That
  // goes for a live edit too, its own device's included: Low is sent and never arrives, the owner
  // goes back to None, and None finds None there. Low, replayed, must not land on top of it.
  for (const op of ops) {
    const live = op.result.live === true;
    if (op.deviceId === deviceId && (!live || after.includes(op.opId))) continue;
    if (op.appliedAt <= (base ?? made!.appliedAt)) continue;
    // One made after this op by the device's own account stands for every field it set.
    if (madeAfterThis(op)) for (const f of listed(op, 'set')) hold(out, f, { at: CERTAINLY_LATER, key: LIVE_KEY });
    for (const f of listed(op, 'held')) {
      hold(out, f, { at: op.editedAt, key: live ? LIVE_KEY : op.opId });
      changed.add(f);
    }
  }
  return { stamps: out, changed };
}

function listed(op: AppliedOp, key: 'held' | 'set'): string[] {
  const fields = op.result[key];
  return Array.isArray(fields) ? (fields as string[]) : [];
}

function hold(out: Map<string, EditStamp>, field: string, stamp: EditStamp): void {
  const prev = out.get(field);
  if (!prev || isNewer(stamp, prev)) out.set(field, stamp);
}

function clampToNow(at: string, now: string): string {
  const t = Date.parse(at);
  if (Number.isNaN(t)) return now;
  const iso = new Date(t).toISOString();
  return iso > now ? now : iso;
}

interface Merged {
  apply: Record<string, Json>;
  conflicts: OutboxConflict[];
  /** Fields that already had the wanted value and that this op now holds, being the newest edit. */
  held: string[];
}

/**
 * The wanted values with the other half of a place filled in, so that it is weighed, and what it
 * replaces is reported, like any other field: picking a section asks for its project too, and a
 * project that does not have the task's section asks for none. The store would do the same, unsaid.
 * The project comes first: what happens to the section depends on it (mergeFields).
 */
function wholePlace(store: Store, task: Task, wanted: Record<string, Json>): Record<string, Json> {
  const { projectId, sectionId } = wanted;
  // A pair that does not go together is refused whole, as the store refuses it live. Unchecked, the
  // section could match the one the task has and drop out of the merge, leaving the project to apply.
  // And so is a section that does not exist (a stale id): below it would look like a choice that
  // lost to another project, and the rest of the edit would be applied without it.
  const owner = sectionId ? store.projectOfSection(sectionId as string) : undefined;
  if (sectionId && owner === undefined) throw new NotFoundError(`section ${String(sectionId)} not found`);
  if (owner !== undefined && projectId !== undefined && owner !== projectId) throw new ValidationError('section does not belong to the task\'s project');
  if (projectId !== undefined) wanted = { projectId, ...wanted };
  if (owner !== undefined && projectId === undefined) return { projectId: owner, ...wanted };
  if (projectId !== undefined && sectionId === undefined && task.sectionId && store.projectOfSection(task.sectionId) !== projectId) return { ...wanted, sectionId: null };
  return wanted;
}

/** Splits the wanted field values into those that apply and those that lose to a newer edit. */
function mergeFields(store: Store, task: Task, op: OutboxOp, editedAt: string, wanted: Record<string, Json>): Merged {
  const { stamps, changed } = competingChanges(store, task.id, op);
  const mine: EditStamp = { at: editedAt, key: op.opId };
  const apply: Record<string, Json> = {};
  const conflicts: OutboxConflict[] = [];
  const held: string[] = [];
  for (const [field, value] of Object.entries(wanted)) {
    const current = (task as unknown as Record<string, Json>)[field] ?? null;
    const theirs = stamps.get(field);
    if (current === value) {
      if (!theirs || isNewer(mine, theirs)) held.push(field);
      continue;
    }
    if (!theirs) { apply[field] = value; continue; }
    // The section the task has cannot stay once it is given another project, however new it is.
    const mustGo = field === 'sectionId' && apply.projectId !== undefined && current !== null && store.projectOfSection(current as string) !== apply.projectId;
    if (mustGo || isNewer(mine, theirs)) {
      apply[field] = value;
      if (changed.has(field)) conflicts.push({ field, kept: value, discarded: current });
    } else {
      conflicts.push({ field, kept: current, discarded: value });
    }
  }
  // A section goes with its project. The two are weighed one by one above, and the project can
  // lose where the section wins: a live edit that found the project already as it asked holds the
  // project alone, when its section was set by a later edit of its own (applyOnlineOnce). A section
  // of a project the task will not be in cannot be applied: the two lose together, and it says so.
  const project = apply.projectId !== undefined ? apply.projectId : task.projectId;
  const section = apply.sectionId;
  if (section && store.projectOfSection(section as string) !== project) {
    const kept = task.sectionId && store.projectOfSection(task.sectionId) === project ? task.sectionId : null;
    if (kept === task.sectionId) delete apply.sectionId;
    else apply.sectionId = null;
    const lost: OutboxConflict = { field: 'sectionId', kept, discarded: section };
    const at = conflicts.findIndex((c) => c.field === 'sectionId');
    if (at >= 0) conflicts[at] = lost;
    else conflicts.push(lost);
  }
  return { apply, conflicts, held: editedFields(Object.fromEntries(held.map((f) => [f, wanted[f] ?? null]))) };
}

function applyOne(store: Store, op: OutboxOp, editedAt: string, opts: ApplyOutboxOptions): { task: Task | null; conflicts: OutboxConflict[]; held: string[] } {
  // The op kinds are a closed list. The HTTP schema checks it too, but the core must not rely on
  // that: the update branch below would otherwise read any unknown kind as an edit.
  if (!(OUTBOX_OP_KINDS as readonly string[]).includes(op.kind)) throw new ValidationError(`unknown op kind: ${String(op.kind)}`);
  if (op.kind === 'create_task') {
    const existing = store.getTask(op.taskId);
    if (existing) return { task: existing, conflicts: [], held: [] };
    const b = op.body;
    if (typeof b.title !== 'string' || !b.title.trim()) throw new ValidationError('title is required');
    const task = store.createTask({
      title: b.title,
      notes: typeof b.notes === 'string' ? b.notes : undefined,
      projectId: (b.projectId as string | null | undefined) ?? null,
      sectionId: (b.sectionId as string | null | undefined) ?? null,
      parentId: (b.parentId as string | null | undefined) ?? null,
      priority: b.priority as Task['priority'] | undefined,
      dueAt: (b.dueAt as string | null | undefined) ?? null,
      startAt: (b.startAt as string | null | undefined) ?? null,
      recurrence: (b.recurrence as string | null | undefined) ?? null,
      assignee: (b.assignee as string | null | undefined) ?? null,
      // A link saved with a share (quick add from the share sheet). Only the URL: no sourceType,
      // so an offline create can never look like it came from an external source.
      sourceUrl: typeof b.sourceUrl === 'string' && b.sourceUrl ? b.sourceUrl : null,
    }, 'human', {
      id: op.taskId,
      // The number the device's copy showed the task at (outbox.js), so the manual order the
      // owner saw, and any move made against it, is the order after replay.
      position: typeof b.position === 'number' && Number.isFinite(b.position) ? b.position : undefined,
    });
    return { task, conflicts: [], held: [] };
  }

  const task = store.requireTask(op.taskId);
  if (task.status === 'inbox') throw new ValidationError('an inbox suggestion can only be accepted or rejected online');

  if (op.kind === 'add_comment') {
    if (typeof op.body.body !== 'string' || !op.body.body.trim()) throw new ValidationError('body is required');
    store.addComment(task.id, op.body.body, 'human', 'human', { id: commentIdForOp(op.opId) });
    return { task, conflicts: [], held: [] };
  }

  if (op.kind === 'move_task') {
    const to = opts.resolveMove ? opts.resolveMove(task, op.body) : (op.body as MoveTarget);
    const asked: Record<string, Json> = {};
    for (const f of ['projectId', 'sectionId', 'parentId', 'position'] as const) if (to[f] !== undefined) asked[f] = to[f] ?? null;
    const wanted = wholePlace(store, task, asked);
    const { apply, conflicts, held } = mergeFields(store, task, op, editedAt, wanted);
    // A move is one decision: if any part of it lost to a newer move, none of it applies. Then all
    // of it is what was discarded, the parts that would have won on their own included.
    if (conflicts.some((c) => !(c.field in apply))) {
      const current = task as unknown as Record<string, Json>;
      const lost = Object.keys(wanted).filter((f) => (current[f] ?? null) !== wanted[f]);
      return { task, conflicts: lost.map((field) => ({ field, kept: current[field] ?? null, discarded: wanted[field] })), held: [] };
    }
    if (!Object.keys(apply).length) return { task, conflicts, held };
    return { task: store.moveTask(task.id, apply as MoveTarget, 'human'), conflicts, held };
  }

  let wanted: Record<string, Json>;
  if (op.kind === 'complete_task') wanted = { status: 'done' };
  else if (op.kind === 'reopen_task') wanted = { status: 'open' };
  else {
    wanted = {};
    for (const f of OUTBOX_PATCH_FIELDS) if (op.body[f] !== undefined) wanted[f] = op.body[f];
    const unknown = Object.keys(op.body).filter((k) => !(OUTBOX_PATCH_FIELDS as readonly string[]).includes(k));
    if (unknown.length) throw new ValidationError(`not editable offline: ${unknown.join(', ')}`);
    if (wanted.status !== undefined && !OUTBOX_STATUSES.includes(wanted.status as TaskStatus)) {
      throw new ValidationError(`status cannot be set to '${String(wanted.status)}' offline`);
    }
  }
  wanted = wholePlace(store, task, wanted);
  const { apply, conflicts, held } = mergeFields(store, task, op, editedAt, wanted);
  if (!Object.keys(apply).length) return { task, conflicts, held };
  // A completion made offline counts its next occurrence from the day the device completed it
  // (editedAt is the op's own time, clamped to now), not the day it reached the server.
  const completion = apply.status === 'done' ? { completedAt: editedAt } : {};
  return { task: store.updateTask(task.id, apply as TaskPatch & { status?: TaskStatus }, 'human', completion), conflicts, held };
}

/** Applies each op in order, each in its own transaction, so one refused op never blocks the rest. */
export function applyOutbox(store: Store, ops: OutboxOp[], opts: ApplyOutboxOptions = {}): OutboxResult[] {
  return ops.map((op): OutboxResult => {
    const seen = store.getAppliedOp(op.opId);
    if (seen) {
      const { held: _held, live: _live, after: _after, set: _set, ...result } = seen.result as unknown as OutboxResult & { held?: string[]; live?: boolean; after?: string[]; set?: string[] };
      return { ...result, status: 'duplicate' };
    }

    // `held` goes into the stored row for later merges (competingChanges), not to the device.
    const record = (result: OutboxResult, editedAt: string, firstEventId: number, held: string[] = []): OutboxResult => {
      store.recordAppliedOp({
        opId: op.opId, deviceId: op.deviceId, taskId: op.taskId, editedAt,
        firstEventId, lastEventId: store.lastEventId(), result: { ...result, held } as unknown as Record<string, Json>,
      });
      return result;
    };
    try {
      // The op is recorded in the transaction that applies it: a crash between the two would
      // let a retry apply it again. The last event is read inside it too. Waiting for the write lock
      // can let another process (the CLI) commit a change first, and an id read before the wait
      // would take that change for this op's own.
      return store.db.transaction(() => {
        const firstEventId = store.lastEventId();
        const editedAt = clampToNow(op.at, store.timestamp());
        const { task, conflicts, held } = applyOne(store, op, editedAt, opts);
        for (const c of conflicts) {
          store.recordEvent('task.sync_conflict', op.taskId, 'system', { field: c.field, kept: c.kept, discarded: c.discarded, opId: op.opId });
        }
        return record({ opId: op.opId, taskId: op.taskId, title: task?.title ?? null, status: conflicts.length ? 'conflict' : 'applied', conflicts, error: null }, editedAt, firstEventId, held);
      });
    } catch (e) {
      if (!(e instanceof ValidationError) && !(e instanceof NotFoundError)) throw e;
      return store.db.transaction(() => record(
        { opId: op.opId, taskId: op.taskId, title: null, status: 'rejected', conflicts: [], error: e.message },
        clampToNow(op.at, store.timestamp()), store.lastEventId(),
      ));
    }
  });
}

/** What a dashboard puts on a write it sends while online, so the same write replayed later is recognised. */
export interface OnlineOpIdentity {
  opId?: string;
  deviceId?: string;
  /** For an edit: the device's earlier edits to the task that it has no answer to, so may yet replay. */
  after?: string[];
}

/**
 * The id of the comment an op makes, which the dashboard works out the same way (outbox.js
 * commentIdFor), so it knows a comment it is still waiting to send from the saved copy of it.
 * Undefined for an op id of any other shape, and the comment then gets an ordinary id.
 */
export function commentIdForOp(opId: string | undefined): string | undefined {
  return opId && /^op_[0-9a-z]{16}$/.test(opId) ? `c_${opId.slice(3)}` : undefined;
}

/** What a live write did. An edit, as opposed to a create or a comment, says which fields it `set`. */
export interface OnlineWrite<T> {
  task: Task;
  value: T;
  /** The fields the edit is about (editedFields), less those it left alone because they were `replaced`. */
  set?: string[];
  /** Of `set`, the fields the edit did not give the value it asks for (a reopen of a task that is not done). */
  unmet?: string[];
}

/**
 * The fields that edits the device made after this one, and which got here first, have set: two
 * requests can overtake each other on the way. This one must leave those fields alone.
 */
function replacedFields(store: Store, taskId: string, { opId, deviceId }: OnlineOpIdentity): ReadonlySet<string> {
  return new Set(opId && deviceId ? store.appliedOpsAfter(taskId, deviceId, opId).flatMap((o) => listed(o, 'set')) : []);
}

/**
 * Runs a write that a dashboard sent online, once per op id. An edit names its task, is told which
 * of its fields are already `replaced` (replacedFields), and says which it `set`. It
 * is recorded as `live`, which is how a later op from the same device is told from it, with the
 * fields that already had the value as `held` (competingChanges). A dashboard that never
 * saw the answer queues the same op and replays it through applyOutbox, which finds it recorded
 * here and reports a duplicate. `write` returns the task the op belongs to, and `again` answers
 * an op id that was already applied. Without an op id the write just runs.
 */
export function applyOnlineOnce<T>(store: Store, ident: OnlineOpIdentity, write: (replaced: ReadonlySet<string>) => OnlineWrite<T>, again: (taskId: string) => T, editOf?: string): T {
  if (!ident.opId) return write(new Set()).value;
  const opId = ident.opId;
  const seen = store.getAppliedOp(opId);
  if (seen) {
    if (!seen.taskId || (seen.result as unknown as OutboxResult).status === 'rejected') throw new ValidationError(`op ${opId} was already refused`);
    return again(seen.taskId);
  }
  return store.db.transaction(() => {
    // Read once the write lock is held, so the events after it are this write's own (applyOutbox).
    const firstEventId = store.lastEventId();
    const replaced = editOf === undefined ? new Set<string>() : replacedFields(store, editOf, ident);
    const { task, value, set, unmet = [] } = write(replaced);
    const result: OutboxResult = { opId, taskId: task.id, title: task.title, status: 'applied', conflicts: [], error: null };
    let edit = {};
    if (set) {
      const changed = new Set(store.taskHistory(task.id, firstEventId).flatMap(changedFields));
      edit = { live: true, set, held: set.filter((f) => !changed.has(f) && !replaced.has(f) && !unmet.includes(f)), ...(ident.after?.length ? { after: ident.after } : {}) };
    }
    store.recordAppliedOp({
      opId, deviceId: ident.deviceId ?? 'online', taskId: task.id, editedAt: store.timestamp(),
      firstEventId, lastEventId: store.lastEventId(), result: { ...result, ...edit } as unknown as Record<string, Json>,
    });
    return value;
  });
}
