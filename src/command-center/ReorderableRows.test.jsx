import { describe, test, expect, vi, afterEach } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import ReorderableRows, { ReorderScope } from './ReorderableRows'
import ReorderHandle from './ReorderHandle'

afterEach(cleanup)

const TASKS = [
  { id: 'a', title: 'Alpha', position: 1 },
  { id: 'b', title: 'Beta', position: 2 },
  { id: 'c', title: 'Gamma', position: 3 },
]

// Rows laid out 44px apart, since jsdom draws nothing.
function layRows() {
  screen.getAllByTestId('row').forEach((el, i) => {
    el.getBoundingClientRect = () => ({ top: i * 44, height: 44, bottom: i * 44 + 44, left: 0, right: 500, width: 500 })
  })
}

// How far each row has slid from its place.
const slides = () => screen.getAllByTestId('row').map((el) => el.style.transform)

function renderRows({ enabled = true, onReorder = vi.fn() } = {}) {
  render(
    <ReorderableRows tasks={TASKS} enabled={enabled} onReorder={onReorder}>
      {(task, reorder, rowClass) => (
        <div key={task.id} data-testid="row" data-task-id={task.id} className={`row${rowClass}`}>
          {reorder ? <ReorderHandle task={task} reorder={reorder} /> : null}
          {task.title}
        </div>
      )}
    </ReorderableRows>
  )
  return { onReorder }
}

describe('ReorderableRows', () => {
  test('rows that cannot move have no handles', () => {
    renderRows({ enabled: false })
    expect(screen.queryByRole('button', { name: /^Reorder/ })).toBeNull()
  })

  test('dragging a handle slides the rows out of its way and drops the row there', () => {
    const { onReorder } = renderRows()
    layRows()
    const handle = screen.getByRole('button', { name: 'Reorder Alpha' })
    fireEvent.pointerDown(handle, { isPrimary: true, button: 0, pointerId: 1, clientY: 20 })
    // A press that moves less than the threshold is not a drag.
    fireEvent.pointerMove(handle, { clientY: 22 })
    expect(screen.getAllByTestId('row').map((el) => el.className)).toEqual(['row', 'row', 'row'])
    fireEvent.pointerMove(handle, { clientY: 120 })
    expect(screen.getAllByTestId('row').map((el) => el.className)).toEqual(['row is-dragging', 'row', 'row'])
    // The two rows it passed slide up by its height, and its own empty place goes below them.
    expect(slides()).toEqual(['translate3d(0px, 88px, 0px)', 'translate3d(0px, -44px, 0px)', 'translate3d(0px, -44px, 0px)'])
    expect(document.body.classList.contains('is-reordering')).toBe(true)
    fireEvent.pointerUp(handle, { clientY: 120 })
    expect(onReorder).toHaveBeenCalledWith({ updates: [{ id: 'a', position: 4 }], order: ['b', 'c', 'a'], index: 2 })
    expect(document.body.classList.contains('is-reordering')).toBe(false)
    expect(slides()).toEqual(['', '', ''])
    expect(screen.getByRole('status').textContent).toBe('Alpha moved to 3 of 3')
    // The click that ends the press does not open the menu.
    fireEvent.click(handle)
    expect(screen.queryByRole('menu')).toBeNull()
  })

  test('the held row lifts out as a copy that follows the pointer, hidden from assistive tech, and goes on drop', () => {
    renderRows()
    layRows()
    const handle = screen.getByRole('button', { name: 'Reorder Alpha' })
    fireEvent.pointerDown(handle, { isPrimary: true, button: 0, pointerId: 1, clientY: 20 })
    expect(document.querySelector('.reorder-ghost')).toBeNull()
    fireEvent.pointerMove(handle, { clientY: 120 })
    const ghost = document.querySelector('.reorder-ghost')
    expect(ghost).not.toBeNull()
    expect(ghost.getAttribute('aria-hidden')).toBe('true')
    expect(ghost.querySelector('[data-task-id], [data-testid]')).toBeNull()
    // Lifted from a row at the top, and moved as far as the pointer, from 20 to 120.
    expect(ghost.style.top).toBe('0px')
    expect(ghost.style.transform).toBe('translate3d(0px, 100px, 0px)')
    expect(screen.getAllByRole('button', { name: 'Reorder Alpha' })).toHaveLength(1)
    fireEvent.pointerUp(handle, { clientY: 120 })
    expect(document.querySelector('.reorder-ghost')).toBeNull()
  })

  test('a pointer that leaves the window holds the row at its edge', () => {
    renderRows()
    layRows()
    const handle = screen.getByRole('button', { name: 'Reorder Alpha' })
    fireEvent.pointerDown(handle, { isPrimary: true, button: 0, pointerId: 1, clientY: 20 })
    const ghostAt = (clientY) => {
      fireEvent.pointerMove(handle, { clientY })
      return document.querySelector('.reorder-ghost').style.transform
    }
    expect(ghostAt(window.innerHeight + 600)).toBe(`translate3d(0px, ${window.innerHeight - 20}px, 0px)`)
    expect(ghostAt(-600)).toBe('translate3d(0px, -20px, 0px)')
    fireEvent.keyDown(window, { key: 'Escape' })
  })

  test('the held row\'s copy goes when the handle is taken out of the page, and when the list goes', () => {
    const { unmount } = render(
      <ReorderableRows tasks={TASKS} enabled onReorder={vi.fn()}>
        {(task, reorder, rowClass) => (
          <div key={task.id} data-testid="row" data-task-id={task.id} className={`row${rowClass}`}>
            <ReorderHandle task={task} reorder={reorder} />
          </div>
        )}
      </ReorderableRows>
    )
    layRows()
    const hold = () => {
      const handle = screen.getByRole('button', { name: 'Reorder Alpha' })
      fireEvent.pointerDown(handle, { isPrimary: true, button: 0, pointerId: 1, clientY: 20 })
      fireEvent.pointerMove(handle, { clientY: 120 })
      expect(document.querySelector('.reorder-ghost')).not.toBeNull()
    }
    hold()
    // A browser fires this at the document when the element holding the capture has gone.
    fireEvent.lostPointerCapture(document, { pointerId: 1 })
    expect(document.querySelector('.reorder-ghost')).toBeNull()
    expect(document.body.style.getPropertyValue('--drag-gap')).toBe('')
    hold()
    unmount()
    expect(document.querySelector('.reorder-ghost')).toBeNull()
  })

  test('Escape drops the row where it was', () => {
    const { onReorder } = renderRows()
    layRows()
    const handle = screen.getByRole('button', { name: 'Reorder Alpha' })
    fireEvent.pointerDown(handle, { isPrimary: true, button: 0, pointerId: 1, clientY: 20 })
    fireEvent.pointerMove(handle, { clientY: 120 })
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.getAllByTestId('row').map((el) => el.className)).toEqual(['row', 'row', 'row'])
    fireEvent.pointerUp(handle, { clientY: 120 })
    expect(onReorder).not.toHaveBeenCalled()
  })

  test('a drop in the slot the row already fills changes nothing', () => {
    const { onReorder } = renderRows()
    layRows()
    const handle = screen.getByRole('button', { name: 'Reorder Beta' })
    fireEvent.pointerDown(handle, { isPrimary: true, button: 0, pointerId: 1, clientY: 60 })
    fireEvent.pointerMove(handle, { clientY: 75 })
    expect(screen.getAllByTestId('row').map((el) => el.className)).toEqual(['row', 'row is-dragging', 'row'])
    fireEvent.pointerUp(handle, { clientY: 75 })
    expect(onReorder).not.toHaveBeenCalled()
  })

  test('a click opens the menu, whose moves send the plan, and the arrow keys move one step', () => {
    const { onReorder } = renderRows()
    const handle = screen.getByRole('button', { name: 'Reorder Beta' })
    fireEvent.click(handle)
    const menu = screen.getByRole('menu', { name: 'Reorder Beta' })
    expect(Array.from(menu.querySelectorAll('[role="menuitem"]')).map((el) => [el.textContent, el.disabled])).toEqual([
      ['Move up', false], ['Move down', false], ['Move to top', false], ['Move to bottom', false],
    ])
    fireEvent.click(screen.getByRole('menuitem', { name: 'Move to top' }))
    expect(onReorder).toHaveBeenLastCalledWith({ updates: [{ id: 'b', position: 0 }], order: ['b', 'a', 'c'], index: 0 })
    expect(screen.queryByRole('menu')).toBeNull()

    fireEvent.keyDown(handle, { key: 'ArrowDown' })
    expect(onReorder).toHaveBeenLastCalledWith({ updates: [{ id: 'b', position: 4 }], order: ['a', 'c', 'b'], index: 2 })
    expect(screen.getByRole('status').textContent).toBe('Beta moved to 3 of 3')
  })

  test('the first row cannot move up and the last cannot move down', () => {
    const { onReorder } = renderRows()
    fireEvent.keyDown(screen.getByRole('button', { name: 'Reorder Alpha' }), { key: 'ArrowUp' })
    fireEvent.keyDown(screen.getByRole('button', { name: 'Reorder Gamma' }), { key: 'ArrowDown' })
    expect(onReorder).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Reorder Gamma' }))
    expect(screen.getByRole('menuitem', { name: 'Move down' }).disabled).toBe(true)
    expect(screen.getByRole('menuitem', { name: 'Move to bottom' }).disabled).toBe(true)
    expect(screen.getByRole('menuitem', { name: 'Move up' }).disabled).toBe(false)
  })
})

describe('ReorderScope across groups', () => {
  const OLD = [{ id: 'o', title: 'Old', position: 0 }]
  const NOW = [{ id: 'a', title: 'Alpha', position: 1 }]
  const GROUPS = [
    { id: 'overdue', label: 'Overdue', tasks: OLD, closed: true },
    { id: 'today', label: 'Today', tasks: NOW, closed: false },
  ]

  // Overdue spans 0 to 88 (header 0 to 44, its row 44 to 88), Today 88 to 176 (its row 132 to 176).
  function renderGroups(onMoveAcross) {
    const row = (task, reorder, rowClass) => (
      <div key={task.id} data-testid="row" data-task-id={task.id} className={`row${rowClass}`}>
        <ReorderHandle task={task} reorder={reorder} />
        {task.title}
      </div>
    )
    render(
      <ReorderScope enabled crossGroup groups={GROUPS} onReorder={vi.fn()} onMoveAcross={onMoveAcross}>
        {GROUPS.map((g) => (
          <section key={g.id} data-reorder-group={g.id} data-testid={`group-${g.id}`}>
            <h2 data-reorder-header data-testid={`header-${g.id}`}>{g.label}</h2>
            <ReorderableRows groupId={g.id} tasks={g.tasks} enabled>{row}</ReorderableRows>
          </section>
        ))}
      </ReorderScope>
    )
    const rect = (top, bottom) => () => ({ top, bottom, height: bottom - top, left: 0, right: 500, width: 500 })
    screen.getByTestId('group-overdue').getBoundingClientRect = rect(0, 88)
    screen.getByTestId('header-overdue').getBoundingClientRect = rect(0, 44)
    screen.getByTestId('group-today').getBoundingClientRect = rect(88, 176)
    screen.getByTestId('header-today').getBoundingClientRect = rect(88, 132)
    const [old, now] = screen.getAllByTestId('row')
    old.getBoundingClientRect = rect(44, 88)
    now.getBoundingClientRect = rect(132, 176)
  }

  test('a row dragged over a closed group lands at the top of the open group below', () => {
    const onMoveAcross = vi.fn()
    renderGroups(onMoveAcross)
    const handle = screen.getByRole('button', { name: 'Reorder Alpha' })
    fireEvent.pointerDown(handle, { isPrimary: true, button: 0, pointerId: 1, clientY: 150 })
    fireEvent.pointerMove(handle, { clientY: 80 })
    // Over Overdue's row, which wears no drop mark: the drop is the top of Today, where Alpha is.
    expect(screen.getAllByTestId('row').map((el) => el.className)).toEqual(['row', 'row is-dragging'])
    fireEvent.pointerUp(handle, { clientY: 80 })
    expect(onMoveAcross).not.toHaveBeenCalled()
  })

  test('a row in a closed group can be dragged out of it', () => {
    const onMoveAcross = vi.fn()
    renderGroups(onMoveAcross)
    const handle = screen.getByRole('button', { name: 'Reorder Old' })
    fireEvent.pointerDown(handle, { isPrimary: true, button: 0, pointerId: 1, clientY: 60 })
    fireEvent.pointerMove(handle, { clientY: 170 })
    fireEvent.pointerUp(handle, { clientY: 170 })
    expect(onMoveAcross).toHaveBeenCalledWith({ task: OLD[0], fromId: 'overdue', toId: 'today', slot: 1 })
  })

  test('the arrow keys never move a row into a closed group', () => {
    const onMoveAcross = vi.fn()
    renderGroups(onMoveAcross)
    fireEvent.keyDown(screen.getByRole('button', { name: 'Reorder Alpha' }), { key: 'ArrowUp' })
    expect(onMoveAcross).not.toHaveBeenCalled()
    fireEvent.keyDown(screen.getByRole('button', { name: 'Reorder Old' }), { key: 'ArrowDown' })
    expect(onMoveAcross).toHaveBeenCalledWith({ task: OLD[0], fromId: 'overdue', toId: 'today', slot: 0 })
  })
})

describe('ReorderScope under a sort other than the manual one', () => {
  // Sorted by priority: Alpha and Beta are high, Gamma and Delta low. Each row is 44px from 0.
  const SORTED = [
    { id: 'a', title: 'Alpha', priority: 'high', position: 1 },
    { id: 'b', title: 'Beta', priority: 'high', position: 2 },
    { id: 'c', title: 'Gamma', priority: 'low', position: 0 },
    { id: 'd', title: 'Delta', priority: 'low', position: 5 },
  ]
  const tie = (x, y) => x.priority === y.priority

  function renderSorted({ onReorder = vi.fn(), onMoveAcross = vi.fn(), groups = [{ id: 'g', label: 'Group', tasks: SORTED }] } = {}) {
    const row = (task, reorder, rowClass) => (
      <div key={task.id} data-testid="row" data-task-id={task.id} className={`row${rowClass}`}>
        <ReorderHandle task={task} reorder={reorder} />
        {task.title}
      </div>
    )
    render(
      <ReorderScope enabled crossGroup tie={tie} groups={groups} onReorder={onReorder} onMoveAcross={onMoveAcross}>
        {groups.map((g) => (
          <section key={g.id} data-reorder-group={g.id} data-testid={`group-${g.id}`}>
            <h2 data-reorder-header data-testid={`header-${g.id}`}>{g.label}</h2>
            <ReorderableRows groupId={g.id} tasks={g.tasks} enabled>{row}</ReorderableRows>
          </section>
        ))}
      </ReorderScope>
    )
    return { onReorder, onMoveAcross }
  }

  test('a drag stays among the rows the sort ranks the same', () => {
    const { onReorder } = renderSorted()
    const groupRect = () => ({ top: 0, bottom: 176, height: 176, left: 0, right: 500, width: 500 })
    screen.getByTestId('group-g').getBoundingClientRect = groupRect
    screen.getByTestId('header-g').getBoundingClientRect = () => ({ top: 0, bottom: 0, height: 0 })
    layRows()
    const handle = screen.getByRole('button', { name: 'Reorder Gamma' })
    fireEvent.pointerDown(handle, { isPrimary: true, button: 0, pointerId: 1, clientY: 100 })
    // Over Alpha, at the top: the gap stays at the top of the low run, before Gamma, which is no move.
    fireEvent.pointerMove(handle, { clientY: 5 })
    expect(screen.getAllByTestId('row').map((el) => el.className)).toEqual(['row', 'row', 'row is-dragging', 'row'])
    // Past Delta, at the end of the run.
    fireEvent.pointerMove(handle, { clientY: 170 })
    expect(screen.getAllByTestId('row').map((el) => el.className)).toEqual(['row', 'row', 'row is-dragging', 'row'])
    expect(slides()).toEqual(['', '', 'translate3d(0px, 44px, 0px)', 'translate3d(0px, -44px, 0px)'])
    fireEvent.pointerUp(handle, { clientY: 170 })
    expect(onReorder).toHaveBeenCalledWith({ updates: [{ id: 'c', position: 6 }], order: ['d', 'c'], index: 1 })
    expect(screen.getByRole('status').textContent).toBe('Gamma moved to 4 of 4')
  })

  test('the menu and the arrow keys move a row only within its run', () => {
    const { onReorder } = renderSorted()
    fireEvent.click(screen.getByRole('button', { name: 'Reorder Gamma' }))
    expect(screen.getByRole('menuitem', { name: 'Move up' }).disabled).toBe(true)
    expect(screen.getByRole('menuitem', { name: 'Move down' }).disabled).toBe(false)
    fireEvent.keyDown(document.activeElement, { key: 'Escape' })
    // Beta is last among the high ones: down goes nowhere, up swaps it with Alpha.
    fireEvent.keyDown(screen.getByRole('button', { name: 'Reorder Beta' }), { key: 'ArrowDown' })
    expect(onReorder).not.toHaveBeenCalled()
    fireEvent.keyDown(screen.getByRole('button', { name: 'Reorder Beta' }), { key: 'ArrowUp' })
    expect(onReorder).toHaveBeenCalledWith({ updates: [{ id: 'b', position: 0 }], order: ['b', 'a'], index: 0 })
  })

  test('a row dragged into another group drops on the group as a whole', () => {
    const OTHER = [{ id: 'z', title: 'Zeta', priority: 'high', position: 9 }]
    const { onMoveAcross } = renderSorted({ groups: [{ id: 'g', label: 'Group', tasks: SORTED.slice(0, 1) }, { id: 'h', label: 'Other', tasks: OTHER }] })
    const rect = (top, bottom) => () => ({ top, bottom, height: bottom - top, left: 0, right: 500, width: 500 })
    screen.getByTestId('group-g').getBoundingClientRect = rect(0, 88)
    screen.getByTestId('header-g').getBoundingClientRect = rect(0, 44)
    screen.getByTestId('group-h').getBoundingClientRect = rect(88, 176)
    screen.getByTestId('header-h').getBoundingClientRect = rect(88, 132)
    const [alpha, zeta] = screen.getAllByTestId('row')
    alpha.getBoundingClientRect = rect(44, 88)
    zeta.getBoundingClientRect = rect(132, 176)
    const handle = screen.getByRole('button', { name: 'Reorder Alpha' })
    fireEvent.pointerDown(handle, { isPrimary: true, button: 0, pointerId: 1, clientY: 60 })
    fireEvent.pointerMove(handle, { clientY: 170 })
    // No gap opens between the other group's rows: the sort, not the drop, places the row there.
    expect(screen.getAllByTestId('row').map((el) => el.className)).toEqual(['row is-dragging', 'row'])
    expect(slides()).toEqual(['', ''])
    fireEvent.pointerUp(handle, { clientY: 170 })
    expect(onMoveAcross).toHaveBeenCalledWith({ task: SORTED[0], fromId: 'g', toId: 'h', slot: 0 })
  })

  // Today 0 to 88, Tomorrow 88 to 176, Later 176 to 264: each a 44px header and a 44px row.
  test('a whole-group drop goes to the group under the pointer, from below as from above', () => {
    const day = (id, i) => ({ id, label: id, tasks: [{ id: `${id}-1`, title: `In ${id}`, priority: 'high', position: i }] })
    const groups = ['today', 'tomorrow', 'later'].map(day)
    const { onMoveAcross } = renderSorted({ groups })
    const rect = (top, height) => () => ({ top, bottom: top + height, height, left: 0, right: 500, width: 500 })
    groups.forEach((g, i) => {
      screen.getByTestId(`group-${g.id}`).getBoundingClientRect = rect(i * 88, 88)
      screen.getByTestId(`header-${g.id}`).getBoundingClientRect = rect(i * 88, 44)
    })
    screen.getAllByTestId('row').forEach((el, i) => { el.getBoundingClientRect = rect(i * 88 + 44, 44) })
    const dragTo = (title, from, to) => {
      const handle = screen.getByRole('button', { name: `Reorder ${title}` })
      fireEvent.pointerDown(handle, { isPrimary: true, button: 0, pointerId: 1, clientY: from })
      fireEvent.pointerMove(handle, { clientY: to })
      fireEvent.pointerUp(handle, { clientY: to })
    }
    // Both to the middle of Tomorrow's header.
    dragTo('In later', 242, 110)
    expect(onMoveAcross).toHaveBeenLastCalledWith(expect.objectContaining({ fromId: 'later', toId: 'tomorrow' }))
    dragTo('In today', 66, 110)
    expect(onMoveAcross).toHaveBeenLastCalledWith(expect.objectContaining({ fromId: 'today', toId: 'tomorrow' }))
  })
})

describe('a refresh while a row is held', () => {
  const tie = (x, y) => x.priority === y.priority
  const HIGH = [{ id: 'a', title: 'Alpha', priority: 'high', position: 1 }, { id: 'b', title: 'Beta', priority: 'high', position: 2 }]
  const GAMMA = { id: 'c', title: 'Gamma', priority: 'low', position: 3 }
  const DELTA = { id: 'd', title: 'Delta', priority: 'low', position: 4 }

  const list = (tasks, onReorder) => (
    <ReorderScope enabled tie={tie} groups={[{ id: 'g', label: 'Group', tasks }]} onReorder={onReorder}>
      <section data-reorder-group="g">
        <ReorderableRows groupId="g" tasks={tasks} enabled>
          {(task, reorder, rowClass) => (
            <div key={task.id} data-testid="row" data-task-id={task.id} className={`row${rowClass}`}>
              <ReorderHandle task={task} reorder={reorder} />
            </div>
          )}
        </ReorderableRows>
      </section>
    </ReorderScope>
  )
  function holdGamma(tasks) {
    const onReorder = vi.fn()
    const { rerender } = render(list(tasks, onReorder))
    layRows()
    const handle = screen.getByRole('button', { name: 'Reorder Gamma' })
    fireEvent.pointerDown(handle, { isPrimary: true, button: 0, pointerId: 1, clientY: 110 })
    fireEvent.pointerMove(handle, { clientY: 120 })
    expect(document.querySelector('.reorder-ghost')).not.toBeNull()
    return { handle, onReorder, refresh: (next) => rerender(list(next, onReorder)) }
  }

  test('that takes the rows above it away leaves the drag and the list working', () => {
    const { handle, onReorder, refresh } = holdGamma([...HIGH, GAMMA])
    refresh([GAMMA])
    fireEvent.pointerMove(handle, { clientY: 130 })
    expect(screen.getAllByTestId('row').map((el) => el.className)).toEqual(['row is-dragging'])
    fireEvent.pointerUp(handle, { clientY: 130 })
    expect(onReorder).not.toHaveBeenCalled()
    expect(document.querySelector('.reorder-ghost')).toBeNull()
    expect(screen.getAllByTestId('row').map((el) => el.className)).toEqual(['row'])
  })

  test('that changes the rows it ties with is what the drop goes by', () => {
    const { handle, onReorder, refresh } = holdGamma([...HIGH, GAMMA])
    refresh([GAMMA, DELTA])
    layRows()
    fireEvent.pointerMove(handle, { clientY: 400 })
    fireEvent.pointerUp(handle, { clientY: 400 })
    expect(onReorder).toHaveBeenCalledWith({ updates: [{ id: 'c', position: 5 }], order: ['d', 'c'], index: 1 })
  })

  test('that takes the held row itself ends the drag', async () => {
    const { refresh } = holdGamma([...HIGH, GAMMA])
    refresh(HIGH)
    await waitFor(() => expect(document.querySelector('.reorder-ghost')).toBeNull())
    expect(document.body.classList.contains('is-reordering')).toBe(false)
    expect(slides()).toEqual(['', ''])
  })
})
