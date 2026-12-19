import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, cleanup, render, renderHook, screen } from '@testing-library/react'
import { PULL_MIN_SHOW_MS, PULL_THRESHOLD_PX, usePullToRefresh } from './usePullToRefresh'

let native = true
let connection
const reconnectNow = vi.fn()

vi.mock('./nativeApp', () => ({ isNativeApp: () => native }))
vi.mock('./ConnectionContext', () => ({ useConnection: () => connection }))
vi.mock('./reconnect', () => ({ reconnectNow: (api) => reconnectNow(api) }))

const { default: PullToRefresh } = await import('./PullToRefresh')

// jsdom has no Touch: the hook only reads `touches[i].clientX/clientY` and the event's target.
function touch(type, target, points) {
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'touches', { value: points.map(([clientX, clientY]) => ({ clientX, clientY })) })
  act(() => { target.dispatchEvent(event) })
}

// One finger from (100, 100) down by `dy`, optionally sideways by `dx`, not yet lifted.
function drag(target, dy, dx = 0) {
  touch('touchstart', target, [[100, 100]])
  touch('touchmove', target, [[100 + dx, 100 + dy]])
}
const lift = (target) => touch('touchend', target, [])

// A finger distance that, halved, is past the threshold; and one that is not.
const FAR = PULL_THRESHOLD_PX * 2 + 20
const NEAR = PULL_THRESHOLD_PX

let page

function mount(html) {
  page = document.createElement('div')
  page.innerHTML = html
  document.body.appendChild(page)
  return page.querySelector('#target')
}

beforeEach(() => {
  native = true
  connection = { connected: true, local: false, api: { id: 'api' } }
  reconnectNow.mockReset()
  reconnectNow.mockResolvedValue(true)
  Object.defineProperty(window, 'scrollY', { value: 0, configurable: true, writable: true })
  vi.spyOn(window, 'getComputedStyle').mockImplementation((el) => ({ overflowY: el.getAttribute?.('data-overflow') || 'visible' }))
})

afterEach(() => {
  cleanup()
  page?.remove()
  page = null
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('usePullToRefresh', () => {
  test('a pull past the threshold refreshes on release, shows for at least half a second, then goes', async () => {
    vi.useFakeTimers()
    const onRefresh = vi.fn().mockResolvedValue(undefined)
    const { result } = renderHook(() => usePullToRefresh({ enabled: true, onRefresh }))
    const target = mount('<p id="target">page</p>')

    drag(target, FAR)
    expect(result.current.state).toBe('armed')
    expect(result.current.pull).toBeGreaterThanOrEqual(PULL_THRESHOLD_PX)
    expect(onRefresh).not.toHaveBeenCalled()

    lift(target)
    expect(result.current.state).toBe('refreshing')
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(onRefresh).toHaveBeenCalledTimes(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(PULL_MIN_SHOW_MS - 50) })
    expect(result.current.state).toBe('refreshing')
    await act(async () => { await vi.advanceTimersByTimeAsync(100) })
    expect(result.current.state).toBe('idle')
  })

  test('a short pull follows the finger and cancels on release', () => {
    const onRefresh = vi.fn()
    const { result } = renderHook(() => usePullToRefresh({ enabled: true, onRefresh }))
    const target = mount('<p id="target">page</p>')
    drag(target, NEAR)
    expect(result.current.state).toBe('pulling')
    lift(target)
    expect(result.current.state).toBe('idle')
    expect(onRefresh).not.toHaveBeenCalled()
  })

  test('a failing refresh still ends', async () => {
    vi.useFakeTimers()
    const onRefresh = vi.fn().mockRejectedValue(new Error('no'))
    const { result } = renderHook(() => usePullToRefresh({ enabled: true, onRefresh }))
    const target = mount('<p id="target">page</p>')
    drag(target, FAR)
    lift(target)
    await act(async () => { await vi.advanceTimersByTimeAsync(PULL_MIN_SHOW_MS + 10) })
    expect(result.current.state).toBe('idle')
  })

  test('starts only with the page at the top', () => {
    const { result } = renderHook(() => usePullToRefresh({ enabled: true, onRefresh: vi.fn() }))
    const target = mount('<p id="target">page</p>')
    window.scrollY = 40
    drag(target, FAR)
    expect(result.current.state).toBe('idle')
  })

  test('is not started by a touch in a dialog, a menu, a listbox, or while a modal is open', () => {
    const { result } = renderHook(() => usePullToRefresh({ enabled: true, onRefresh: vi.fn() }))
    for (const wrapper of ['role="dialog"', 'role="menu"', 'role="listbox"', 'role="alertdialog"']) {
      const target = mount(`<div ${wrapper}><p id="target">inside</p></div>`)
      drag(target, FAR)
      expect(result.current.state).toBe('idle')
      page.remove()
    }
    // A touch on the page behind an open modal is not a pull either.
    const behind = mount('<p id="target">page</p><div aria-modal="true" role="dialog"></div>')
    drag(behind, FAR)
    expect(result.current.state).toBe('idle')
  })

  test('is not started inside a vertical scroller that is not at its top, but is at its top', () => {
    const { result } = renderHook(() => usePullToRefresh({ enabled: true, onRefresh: vi.fn() }))
    const scrolled = mount('<div id="box" data-overflow="auto"><p id="target">row</p></div>')
    Object.defineProperty(page.querySelector('#box'), 'scrollTop', { value: 120, configurable: true })
    drag(scrolled, FAR)
    expect(result.current.state).toBe('idle')
    page.remove()

    const atTop = mount('<div id="box" data-overflow="auto"><p id="target">row</p></div>')
    Object.defineProperty(page.querySelector('#box'), 'scrollTop', { value: 0, configurable: true })
    drag(atTop, FAR)
    expect(result.current.state).toBe('armed')
  })

  test('is not started in a text field, on a reorder handle, or on anything that opts out', () => {
    const { result } = renderHook(() => usePullToRefresh({ enabled: true, onRefresh: vi.fn() }))
    for (const html of [
      '<input id="target" />',
      '<textarea id="target"></textarea>',
      '<div id="target" contenteditable="true">text</div>',
      '<button id="target" class="reorder-handle" type="button">drag</button>',
      '<div id="target" data-no-pull-refresh>card</div>',
    ]) {
      const target = mount(html)
      drag(target, FAR)
      expect(result.current.state, html).toBe('idle')
      page.remove()
    }
  })

  test('is not started while text is selected', () => {
    const { result } = renderHook(() => usePullToRefresh({ enabled: true, onRefresh: vi.fn() }))
    const target = mount('<p id="target">page</p>')
    vi.spyOn(window, 'getSelection').mockReturnValue({ isCollapsed: false, toString: () => 'page' })
    drag(target, FAR)
    expect(result.current.state).toBe('idle')
  })

  test('sideways or upward movement first cancels the touch, even if it later goes down', () => {
    const { result } = renderHook(() => usePullToRefresh({ enabled: true, onRefresh: vi.fn() }))
    const target = mount('<p id="target">page</p>')

    touch('touchstart', target, [[100, 100]])
    touch('touchmove', target, [[160, 105]])
    touch('touchmove', target, [[160, 300]])
    expect(result.current.state).toBe('idle')
    lift(target)

    touch('touchstart', target, [[100, 100]])
    touch('touchmove', target, [[100, 80]])
    touch('touchmove', target, [[100, 300]])
    expect(result.current.state).toBe('idle')
    lift(target)

    // Down, but not mostly down: this is a diagonal swipe.
    drag(target, 30, 25)
    expect(result.current.state).toBe('idle')
  })

  test('a second finger, or touchcancel, ends the pull', () => {
    const onRefresh = vi.fn()
    const { result } = renderHook(() => usePullToRefresh({ enabled: true, onRefresh }))
    const target = mount('<p id="target">page</p>')

    drag(target, FAR)
    expect(result.current.state).toBe('armed')
    touch('touchcancel', target, [])
    expect(result.current.state).toBe('idle')
    lift(target)
    expect(onRefresh).not.toHaveBeenCalled()

    drag(target, FAR)
    touch('touchmove', target, [[100, 250], [200, 250]])
    expect(result.current.state).toBe('idle')
    lift(target)
    expect(onRefresh).not.toHaveBeenCalled()

    touch('touchstart', target, [[100, 100], [200, 100]])
    touch('touchmove', target, [[100, 300]])
    expect(result.current.state).toBe('idle')
  })

  test('does nothing while disabled', () => {
    const onRefresh = vi.fn()
    const { result } = renderHook(() => usePullToRefresh({ enabled: false, onRefresh }))
    const target = mount('<p id="target">page</p>')
    drag(target, FAR)
    lift(target)
    expect(result.current.state).toBe('idle')
    expect(onRefresh).not.toHaveBeenCalled()
  })

  test('a refresh under way when the hook is disabled does not come back as Refreshing when it is enabled again', async () => {
    let finish
    const onRefresh = vi.fn(() => new Promise((resolve) => { finish = resolve }))
    const { result, rerender } = renderHook(({ enabled }) => usePullToRefresh({ enabled, onRefresh }), { initialProps: { enabled: true } })
    const target = mount('<p id="target">page</p>')
    drag(target, FAR)
    lift(target)
    expect(result.current.state).toBe('refreshing')
    await act(async () => {})
    expect(onRefresh).toHaveBeenCalledTimes(1)

    rerender({ enabled: false })
    expect(result.current.state).toBe('idle')
    rerender({ enabled: true })
    expect(result.current.state).toBe('idle')
    await act(async () => { finish(true) })
    expect(result.current.state).toBe('idle')
  })

  test('stops listening when unmounted', () => {
    const onRefresh = vi.fn()
    const { unmount } = renderHook(() => usePullToRefresh({ enabled: true, onRefresh }))
    const target = mount('<p id="target">page</p>')
    unmount()
    drag(target, FAR)
    lift(target)
    expect(onRefresh).not.toHaveBeenCalled()
  })
})

describe('PullToRefresh', () => {
  test('renders nothing outside the Android app', () => {
    native = false
    const { container } = render(<PullToRefresh />)
    expect(container.innerHTML).toBe('')
  })

  test('in the app, a pull runs the reconnect check with the connection and says Refreshing meanwhile', async () => {
    let finish
    reconnectNow.mockReturnValue(new Promise((resolve) => { finish = resolve }))
    const { container } = render(<PullToRefresh />)
    const target = mount('<p id="target">page</p>')

    const chip = container.querySelector('.pull-refresh')
    expect(chip.getAttribute('aria-hidden')).toBe('true')
    expect(screen.getByRole('status').textContent).toBe('')

    drag(target, FAR)
    lift(target)
    await act(async () => {})
    expect(reconnectNow).toHaveBeenCalledWith(connection.api)
    expect(screen.getByRole('status').textContent).toBe('Refreshing')
    await act(async () => { finish(true) })
  })

  test('is off in local mode', () => {
    connection = { ...connection, connected: false, local: true }
    render(<PullToRefresh />)
    const target = mount('<p id="target">page</p>')
    drag(target, FAR)
    lift(target)
    expect(reconnectNow).not.toHaveBeenCalled()
  })
})
