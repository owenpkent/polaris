import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { DRAG_THRESHOLD_PX, dropTargetAt } from './reorder'

// How near the top or bottom of the window a held row scrolls the page, and how fast at the edge.
const EDGE_PX = 96
const SCROLL_PX_PER_S = 1200
const LAND_MS = 150

// A subtask shown under its parent, and the Add subtask row after the last one: they move with it.
const UNDER_ROW = '[data-subtask-id], .add-subtask-row'

const reducedMotion = () => Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)

// How far down an element is drawn from its place in the layout right now, part way through a
// slide or not.
function shiftNow(el) {
  if (!el.hasAttribute('data-reorder-shift')) return 0
  const parts = getComputedStyle(el).transform?.match(/^matrix(3d)?\((.+)\)$/)
  return parts ? Number(parts[2].split(',')[parts[1] ? 13 : 5]) || 0 : 0
}

// The list as the drag sees it: `leaves`, every header, row, and Add task row top to bottom, which
// is what slides; and `groups`, with the leaves that are headers and rows (a row with the subtasks
// under it is one block). Tops are down the page, so scrolling changes nothing, and are where each
// piece is laid out, whatever slide it is in.
function readLayout(root) {
  const leaves = []
  const groups = []
  const collect = (parent, group) => {
    for (const el of parent.children) {
      const header = el.matches('[data-reorder-header]')
      const row = el.matches('[data-task-id]')
      if (!header && !row && el.querySelector('[data-task-id], [data-reorder-header]')) {
        collect(el, group)
        continue
      }
      const rect = el.getBoundingClientRect()
      const at = leaves.length
      const top = rect.top - shiftNow(el) + window.scrollY
      leaves.push({ el, top, bottom: top + rect.height })
      if (header) group.header = { at, top, height: rect.height }
      else if (row) group.rows.push({ id: el.getAttribute('data-task-id'), start: at, end: at + 1, top, height: rect.height })
      else if (el.matches(UNDER_ROW) && group.rows.length > 0) {
        const last = group.rows[group.rows.length - 1]
        last.end = at + 1
        last.height = top + rect.height - last.top
      }
    }
  }
  for (const el of root.querySelectorAll('[data-reorder-group]')) {
    const group = { id: el.getAttribute('data-reorder-group'), bottom: el.getBoundingClientRect().bottom + window.scrollY, header: null, rows: [] }
    groups.push(group)
    collect(el, group)
  }
  return { leaves, groups }
}

// The pointer side of dragging a row (reorder.js has the arithmetic, ReorderHandle.jsx the
// button). The handle calls `startDrag` on pointerdown and the hook follows the pointer from there
// with pointer capture, so the drag survives leaving the row, the list, or the window. The
// container holds every group of the list, each marked data-reorder-group with a
// data-reorder-header and its rows, marked data-task-id.
//
// The held row lifts out as a copy that follows the pointer. The row itself stays in the list as
// the empty place it would land in, and the rows it passes slide past it, as if it were being
// pushed through them: nothing is added to the list, so it never grows or jumps. All of that is
// transforms set here, straight on the elements, so a move draws without React or a new layout.
// `drag` is the part React draws: null at rest and { id, group, target, whole } while a row is
// held, where it came from and the group it is over. On release the copy glides into place.
//
// With `crossGroup` off the target stays in the row's own group, and with it on a group
// `isClosed(id)` names is passed over unless the row came from it. Esc drops the row where it was.
// A press that never moves past the threshold is a click, which the handle turns into its menu;
// `wasDrag()` tells it which one just ended.
//
// `runOf(groupId, taskId)` is the row's run (`{ start, end }`, reorder.tieRun): inside its own group
// the slot stays within it, since a sort other than the manual one puts the row back anywhere else.
// It is asked each time, since a refresh can change the rows around a held one.
// With `whole` (such a sort), a row over another group drops on the group as a whole: `drag.whole`
// is set, the slot is 0, and the group's header shows the drop instead of a place between rows. Its
// headers stay where they are, so the group is the one under the pointer, not the copy's edge.
export function useReorderDrag({ enabled, crossGroup = false, whole = false, isClosed = null, runOf = null, onRelease }) {
  const containerRef = useRef(null)
  const [drag, setDrag] = useState(null)
  const lastWasDrag = useRef(false)
  const session = useRef(null) // { sync, abort } while a row is pressed or held
  const landing = useRef(null) // ends the glide of the last row released
  const runOfRef = useRef(runOf)
  runOfRef.current = runOf

  // What is drawn under a held row can change: the empty groups show as drop targets, a refresh
  // adds a task. The drag reads the list again before it is painted.
  useLayoutEffect(() => { session.current?.sync() })

  // Leaving the view mid-drag ends the drag, so the held row's copy does not stay on the page.
  useEffect(() => () => {
    session.current?.abort()
    landing.current?.()
  }, [])

  const startDrag = useCallback((e, task, group) => {
    if (!enabled || !e.isPrimary || (e.pointerType === 'mouse' && e.button !== 0)) return
    const handle = e.currentTarget
    const pointerId = e.pointerId
    const startY = e.clientY
    const row = handle.closest?.('[data-task-id]')
    let active = false
    let y = startY
    let layout = null
    let held = null // the held row's block in `layout`
    let target = null // { groupId, slot, whole }
    let shifts = new Map() // how far each leaf is moved, by element
    let ghost = null
    let origin = null // the row's rectangle when it was lifted
    let frame = 0
    lastWasDrag.current = false

    const read = () => {
      const next = readLayout(containerRef.current)
      const row = next.groups.find((g) => g.id === group)?.rows.find((r) => r.id === String(task.id))
      if (!row) return false
      layout = next
      held = row
      return true
    }

    // The copy is only a picture (aria-hidden, inert, no ids), so nothing in it can be focused or
    // read twice. It takes the subtasks shown under the row along.
    const lift = () => {
      landing.current?.()
      origin = row.getBoundingClientRect()
      ghost = document.createElement('div')
      ghost.className = 'reorder-ghost mytasks-reorderable'
      for (const { el } of layout.leaves.slice(held.start, held.end)) ghost.appendChild(el.cloneNode(true))
      for (const el of ghost.querySelectorAll('*')) {
        for (const name of ['id', 'data-task-id', 'data-subtask-id', 'data-testid']) el.removeAttribute(name)
      }
      ghost.setAttribute('aria-hidden', 'true')
      ghost.inert = true
      Object.assign(ghost.style, { left: `${origin.left}px`, top: `${origin.top}px`, width: `${origin.width}px` })
      document.body.appendChild(ghost)
      document.body.classList.add('is-reordering')
      document.body.style.setProperty('--drag-gap', `${held.height}px`)
    }

    // Slides the rows between where the held row came from and where it would land out of its way,
    // and the empty place to where it would land.
    const place = () => {
      const { leaves, groups } = layout
      const next = new Map()
      const to = groups.find((g) => g.id === target.groupId)
      if (to && !target.whole) {
        const at = target.slot > 0 ? to.rows[target.slot - 1].end : to.header ? to.header.at + 1 : to.rows[0].start
        const down = at > held.end
        const passed = down ? leaves.slice(held.end, at) : leaves.slice(at, held.start)
        if (passed.length > 0) {
          for (const { el } of passed) next.set(el, down ? -held.height : held.height)
          const move = down ? leaves[at - 1].bottom - (held.top + held.height) : passed[0].top - held.top
          for (const { el } of leaves.slice(held.start, held.end)) next.set(el, move)
        }
      }
      for (const el of new Set([...shifts.keys(), ...next.keys()])) {
        el.setAttribute('data-reorder-shift', '')
        el.style.transform = next.has(el) ? `translate3d(0, ${next.get(el)}px, 0)` : ''
      }
      // One that slid and came back keeps its entry, so it is cleaned up with the rest.
      for (const el of shifts.keys()) if (!next.has(el)) next.set(el, 0)
      shifts = next
      for (const { el } of leaves.slice(held.start, held.end)) el.setAttribute('data-reorder-held', '')
    }

    const update = (moved = false) => {
      if (!active) return
      const top = origin.top + y - startY
      ghost.style.transform = `translate3d(0, ${y - startY}px, 0)`
      const open = layout.groups.filter((g) => g.id === group || (crossGroup && !isClosed?.(g.id)))
      const over = whole ? (open.find((g) => y + window.scrollY < g.bottom) ?? open[open.length - 1]).id : null
      const last = target
      if (over !== null && over !== group) target = { groupId: over, slot: 0, whole: true }
      else {
        const within = whole ? open.filter((g) => g.id === group) : open
        const hit = dropTargetAt(within, { groupId: group, id: held.id }, top + window.scrollY, held.height)
        const run = hit.groupId === group ? runOfRef.current?.(group, task.id) : null
        // Never past the rows there are, whatever the run says.
        const count = layout.groups.find((g) => g.id === hit.groupId).rows.length
        const slot = run ? Math.min(count, Math.max(run.start, Math.min(run.end, hit.slot))) : hit.slot
        target = { groupId: hit.groupId, slot, whole: false }
      }
      if (moved || last?.groupId !== target.groupId || last?.slot !== target.slot) place()
      if (last?.groupId !== target.groupId || last?.whole !== target.whole) {
        setDrag({ id: task.id, group, target: target.groupId, whole: target.whole })
      }
    }

    // The list was drawn again. What the pointer holds stays where it is on the screen: the page
    // scrolls by whatever came or went above it.
    const sync = () => {
      if (!active) return
      const before = held.top
      // The held task has gone, or is in another group now: there is nothing left to move. Not from
      // here, part way through drawing the list.
      if (!read()) {
        queueMicrotask(() => { if (active) stop() })
        return
      }
      const moved = held.top - before
      if (Math.abs(moved) >= 1) window.scrollBy(0, moved)
      update(true)
    }

    // Near the top or bottom of the window the page scrolls, faster the nearer, for as long as the
    // row is held there, so a long list can be crossed. Only once it has been moved that way: a row
    // picked up at the edge does not set off on its own.
    const autoScroll = () => {
      let last = performance.now()
      let carry = 0
      const tick = (now) => {
        const ms = Math.min(50, Math.max(0, now - last))
        last = now
        const up = y < startY ? EDGE_PX - y : 0
        const down = y > startY ? y - (window.innerHeight - EDGE_PX) : 0
        const near = Math.min(1, Math.max(up, down, 0) / EDGE_PX)
        carry = near > 0 ? carry + (up > down ? -1 : 1) * near * near * SCROLL_PX_PER_S * (ms / 1000) : 0
        const px = Math.trunc(carry)
        if (px !== 0) {
          carry -= px
          window.scrollBy(0, px)
        }
        frame = requestAnimationFrame(tick)
      }
      frame = requestAnimationFrame(tick)
    }

    const onMove = (ev) => {
      // A mouse goes on moving past the window's edge. The row stops at the edge, so it lands where
      // it can be seen, and so does the date picker a drop can open on it.
      y = Math.max(0, Math.min(window.innerHeight, ev.clientY))
      if (!active) {
        if (Math.abs(y - startY) < DRAG_THRESHOLD_PX) return
        if (!row || !read()) return
        active = true
        lastWasDrag.current = true
        lift()
        autoScroll()
      }
      ev.preventDefault()
      update()
    }
    const onScroll = () => update()

    const detach = () => {
      cancelAnimationFrame(frame)
      handle.removeEventListener('pointermove', onMove)
      handle.removeEventListener('pointerup', onUp)
      handle.removeEventListener('pointercancel', onCancel)
      document.removeEventListener('lostpointercapture', onLost)
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('scroll', onScroll)
      if (handle.hasPointerCapture?.(pointerId)) handle.releasePointerCapture(pointerId)
      session.current = null
    }
    const clean = () => {
      for (const el of shifts.keys()) {
        el.removeAttribute('data-reorder-shift')
        el.style.transform = ''
      }
      for (const { el } of layout?.leaves ?? []) el.removeAttribute('data-reorder-held')
      document.body.style.removeProperty('--drag-gap')
    }
    const abort = () => {
      detach()
      clean()
      ghost?.remove()
      document.body.classList.remove('is-reordering')
      setDrag(null)
    }

    // The copy glides from where it was let go to the row, which shows when it arrives.
    const land = (picture) => {
      const el = containerRef.current?.querySelector(`[data-task-id="${task.id}"]`)
      const to = el?.getBoundingClientRect()
      const far = !to || to.bottom < 0 || to.top > window.innerHeight
      if (far || !picture.animate || reducedMotion()) {
        picture.remove()
        return
      }
      const pieces = [el]
      while (pieces[pieces.length - 1].nextElementSibling?.matches(UNDER_ROW)) pieces.push(pieces[pieces.length - 1].nextElementSibling)
      // A row that changed group comes back with its subtasks folded away.
      while (picture.children.length > pieces.length) picture.lastElementChild.remove()
      for (const piece of pieces) piece.setAttribute('data-reorder-held', '')
      const glide = picture.animate(
        [{ transform: picture.style.transform }, { transform: `translate3d(${to.left - origin.left}px, ${to.top - origin.top}px, 0)` }],
        { duration: LAND_MS, easing: 'cubic-bezier(0.2, 0, 0, 1)', fill: 'forwards' },
      )
      const done = () => {
        if (landing.current !== done) return
        landing.current = null
        for (const piece of pieces) piece.removeAttribute('data-reorder-held')
        picture.remove()
      }
      landing.current = done
      glide.onfinish = done
      glide.oncancel = done
    }

    // Ends the drag: `release` puts the row in its new place. The list is drawn in its new order
    // before anything is painted, so the rows stand where they had slid to. The empty groups that
    // showed as drop targets go, so the page scrolls by what they took, measured on the header of
    // the group the row went to.
    const stop = (release) => {
      detach()
      if (!active) return
      active = false
      const anchorId = release ? target.groupId : group
      const groupHeader = layout.groups.find((g) => g.id === anchorId)?.header
      const header = groupHeader && layout.leaves[groupHeader.at]
      const was = header && header.top + (release ? shifts.get(header.el) ?? 0 : 0) - window.scrollY
      flushSync(() => {
        clean()
        setDrag(null)
        release?.()
      })
      if (header?.el.isConnected) {
        const moved = header.el.getBoundingClientRect().top - was
        if (Math.abs(moved) >= 1) window.scrollBy(0, moved)
      }
      document.body.classList.remove('is-reordering')
      land(ghost)
    }
    const onUp = () => {
      const { groupId, slot } = target ?? {}
      stop(target ? () => onRelease(task, group, groupId, slot) : null)
    }
    const onCancel = () => stop()
    // On the document, because a handle taken out of the page (a refresh dropped the task) loses its
    // capture there, and no other pointer event would ever reach it to end the drag.
    const onLost = (ev) => { if (ev.pointerId === pointerId) stop() }
    // Esc drops the row where it was (listed in the keyboard legend as closing what is open).
    function onKey(ev) {
      if (ev.key !== 'Escape') return
      ev.preventDefault()
      ev.stopPropagation()
      stop()
    }

    handle.setPointerCapture?.(pointerId)
    handle.addEventListener('pointermove', onMove)
    handle.addEventListener('pointerup', onUp)
    handle.addEventListener('pointercancel', onCancel)
    document.addEventListener('lostpointercapture', onLost)
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('scroll', onScroll, { passive: true })
    session.current = { sync, abort }
  }, [enabled, crossGroup, whole, isClosed, onRelease])

  const wasDrag = useCallback(() => {
    const was = lastWasDrag.current
    lastWasDrag.current = false
    return was
  }, [])

  return { containerRef, drag, startDrag, wasDrag }
}

/** The class the row of task `id` in group `groupId` wears while `drag` is on: held, or nothing. */
export function heldClass(drag, groupId, id) {
  return drag && drag.group === groupId && drag.id === id ? ' is-dragging' : ''
}
