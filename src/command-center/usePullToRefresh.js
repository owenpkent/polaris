import { useEffect, useRef, useState } from 'react'

// Pull to refresh for the Android app (PullToRefresh.jsx mounts it). The app's WebView has no pull
// to refresh of its own, and a phone browser or an installed web app already has the browser's, so
// the dashboard only adds this inside the app.
//
// It is a shortcut and never the only way: the same check is the Offline strip's Try again button,
// and the app checks by itself every 10 seconds while offline (reconnect.js). No action is
// drag-only. The listeners are passive: they watch the finger and never stop the page scrolling,
// so a pull can only start where the page could not scroll up anyway.

/** How far the finger must travel down before a touch counts as a pull. */
export const PULL_START_PX = 10
/** Pulled distance (after resistance) at which letting go refreshes. */
export const PULL_THRESHOLD_PX = 64
/** The pulled distance is this share of the finger's. */
export const PULL_RESISTANCE = 0.5
export const PULL_MAX_PX = 96
/** The spinner stays at least this long, so a fast answer is still seen. */
export const PULL_MIN_SHOW_MS = 500
// A finger may drift up this far at the start of a touch before it counts as scrolling the page.
const UP_SLOP_PX = 6
// A pull is mostly vertical: down at least this many times as far as it moved sideways.
const VERTICAL_RATIO = 1.5

// A touch that starts in one of these is never a pull: dialogs, sheets, the drawer, menus and
// popovers handle their own touches; fields are for typing and selecting; the reorder handle and
// anything marked data-no-pull-refresh start a move of their own (useReorderDrag.js).
const NO_PULL_SELECTOR = [
  '[role="dialog"]', '[role="alertdialog"]', '[role="menu"]', '[role="listbox"]', '[role="tooltip"]',
  '[aria-modal="true"]', 'dialog',
  'input', 'textarea', 'select', '[contenteditable=""]', '[contenteditable="true"]',
  '.reorder-handle', '[data-no-pull-refresh]',
].join(', ')

function elementOf(target) {
  if (target instanceof Element) return target
  return target?.parentElement || null
}

// True when a vertical scroller between the touch and the page is not at its top: pulling down
// there scrolls it back, which is not a refresh.
function insideScrolledContainer(start) {
  for (let el = start; el && el !== document.body && el !== document.documentElement; el = el.parentElement) {
    const overflowY = window.getComputedStyle(el).overflowY
    if ((overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') && el.scrollTop > 0) return true
  }
  return false
}

/** Whether a touch that starts on `target` may become a pull. Exported for the tests. */
export function canStartPull(target) {
  if (window.scrollY > 0 || (document.scrollingElement?.scrollTop ?? 0) > 0) return false
  const el = elementOf(target)
  if (!el) return false
  if (el.closest(NO_PULL_SELECTOR)) return false
  // A modal dialog is open somewhere: the page behind it is not the owner's target.
  if (document.querySelector('[aria-modal="true"]')) return false
  if (insideScrolledContainer(el)) return false
  const selection = window.getSelection?.()
  if (selection && !selection.isCollapsed && selection.toString()) return false
  return true
}

/**
 * Watches touches on the document while `enabled`. Returns { state, pull }: state is 'idle',
 * 'pulling', 'armed' (past the threshold, letting go refreshes), or 'refreshing'; pull is the
 * pulled distance in px. `onRefresh` runs on release past the threshold; the state stays
 * 'refreshing' until it settles and PULL_MIN_SHOW_MS has passed.
 */
export function usePullToRefresh({ enabled, onRefresh }) {
  const [view, setView] = useState({ state: 'idle', pull: 0 })
  const onRefreshRef = useRef(onRefresh)
  onRefreshRef.current = onRefresh

  useEffect(() => {
    if (!enabled) return undefined

    let gesture = null // { x, y, pulling, pull } for the one finger being followed
    let refreshing = false
    let alive = true
    let hold = null
    const show = (state, pull = 0) => setView((cur) => (cur.state === state && cur.pull === pull ? cur : { state, pull }))
    const cancel = () => {
      gesture = null
      if (!refreshing) show('idle')
    }

    function onTouchStart(e) {
      gesture = null
      if (refreshing || e.touches.length !== 1) return
      if (!canStartPull(e.target)) return
      gesture = { x: e.touches[0].clientX, y: e.touches[0].clientY, pulling: false, pull: 0 }
    }

    function onTouchMove(e) {
      if (!gesture) return
      if (e.touches.length !== 1) {
        cancel()
        return
      }
      const dx = e.touches[0].clientX - gesture.x
      const dy = e.touches[0].clientY - gesture.y
      if (!gesture.pulling) {
        if (dy < -UP_SLOP_PX) return cancel()
        // Sideways first (a swipe on a row or a carousel): not ours.
        if (Math.abs(dx) > PULL_START_PX && Math.abs(dx) >= dy) return cancel()
        if (dy < PULL_START_PX) return undefined
        if (dy <= VERTICAL_RATIO * Math.abs(dx)) return cancel()
        gesture.pulling = true
      }
      if (window.scrollY > 0) return cancel()
      const pull = Math.min(PULL_MAX_PX, Math.max(0, dy * PULL_RESISTANCE))
      gesture.pull = pull
      show(pull >= PULL_THRESHOLD_PX ? 'armed' : pull > 0 ? 'pulling' : 'idle', pull)
      return undefined
    }

    function settle() {
      if (!alive) return
      const wait = Math.max(0, PULL_MIN_SHOW_MS - (Date.now() - startedAt))
      hold = setTimeout(() => {
        hold = null
        refreshing = false
        if (alive) show('idle')
      }, wait)
    }
    let startedAt = 0

    function onTouchEnd() {
      const done = gesture
      gesture = null
      if (!done?.pulling || done.pull < PULL_THRESHOLD_PX) {
        if (!refreshing) show('idle')
        return
      }
      refreshing = true
      startedAt = Date.now()
      show('refreshing', PULL_THRESHOLD_PX)
      Promise.resolve().then(() => onRefreshRef.current?.()).then(settle, settle)
    }

    document.addEventListener('touchstart', onTouchStart, { passive: true })
    document.addEventListener('touchmove', onTouchMove, { passive: true })
    document.addEventListener('touchend', onTouchEnd, { passive: true })
    document.addEventListener('touchcancel', cancel, { passive: true })
    return () => {
      alive = false
      clearTimeout(hold)
      document.removeEventListener('touchstart', onTouchStart)
      document.removeEventListener('touchmove', onTouchMove)
      document.removeEventListener('touchend', onTouchEnd)
      document.removeEventListener('touchcancel', cancel)
      // A pull or a refresh left in the view would come back on the next enable, with no timer
      // left to clear it.
      setView((cur) => (cur.state === 'idle' && cur.pull === 0 ? cur : { state: 'idle', pull: 0 }))
    }
  }, [enabled])

  return enabled ? view : { state: 'idle', pull: 0 }
}
