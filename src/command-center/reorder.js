// The arithmetic behind moving a row to a new place in My tasks, under any sort: among every row
// in the manual sort, and among the rows a sort ranks the same in the others (viewState.js,
// ReorderHandle.jsx, useReorderDrag.js). Nothing here touches the DOM or the API: a plan says
// which tasks get which position, and MyTasksTab sends it through api.moveTask.
//
// A task's position is one number across every project and section (Store.nextPosition). A
// move sets the dragged task's number to the midpoint of its new neighbours', so one request
// moves it and nothing else changes. The gap halves with every drop into the same slot, so once
// it is used up the group is renumbered whole, in its new order, with a step of one.

export const DRAG_THRESHOLD_PX = 4

/** A number strictly between two neighbours, or past the one that exists. */
export function positionBetween(prev, next) {
  if (prev === undefined && next === undefined) return 0
  if (prev === undefined) return next - 1
  if (next === undefined) return prev + 1
  return (prev + next) / 2
}

// Whether the rows as shown are in the order their positions give. They are not while the Add task
// row holds the tasks just added at the end of a group (heldIds in MyTasksTab.jsx): under a sort
// other than the manual one such a task keeps the store's first position. A midpoint between
// neighbours shown out of order would land the row somewhere else, so the rows are numbered again.
function shownInOrder(tasks) {
  for (let i = 1; i < tasks.length; i += 1) if ((tasks[i - 1].position ?? 0) > (tasks[i].position ?? 0)) return false
  return true
}

/** The slot a row at `index` of `count` moves to for the handle's menu and arrow keys. */
export function stepSlot(index, count, action) {
  if (action === 'up') return Math.max(0, index - 1)
  if (action === 'down') return Math.min(count, index + 2)
  if (action === 'top') return 0
  if (action === 'bottom') return count
  return index
}

/**
 * The run of rows around `index` in `tasks` (in the order shown) that `tie(a, b)` ranks the same
 * as it: `{ start, end }`, end exclusive. A row can only be moved inside its run, since the sort
 * puts it back anywhere else. A null `tie` (the manual sort) makes the whole list one run. null
 * for an index out of range.
 */
export function tieRun(tasks, index, tie) {
  if (index < 0 || index >= tasks.length) return null
  if (!tie) return { start: 0, end: tasks.length }
  let start = index
  while (start > 0 && tie(tasks[start - 1], tasks[index])) start -= 1
  let end = index + 1
  while (end < tasks.length && tie(tasks[end], tasks[index])) end += 1
  return { start, end }
}

/**
 * What to send so `taskId` lands in slot `toSlot` of `tasks` (the group's rows in the order
 * shown). null when it is already there. Otherwise `updates`, each a task id and its new
 * position: one entry for the dragged task, or every row of the group when a midpoint can no
 * longer be told apart from its neighbours. `order` is the ids in their new order, for the
 * announcement and the tests.
 */
export function planReorder(tasks, taskId, toSlot) {
  const from = tasks.findIndex((t) => t.id === taskId)
  if (from === -1) return null
  const slot = Math.max(0, Math.min(tasks.length, toSlot))
  if (slot === from || slot === from + 1) return null
  const others = tasks.filter((t) => t.id !== taskId)
  const at = slot > from ? slot - 1 : slot
  // A task with no position yet (an older copy in the offline cache) sits at 0, as the sort reads it.
  const prev = others[at - 1] === undefined ? undefined : (others[at - 1].position ?? 0)
  const next = others[at] === undefined ? undefined : (others[at].position ?? 0)
  const position = positionBetween(prev, next)
  const order = [...others.slice(0, at), tasks[from], ...others.slice(at)]
  const fits = (prev === undefined || prev < position) && (next === undefined || position < next) && shownInOrder(tasks)
  if (fits) return { updates: [{ id: taskId, position }], order: order.map((t) => t.id), index: at }
  // The gap is used up, or the rows are shown out of order: number the whole group again, in its
  // new order, from where it starts.
  const start = Math.floor(Math.min(...tasks.map((t) => t.position ?? 0)))
  return { updates: order.map((t, i) => ({ id: t.id, position: start + i })), order: order.map((t) => t.id), index: at }
}

/**
 * Where a held row would land, for a list of groups laid out top to bottom. `groups` is each
 * group's `{ id, header, rows }`, the header (or null) and the rows as `{ top, height }`, the rows
 * with their ids; `held` is the row's `{ groupId, id }`; `top` and `height` are where the held copy
 * of it is now. The result is `{ groupId, slot }`, the slot counted with the held row in its place.
 *
 * A row is passed when the copy's leading edge crosses its middle, so a copy half way over the
 * next row has already taken its place. Going down past a group's header lands at the top of that
 * group, and going up past one lands at the end of the group before. A collapsed or empty group
 * has no rows, so its slot is 0. Passing is measured against where everything stands with the held
 * row at home, never against the rows as they slide, so a still pointer has one answer.
 */
export function dropTargetAt(groups, held, top, height) {
  const g = groups.findIndex((group) => group.id === held.groupId)
  const index = groups[g].rows.findIndex((row) => row.id === held.id)
  const middle = (box) => box.top + box.height / 2
  let target = { groupId: held.groupId, slot: index }
  if (top > groups[g].rows[index].top) {
    const bottom = top + height
    for (let i = g; i < groups.length; i += 1) {
      const { id, header, rows } = groups[i]
      if (i > g) {
        if (header && middle(header) >= bottom) return target
        target = { groupId: id, slot: 0 }
      }
      for (let k = i === g ? index + 1 : 0; k < rows.length; k += 1) {
        if (middle(rows[k]) >= bottom) return target
        target = { groupId: id, slot: k + 1 }
      }
    }
    return target
  }
  for (let i = g; i >= 0; i -= 1) {
    const { id, header, rows } = groups[i]
    if (i < g) target = { groupId: id, slot: rows.length }
    for (let k = (i === g ? index : rows.length) - 1; k >= 0; k -= 1) {
      if (middle(rows[k]) <= top) return target
      target = { groupId: id, slot: k }
    }
    if (!header || middle(header) <= top) return target
  }
  return target
}

/**
 * What to send so `taskId` lands in slot `slot` of another group whose rows are `tasks` (the task
 * is not among them). One position for the task, or every row of the group and the task when the
 * midpoint cannot be told apart from its neighbours, as planReorder does. `index` is the slot.
 */
export function planInsert(tasks, taskId, slot) {
  const at = Math.max(0, Math.min(tasks.length, slot))
  const prev = tasks[at - 1] === undefined ? undefined : (tasks[at - 1].position ?? 0)
  const next = tasks[at] === undefined ? undefined : (tasks[at].position ?? 0)
  const position = positionBetween(prev, next)
  const fits = (prev === undefined || prev < position) && (next === undefined || position < next) && shownInOrder(tasks)
  const order = [...tasks.slice(0, at).map((t) => t.id), taskId, ...tasks.slice(at).map((t) => t.id)]
  if (fits) return { updates: [{ id: taskId, position }], order, index: at }
  const start = Math.floor(Math.min(...tasks.map((t) => t.position ?? 0)))
  return { updates: order.map((id, i) => ({ id, position: start + i })), order, index: at }
}

/**
 * The position that puts a new task last among `peers` (the group it will show in), and still
 * before whatever comes after the last of them in the one order every list shares (`all`). The
 * store puts a new task first everywhere (Store.nextPosition); the dashboard's own add keeps a
 * task where it was typed, at the end of its group, so the list does not jump. Undefined for an
 * empty group, where first and last are the same place and the store's default does.
 */
export function positionAfter(peers, all) {
  const placed = peers.map((t) => t.position).filter((p) => typeof p === 'number')
  if (placed.length === 0) return undefined
  const last = Math.max(...placed)
  const later = all.map((t) => t.position).filter((p) => typeof p === 'number' && p > last)
  return positionBetween(last, later.length > 0 ? Math.min(...later) : undefined)
}
