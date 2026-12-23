import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import NewTaskSheet from './NewTaskSheet'
import { getDueBounds } from './dueDates'
import { weekdayOf } from './recurrenceRules'

const PROJECTS = [{ id: 'p1', name: 'Alpha' }]

// The weekday button's name in the repeat builder for a YYYY-MM-DD: "Monday".
function weekdayName(iso) {
  return new Date(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)) - 1, Number(iso.slice(8, 10))).toLocaleDateString('en-US', { weekday: 'long' })
}

// The clock is pinned to a mid-month weekday: the date step's calendar shows the current month,
// so on the last day of a month "tomorrow" has no cell and the tests below went stale. Only Date
// is faked, so waitFor and focus timers keep running.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(2026, 9, 21, 10, 0, 0))
  sessionStorage.clear()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

function renderSheet(props = {}) {
  const onCreate = vi.fn().mockResolvedValue(undefined)
  const onClose = vi.fn()
  const utils = render(<NewTaskSheet open onClose={onClose} onCreate={onCreate} projects={PROJECTS} {...props} />)
  return { ...utils, onCreate, onClose }
}

describe('NewTaskSheet', () => {
  test('renders nothing while closed', () => {
    render(<NewTaskSheet open={false} onClose={() => {}} onCreate={() => {}} />)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  test('focuses the title and creates with the chosen date, project, and notes', async () => {
    const { onCreate } = renderSheet()
    const title = screen.getByRole('textbox', { name: 'New task name' })
    expect(document.activeElement).toBe(title)
    fireEvent.change(title, { target: { value: '  Call the vet ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Tomorrow' }))
    fireEvent.change(screen.getByRole('combobox', { name: 'Project' }), { target: { value: 'p1' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'Notes' }), { target: { value: 'ask about teeth' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1))
    expect(onCreate).toHaveBeenCalledWith({
      title: 'Call the vet',
      dueAt: getDueBounds().tomorrow,
      projectId: 'p1',
      notes: 'ask about teeth',
    })
  })

  test('a share seeds the fields, shows the link, and sends it as sourceUrl', async () => {
    const { onCreate } = renderSheet({
      initial: { title: 'Great read', notes: 'worth a look', sourceUrl: 'https://example.com/post/1?x=2' },
    })
    expect(screen.getByRole('textbox', { name: 'New task name' }).value).toBe('Great read')
    expect(screen.getByRole('textbox', { name: 'Notes' }).value).toBe('worth a look')
    const line = screen.getByText('Link: example.com/post/1')
    expect(line.getAttribute('title')).toBe('https://example.com/post/1?x=2')
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(onCreate).toHaveBeenCalledWith({
      title: 'Great read', dueAt: getDueBounds().today, notes: 'worth a look', sourceUrl: 'https://example.com/post/1?x=2',
    }))
  })

  test('without a share there is no link line and no sourceUrl key', async () => {
    const { onCreate } = renderSheet()
    expect(screen.queryByText(/^Link:/)).toBeNull()
    fireEvent.change(screen.getByRole('textbox', { name: 'New task name' }), { target: { value: 'Plain' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1))
    expect('sourceUrl' in onCreate.mock.calls[0][0]).toBe(false)
  })

  test('Enter in the title submits, and Today is the default', async () => {
    const { onCreate } = renderSheet()
    const title = screen.getByRole('textbox', { name: 'New task name' })
    fireEvent.change(title, { target: { value: 'Quick one' } })
    expect(screen.getByRole('button', { name: 'Today' }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('button', { name: 'No date' }).getAttribute('aria-pressed')).toBe('false')
    fireEvent.submit(title.closest('form'))
    await waitFor(() => expect(onCreate).toHaveBeenCalledWith({ title: 'Quick one', dueAt: getDueBounds().today }))
  })

  test('No date is one tap from the default, and is what is sent', async () => {
    const { onCreate } = renderSheet()
    fireEvent.change(screen.getByRole('textbox', { name: 'New task name' }), { target: { value: 'Some day' } })
    fireEvent.click(screen.getByRole('button', { name: 'No date' }))
    expect(screen.getByRole('button', { name: 'Today' }).getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(onCreate).toHaveBeenCalledWith({ title: 'Some day', dueAt: null }))
  })

  test('Pick a date opens the calendar, and a day picked there is shown and unpresses the chips', () => {
    renderSheet()
    fireEvent.change(screen.getByRole('textbox', { name: 'New task name' }), { target: { value: 'Dentist' } })
    fireEvent.click(screen.getByRole('button', { name: 'Pick a date' }))
    expect(screen.getByRole('heading', { name: 'When is it due?' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Next month' }))
    const day = screen.getAllByRole('button').find((b) => b.dataset.date?.endsWith('-15'))
    fireEvent.click(day)
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Create' }))
    expect(screen.getByRole('button', { name: 'Today' }).getAttribute('aria-pressed')).toBe('false')
    expect(screen.getByRole('button', { name: 'No date' }).getAttribute('aria-pressed')).toBe('false')
    expect(screen.queryByRole('button', { name: 'Pick a date' })).toBeNull()
  })

  test('a time added in the date step is shown on the form, kept by a quick date, and sent', async () => {
    const { onCreate } = renderSheet()
    fireEvent.change(screen.getByRole('textbox', { name: 'New task name' }), { target: { value: 'Dentist' } })
    fireEvent.click(screen.getByRole('button', { name: 'Pick a date' }))
    fireEvent.click(screen.getByRole('button', { name: 'Add time' }))
    fireEvent.change(screen.getByLabelText('Time'), { target: { value: '14:30' } })
    fireEvent.click(screen.getByRole('button', { name: 'Today' }))
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    const { tomorrow } = getDueBounds()
    expect(screen.getByRole('button', { name: 'Today' }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('button', { name: /2:30\sPM$/ })).toBeTruthy()
    // Reopening the date step starts on the time already chosen.
    fireEvent.click(screen.getByRole('button', { name: /2:30\sPM$/ }))
    expect(screen.getByLabelText('Time').value).toBe('14:30')
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    fireEvent.click(screen.getByRole('button', { name: 'Tomorrow' }))
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(onCreate).toHaveBeenCalledWith({ title: 'Dentist', dueAt: `${tomorrow}T14:30` }))
  })

  test('Esc in the date step goes back to the form and keeps the sheet open', () => {
    const { onClose } = renderSheet()
    fireEvent.change(screen.getByRole('textbox', { name: 'New task name' }), { target: { value: 'Walk' } })
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'New task name' }), { key: 'Enter' })
    expect(screen.getByRole('heading', { name: 'When is it due?' })).toBeTruthy()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole('textbox', { name: 'New task name' }).value).toBe('Walk')
  })

  // The date step's day and the repeat it moves are one draft: Esc drops both, rather than
  // keeping tomorrow's weekday on a task still due today (review on #75).
  test('Esc in the date step drops a repeat moved by a day picked there', async () => {
    const { onCreate } = renderSheet()
    const { today, tomorrow } = getDueBounds()
    fireEvent.change(screen.getByRole('textbox', { name: 'New task name' }), { target: { value: 'Bins out' } })
    fireEvent.click(screen.getByRole('button', { name: 'Today' }))
    fireEvent.change(screen.getByRole('combobox', { name: 'Repeats' }), { target: { value: 'weekly' } })
    fireEvent.click(screen.getByRole('button', { name: 'Pick a date' }))
    fireEvent.click(document.querySelector(`[data-date="${tomorrow}"]`))
    expect(screen.getByRole('button', { name: weekdayName(tomorrow) }).getAttribute('aria-pressed')).toBe('true')
    fireEvent.keyDown(document, { key: 'Escape' })
    // Reopened, the step starts again from the form's date and repeat.
    fireEvent.click(screen.getByRole('button', { name: 'Pick a date' }))
    expect(document.querySelector(`[data-date="${today}"]`).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('button', { name: weekdayName(today) }).getAttribute('aria-pressed')).toBe('true')
    fireEvent.keyDown(document, { key: 'Escape' })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(onCreate).toHaveBeenCalledWith({ title: 'Bins out', dueAt: today, recurrence: `FREQ=WEEKLY;BYDAY=${weekdayOf(today)}` }))
  })

  // Back is leaving the picker, so it keeps the picks, as a click outside does on the desktop.
  test('Back from the date step keeps the day and the repeat that followed it', async () => {
    const { onCreate } = renderSheet()
    const { tomorrow } = getDueBounds()
    fireEvent.change(screen.getByRole('textbox', { name: 'New task name' }), { target: { value: 'Bins out' } })
    fireEvent.click(screen.getByRole('button', { name: 'Today' }))
    fireEvent.change(screen.getByRole('combobox', { name: 'Repeats' }), { target: { value: 'weekly' } })
    fireEvent.click(screen.getByRole('button', { name: 'Pick a date' }))
    fireEvent.click(document.querySelector(`[data-date="${tomorrow}"]`))
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(screen.getByRole('button', { name: 'Tomorrow' }).getAttribute('aria-pressed')).toBe('true')
    expect(onCreate).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(onCreate).toHaveBeenCalledWith({ title: 'Bins out', dueAt: tomorrow, recurrence: `FREQ=WEEKLY;BYDAY=${weekdayOf(tomorrow)}` }))
  })

  test('Done in the date step brings back the day and the repeat that followed it', async () => {
    const { onCreate } = renderSheet()
    const { tomorrow } = getDueBounds()
    fireEvent.change(screen.getByRole('textbox', { name: 'New task name' }), { target: { value: 'Bins out' } })
    fireEvent.click(screen.getByRole('button', { name: 'Today' }))
    fireEvent.change(screen.getByRole('combobox', { name: 'Repeats' }), { target: { value: 'weekly' } })
    fireEvent.click(screen.getByRole('button', { name: 'Pick a date' }))
    fireEvent.click(document.querySelector(`[data-date="${tomorrow}"]`))
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    expect(screen.getByRole('button', { name: 'Tomorrow' }).getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(onCreate).toHaveBeenCalledWith({ title: 'Bins out', dueAt: tomorrow, recurrence: `FREQ=WEEKLY;BYDAY=${weekdayOf(tomorrow)}` }))
  })

  test('a repeat chosen on the form is sent with the task', async () => {
    const { onCreate } = renderSheet()
    fireEvent.change(screen.getByRole('textbox', { name: 'New task name' }), { target: { value: 'Bins out' } })
    fireEvent.click(screen.getByRole('button', { name: 'Today' }))
    fireEvent.change(screen.getByRole('combobox', { name: 'Repeats' }), { target: { value: 'weekly' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(onCreate).toHaveBeenCalledWith({ title: 'Bins out', dueAt: getDueBounds().today, recurrence: `FREQ=WEEKLY;BYDAY=${weekdayOf(getDueBounds().today)}` }))
  })

  // Today, then Custom (today's weekday pressed), then Tomorrow: the rule keeps today's weekday
  // rather than a plain weekly that would follow the new date (review on #66).
  test('a custom weekday stays when the due date changes after it', async () => {
    const { onCreate } = renderSheet()
    fireEvent.change(screen.getByRole('textbox', { name: 'New task name' }), { target: { value: 'Laundry' } })
    fireEvent.click(screen.getByRole('button', { name: 'Today' }))
    fireEvent.change(screen.getByRole('combobox', { name: 'Repeats' }), { target: { value: 'custom' } })
    fireEvent.click(screen.getByRole('button', { name: 'Tomorrow' }))
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(onCreate).toHaveBeenCalled())
    expect(onCreate.mock.calls[0][0]).toMatchObject({ dueAt: getDueBounds().tomorrow, recurrence: `FREQ=WEEKLY;BYDAY=${weekdayOf(getDueBounds().today)}` })
  })

  test('a plain Weekly follows a quick date picked after it', async () => {
    const { onCreate } = renderSheet()
    fireEvent.change(screen.getByRole('textbox', { name: 'New task name' }), { target: { value: 'Bins out' } })
    fireEvent.click(screen.getByRole('button', { name: 'Today' }))
    fireEvent.change(screen.getByRole('combobox', { name: 'Repeats' }), { target: { value: 'weekly' } })
    fireEvent.click(screen.getByRole('button', { name: 'Tomorrow' }))
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(onCreate).toHaveBeenCalled())
    expect(onCreate.mock.calls[0][0]).toMatchObject({ dueAt: getDueBounds().tomorrow, recurrence: `FREQ=WEEKLY;BYDAY=${weekdayOf(getDueBounds().tomorrow)}` })
  })

  test('Custom repeat opens the builder, and the weekdays tapped there make the rule', async () => {
    const { onCreate } = renderSheet()
    fireEvent.change(screen.getByRole('textbox', { name: 'New task name' }), { target: { value: 'Gym' } })
    fireEvent.change(screen.getByRole('combobox', { name: 'Repeats' }), { target: { value: 'custom' } })
    for (const name of ['Monday', 'Wednesday', 'Friday']) {
      const day = screen.getByRole('button', { name })
      if (day.getAttribute('aria-pressed') !== 'true') fireEvent.click(day)
    }
    for (const name of ['Tuesday', 'Thursday', 'Saturday', 'Sunday']) {
      const day = screen.getByRole('button', { name })
      if (day.getAttribute('aria-pressed') === 'true') fireEvent.click(day)
    }
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(onCreate).toHaveBeenCalled())
    expect(onCreate.mock.calls[0][0].recurrence).toBe('FREQ=WEEKLY;BYDAY=MO,WE,FR')
  })

  test('Create stays disabled until there is a title', () => {
    renderSheet()
    expect(screen.getByRole('button', { name: 'Create' }).hasAttribute('disabled')).toBe(true)
    fireEvent.change(screen.getByRole('textbox', { name: 'New task name' }), { target: { value: 'x' } })
    expect(screen.getByRole('button', { name: 'Create' }).hasAttribute('disabled')).toBe(false)
  })

  test('a create that resolves closes the sheet', async () => {
    const { onClose } = renderSheet()
    fireEvent.change(screen.getByRole('textbox', { name: 'New task name' }), { target: { value: 'x' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
  })

  test('a create that resolves after the sheet was closed and reopened leaves the new draft open', async () => {
    let resolveFirst
    const onCreate = vi.fn().mockReturnValueOnce(new Promise((resolve) => { resolveFirst = resolve }))
    const onClose = vi.fn()
    const { rerender } = render(<NewTaskSheet open onClose={onClose} onCreate={onCreate} />)
    fireEvent.change(screen.getByRole('textbox', { name: 'New task name' }), { target: { value: 'Task A' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1))
    rerender(<NewTaskSheet open={false} onClose={onClose} onCreate={onCreate} />)
    rerender(<NewTaskSheet open onClose={onClose} onCreate={onCreate} />)
    fireEvent.change(screen.getByRole('textbox', { name: 'New task name' }), { target: { value: 'Task B' } })
    await act(async () => {
      resolveFirst()
      await Promise.resolve()
    })
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: 'New task' })).toBeTruthy()
    expect(screen.getByRole('textbox', { name: 'New task name' }).value).toBe('Task B')
  })

  test('a create that rejects after the sheet was closed and reopened leaves the new form alone', async () => {
    let rejectFirst
    const onCreate = vi.fn()
      .mockReturnValueOnce(new Promise((resolve, reject) => { rejectFirst = reject }))
      .mockReturnValueOnce(new Promise(() => {}))
    const onClose = vi.fn()
    const { rerender } = render(<NewTaskSheet open onClose={onClose} onCreate={onCreate} />)
    fireEvent.change(screen.getByRole('textbox', { name: 'New task name' }), { target: { value: 'Task A' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1))
    rerender(<NewTaskSheet open={false} onClose={onClose} onCreate={onCreate} />)
    rerender(<NewTaskSheet open onClose={onClose} onCreate={onCreate} />)
    // Task B is itself being saved when A's request fails.
    fireEvent.change(screen.getByRole('textbox', { name: 'New task name' }), { target: { value: 'Task B' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(2))
    expect(screen.getByRole('textbox', { name: 'New task name' }).hasAttribute('disabled')).toBe(true)
    await act(async () => {
      rejectFirst(new Error('Server away'))
      await Promise.resolve()
    })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('textbox', { name: 'New task name' }).hasAttribute('disabled')).toBe(true)
    expect(screen.getByRole('button', { name: 'Create' }).hasAttribute('disabled')).toBe(true)
  })

  test('a failed create shows the error and lets the form be tried again', async () => {
    const { onCreate } = renderSheet()
    onCreate.mockRejectedValueOnce(new Error('Server away'))
    fireEvent.change(screen.getByRole('textbox', { name: 'New task name' }), { target: { value: 'x' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Server away'))
    expect(screen.getByRole('button', { name: 'Create' }).hasAttribute('disabled')).toBe(false)
  })

  test('the error of a failed create is in the stuck foot with the buttons, not in the scrolling fields', async () => {
    const { onCreate, container } = renderSheet()
    onCreate.mockRejectedValueOnce(new Error('Server away'))
    fireEvent.change(screen.getByRole('textbox', { name: 'New task name' }), { target: { value: 'x' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    const alert = await screen.findByRole('alert')
    const foot = container.querySelector('.sheet-foot')
    expect(foot.contains(alert)).toBe(true)
    expect(foot.contains(screen.getByRole('button', { name: 'Create' }))).toBe(true)
    expect(foot.contains(screen.getByRole('button', { name: 'Cancel' }))).toBe(true)
    // Over the buttons.
    expect(alert.compareDocumentPosition(screen.getByRole('button', { name: 'Cancel' })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  describe('the foot measuring', () => {
    let observe
    let heights
    const realRO = globalThis.ResizeObserver

    beforeEach(() => {
      observe = vi.fn()
      heights = { scroll: 0, client: 0 }
      globalThis.ResizeObserver = class { constructor() {} observe(...a) { observe(...a) } disconnect() {} }
      vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(() => heights.scroll)
      vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(() => heights.client)
    })

    afterEach(() => {
      globalThis.ResizeObserver = realRO
      vi.restoreAllMocks()
    })

    test('watches the foot by its border box, so its padding changing is seen', () => {
      const { container } = renderSheet()
      expect(observe).toHaveBeenCalledWith(container.querySelector('.sheet-foot'), { box: 'border-box' })
    })

    test('a refusal can be focused only while it scrolls', async () => {
      heights = { scroll: 400, client: 200 }
      const { onCreate } = renderSheet()
      onCreate.mockRejectedValueOnce(new Error('A very long refusal'))
      fireEvent.change(screen.getByRole('textbox', { name: 'New task name' }), { target: { value: 'x' } })
      fireEvent.click(screen.getByRole('button', { name: 'Create' }))
      const alert = await screen.findByRole('alert')
      await waitFor(() => expect(alert.getAttribute('tabindex')).toBe('0'))

      heights = { scroll: 100, client: 100 }
      onCreate.mockRejectedValueOnce(new Error('Short'))
      fireEvent.click(screen.getByRole('button', { name: 'Create' }))
      await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Short'))
      await waitFor(() => expect(screen.getByRole('alert').hasAttribute('tabindex')).toBe(false))
    })
  })

  test('Esc, Cancel, and the backdrop close it', () => {
    const { onClose, container } = renderSheet()
    fireEvent.keyDown(document, { key: 'Escape' })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(container.querySelector('.sheet-backdrop'))
    expect(onClose).toHaveBeenCalledTimes(3)
  })

  // The sheet creates a task only by Create, so leaving it keeps the draft (CONTRIBUTING.md,
  // "Leaving an edit"). It stays mounted while closed, as in MyTasksTab.
  describe('a kept draft', () => {
    function fillDraft() {
      fireEvent.change(screen.getByRole('textbox', { name: 'New task name' }), { target: { value: 'Call the vet' } })
      fireEvent.change(screen.getByRole('textbox', { name: 'Notes' }), { target: { value: 'ask about teeth' } })
      fireEvent.click(screen.getByRole('button', { name: 'Tomorrow' }))
      fireEvent.change(screen.getByRole('combobox', { name: 'Repeats' }), { target: { value: 'daily' } })
    }

    function reopen(utils, props) {
      const sheet = (open) => <NewTaskSheet open={open} onClose={utils.onClose} onCreate={utils.onCreate} projects={PROJECTS} {...props} />
      utils.rerender(sheet(false))
      utils.rerender(sheet(true))
    }

    function expectDraft() {
      expect(screen.getByRole('textbox', { name: 'New task name' }).value).toBe('Call the vet')
      expect(screen.getByRole('textbox', { name: 'Notes' }).value).toBe('ask about teeth')
      expect(screen.getByRole('button', { name: 'Tomorrow' }).getAttribute('aria-pressed')).toBe('true')
      expect(screen.getByRole('combobox', { name: 'Repeats' }).value).toBe('daily')
    }

    test.each([
      ['the backdrop', (utils) => fireEvent.click(utils.container.querySelector('.sheet-backdrop'))],
      ['the X', () => fireEvent.click(screen.getByRole('button', { name: 'Close new task' }))],
      ['Esc', () => fireEvent.keyDown(document, { key: 'Escape' })],
    ])('closing with %s keeps it for the next opening, and creates nothing', (_name, close) => {
      const utils = renderSheet()
      fillDraft()
      close(utils)
      expect(utils.onClose).toHaveBeenCalledTimes(1)
      expect(utils.onCreate).not.toHaveBeenCalled()
      reopen(utils)
      expectDraft()
    })

    test('Cancel throws it away', () => {
      const utils = renderSheet()
      fillDraft()
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
      reopen(utils)
      expect(screen.getByRole('textbox', { name: 'New task name' }).value).toBe('')
      expect(screen.getByRole('textbox', { name: 'Notes' }).value).toBe('')
      expect(screen.getByRole('button', { name: 'Today' }).getAttribute('aria-pressed')).toBe('true')
    })

    test('Create clears it', async () => {
      const utils = renderSheet()
      fillDraft()
      fireEvent.click(screen.getByRole('button', { name: 'Create' }))
      await waitFor(() => expect(utils.onClose).toHaveBeenCalledTimes(1))
      reopen(utils)
      expect(screen.getByRole('textbox', { name: 'New task name' }).value).toBe('')
    })

    test('a share replaces it', () => {
      const utils = renderSheet()
      fillDraft()
      fireEvent.click(utils.container.querySelector('.sheet-backdrop'))
      const share = { title: 'Great read', notes: 'worth a look', sourceUrl: 'https://example.com/a' }
      utils.rerender(<NewTaskSheet open={false} onClose={utils.onClose} onCreate={utils.onCreate} projects={PROJECTS} initial={share} seed={1} />)
      utils.rerender(<NewTaskSheet open onClose={utils.onClose} onCreate={utils.onCreate} projects={PROJECTS} initial={share} seed={1} />)
      expect(screen.getByRole('textbox', { name: 'New task name' }).value).toBe('Great read')
      expect(screen.getByRole('textbox', { name: 'Notes' }).value).toBe('worth a look')
      expect(screen.getByRole('button', { name: 'Today' }).getAttribute('aria-pressed')).toBe('true')
    })

    // Review on #166: a share arriving while the date step is open must not take the old draft's
    // date and repeat with it when the step closes.
    test('a share that arrives in the date step starts clean, without the picks made there', async () => {
      const utils = renderSheet()
      const { tomorrow } = getDueBounds()
      fireEvent.change(screen.getByRole('textbox', { name: 'New task name' }), { target: { value: 'Call the vet' } })
      fireEvent.click(screen.getByRole('button', { name: 'Pick a date' }))
      fireEvent.click(document.querySelector(`[data-date="${tomorrow}"]`))
      fireEvent.change(screen.getByRole('combobox', { name: 'Repeats' }), { target: { value: 'daily' } })
      const share = { title: 'Great read', notes: 'worth a look', sourceUrl: 'https://example.com/a' }
      utils.rerender(<NewTaskSheet open onClose={utils.onClose} onCreate={utils.onCreate} projects={PROJECTS} initial={share} seed={1} />)
      expect(screen.getByRole('textbox', { name: 'New task name' }).value).toBe('Great read')
      expect(screen.getByRole('button', { name: 'Today' }).getAttribute('aria-pressed')).toBe('true')
      fireEvent.click(screen.getByRole('button', { name: 'Create' }))
      await waitFor(() => expect(utils.onCreate).toHaveBeenCalledTimes(1))
      const payload = utils.onCreate.mock.calls[0][0]
      expect(payload.title).toBe('Great read')
      expect(payload.sourceUrl).toBe('https://example.com/a')
      expect(payload.dueAt).toBe(getDueBounds().today)
      expect(payload.recurrence ?? null).toBeNull()
    })

    // Review on #165: a background tab reloads itself onto a new build, and a draft kept only in the
    // sheet's state was lost with the page. A reload is the sheet unmounting and mounting again.
    describe('across a reload of the tab', () => {
      // The sheet closed as the app closes it after onClose, then the page reloaded.
      function reload(utils, open = true) {
        utils.rerender(<NewTaskSheet open={false} onClose={utils.onClose} onCreate={utils.onCreate} projects={PROJECTS} />)
        utils.unmount()
        return renderSheet({ open })
      }

      test('a draft closed with the X comes back on the first opening after the reload', () => {
        const utils = renderSheet()
        fillDraft()
        fireEvent.click(screen.getByRole('button', { name: 'Close new task' }))
        const after = reload(utils, false)
        // Mounting closed does not write the empty state over the stored draft.
        expect(sessionStorage.getItem('polaris.newTaskDraft')).toContain('Call the vet')
        reopen(after)
        expectDraft()
        expect(after.onCreate).not.toHaveBeenCalled()
      })

      test('the picks from a date step closed with the X come back too', () => {
        const utils = renderSheet()
        const { tomorrow } = getDueBounds()
        fireEvent.change(screen.getByRole('textbox', { name: 'New task name' }), { target: { value: 'Call the vet' } })
        fireEvent.click(screen.getByRole('button', { name: 'Pick a date' }))
        fireEvent.click(document.querySelector(`[data-date="${tomorrow}"]`))
        fireEvent.click(screen.getByRole('button', { name: 'Close new task' }))
        reload(utils)
        expect(screen.getByRole('textbox', { name: 'New task name' }).value).toBe('Call the vet')
        expect(screen.getByRole('button', { name: 'Tomorrow' }).getAttribute('aria-pressed')).toBe('true')
      })

      test('Cancel and Create let it go, so the reload opens empty', async () => {
        let utils = renderSheet()
        fillDraft()
        fireEvent.click(screen.getByRole('button', { name: 'Close new task' }))
        reopen(utils)
        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
        utils = reload(utils)
        expect(screen.getByRole('textbox', { name: 'New task name' }).value).toBe('')

        fillDraft()
        fireEvent.click(screen.getByRole('button', { name: 'Close new task' }))
        reopen(utils)
        fireEvent.click(screen.getByRole('button', { name: 'Create' }))
        await waitFor(() => expect(utils.onClose).toHaveBeenCalled())
        expect(sessionStorage.getItem('polaris.newTaskDraft')).toBeNull()
        reload(utils)
        expect(screen.getByRole('textbox', { name: 'New task name' }).value).toBe('')
      })
    })

    test('closing from the date step keeps the picks made there', () => {
      const utils = renderSheet()
      const { tomorrow } = getDueBounds()
      fireEvent.change(screen.getByRole('textbox', { name: 'New task name' }), { target: { value: 'Call the vet' } })
      fireEvent.click(screen.getByRole('button', { name: 'Pick a date' }))
      fireEvent.click(document.querySelector(`[data-date="${tomorrow}"]`))
      fireEvent.click(screen.getByRole('button', { name: 'Close new task' }))
      reopen(utils)
      expect(screen.getByRole('textbox', { name: 'New task name' }).value).toBe('Call the vet')
      expect(screen.getByRole('button', { name: 'Tomorrow' }).getAttribute('aria-pressed')).toBe('true')
    })
  })

  test('closing returns focus to the button that opened it', () => {
    const button = document.createElement('button')
    document.body.appendChild(button)
    const openButtonRef = { current: button }
    const { rerender } = render(<NewTaskSheet open onClose={() => {}} onCreate={() => {}} openButtonRef={openButtonRef} />)
    rerender(<NewTaskSheet open={false} onClose={() => {}} onCreate={() => {}} openButtonRef={openButtonRef} />)
    expect(document.activeElement).toBe(button)
    button.remove()
  })
})

// The title box grows with its text so a long title is seen whole while it is typed (CONTRIBUTING.md,
// "Nothing is cut off"), and Enter goes on to the due date, where Enter again keeps the one picked.
describe('NewTaskSheet title box', () => {
  test('is a textarea, and Enter goes on to the due date, where today is already picked, so picking it again keeps it and Create adds the task', async () => {
    const { onCreate } = renderSheet()
    const title = screen.getByRole('textbox', { name: 'New task name' })
    expect(title.tagName).toBe('TEXTAREA')
    fireEvent.change(title, { target: { value: 'Book the van service' } })
    fireEvent.keyDown(title, { key: 'Enter' })
    expect(screen.getByRole('heading', { name: 'When is it due?' })).toBeTruthy()
    expect(document.activeElement.dataset.date).toBe(getDueBounds().today)
    // A second pick of the selected day is Done (AddDuePanel.jsx), and a new draft starts on today.
    fireEvent.click(document.activeElement)
    expect(screen.queryByRole('heading', { name: 'When is it due?' })).toBeNull()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Create' }))
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(onCreate).toHaveBeenCalled())
    expect(onCreate.mock.calls[0][0].dueAt).toBe(getDueBounds().today)
    expect(onCreate.mock.calls[0][0].title).toBe('Book the van service')
  })

  test('a pasted line break becomes a space', () => {
    renderSheet()
    const title = screen.getByRole('textbox', { name: 'New task name' })
    fireEvent.change(title, { target: { value: 'Book the van\nservice' } })
    expect(title.value).toBe('Book the van service')
  })
})
