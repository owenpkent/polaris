import { describe, test, expect, vi, afterEach } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import TaskRow, { TaskTree, indexSubtasks } from './TaskRow'
import { getDueBounds } from './dueDates'

afterEach(() => cleanup())

const DUE_BOUNDS = getDueBounds(new Date('2026-09-29T12:00:00'))
const VISIBLE_COLUMNS = [{ id: 'due' }, { id: 'project' }, { id: 'priority' }, { id: 'source' }]
const PROJECT_OPTIONS = [{ id: 'p1', name: 'Alpha' }, { id: 'p2', name: 'Beta' }]

function baseTask(over = {}) {
  return {
    id: 't1',
    title: 'Write the report',
    status: 'open',
    priority: 'high',
    dueAt: '2026-09-29',
    projectId: 'p1',
    sourceType: 'github',
    ...over,
  }
}

function renderRow(over = {}) {
  const onToggleComplete = vi.fn()
  const onOpen = vi.fn()
  const onQuickUpdate = vi.fn()
  const task = baseTask(over.task)
  const utils = render(
    <TaskRow
      task={task}
      projectName="Alpha"
      projectOptions={PROJECT_OPTIONS}
      dueBounds={DUE_BOUNDS}
      pending={false}
      striped={false}
      open={false}
      visibleColumns={VISIBLE_COLUMNS}
      gridTemplateColumns="44px 1fr 100px 100px 100px 80px"
      phone={false}
      onToggleComplete={onToggleComplete}
      onOpen={onOpen}
      onQuickUpdate={onQuickUpdate}
      {...over.props}
    />
  )
  return { ...utils, task, onToggleComplete, onOpen, onQuickUpdate }
}

describe('TaskRow', () => {
  test('completing celebrates: the row fades and a burst plays until the row is dropped', () => {
    const { container, rerender, task, onToggleComplete } = renderRow()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Complete Write the report' }))
    const row = container.querySelector('.mytasks-row')
    // The parent flips the task to done optimistically.
    const props = { projectName: 'Alpha', projectOptions: PROJECT_OPTIONS, dueBounds: DUE_BOUNDS, visibleColumns: VISIBLE_COLUMNS, gridTemplateColumns: '44px 1fr', phone: false, onToggleComplete, onOpen: () => {}, onQuickUpdate: () => {} }
    rerender(<TaskRow {...props} task={{ ...task, status: 'done' }} pending open={false} />)
    expect(row.className).toContain('is-completing')
    expect(container.querySelector('.complete-burst')).toBeTruthy()
    // A failed completion rolls back to open and ends the celebration.
    rerender(<TaskRow {...props} task={task} pending={false} open={false} />)
    expect(row.className).not.toContain('is-completing')
    expect(container.querySelector('.complete-burst')).toBe(null)
  })

  test('renders the title, due label, and priority', () => {
    renderRow()
    expect(screen.getByText('Write the report')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Change due date for Write the report' }).textContent).toBe('Today')
    expect(screen.getByRole('button', { name: 'Change priority for Write the report' }).textContent).toBe('High')
  })

  test('clicking the row opens the task, but clicking the complete circle does not', () => {
    const { onOpen, onToggleComplete, task } = renderRow()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Complete Write the report' }))
    expect(onToggleComplete).toHaveBeenCalledWith(task)
    expect(onOpen).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Open Write the report' }))
    expect(onOpen).toHaveBeenCalledWith('t1')
  })

  test('the panel button ending the name cell opens the task once, and the name does not', () => {
    const { onOpen } = renderRow()
    fireEvent.click(screen.getByRole('button', { name: 'Open Write the report' }))
    expect(onOpen).toHaveBeenCalledTimes(1)
    expect(onOpen).toHaveBeenCalledWith('t1')
    onOpen.mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'Rename Write the report' }))
    expect(onOpen).not.toHaveBeenCalled()
  })

  describe('renaming in place', () => {
    const edit = () => {
      fireEvent.click(screen.getByRole('button', { name: 'Rename Write the report' }))
      return screen.getByRole('textbox', { name: 'Task name' })
    }

    test('clicking the name edits it, and Enter saves the new name through the quick update', () => {
      const { onQuickUpdate, onOpen, task } = renderRow()
      const input = edit()
      expect(input.value).toBe('Write the report')
      expect(document.activeElement).toBe(input)
      fireEvent.change(input, { target: { value: '  Write the final report ' } })
      fireEvent.keyDown(input, { key: 'Enter' })
      expect(onQuickUpdate).toHaveBeenCalledWith(task, { title: 'Write the final report' })
      expect(screen.queryByRole('textbox')).toBeNull()
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Rename Write the report' }))
      expect(onOpen).not.toHaveBeenCalled()
    })

    test('clicking away saves, and does not then save twice', () => {
      const { onQuickUpdate } = renderRow()
      const input = edit()
      fireEvent.change(input, { target: { value: 'Write it' } })
      fireEvent.blur(input)
      expect(onQuickUpdate).toHaveBeenCalledTimes(1)
    })

    test('Escape puts the old name back and saves nothing', () => {
      const { onQuickUpdate } = renderRow()
      const input = edit()
      fireEvent.change(input, { target: { value: 'Something else' } })
      fireEvent.keyDown(input, { key: 'Escape' })
      fireEvent.blur(input)
      expect(onQuickUpdate).not.toHaveBeenCalled()
      expect(screen.getByRole('button', { name: 'Rename Write the report' })).toBeTruthy()
    })

    test('an empty or unchanged name saves nothing', () => {
      const { onQuickUpdate } = renderRow()
      let input = edit()
      fireEvent.change(input, { target: { value: '   ' } })
      fireEvent.keyDown(input, { key: 'Enter' })
      input = edit()
      fireEvent.keyDown(input, { key: 'Enter' })
      expect(onQuickUpdate).not.toHaveBeenCalled()
    })

    test('typing in the box does not open the panel, and Enter on the name button starts editing', () => {
      const { onOpen } = renderRow()
      const button = screen.getByRole('button', { name: 'Rename Write the report' })
      fireEvent.click(button, { detail: 0 })
      const input = screen.getByRole('textbox', { name: 'Task name' })
      // No click position: the caret goes to the end.
      expect(input.selectionStart).toBe('Write the report'.length)
      fireEvent.click(input)
      fireEvent.keyDown(input, { key: 'a' })
      expect(onOpen).not.toHaveBeenCalled()
    })

    test('Enter that confirms an IME candidate does not save; the Enter after the composition does', () => {
      const { onQuickUpdate, task } = renderRow()
      const input = edit()
      fireEvent.compositionStart(input)
      fireEvent.change(input, { target: { value: 'ni' } })
      fireEvent.keyDown(input, { key: 'Enter', isComposing: true, keyCode: 229 })
      expect(screen.getByRole('textbox', { name: 'Task name' })).toBeTruthy()
      expect(onQuickUpdate).not.toHaveBeenCalled()
      fireEvent.keyDown(input, { key: 'Escape', isComposing: true, keyCode: 229 })
      expect(screen.getByRole('textbox', { name: 'Task name' })).toBeTruthy()
      fireEvent.change(input, { target: { value: 'Done title' } })
      fireEvent.compositionEnd(input)
      fireEvent.keyDown(input, { key: 'Enter' })
      expect(onQuickUpdate).toHaveBeenCalledWith(task, { title: 'Done title' })
    })

    test('a task being saved cannot be renamed, and a task from a third party can', () => {
      renderRow({ props: { pending: true } })
      expect(screen.getByRole('button', { name: 'Rename Write the report' }).disabled).toBe(true)
      cleanup()
      renderRow({ task: { untrusted_text: true } })
      expect(screen.getByRole('button', { name: 'Rename Write the report' }).disabled).toBe(false)
    })
  })

  test('a click on the empty part of the row opens the task too', () => {
    const { container, onOpen } = renderRow()
    fireEvent.click(container.querySelector('.mytasks-row'))
    expect(onOpen).toHaveBeenCalledWith('t1')
  })

  test('a done task shows a filled circle labelled to reopen it', () => {
    renderRow({ task: { status: 'done' } })
    const box = screen.getByRole('checkbox', { name: 'Reopen Write the report' })
    expect(box.getAttribute('aria-checked')).toBe('true')
  })

  test('the complete circle is disabled while a toggle is pending', () => {
    renderRow({ props: { pending: true } })
    expect(screen.getByRole('checkbox', { name: 'Complete Write the report' }).disabled).toBe(true)
  })

  test('picking Tomorrow from the due date menu updates the due date', () => {
    const { onQuickUpdate, task } = renderRow()
    fireEvent.click(screen.getByRole('button', { name: 'Change due date for Write the report' }))
    fireEvent.click(screen.getByRole('button', { name: 'Tomorrow' }))
    expect(onQuickUpdate).toHaveBeenCalledWith(task, { dueAt: DUE_BOUNDS.tomorrow })
  })

  test('picking a priority from its menu updates the priority', () => {
    const { onQuickUpdate, task } = renderRow()
    fireEvent.click(screen.getByRole('button', { name: 'Change priority for Write the report' }))
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Low' }))
    expect(onQuickUpdate).toHaveBeenCalledWith(task, { priority: 'low' })
  })

  test('picking a project from its menu updates the project and clears the section', () => {
    const { onQuickUpdate, task } = renderRow()
    fireEvent.click(screen.getByRole('button', { name: 'Change project for Write the report' }))
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Beta' }))
    expect(onQuickUpdate).toHaveBeenCalledWith(task, { projectId: 'p2', sectionId: null })
  })

  test('an untrusted title is shown as literal text, never as markup', () => {
    const { container } = renderRow({ task: { title: '<img src=x onerror=alert(1)>', untrustedText: true } })
    expect(container.querySelector('img')).toBeNull()
    expect(screen.getByText('<img src=x onerror=alert(1)>')).toBeTruthy()
  })
})

describe('TaskRow due time', () => {
  test('the Due date cell shows the day and the time, with the whole of it in the title', () => {
    renderRow({ task: { dueAt: '2026-09-29T09:00' } })
    const cell = screen.getByRole('button', { name: 'Change due date for Write the report' })
    expect(cell.textContent).toMatch(/^Today 9:00\sAM$/)
    expect(cell.getAttribute('title')).toBe(cell.textContent)
  })

  test('the phone chip keeps the day and the time as two words that wrap apart', () => {
    renderRow({ task: { dueAt: '2026-09-30T14:30' }, props: { phone: true } })
    const cell = screen.getByRole('button', { name: 'Change due date for Write the report' })
    const chip = cell.querySelector('.due-chip')
    expect(chip.className).toContain('has-time')
    expect([...chip.children].map((c) => c.textContent)).toEqual(['Tomorrow', expect.stringMatching(/^2:30\sPM$/)])
  })

  test('a quick pick from the cell keeps the time', () => {
    const { onQuickUpdate, task } = renderRow({ task: { dueAt: '2026-09-29T09:00' } })
    fireEvent.click(screen.getByRole('button', { name: 'Change due date for Write the report' }))
    fireEvent.click(screen.getByRole('button', { name: 'Tomorrow' }))
    expect(onQuickUpdate).toHaveBeenCalledWith(task, { dueAt: `${DUE_BOUNDS.tomorrow}T09:00` })
  })
})

describe('TaskRow repeat from the due date picker', () => {
  const api = { previewRecurrence: vi.fn().mockResolvedValue({ dates: [] }) }

  test('a Repeats choice saves the rule through the quick update', () => {
    const { onQuickUpdate, task } = renderRow({ props: { api } })
    fireEvent.click(screen.getByRole('button', { name: 'Change due date for Write the report' }))
    fireEvent.click(screen.getByRole('button', { name: 'Repeat' }))
    fireEvent.change(screen.getByLabelText('Repeats'), { target: { value: 'weekly' } })
    expect(onQuickUpdate).toHaveBeenCalledWith(task, { recurrence: 'FREQ=WEEKLY;BYDAY=TU' })
  })

  test('a new day keeps the days of the repeat the task already has', () => {
    const { onQuickUpdate, task } = renderRow({ task: { recurrence: 'FREQ=WEEKLY;BYDAY=TU' }, props: { api } })
    fireEvent.click(screen.getByRole('button', { name: /^Change due date for Write the report, repeats / }))
    fireEvent.click(screen.getByRole('button', { name: 'Tomorrow' }))
    expect(onQuickUpdate).toHaveBeenCalledTimes(1)
    expect(onQuickUpdate).toHaveBeenCalledWith(task, { dueAt: DUE_BOUNDS.tomorrow })
  })

  test('a new day moves a weekly repeat just chosen with it in one update', () => {
    const { onQuickUpdate, task } = renderRow({ props: { api } })
    fireEvent.click(screen.getByRole('button', { name: 'Change due date for Write the report' }))
    fireEvent.click(screen.getByRole('button', { name: 'Repeat' }))
    fireEvent.change(screen.getByLabelText('Repeats'), { target: { value: 'weekly' } })
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    fireEvent.click(screen.getByRole('button', { name: 'Tomorrow' }))
    expect(onQuickUpdate).toHaveBeenLastCalledWith(task, { dueAt: DUE_BOUNDS.tomorrow, recurrence: 'FREQ=WEEKLY;BYDAY=WE' })
  })

  test('a repeat on a task with no date gives it today', () => {
    const { onQuickUpdate, task } = renderRow({ task: { dueAt: null }, props: { api } })
    fireEvent.click(screen.getByRole('button', { name: 'Change due date for Write the report' }))
    fireEvent.click(screen.getByRole('button', { name: 'Repeat' }))
    fireEvent.change(screen.getByLabelText('Repeats'), { target: { value: 'daily' } })
    expect(onQuickUpdate).toHaveBeenCalledWith(task, { recurrence: 'daily', dueAt: DUE_BOUNDS.today })
  })
})

describe('TaskTree subtasks', () => {
  const parent = baseTask({ id: 'p', title: 'Plan the trip' })
  const tasks = [
    parent,
    baseTask({ id: 's2', title: 'Book the hotel', parentId: 'p', position: 2 }),
    baseTask({ id: 's1', title: 'Book the train', parentId: 'p', position: 1 }),
    baseTask({ id: 'x', title: 'Unrelated' }),
  ]

  function renderTree(onOpen = vi.fn()) {
    render(
      <TaskTree
        task={parent}
        subtasksByParent={indexSubtasks(tasks)}
        projectNameById={new Map([['p1', 'Alpha']])}
        pendingIds={new Set()}
        openTaskId={null}
        projectOptions={PROJECT_OPTIONS}
        dueBounds={DUE_BOUNDS}
        visibleColumns={VISIBLE_COLUMNS}
        gridTemplateColumns="44px 1fr 100px 100px 100px 80px"
        phone={false}
        onToggleComplete={vi.fn()}
        onOpen={onOpen}
        onQuickUpdate={vi.fn()}
      />
    )
    return { onOpen }
  }

  test('indexSubtasks groups by parent in the parent\'s order', () => {
    const index = indexSubtasks(tasks)
    expect(index.get('p').map((t) => t.id)).toEqual(['s1', 's2'])
    expect(index.has('x')).toBe(false)
  })

  test('a task with open subtasks shows their count, and the count shows them under it', () => {
    const { onOpen } = renderTree()
    const toggle = screen.getByRole('button', { name: '2 open subtasks of Plan the trip' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(toggle.textContent).toBe('2')
    expect(screen.queryByRole('button', { name: 'Open Book the train' })).toBeNull()
    fireEvent.click(toggle)
    expect(onOpen).not.toHaveBeenCalled()
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    const rows = screen.getAllByRole('button', { name: /^Open / }).map((r) => r.getAttribute('aria-label'))
    expect(rows).toEqual(['Open Plan the trip', 'Open Book the train', 'Open Book the hotel'])
    // A subtask row has its own check, and opens its own task.
    expect(screen.getByRole('checkbox', { name: 'Complete Book the train' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Open Book the train' }))
    expect(onOpen).toHaveBeenCalledWith('s1')
    fireEvent.click(toggle)
    expect(screen.queryByRole('button', { name: 'Open Book the train' })).toBeNull()
  })

  test('a task with no open subtasks shows no count', () => {
    renderRow()
    expect(screen.queryByRole('button', { name: /open subtask/ })).toBeNull()
  })

  test('Waiting stays beside the name, outside the part a long name shortens', () => {
    renderRow({ task: { status: 'waiting' } })
    const waiting = screen.getByText('Waiting')
    // In the group that follows the name (with the subtask count), not inside the name button.
    expect(waiting.parentElement.className).toBe('mytasks-name-meta')
    expect(waiting.closest('.mytasks-name-grid')).not.toBeNull()
    expect(waiting.closest('.mytasks-name-body')).not.toBeNull()
    expect(waiting.closest('.mytasks-title')).toBeNull()
  })
})

describe('TaskTree Add subtask row', () => {
  const sub = baseTask({ id: 's1', title: 'Book the train', parentId: 'p', position: 1 })

  function renderTree({ parent = baseTask({ id: 'p', title: 'Plan the trip' }), onAddSubtask = vi.fn().mockResolvedValue(undefined), handleColumn = false } = {}) {
    render(
      <TaskTree
        task={parent}
        subtasksByParent={indexSubtasks([parent, sub])}
        projectNameById={new Map([['p1', 'Alpha']])}
        pendingIds={new Set()}
        openTaskId={null}
        projectOptions={PROJECT_OPTIONS}
        dueBounds={DUE_BOUNDS}
        visibleColumns={VISIBLE_COLUMNS}
        gridTemplateColumns="44px 1fr 100px 100px 100px 80px"
        phone={false}
        handleColumn={handleColumn}
        onToggleComplete={vi.fn()}
        onOpen={vi.fn()}
        onQuickUpdate={vi.fn()}
        onAddSubtask={onAddSubtask}
      />
    )
    return { onAddSubtask, parent }
  }

  const expand = () => fireEvent.click(screen.getByRole('button', { name: '1 open subtask of Plan the trip' }))
  const addButton = () => screen.queryByRole('button', { name: 'Add subtask to Plan the trip' })

  test('the row shows only while the subtasks are shown, and names the parent', () => {
    renderTree()
    expect(addButton()).toBeNull()
    expand()
    expect(addButton()).toBeTruthy()
    expect(addButton().textContent).toBe('Add subtask')
    fireEvent.click(screen.getByRole('button', { name: '1 open subtask of Plan the trip' }))
    expect(addButton()).toBeNull()
  })

  // A click away saves and closes the box; the row stays mounted, so the box opened again must
  // take a second subtask (not stay read-only from the first save).
  test('after a save by clicking away, the box opened again adds another', async () => {
    const outside = document.createElement('button')
    outside.textContent = 'Elsewhere'
    document.body.appendChild(outside)
    try {
      const { onAddSubtask, parent } = renderTree()
      expand()
      fireEvent.click(addButton())
      const box = screen.getByRole('textbox', { name: 'New subtask of Plan the trip' })
      fireEvent.change(box, { target: { value: 'Pack the charger' } })
      fireEvent.pointerDown(outside)
      act(() => { outside.focus() })
      fireEvent.pointerUp(outside)
      await waitFor(() => expect(onAddSubtask).toHaveBeenCalledWith(parent, 'Pack the charger'))
      await waitFor(() => expect(addButton()).toBeTruthy())
      fireEvent.click(addButton())
      const next = screen.getByRole('textbox', { name: 'New subtask of Plan the trip' })
      expect(next.readOnly).toBe(false)
      fireEvent.change(next, { target: { value: 'Print the tickets' } })
      fireEvent.keyDown(next, { key: 'Enter' })
      await waitFor(() => expect(onAddSubtask).toHaveBeenCalledWith(parent, 'Print the tickets'))
    } finally {
      outside.remove()
    }
  })

  // Android puts the soft keyboard away when a focused box turns read-only, so the box stays
  // editable while a subtask saves, and a name typed meanwhile is kept for the next Enter.
  test('the box stays editable while a subtask saves, and keeps what was typed meanwhile', async () => {
    let finish
    const onAddSubtask = vi.fn(() => new Promise((resolve) => { finish = resolve }))
    const { parent } = renderTree({ onAddSubtask })
    expand()
    fireEvent.click(addButton())
    const box = screen.getByRole('textbox', { name: 'New subtask of Plan the trip' })
    fireEvent.change(box, { target: { value: 'Pack the charger' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(onAddSubtask).toHaveBeenCalledWith(parent, 'Pack the charger')
    expect(box.readOnly).toBe(false)
    fireEvent.change(box, { target: { value: 'Print the tickets' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(onAddSubtask).toHaveBeenCalledTimes(1)
    await act(async () => { finish() })
    expect(box.value).toBe('Print the tickets')
    expect(document.activeElement).toBe(box)
  })

  // A click away starts a save; while it waits the box is editable, so a second name can be typed
  // there and the box left by a click again. That second name is saved once the first settles,
  // never dropped by the first save closing the box (review on #183).
  test('a name typed while a click-away save waits, then left by a click, is saved after it', async () => {
    const outside = document.createElement('button')
    outside.textContent = 'Elsewhere'
    document.body.appendChild(outside)
    const clickAway = () => {
      fireEvent.pointerDown(outside)
      act(() => { outside.focus() })
      fireEvent.pointerUp(outside)
    }
    try {
      const finishes = []
      const onAddSubtask = vi.fn(() => new Promise((resolve) => { finishes.push(resolve) }))
      const { parent } = renderTree({ onAddSubtask })
      expand()
      fireEvent.click(addButton())
      const box = screen.getByRole('textbox', { name: 'New subtask of Plan the trip' })
      fireEvent.change(box, { target: { value: 'First task' } })
      clickAway()
      await waitFor(() => expect(onAddSubtask).toHaveBeenCalledWith(parent, 'First task'))
      act(() => { box.focus() })
      fireEvent.change(box, { target: { value: 'Second task' } })
      clickAway()
      await act(async () => { finishes[0]() })
      await waitFor(() => expect(onAddSubtask).toHaveBeenCalledWith(parent, 'Second task'))
      expect(onAddSubtask).toHaveBeenCalledTimes(2)
      await act(async () => { finishes[1]() })
      await waitFor(() => expect(addButton()).toBeTruthy())
    } finally {
      outside.remove()
    }
  })

  // The last way out decides: a click-away save, then a newer name left by Tab, keeps that name as
  // a draft, as Tab always does (review on #183).
  test('a click-away save, then a newer name left by keyboard, keeps that name as a draft', async () => {
    const outside = document.createElement('button')
    outside.textContent = 'Elsewhere'
    document.body.appendChild(outside)
    try {
      const finishes = []
      const onAddSubtask = vi.fn(() => new Promise((resolve) => { finishes.push(resolve) }))
      renderTree({ onAddSubtask })
      expand()
      fireEvent.click(addButton())
      const box = screen.getByRole('textbox', { name: 'New subtask of Plan the trip' })
      fireEvent.change(box, { target: { value: 'First task' } })
      fireEvent.pointerDown(outside)
      act(() => { outside.focus() })
      fireEvent.pointerUp(outside)
      fireEvent.click(outside)
      await waitFor(() => expect(onAddSubtask).toHaveBeenCalledTimes(1))
      act(() => { box.focus() })
      fireEvent.change(box, { target: { value: 'Second task' } })
      act(() => { outside.focus() })
      await act(async () => { finishes[0]() })
      await act(async () => {})
      expect(onAddSubtask).toHaveBeenCalledTimes(1)
      expect(box.value).toBe('Second task')
      expect(screen.getByRole('textbox', { name: 'New subtask of Plan the trip' })).toBe(box)
    } finally {
      outside.remove()
    }
  })

  // Each save scrolls the open box into view, so on a phone it stays above the keyboard. A save
  // that lands after Esc, with the owner gone elsewhere, must not pull the page back to the row
  // (review on #183).
  test('a save scrolls the open box into view, but not once Esc has closed it and focus moved on', async () => {
    const outside = document.createElement('button')
    outside.textContent = 'Elsewhere'
    document.body.appendChild(outside)
    const scroll = vi.fn()
    Element.prototype.scrollIntoView = scroll
    try {
      const finishes = []
      const onAddSubtask = vi.fn(() => new Promise((resolve) => { finishes.push(resolve) }))
      renderTree({ onAddSubtask })
      expand()
      fireEvent.click(addButton())
      const box = screen.getByRole('textbox', { name: 'New subtask of Plan the trip' })
      fireEvent.change(box, { target: { value: 'Pack the charger' } })
      fireEvent.keyDown(box, { key: 'Enter' })
      await act(async () => { finishes[0]() })
      expect(scroll).toHaveBeenCalledTimes(1)

      fireEvent.change(box, { target: { value: 'Print the tickets' } })
      fireEvent.keyDown(box, { key: 'Enter' })
      fireEvent.keyDown(box, { key: 'Escape' })
      act(() => { outside.focus() })
      await act(async () => { finishes[1]() })
      expect(onAddSubtask).toHaveBeenCalledTimes(2)
      expect(scroll).toHaveBeenCalledTimes(1)
    } finally {
      delete Element.prototype.scrollIntoView
      outside.remove()
    }
  })

  test('no row under an inbox task', () => {
    renderTree({ parent: baseTask({ id: 'p', title: 'Plan the trip', status: 'inbox' }) })
    expand()
    expect(screen.getByRole('button', { name: 'Open Book the train' })).toBeTruthy()
    expect(addButton()).toBeNull()
  })

  test('Enter adds under the parent and keeps the box open; Esc discards', async () => {
    const { onAddSubtask, parent } = renderTree()
    expand()
    fireEvent.click(addButton())
    const box = screen.getByRole('textbox', { name: 'New subtask of Plan the trip' })
    expect(document.activeElement).toBe(box)
    fireEvent.change(box, { target: { value: 'Pack the bags' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => expect(onAddSubtask).toHaveBeenCalledWith(parent, 'Pack the bags'))
    await waitFor(() => expect(box.value).toBe(''))
    expect(screen.getByRole('textbox', { name: 'New subtask of Plan the trip' })).toBe(box)
    fireEvent.change(box, { target: { value: 'never added' } })
    fireEvent.keyDown(box, { key: 'Escape' })
    expect(screen.queryByRole('textbox', { name: 'New subtask of Plan the trip' })).toBeNull()
    expect(onAddSubtask).toHaveBeenCalledTimes(1)
    expect(addButton()).toBeTruthy()
  })

  test('a press beside the box keeps it in use, so going elsewhere next still adds the name, once', async () => {
    const { onAddSubtask, parent } = renderTree()
    expand()
    fireEvent.click(addButton())
    const box = () => screen.getByRole('textbox', { name: 'New subtask of Plan the trip' })
    fireEvent.change(box(), { target: { value: 'Pack the bags' } })
    const row = box().closest('.add-subtask-row')
    // A browser moves focus on mousedown unless it is prevented.
    fireEvent.pointerDown(row)
    expect(fireEvent.mouseDown(row)).toBe(false)
    fireEvent.pointerUp(row)
    fireEvent.click(row)
    expect(document.activeElement).toBe(box())
    expect(fireEvent.mouseDown(box())).toBe(true)

    fireEvent.pointerDown(document.body)
    act(() => box().blur())
    fireEvent.pointerUp(document.body)
    await waitFor(() => expect(onAddSubtask).toHaveBeenCalledWith(parent, 'Pack the bags'))
    expect(onAddSubtask).toHaveBeenCalledTimes(1)
  })

  test('a failed create shows why and keeps the typed title', async () => {
    renderTree({ onAddSubtask: vi.fn().mockRejectedValue(new Error('Server said no')) })
    expand()
    fireEvent.click(addButton())
    const box = screen.getByRole('textbox', { name: 'New subtask of Plan the trip' })
    fireEvent.change(box, { target: { value: 'Pack the bags' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    await screen.findByText('Server said no')
    expect(box.value).toBe('Pack the bags')
  })

  test('why a create failed can be selected, and a click elsewhere after that still adds the name, once', async () => {
    const onAddSubtask = vi.fn().mockRejectedValueOnce(new Error('Server said no')).mockResolvedValue(undefined)
    const { parent } = renderTree({ onAddSubtask })
    expand()
    fireEvent.click(addButton())
    const box = screen.getByRole('textbox', { name: 'New subtask of Plan the trip' })
    fireEvent.change(box, { target: { value: 'Pack the bags' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    const why = await screen.findByText('Server said no')
    // The press is the browser's to select with, and focus goes to the words.
    fireEvent.pointerDown(why)
    expect(fireEvent.mouseDown(why)).toBe(true)
    act(() => why.focus())
    fireEvent.pointerUp(why)
    fireEvent.click(why)
    expect(document.activeElement).toBe(why)
    expect(onAddSubtask).toHaveBeenCalledTimes(1)

    fireEvent.pointerDown(document.body)
    act(() => why.blur())
    fireEvent.pointerUp(document.body)
    await waitFor(() => expect(onAddSubtask).toHaveBeenCalledTimes(2))
    expect(onAddSubtask).toHaveBeenLastCalledWith(parent, 'Pack the bags')
  })

  test('Enter with why a create failed selected tries again from the box, which keeps focus', async () => {
    const saves = []
    const onAddSubtask = vi.fn(() => new Promise((resolve, reject) => { saves.push({ resolve, reject }) }))
    renderTree({ onAddSubtask })
    expand()
    fireEvent.click(addButton())
    const box = screen.getByRole('textbox', { name: 'New subtask of Plan the trip' })
    const failAndSelect = async () => {
      await act(async () => { saves.at(-1).reject(new Error('Server said no')) })
      const why = screen.getByText('Server said no')
      act(() => why.focus())
      return why
    }
    fireEvent.change(box, { target: { value: 'Pack the bags' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    fireEvent.keyDown(await failAndSelect(), { key: 'Enter' })
    expect(onAddSubtask).toHaveBeenCalledTimes(2)
    expect(document.activeElement).toBe(box)
    fireEvent.keyDown(await failAndSelect(), { key: 'Enter' })
    expect(document.activeElement).toBe(box)

    // Added: the box is empty and ready for the next one.
    await act(async () => { saves.at(-1).resolve() })
    expect(document.activeElement).toBe(box)
    expect(box.value).toBe('')

    // Failed again: Esc still discards the name.
    fireEvent.change(box, { target: { value: 'Book the hotel' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    fireEvent.keyDown(await failAndSelect(), { key: 'Enter' })
    await act(async () => { saves.at(-1).reject(new Error('Server said no')) })
    expect(document.activeElement).toBe(box)
    fireEvent.keyDown(document.activeElement, { key: 'Escape' })
    expect(screen.queryByRole('textbox', { name: 'New subtask of Plan the trip' })).toBeNull()
    expect(document.activeElement).toBe(addButton())
  })

  test('Esc with why a create failed selected discards the name, and no later click adds it', async () => {
    const onAddSubtask = vi.fn().mockRejectedValue(new Error('Server said no'))
    renderTree({ onAddSubtask })
    expand()
    fireEvent.click(addButton())
    const box = screen.getByRole('textbox', { name: 'New subtask of Plan the trip' })
    fireEvent.change(box, { target: { value: 'Pack the bags' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    const why = await screen.findByText('Server said no')
    act(() => why.focus())
    fireEvent.keyDown(why, { key: 'Escape' })
    expect(screen.queryByRole('textbox', { name: 'New subtask of Plan the trip' })).toBeNull()
    expect(screen.queryByText('Server said no')).toBeNull()
    expect(document.activeElement).toBe(addButton())

    fireEvent.pointerDown(document.body)
    act(() => addButton().blur())
    fireEvent.pointerUp(document.body)
    fireEvent.click(document.body)
    await act(async () => {})
    expect(onAddSubtask).toHaveBeenCalledTimes(1)
  })

  test('leaving it empty closes it', () => {
    renderTree()
    expand()
    fireEvent.click(addButton())
    fireEvent.blur(screen.getByRole('textbox', { name: 'New subtask of Plan the trip' }))
    expect(addButton()).toBeTruthy()
  })
})

describe('TaskRow under the manual sort', () => {
  test('a top-level row leads with its handle, or an empty cell when it has none', () => {
    const { container, rerender } = renderRow({ props: { handleColumn: true, gridTemplateColumns: '44px 44px 1fr 100px 100px 100px 80px' } })
    const row = container.firstChild
    expect(row.children[0].getAttribute('aria-hidden')).toBe('true')
    expect(row.children[1].getAttribute('role')).toBe('checkbox')
    expect(row.children[2].className).toBe('mytasks-name')
    expect(row.children[2].style.gridColumn).toBe('')
    expect(row.className).not.toContain('is-nested')
    rerender(
      <TaskRow
        task={baseTask()}
        projectName="Alpha"
        projectOptions={PROJECT_OPTIONS}
        dueBounds={DUE_BOUNDS}
        visibleColumns={VISIBLE_COLUMNS}
        gridTemplateColumns="44px 44px 1fr 100px 100px 100px 80px"
        onToggleComplete={() => {}}
        onOpen={() => {}}
        onQuickUpdate={() => {}}
        handleColumn
        reorder={{ index: 0, count: 2, onPointerDown: () => {}, onMove: () => {}, wasDrag: () => false }}
      />
    )
    expect(screen.getByRole('button', { name: 'Reorder Write the report' })).toBe(container.firstChild.children[0])
  })

  test('a subtask row under its parent has no handle cell: its name takes that column as well', () => {
    const { container } = renderRow({ props: { handleColumn: true, depth: 1, gridTemplateColumns: '44px 44px 1fr 100px 100px 100px 80px' } })
    const row = container.firstChild
    expect(row.className).toContain('is-nested')
    expect(row.children[0].getAttribute('aria-hidden')).toBe('true')
    expect(row.children[1].className).toBe('mytasks-name')
    expect(row.children[1].style.gridColumn).toBe('2 / span 2')
    // The check is inside the name cell, as on any subtask row.
    expect(row.children[1].contains(screen.getByRole('checkbox', { name: 'Complete Write the report' }))).toBe(true)
  })

  test('without the manual sort a subtask row is as it was', () => {
    const { container } = renderRow({ props: { depth: 1 } })
    const row = container.firstChild
    expect(row.children[0].getAttribute('aria-hidden')).toBe('true')
    expect(row.children[1].className).toBe('mytasks-name')
    expect(row.children[1].style.gridColumn).toBe('')
  })
})

describe('TaskRow context menu', () => {
  function openMenu() {
    const utils = renderRow({ task: { dueAt: '2026-09-29T09:30' } })
    const row = utils.container.querySelector('.mytasks-row')
    const notPrevented = fireEvent.contextMenu(row, { clientX: 40, clientY: 30 })
    return { ...utils, row, notPrevented }
  }

  test('right-click replaces the browser menu with the task menu', () => {
    const { notPrevented } = openMenu()
    expect(notPrevented).toBe(false)
    expect(screen.getByRole('menu', { name: 'Actions for Write the report' })).toBeTruthy()
    for (const name of ['Open task', 'Complete', 'Today', 'Tomorrow', 'No due date']) {
      expect(screen.getByRole('menuitem', { name })).toBeTruthy()
    }
    expect(screen.getByRole('menuitemradio', { name: 'High' }).getAttribute('aria-checked')).toBe('true')
  })

  test('Open task, Complete, due and priority items call the row handlers and close the menu', () => {
    const { row, onOpen, onToggleComplete, onQuickUpdate, task } = openMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Tomorrow' }))
    // The time of day stays.
    expect(onQuickUpdate).toHaveBeenCalledWith(task, { dueAt: `${DUE_BOUNDS.tomorrow}T09:30` })
    expect(screen.queryByRole('menu')).toBeNull()

    fireEvent.contextMenu(row)
    fireEvent.click(screen.getByRole('menuitem', { name: 'No due date' }))
    expect(onQuickUpdate).toHaveBeenCalledWith(task, { dueAt: null })

    fireEvent.contextMenu(row)
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Urgent' }))
    expect(onQuickUpdate).toHaveBeenCalledWith(task, { priority: 'urgent' })

    fireEvent.contextMenu(row)
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Beta' }))
    expect(onQuickUpdate).toHaveBeenCalledWith(task, { projectId: 'p2', sectionId: null })

    fireEvent.contextMenu(row)
    fireEvent.click(screen.getByRole('menuitem', { name: 'Complete' }))
    expect(onToggleComplete).toHaveBeenCalledWith(task)

    fireEvent.contextMenu(row)
    fireEvent.click(screen.getByRole('menuitem', { name: 'Open task' }))
    expect(onOpen).toHaveBeenCalledWith('t1')
  })

  test('a done task offers Reopen, and Complete is disabled while the task is pending', () => {
    const { rerender, container, task } = renderRow({ task: { status: 'done' } })
    fireEvent.contextMenu(container.querySelector('.mytasks-row'))
    expect(screen.getByRole('menuitem', { name: 'Reopen' })).toBeTruthy()
    cleanup()
    renderRow({ props: { pending: true } })
    fireEvent.contextMenu(document.querySelector('.mytasks-row'))
    expect(screen.getByRole('menuitem', { name: 'Complete' }).disabled).toBe(true)
    void rerender
    void task
  })

  test('Shift+F10 and the ContextMenu key open it, and Esc closes it and returns focus', () => {
    const { container } = renderRow()
    const open = container.querySelector('.mytasks-open')
    open.focus()
    fireEvent.keyDown(open, { key: 'F10', shiftKey: true })
    expect(screen.getByRole('menu')).toBeTruthy()
    fireEvent.keyDown(document.activeElement, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(open)

    fireEvent.keyDown(open, { key: 'ContextMenu' })
    expect(screen.getByRole('menu')).toBeTruthy()
    // F10 without Shift does nothing.
    cleanup()
    const second = renderRow()
    fireEvent.keyDown(second.container.querySelector('.mytasks-open'), { key: 'F10' })
    expect(screen.queryByRole('menu')).toBeNull()
  })

  test('arrow keys move through the items', () => {
    openMenu()
    const items = screen.getAllByRole('menuitem')
    items[0].focus()
    fireEvent.keyDown(items[0], { key: 'ArrowDown' })
    expect(document.activeElement).toBe(items[1])
  })

  test('the browser menu stays while the name is renamed in place', () => {
    const { container } = renderRow()
    fireEvent.click(screen.getByRole('button', { name: 'Rename Write the report' }))
    const input = screen.getByRole('textbox', { name: 'Task name' })
    expect(fireEvent.contextMenu(input)).toBe(true)
    fireEvent.keyDown(input, { key: 'F10', shiftKey: true })
    expect(screen.queryByRole('menu')).toBeNull()
    void container
  })
})
