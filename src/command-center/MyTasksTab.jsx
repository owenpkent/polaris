import { useState, useEffect, useLayoutEffect, useCallback, useMemo, useRef } from 'react'
import { Plus } from 'lucide-react'
import { useConnection } from './ConnectionContext'
import { useEventRefresh } from './useEvents'
import { MY_TASKS_QUERY } from './api'
import { shareToTaskFields } from './shareIntake'
import NotConnected from './NotConnected'
import TaskDetailPanel from './TaskDetailPanel'
import TaskGroupSection from './TaskGroupSection'
import { TaskTree, indexSubtasks } from './TaskRow'
import { completeExitDelay } from './CompleteBurst'
import { showCompleted, showMoved, dismissMoved } from './undoToast'
import { dropUntouchedNext } from './repeatUndo'
import TaskListToolbar from './TaskListToolbar'
import ColumnHeader from './ColumnHeader'
import InlineTaskInput from './InlineTaskInput'
import NewTaskSheet from './NewTaskSheet'
import KeyboardLegendDialog from './KeyboardLegendDialog'
import { Loading, ErrorBanner } from './shared'
import { getDueBounds, groupTasks, bucketForTask, dueForDrop, dropStartDay, withDueDate } from './dueDates'
import DueDateMenu from './DueDateMenu'
import { useColumnsState, useNarrowBreakpoints, getVisibleColumns, buildGridTemplate, columnMenuItems } from './columnsState'
import { useTaskContextMenu } from './TaskContextMenu'
import { useViewState, applyFilters, goalWorkIndex, stateIndex, sortTasks, sortTie, groupByProject, groupByPriority, projectGroupId, priorityGroupId, projectGroupLabel, priorityGroupLabel, isManualSort, STATE_FILTER_OPTIONS } from './viewState'
import ReorderableRows, { ReorderScope } from './ReorderableRows'
import { planInsert, positionAfter } from './reorder'
import { useRequestGuard } from './useRequestGuard'
import { markChanged } from './useJustChanged'

const GROUPS_STORAGE_KEY = 'cc-mytasks-groups-v1'

// Overdue/Today/Tomorrow/Next7 start expanded; Later/No-due-date start
// collapsed. Used only when no stored preference exists yet for a group,
// and only for the (default) due-date grouping -- Project/Priority groups
// always start expanded.
const DEFAULT_COLLAPSED = { overdue: false, today: false, tomorrow: false, next7: false, later: true, noDue: true }

function loadCollapsed() {
  try {
    const raw = localStorage.getItem(GROUPS_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function saveCollapsed(state) {
  try {
    localStorage.setItem(GROUPS_STORAGE_KEY, JSON.stringify(state))
  } catch {
    // Ignore storage errors (private browsing, quota, disabled storage, etc).
  }
}

// `closed`: a row can be reordered inside the group and moved out of it, never moved into it.
// Overdue is where a date lands by passing, not somewhere to put a task.
const GROUP_ORDER = [
  { id: 'overdue', label: 'Overdue', closed: true, addRow: null },
  { id: 'today', label: 'Today', addRow: (bounds) => ({ dueAt: bounds.today }) },
  { id: 'tomorrow', label: 'Tomorrow', addRow: (bounds) => ({ dueAt: bounds.tomorrow }) },
  { id: 'next7', label: 'Next 7 days', addRow: null },
  { id: 'later', label: 'Later', addRow: null },
  { id: 'noDue', label: 'No due date', addRow: () => ({ dueAt: null }) },
]

// The group id a task is rendered under in each grouping mode, or null for the flat list.
function groupIdFor(task, mode, dueBounds) {
  if (mode === 'due') return bucketForTask(task, dueBounds)
  if (mode === 'project') return projectGroupId(task)
  if (mode === 'priority') return priorityGroupId(task)
  return null
}

// What the group a task is in is called, for the toast that says where a moved task went.
function groupLabelFor(groupId, mode, projectNameById) {
  if (mode === 'due') return GROUP_ORDER.find((g) => g.id === groupId)?.label ?? null
  if (mode === 'project') return projectGroupLabel(groupId, projectNameById)
  if (mode === 'priority') return priorityGroupLabel(groupId)
  return null
}

function reducedMotion() {
  return typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
}

// `share` ({ title, text, url } or null) is a share handed in by App (shareIntake.js): it opens the
// new-task sheet prefilled, and `onShareConsumed(share)` tells App to drop that share once the
// sheet is done. A share that arrives while the sheet is open starts the draft again from it, and
// closing consumes only the share the draft was made from, so a newer one is never dropped unseen.
// `focusTaskId` is a task id handed in by App (a reminder tap, or ?task=): it opens that task's
// panel, and `onFocusTaskConsumed` tells App to drop it.
export default function MyTasksTab({ share = null, onShareConsumed, focusTaskId = null, onFocusTaskConsumed }) {
  const { connected, local, api } = useConnection()
  // Local mode (no connection yet) works from this device's copy, like offline.
  const usable = connected || local
  const [tasks, setTasks] = useState([])
  const [projects, setProjects] = useState([])
  const [goals, setGoals] = useState([])
  const [goalsLoaded, setGoalsLoaded] = useState(false)
  const [goalsError, setGoalsError] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [actionError, setActionError] = useState(null)
  const [detailTaskId, setDetailTaskId] = useState(null)
  const [pendingIds, setPendingIds] = useState(() => new Set())
  const [collapsedOverrides, setCollapsedOverrides] = useState(() => loadCollapsed())
  const [inlineAdd, setInlineAdd] = useState(null) // { groupId, dueAt, seq, heldIds } | null; groupId null == the row under the whole list
  // Each opening of the inline row is a new row (its key), so a row left empty that closes after
  // the click that opened another one can only close itself.
  // `heldIds` are the tasks added from this opening, in the order they were typed. They stay just
  // above the row while it is open, so nothing jumps as they are added; closing it drops the list
  // with the rest of the state, and they take their places in the sort.
  const inlineSeq = useRef(0)
  const [legendOpen, setLegendOpen] = useState(false)
  // The phone tier creates tasks through a sheet opened by the floating Add task button; the
  // toolbar's inline row is desktop only (index.css hides it under 640px).
  const [sheetOpen, setSheetOpen] = useState(false)
  // `seq` numbers each share the sheet is seeded from, so a second share while it is open reseeds
  // the draft; `share` is the one the draft belongs to, and the only one closing consumes.
  const [sheetSeed, setSheetSeed] = useState({ seq: 0, initial: null, share: null })
  const fabRef = useRef(null)

  useEffect(() => {
    if (!share) return
    setSheetSeed((prev) => ({ seq: prev.seq + 1, initial: shareToTaskFields(share), share }))
    setSheetOpen(true)
  }, [share])

  useEffect(() => {
    if (!focusTaskId) return
    setDetailTaskId(focusTaskId)
    onFocusTaskConsumed?.()
  }, [focusTaskId, onFocusTaskConsumed])

  const closeSheet = useCallback(() => {
    const consumed = sheetSeed.share
    setSheetOpen(false)
    setSheetSeed((prev) => ({ seq: prev.seq, initial: null, share: null }))
    if (consumed) onShareConsumed?.(consumed)
  }, [onShareConsumed, sheetSeed.share])

  const columns = useColumnsState()
  // A right-click on the column header (or Shift+F10 or the ContextMenu key from a control in it)
  // opens the same Show or hide columns list as the toolbar's Columns button, at the pointer.
  const { handlers: colheadMenuHandlers, menu: colheadMenu } = useTaskContextMenu({
    getItems: () => columnMenuItems(columns.hidden, columns.setHidden),
    label: 'Show or hide columns',
  })
  const { narrow900, narrow600, phone } = useNarrowBreakpoints()
  const { view, setSort, setGroup, toggleFilter, clearFilters, resetSort } = useViewState()

  const projectNameById = useMemo(() => {
    const map = new Map()
    projects.forEach((p) => map.set(p.id, p.name))
    return map
  }, [projects])

  const projectOptions = useMemo(
    () => [...projects].sort((a, b) => a.name.localeCompare(b.name)),
    [projects]
  )

  const visibleColumns = useMemo(
    () => getVisibleColumns(columns.hidden, { narrow900, narrow600, phone }),
    [columns.hidden, narrow900, narrow600, phone]
  )
  // Every row leads with its reorder handle (ReorderHandle.jsx), so the grid, the column header,
  // and the inline add row all take the extra 44px column. Under the manual sort a row can go
  // anywhere in its group; under another it moves among the rows the sort ranks the same (one due
  // date, one priority, one project: viewState.sortTie), and under the due-date grouping into
  // another day's group, which sets its date. Sorted by name, with no other grouping, rows almost
  // never tie and have nowhere to go, so there are no handles.
  const manualSort = isManualSort(view.sort)
  const reorderable = manualSort || view.sort.field !== 'name' || view.group === 'due'
  const tie = useMemo(() => (manualSort ? null : sortTie(view.sort, projectNameById)), [manualSort, view.sort, projectNameById])
  const gridTemplateColumns = useMemo(
    () => buildGridTemplate(visibleColumns, columns.widths, { phone, handle: reorderable }),
    [visibleColumns, columns.widths, phone, reorderable]
  )
  // The Add task row keeps its date button in a column of its own on a phone, which the task
  // rows no longer have.
  const inlineGridTemplate = useMemo(
    () => buildGridTemplate(visibleColumns, columns.widths, { phone, handle: reorderable, inline: true }),
    [visibleColumns, columns.widths, phone, reorderable]
  )

  const beginRequest = useRequestGuard()
  // The positions of moves whose writes are still on their way (handleReorder), laid over every
  // list the server answers until the queue is empty. A poll (useEventRefresh) set off by the
  // first move's event, or a load that was already in flight, would otherwise put the server's
  // in-between order back over a later move, and the next move would start from the wrong place.
  const pendingPositions = useRef(new Map())
  // The same for a due date moved with a row (moveAcross): task id -> the fields it was given.
  const pendingPatches = useRef(new Map())
  const withPendingPositions = useCallback((list) => {
    const pending = pendingPositions.current
    const patches = pendingPatches.current
    if (!pending.size && !patches.size) return list
    return list.map((t) => {
      let next = t
      if (pending.has(t.id)) next = { ...next, position: pending.get(t.id) }
      if (patches.has(t.id)) next = { ...next, ...patches.get(t.id) }
      return next
    })
  }, [])
  const fetchTasks = useCallback(async () => {
    const isCurrent = beginRequest()
    setError(null)
    try {
      const res = await api.listTasks(MY_TASKS_QUERY)
      if (isCurrent()) setTasks(withPendingPositions(res.tasks || []))
    } catch (err) {
      if (isCurrent()) setError(err.message || 'Could not load tasks.')
    } finally {
      if (isCurrent()) setLoading(false)
    }
  }, [api, beginRequest, withPendingPositions])

  useEffect(() => {
    if (!usable) return
    setLoading(true)
    fetchTasks()
  }, [usable, fetchTasks])

  useEffect(() => {
    if (!usable) return
    api.listProjects().then((res) => setProjects(res.projects || [])).catch(() => {})
  }, [usable, api])

  // Open goals for the Goal filter. Each carries the tasks and projects linked to it. A failed
  // request only matters while a goal is chosen: then the list cannot be filtered, and the
  // banner says so rather than showing an empty list. Without a chosen goal there is simply no
  // Goal group to offer, as in local mode, and the rest of the list works.
  const beginGoalsRequest = useRequestGuard()
  const fetchGoals = useCallback(async () => {
    const isCurrent = beginGoalsRequest()
    try {
      const res = await api.listGoals()
      if (!isCurrent()) return
      setGoals(res.goals || [])
      setGoalsLoaded(true)
      setGoalsError(null)
    } catch (err) {
      if (isCurrent()) setGoalsError(err.message || 'Could not load goals.')
    }
  }, [api, beginGoalsRequest])

  useEffect(() => {
    if (usable) fetchGoals()
  }, [usable, fetchGoals])

  // The Readiness filter's views, fetched only while a state is chosen: which tasks are ready or
  // blocked is the server's call (automation/views.ts), since it depends on other tasks. The
  // chosen names are joined into one string so the effect below reruns only when the choice
  // changes, not on every render that makes a new array.
  const chosenStates = view.filters.states || []
  const stateKey = chosenStates.join(',')
  const [stateViews, setStateViews] = useState({}) // view name -> { view, tasks, blockers? }
  const [statesLoadedFor, setStatesLoadedFor] = useState('')
  const [statesError, setStatesError] = useState(null)
  const beginStatesRequest = useRequestGuard()
  const fetchStates = useCallback(async () => {
    const names = stateKey ? stateKey.split(',') : []
    const isCurrent = beginStatesRequest()
    if (names.length === 0) {
      setStateViews({})
      setStatesLoadedFor('')
      setStatesError(null)
      return
    }
    try {
      const answers = await Promise.all(names.map((name) => api.getView(name)))
      if (!isCurrent()) return
      setStateViews(Object.fromEntries(names.map((name, i) => [name, answers[i]])))
      setStatesLoadedFor(stateKey)
      setStatesError(null)
    } catch (err) {
      if (isCurrent()) setStatesError(err.message || 'Could not load the view.')
    }
  }, [api, beginStatesRequest, stateKey])

  useEffect(() => {
    if (usable) fetchStates()
  }, [usable, fetchStates])

  // One poll refreshes all three: linking a task to a goal changes what the Goal filter shows, and
  // completing a blocker changes what Ready and Blocked show.
  const refresh = useCallback(() => {
    fetchTasks()
    fetchGoals()
    fetchStates()
  }, [fetchTasks, fetchGoals, fetchStates])
  useEventRefresh(refresh, { enabled: connected })

  const goalWork = useMemo(() => goalWorkIndex(goals), [goals])
  // Each task's open subtasks, from the whole list rather than the filtered one, for the count
  // after a row's name and the rows it shows under it (TaskTree in TaskRow.jsx).
  const subtasksByParent = useMemo(() => indexSubtasks(tasks), [tasks])
  const states = useMemo(() => stateIndex(stateViews), [stateViews])

  // Global "?" toggles the shortcuts dialog, unless the user is typing.
  useEffect(() => {
    function onKeyDown(e) {
      if (e.key !== '?') return
      const tag = (e.target?.tagName || '').toLowerCase()
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.target?.isContentEditable) return
      e.preventDefault()
      setLegendOpen((v) => !v)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  // Collapse state is namespaced by group mode ("due:today", "project:<id>",
  // ...) so a project or priority value can never collide with one of the
  // fixed due-date group ids. Due-date groups fall back to a flat legacy key
  // (just the group id) so preferences saved before grouping modes existed
  // still apply.
  const isCollapsed = useCallback((mode, groupId) => {
    const key = `${mode}:${groupId}`
    if (key in collapsedOverrides) return collapsedOverrides[key]
    if (mode === 'due' && groupId in collapsedOverrides) return collapsedOverrides[groupId]
    return mode === 'due' ? DEFAULT_COLLAPSED[groupId] : false
  }, [collapsedOverrides])

  const toggleGroup = useCallback((mode, groupId) => {
    setCollapsedOverrides((prev) => {
      const current = isCollapsed(mode, groupId)
      const next = { ...prev, [`${mode}:${groupId}`]: !current }
      saveCollapsed(next)
      return next
    })
  }, [isCollapsed])

  const ensureExpanded = useCallback((mode, groupId) => {
    setCollapsedOverrides((prev) => {
      if (!isCollapsed(mode, groupId)) return prev
      const next = { ...prev, [`${mode}:${groupId}`]: false }
      saveCollapsed(next)
      return next
    })
  }, [isCollapsed])

  const openInlineAdd = useCallback((groupId, dueAt) => {
    ensureExpanded('due', groupId)
    setInlineAdd({ groupId, dueAt, seq: ++inlineSeq.current, heldIds: [] })
  }, [ensureExpanded])

  const closeInlineAdd = useCallback(() => setInlineAdd(null), [])

  const handleAddTaskClick = useCallback(() => {
    const dueBounds = getDueBounds()
    if (view.group === 'due') {
      openInlineAdd('today', dueBounds.today)
    } else {
      setInlineAdd({ groupId: null, dueAt: dueBounds.today, seq: ++inlineSeq.current, heldIds: [] })
    }
  }, [view.group, openInlineAdd])

  // The inline row (InlineTaskInput.jsx) hands over the group's date, or the date and repeat
  // picked in its "When is it due?" step. The row stays open for the next task, as Asana's does;
  // Esc or leaving it empty closes it, and a click elsewhere adds what was typed and closes it.
  // Under the manual sort a task added here goes last in the group it will show in, where it was
  // typed, rather than first, where the store puts a new task: closing the row, or the list
  // reloading, then leaves it where it was (reorder.js, positionAfter). Other sorts place it.
  const endPositionFor = useCallback((fields) => {
    if (!manualSort) return undefined
    // Every task the list groups counts, subtasks included: a subtask is also a row of its own in
    // its group, so a new task placed before one would move above it once the row closes.
    const bounds = getDueBounds()
    const group = groupIdFor(fields, view.group, bounds)
    return positionAfter(tasks.filter((t) => groupIdFor(t, view.group, bounds) === group), tasks)
  }, [manualSort, tasks, view.group])

  // The new task is held above the row (heldIds) only if this opening of the row is still the one.
  const submitInlineAdd = useCallback(async (title, { dueAt = inlineAdd?.dueAt ?? null, recurrence = null } = {}) => {
    const payload = { title }
    if (dueAt) payload.dueAt = dueAt
    if (recurrence) payload.recurrence = recurrence
    const position = endPositionFor({ dueAt, projectId: null, priority: 'none' })
    if (position !== undefined) payload.position = position
    const created = await api.createTask(payload)
    const id = created?.task?.id
    markChanged(id)
    const seq = inlineAdd?.seq
    if (id) setInlineAdd((cur) => (cur && cur.seq === seq ? { ...cur, heldIds: [...cur.heldIds, id] } : cur))
    await fetchTasks()
  }, [api, fetchTasks, inlineAdd, endPositionFor])

  // The Add subtask row under a task's shown subtasks (AddSubtaskRow.jsx). It throws when the
  // create fails, so the row can show why and keep the typed title; the list reloads after.
  const addSubtask = useCallback(async (parent, title) => {
    await api.createTask({ title, parentId: parent.id })
    await fetchTasks()
  }, [api, fetchTasks])

  // The sheet closes itself once this resolves, and only if it is still the opening that sent
  // the request (NewTaskSheet.jsx), so a slow create never closes a newer draft.
  // The sheet starts on today, but the owner can pick No date or a later one, and those groups
  // start collapsed, so the new task's group is expanded before the list reloads, and the row is
  // scrolled to once it is there: a task saved out of sight looks like a task not saved.
  const [revealTaskId, setRevealTaskId] = useState(null)
  const submitSheet = useCallback(async (fields) => {
    const position = endPositionFor({ dueAt: null, projectId: null, priority: 'none', ...fields })
    const payload = position === undefined ? fields : { ...fields, position }
    const { task } = await api.createTask(payload)
    if (task) {
      const groupId = groupIdFor(task, view.group, getDueBounds())
      if (groupId !== null) ensureExpanded(view.group, groupId)
    }
    markChanged(task?.id)
    await fetchTasks()
    if (task) setRevealTaskId(task.id)
  }, [api, fetchTasks, ensureExpanded, view.group, endPositionFor])

  useEffect(() => {
    if (!revealTaskId || loading) return
    const row = document.querySelector(`[data-task-id="${revealTaskId}"]`)
    // jsdom has no scrollIntoView; a row not rendered (filtered out) is left alone.
    row?.scrollIntoView?.({ block: 'nearest' })
    setRevealTaskId(null)
  }, [revealTaskId, loading])

  // The completed toast's Undo reopens through toggleComplete, read at click time. A failure
  // rejects, so the toast can say so: this tab may have gone by then.
  const toggleCompleteRef = useRef(null)
  const toggleComplete = useCallback(async (task, { undoNext = null } = {}) => {
    const wasDone = task.status === 'done'
    let next = null
    setActionError(null)
    setPendingIds((prev) => new Set(prev).add(task.id))
    // Optimistic: flip the visible state immediately.
    setTasks((prev) => prev.map((t) => (t.id === task.id ? { ...t, status: wasDone ? 'open' : 'done' } : t)))
    try {
      if (wasDone) {
        await api.reopenTask(task.id)
        await dropUntouchedNext(api, undoNext)
      } else {
        // The row stays while its check celebrates and it fades (TaskRow, CompleteBurst.jsx).
        const exit = new Promise((resolve) => setTimeout(resolve, completeExitDelay()))
        const res = await api.completeTask(task.id)
        next = res?.next ?? null
        showCompleted(task.title, () => toggleCompleteRef.current({ ...task, status: 'done' }, { undoNext: next }), { nextDue: next?.dueAt ?? null })
        await exit
      }
      await fetchTasks()
      // A repeat's next copy is tinted where it lands, which may be the very place the done one
      // left: without it the row reads as not completed at all.
      if (next) markChanged(next.id)
    } catch (err) {
      // Roll back on failure.
      setTasks((prev) => prev.map((t) => (t.id === task.id ? { ...t, status: task.status } : t)))
      throw err
    } finally {
      setPendingIds((prev) => {
        const next = new Set(prev)
        next.delete(task.id)
        return next
      })
    }
  }, [api, fetchTasks])
  useEffect(() => { toggleCompleteRef.current = toggleComplete }, [toggleComplete])
  const handleToggleComplete = useCallback((task) => toggleComplete(task).catch((err) => {
    setActionError(err.message || 'Could not update that task.')
  }), [toggleComplete])

  // Due date/Project/Priority quick edits from a TaskRow's inline dropdowns:
  // optimistic update, roll back and surface the error banner on failure,
  // then refetch either way (mirrors handleToggleComplete above).
  // An edit that sends a task to another group (a new day, project, or priority, by the grouping
  // shown) says so in the toast, with View and Undo, since nothing scrolls after it: the owner
  // stays where they were working (useJustChanged.js). A subtask stays under its parent, so it
  // never moves group.
  const handleQuickUpdate = useCallback(async (task, patch) => {
    setActionError(null)
    markChanged(task.id)
    const bounds = getDueBounds()
    const moved = { ...task, ...patch }
    const from = task.parentId ? null : groupIdFor(task, view.group, bounds)
    const to = from === null ? null : groupIdFor(moved, view.group, bounds)
    setTasks((prev) => prev.map((t) => (t.id === task.id ? { ...t, ...patch } : t)))
    try {
      await api.updateTask(task.id, patch)
      await fetchTasks()
    } catch (err) {
      setTasks((prev) => prev.map((t) => (t.id === task.id ? task : t)))
      setActionError(err.message || 'Could not update that task.')
      return
    }
    const where = from !== null && from !== to ? groupLabelFor(to, view.group, projectNameById) : null
    // A list left while the write was on its way publishes nothing: its View would act on a list
    // that is gone.
    if (!where || !liveRef.current) return
    // Undo writes back the fields the edit changed, as they were; it rejects on a failure, so the
    // toast can say so and offer Retry.
    const before = Object.fromEntries(Object.keys(patch).map((key) => [key, task[key] ?? null]))
    showMoved({
      title: task.title,
      where,
      view: () => {
        ensureExpanded(view.group, to)
        setViewTaskId(task.id)
      },
      undo: async () => {
        markChanged(task.id)
        setTasks((prev) => prev.map((t) => (t.id === task.id ? { ...t, ...before } : t)))
        try {
          await api.updateTask(task.id, before)
        } finally {
          await fetchTasks().catch(() => {})
        }
      },
    })
  }, [api, fetchTasks, view.group, projectNameById, ensureExpanded])

  // View in the move toast: the task's group opens, the row is scrolled to and tinted, and focus
  // goes to it, since the owner asked to go there. A task the filters now hide opens in the panel.
  const [viewTaskId, setViewTaskId] = useState(null)
  useEffect(() => {
    if (!viewTaskId || loading) return
    const row = document.querySelector(`[data-task-id="${viewTaskId}"]`)
    if (row) {
      // jsdom has no scrollIntoView.
      row.scrollIntoView?.({ block: 'center', behavior: reducedMotion() ? 'auto' : 'smooth' })
      row.querySelector('.mytasks-open')?.focus({ preventScroll: true })
      markChanged(viewTaskId)
    } else {
      setDetailTaskId(viewTaskId)
    }
    setViewTaskId(null)
  }, [viewTaskId, loading])

  // A move toast acts on this list, so it goes with it, and none is published after it has gone.
  const liveRef = useRef(true)
  useEffect(() => {
    liveRef.current = true
    return () => {
      liveRef.current = false
      dismissMoved()
    }
  }, [])

  // A drag or a handle's menu (reorder.js, ReorderableRows.jsx): the plan names each task's new
  // position, shown at once, and its moves are sent one after another. Moves queue behind each
  // other, so two quick arrow presses reach the server in the order they were made and the
  // later one cannot be overwritten by the earlier one's write arriving late. The list reloads
  // once the queue is empty, and until then a list from anywhere else keeps the pending numbers
  // (withPendingPositions), so the order shown never slips back between two moves. Failure puts
  // that plan's old numbers back.
  const reorderQueue = useRef(Promise.resolve())
  const reorderPending = useRef(0)
  // `patch` is a due date (and rule) that moves with the row (moveAcross): it is written first, and
  // a failure puts back the old fields along with the old positions.
  const handleReorder = useCallback((plan, patch = null, task = null) => {
    setActionError(null)
    markChanged(task?.id)
    const next = new Map(plan.updates.map((u) => [u.id, u.position]))
    for (const [id, position] of next) pendingPositions.current.set(id, position)
    // Tasks just added are held above the open Add task row (heldIds), in the order they were
    // typed. Any move ends the hold, whichever row it starts from: a held row would otherwise
    // stay put though a row moved past it, and the next move would plan from that stale order.
    // Every row then shows by its saved position; the held ones were given end positions in the
    // order typed, so the ones not moved stay where they are.
    setInlineAdd((cur) => (cur && cur.heldIds.length > 0 ? { ...cur, heldIds: [] } : cur))
    if (patch) pendingPatches.current.set(task.id, { ...pendingPatches.current.get(task.id), ...patch })
    let before = new Map()
    setTasks((prev) => {
      before = new Map(prev.filter((t) => next.has(t.id) || (patch && t.id === task.id)).map((t) => [t.id, t]))
      return prev.map((t) => {
        let out = t
        if (next.has(t.id)) out = { ...out, position: next.get(t.id) }
        if (patch && t.id === task.id) out = { ...out, ...patch }
        return out
      })
    })
    reorderPending.current += 1
    const run = async () => {
      try {
        if (patch) await api.updateTask(task.id, patch)
        for (const u of plan.updates) await api.moveTask(u.id, { position: u.position })
      } catch (err) {
        for (const [id, position] of next) if (pendingPositions.current.get(id) === position) pendingPositions.current.delete(id)
        if (patch) pendingPatches.current.delete(task.id)
        setTasks((prev) => prev.map((t) => {
          const old = before.get(t.id)
          if (!old) return t
          let out = { ...t, position: old.position }
          if (patch && t.id === task.id) for (const key of Object.keys(patch)) out[key] = old[key]
          return out
        }))
        setActionError(err.message || 'Could not move that task.')
      }
      reorderPending.current -= 1
      if (reorderPending.current === 0) {
        pendingPositions.current.clear()
        pendingPatches.current.clear()
        await fetchTasks()
      }
    }
    reorderQueue.current = reorderQueue.current.then(run)
    return reorderQueue.current
  }, [api, fetchTasks])

  // A row moved into another due-date group, by drag, arrow key, or the handle's menu (the due-date
  // grouping, under any sort; never into Overdue, which is closed). The group sets the date
  // (dueForDrop): Today and Tomorrow set that day, No due date clears it, and a range (Next 7
  // days, Later) opens the due date picker on the row, starting on the day of the row it was dropped next to. Until a day is picked
  // the row shows at the drop with that day; Esc or closing the picker takes the move back whole.
  // Under the manual sort the position is the drop slot's (under another sort the row keeps its
  // position and the sort places it), and both writes go through handleReorder's queue.
  const [pendingMove, setPendingMove] = useState(null) // { task, plan, startDay, dueAt } | null
  const pendingMoveRef = useRef(null)
  const closedMoveRef = useRef(null)
  const [refocusId, setRefocusId] = useState(null)
  const [dragging, setDragging] = useState(false)
  const [moveAnchorEl, setMoveAnchorEl] = useState(null)
  const moveAnchorRef = useMemo(() => ({ current: moveAnchorEl }), [moveAnchorEl])
  const moveId = pendingMove?.task.id ?? null
  useLayoutEffect(() => {
    setMoveAnchorEl(moveId ? document.querySelector(`[data-task-id="${moveId}"] .reorder-handle`) : null)
  }, [moveId])
  const groupRowsRef = useRef({})
  const moveAcross = useCallback(({ task, toId, slot }) => {
    const bounds = getDueBounds()
    const rows = (groupRowsRef.current[toId] || []).filter((t) => t.id !== task.id)
    // Under another sort than the manual one the sort places the row in its new group, so only
    // the date changes and its position stays.
    const plan = manualSort ? planInsert(rows, task.id, slot) : { updates: [], order: [], index: 0 }
    const rule = dueForDrop(toId, task.dueAt, bounds)
    ensureExpanded('due', toId)
    setRefocusId(task.id)
    if (rule.mode === 'set') {
      handleReorder(plan, { dueAt: rule.dueAt }, task)
      return
    }
    const near = manualSort ? rows[plan.index - 1] ?? rows[plan.index] : undefined
    const startDay = dropStartDay(toId, bounds, near?.dueAt)
    const move = { task, plan, startDay, dueAt: withDueDate(task.dueAt, startDay) }
    pendingMoveRef.current = move
    closedMoveRef.current = null
    setPendingMove(move)
  }, [ensureExpanded, handleReorder, manualSort])

  const cancelMove = useCallback(() => {
    closedMoveRef.current = pendingMoveRef.current
    pendingMoveRef.current = null
    setPendingMove(null)
    // The preview's handle goes away with it, so the row's handle takes focus where it returns.
    if (closedMoveRef.current) setRefocusId(closedMoveRef.current.task.id)
  }, [])
  // The picker closes itself before it reports a pick, so the move is read from the one it closed.
  const confirmMove = useCallback((dueAt) => {
    const move = pendingMoveRef.current ?? closedMoveRef.current
    pendingMoveRef.current = null
    closedMoveRef.current = null
    setPendingMove(null)
    if (move) {
      setRefocusId(move.task.id)
      handleReorder(move.plan, { dueAt }, move.task)
    }
  }, [handleReorder])

  // The moved row is a new element in its new group, so its handle takes focus again.
  useEffect(() => {
    if (!refocusId) return
    const handle = document.querySelector(`[data-task-id="${refocusId}"] .reorder-handle`)
    if (handle) {
      handle.focus()
      setRefocusId(null)
    }
  }, [refocusId, tasks, pendingMove])

  if (!usable) return <NotConnected />

  const dueBounds = getDueBounds()
  // A chosen goal needs the goals before the list can be filtered: until they answer the list
  // is still loading, and when they fail the banner below explains the empty list.
  const goalFilterActive = view.filters.goalIds.length > 0
  const goalsPending = goalFilterActive && !goalsLoaded && !goalsError
  const goalFilterError = goalFilterActive && !goalsLoaded && goalsError
    ? `The Goal filter is on, but the goals could not be loaded. ${goalsError}`
    : null
  // The same for Ready and Blocked: their views must answer before the list can be filtered.
  const stateFilterActive = chosenStates.length > 0
  const statesLoaded = statesLoadedFor === stateKey
  const statesPending = stateFilterActive && !statesLoaded && !statesError
  const stateFilterLabel = STATE_FILTER_OPTIONS.filter((o) => chosenStates.includes(o.id)).map((o) => o.label).join(' and ')
  const stateFilterError = stateFilterActive && !statesLoaded && statesError
    ? `The ${stateFilterLabel} filter is on, but its tasks could not be loaded. ${statesError}`
    : null
  const listLoading = loading || goalsPending || statesPending
  // A row waiting on the picker shows at its drop, with the day the picker opens on.
  const shownTasks = pendingMove
    ? tasks.map((t) => (t.id === pendingMove.task.id ? { ...t, dueAt: pendingMove.dueAt, position: pendingMove.plan.updates.find((u) => u.id === t.id)?.position ?? t.position } : t))
    : tasks
  const filteredTasks = applyFilters(shownTasks, view.filters, goalWork, states)
  const allSorted = sortTasks(filteredTasks, view.sort, projectNameById)
  // The tasks added from the open row come out of the sort and go just above it, in the order they
  // were typed, even a task dated for another group. A row hidden by a change of grouping holds nothing.
  const rowShown = inlineAdd && (inlineAdd.groupId === null || view.group === 'due')
  const heldIds = rowShown ? inlineAdd.heldIds : []
  const heldTasks = heldIds.map((id) => allSorted.find((t) => t.id === id)).filter(Boolean)
  const sortedTasks = heldTasks.length > 0 ? allSorted.filter((t) => !heldIds.includes(t.id)) : allSorted

  const commonRowProps = {
    onAddSubtask: addSubtask,
    dueBounds,
    projectNameById,
    subtasksByParent,
    projectOptions,
    visibleColumns,
    gridTemplateColumns,
    phone,
    pendingIds,
    openTaskId: detailTaskId,
    onToggleComplete: handleToggleComplete,
    onOpenTask: setDetailTaskId,
    onQuickUpdate: handleQuickUpdate,
    api,
    handleColumn: reorderable,
    reorderable,
    onReorder: handleReorder,
  }

  let content = null
  let scopeGroups = []
  let crossGroup = false
  if (!listLoading) {
    if (view.group === 'due') {
      const groups = groupTasks(sortedTasks, dueBounds)
      if (rowShown && inlineAdd.groupId !== null) groups[inlineAdd.groupId] = [...groups[inlineAdd.groupId], ...heldTasks]
      // An empty group is hidden, except the one a new task is being typed into: the toolbar's Add
      // task opens the inline row in Today, which owns that row and must be on the page to show it.
      // A row can be dropped into any day group, so the empty ones show
      // while a row is held, as drop targets (not a closed one, which takes no drop).
      crossGroup = reorderable
      const shown = GROUP_ORDER.filter((g) => groups[g.id].length > 0 || inlineAdd?.groupId === g.id || (crossGroup && dragging && !g.closed))
      scopeGroups = GROUP_ORDER.map((g) => ({ id: g.id, label: g.label, tasks: groups[g.id], closed: Boolean(g.closed) }))
      groupRowsRef.current = groups
      content = shown.map((g) => {
        const groupTasksList = groups[g.id]
        const addRow = g.addRow ? g.addRow(dueBounds) : null
        return (
          <TaskGroupSection
            key={g.id}
            groupId={g.id}
            title={g.label}
            tasks={groupTasksList}
            collapsed={isCollapsed('due', g.id)}
            onToggleCollapse={() => toggleGroup('due', g.id)}
            {...commonRowProps}
            inlineGridTemplate={inlineGridTemplate}
            addRow={addRow}
            inlineAdd={inlineAdd?.groupId === g.id ? inlineAdd : null}
            onOpenInlineAdd={() => openInlineAdd(g.id, addRow?.dueAt ?? null)}
            onSubmitInlineAdd={submitInlineAdd}
            onCancelInlineAdd={closeInlineAdd}
          />
        )
      })
    } else if (view.group === 'project') {
      const groups = groupByProject(sortedTasks, projectNameById)
      scopeGroups = groups
      content = groups.map((g) => (
        <TaskGroupSection
          key={g.id}
          groupId={g.id}
          title={g.label}
          tasks={g.tasks}
          collapsed={isCollapsed('project', g.id)}
          onToggleCollapse={() => toggleGroup('project', g.id)}
          {...commonRowProps}
        />
      ))
    } else if (view.group === 'priority') {
      const groups = groupByPriority(sortedTasks)
      scopeGroups = groups
      content = groups.map((g) => (
        <TaskGroupSection
          key={g.id}
          groupId={g.id}
          title={g.label}
          tasks={g.tasks}
          collapsed={isCollapsed('priority', g.id)}
          onToggleCollapse={() => toggleGroup('priority', g.id)}
          {...commonRowProps}
        />
      ))
    } else {
      // 'none': a flat, ungrouped list. The tasks just added from the row under it end the list,
      // just above that row, with their handles like every other row.
      const listTasks = rowShown && inlineAdd.groupId === null ? [...sortedTasks, ...heldTasks] : sortedTasks
      scopeGroups = [{ id: '_all', label: 'the list', tasks: listTasks }]
      content = (
        <div data-reorder-group="_all">
          <ReorderableRows groupId="_all" tasks={listTasks} enabled={reorderable} onReorder={handleReorder}>
            {(task, reorder, rowClass) => (
              <TaskTree key={task.id} task={task} {...commonRowProps} onOpen={setDetailTaskId} reorder={reorder} rowClass={rowClass} />
            )}
          </ReorderableRows>
        </div>
      )
    }
  }

  return (
    <div>
      {/* An open task panel covers the list's right side and never moves or narrows the list. */}
      <div>
        <TaskListToolbar
          onAddTask={handleAddTaskClick}
          projects={projects}
          goals={goals}
          goalsLoaded={goalsLoaded}
          tasks={tasks}
          view={view}
          onSetSort={setSort}
          onResetSort={resetSort}
          onSetGroup={setGroup}
          onToggleFilter={toggleFilter}
          onClearFilters={clearFilters}
          hiddenColumns={columns.hidden}
          onSetColumnHidden={columns.setHidden}
        />

        <ErrorBanner
          message={error || goalFilterError || stateFilterError || actionError}
          onRetry={error ? fetchTasks : goalFilterError ? fetchGoals : stateFilterError ? fetchStates : undefined}
        />

        {/* A flat column header stuck under the top bar, then the list: one panel holding every
            group in turn (TaskGroupSection), or the flat rows when ungrouped. */}
        <div className={reorderable ? 'mytasks-reorderable' : undefined} style={{ display: 'flex', flexDirection: 'column' }}>
          <div className="mytasks-colhead-sticky">
            <div className="mytasks-grid mytasks-colhead" style={{ gridTemplateColumns }} {...colheadMenuHandlers}>
              {reorderable && <div />}
              <div />
              {visibleColumns.map((col) => (
                <ColumnHeader
                  key={col.id}
                  column={col}
                  phone={phone}
                  sort={view.sort}
                  onSetSort={setSort}
                  onSetWidth={columns.setWidth}
                  onResetWidth={columns.resetWidth}
                  onHide={(id) => columns.setHidden(id, true)}
                />
              ))}
            </div>
            {colheadMenu}
          </div>

          {listLoading ? (
            <div style={{ paddingTop: 16 }}>
              <Loading label="Loading tasks…" />
            </div>
          ) : (
            <div className="mytasks-list">
              <ReorderScope enabled={reorderable} crossGroup={crossGroup} tie={tie} groups={scopeGroups} onReorder={handleReorder} onMoveAcross={moveAcross} onDragChange={setDragging} onMoved={markChanged}>
                {content}
              </ReorderScope>
              {inlineAdd?.groupId === null && (
                <>
                  {view.group !== 'none' && heldTasks.map((task) => <TaskTree key={task.id} task={task} {...commonRowProps} onOpen={setDetailTaskId} />)}
                  <InlineTaskInput key={inlineAdd.seq} gridTemplateColumns={inlineGridTemplate} dueColumn={visibleColumns.some((c) => c.id === 'due')} phone={phone} handleColumn={reorderable} onSubmit={submitInlineAdd} onCancel={closeInlineAdd} defaultDueAt={inlineAdd.dueAt ?? null} api={api} />
                </>
              )}
            </div>
          )}
        </div>
      </div>

      {detailTaskId && (
        <TaskDetailPanel
          taskId={detailTaskId}
          onClose={() => setDetailTaskId(null)}
          onChanged={refresh}
          onOpenTask={setDetailTaskId}
        />
      )}

      {pendingMove && moveAnchorEl && (
        <DueDateMenu
          anchorRef={moveAnchorRef}
          open
          onClose={cancelMove}
          value={pendingMove.task.dueAt}
          startDay={pendingMove.startDay}
          dueBounds={dueBounds}
          onChange={confirmMove}
          label={`Due date for ${pendingMove.task.title}`}
          api={api}
        />
      )}

      {legendOpen && <KeyboardLegendDialog onClose={() => setLegendOpen(false)} />}

      {phone && !detailTaskId && (
        <button ref={fabRef} type="button" className="fab" aria-label="New task" onClick={() => setSheetOpen(true)}>
          <Plus size={28} aria-hidden="true" />
        </button>
      )}
      {/* Always mounted: the draft lives inside the sheet, and a phone turned to landscape crosses
          the 640px breakpoint while it is open. index.css centres it like a modal above 640px. */}
      <NewTaskSheet
        open={sheetOpen}
        onClose={closeSheet}
        onCreate={submitSheet}
        initial={sheetSeed.initial}
        seed={sheetSeed.seq}
        projects={projectOptions}
        openButtonRef={fabRef}
        api={api}
      />
    </div>
  )
}
