import { describe, test, expect, vi, afterEach } from 'vitest'
import { useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import InlineTaskInput from './InlineTaskInput'
import { getDueBounds } from './dueDates'

afterEach(cleanup)

function setup(props = {}) {
  const onSubmit = vi.fn().mockResolvedValue(undefined)
  const onCancel = vi.fn()
  render(<InlineTaskInput onSubmit={onSubmit} onCancel={onCancel} gridTemplateColumns="1fr 1fr" {...props} />)
  return { onSubmit, onCancel, input: screen.getByRole('textbox', { name: 'New task name' }) }
}

async function openPicker(input, title = 'Buy milk') {
  fireEvent.change(input, { target: { value: title } })
  fireEvent.click(screen.getByRole('button', { name: /^Due date(: .+)?$/ }))
  return screen.findByRole('dialog', { name: `Due date for ${title}` })
}

// A click on a quick date, which takes focus as a pointer press does in a browser. jsdom moves no
// focus on a click, so focus would stay in the name box, where the row starts it, and a press that
// leaves the picker would look like one that came back to the row.
function pickInPicker(name) {
  const button = screen.getByRole('button', { name })
  button.focus()
  fireEvent.click(button)
}

describe('InlineTaskInput', () => {
  test('Enter with an empty title does nothing', () => {
    const { input, onSubmit } = setup()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(onSubmit).not.toHaveBeenCalled()
  })

  test('the due date button opens the due date dialog', async () => {
    const { input } = setup()
    const dialog = await openPicker(input)
    expect(dialog.parentElement.closest('body')).toBe(document.body)
    expect(screen.getByRole('heading', { name: 'When is it due?' })).toBeTruthy()
  })

  // As in Asana's list: Enter adds the task on the group's date at once, and the row empties for
  // the next one, with focus kept in it.
  test("Enter with a title adds it on the group's date and empties the row for the next", async () => {
    const today = getDueBounds().today
    const { input, onSubmit, onCancel } = setup({ defaultDueAt: today })
    input.focus()
    fireEvent.change(input, { target: { value: 'Buy milk' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(screen.queryByRole('dialog')).toBeNull()
    await waitFor(() => expect(input.value).toBe(''))
    expect(onSubmit).toHaveBeenCalledWith('Buy milk', { dueAt: today, recurrence: null })
    expect(document.activeElement).toBe(input)
    fireEvent.change(input, { target: { value: 'Buy bread' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2))
    expect(onSubmit).toHaveBeenLastCalledWith('Buy bread', { dueAt: today, recurrence: null })
    expect(onCancel).not.toHaveBeenCalled()
  })

  // Android puts the soft keyboard away when a focused box turns read-only, so the box stays
  // editable while a task saves, and a name typed meanwhile is kept for the next Enter.
  test('the box stays editable while a task saves, and keeps what was typed meanwhile', async () => {
    let finish
    const onSubmit = vi.fn(() => new Promise((resolve) => { finish = resolve }))
    const { input } = setup({ onSubmit, defaultDueAt: getDueBounds().today })
    input.focus()
    fireEvent.change(input, { target: { value: 'Buy milk' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onSubmit).toHaveBeenCalledTimes(1)
    expect(input.readOnly).toBe(false)
    fireEvent.change(input, { target: { value: 'Buy bread' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onSubmit).toHaveBeenCalledTimes(1)
    await act(async () => { finish() })
    expect(input.value).toBe('Buy bread')
    expect(document.activeElement).toBe(input)
  })

  // Enter is also the key that accepts a candidate in Chinese, Japanese, and Korean input methods.
  // Confirming one must not add a half-written task, however the browser marks that key (review
  // on #83).
  test('Enter that confirms an IME composition does not add the task; the next plain Enter adds it once', async () => {
    const { input, onSubmit, onCancel } = setup({ defaultDueAt: getDueBounds().today })
    fireEvent.compositionStart(input)
    fireEvent.change(input, { target: { value: 'にほ' } })
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true, keyCode: 229 })
    // Safari: compositionend first, then the confirming Enter with keyCode 229 and isComposing false.
    fireEvent.compositionEnd(input)
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 })
    // Others: the confirming Enter before compositionend, marked by neither.
    fireEvent.compositionStart(input)
    fireEvent.change(input, { target: { value: 'にほん' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.compositionEnd(input)
    expect(onSubmit).not.toHaveBeenCalled()
    expect(input.value).toBe('にほん')
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit).toHaveBeenCalledWith('にほん', { dueAt: getDueBounds().today, recurrence: null })
    await waitFor(() => expect(input.value).toBe(''))
    expect(onCancel).not.toHaveBeenCalled()
  })

  test('the row after one added from the picker starts on the group date with no repeat', async () => {
    const today = getDueBounds().today
    const { input, onSubmit } = setup({ defaultDueAt: today })
    await openPicker(input)
    fireEvent.click(screen.getByRole('button', { name: 'Tomorrow' }))
    fireEvent.change(screen.getByRole('combobox', { name: 'Repeats' }), { target: { value: 'daily' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add task' }))
    await waitFor(() => expect(input.value).toBe(''))
    expect(onSubmit).toHaveBeenCalledWith('Buy milk', { dueAt: getDueBounds().tomorrow, recurrence: 'daily' })
    expect(screen.getByRole('button', { name: 'Due date: Today' })).toBeTruthy()
    fireEvent.change(input, { target: { value: 'Buy bread' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(onSubmit).toHaveBeenLastCalledWith('Buy bread', { dueAt: today, recurrence: null }))
  })

  test('the name box says what to write', () => {
    const { input } = setup()
    expect(input.getAttribute('placeholder')).toBe('Write a task name')
  })

  test('leaving the row empty closes it with nothing saved', () => {
    const { input, onSubmit, onCancel } = setup()
    fireEvent.blur(input)
    expect(onCancel).toHaveBeenCalled()
    expect(onSubmit).not.toHaveBeenCalled()
  })

  // Closing on the press would move the rows under it up, and the release would land on another
  // row than the one pressed (the check of the task below, say). It closes after the click.
  test('an empty row left by a press elsewhere closes only after the release', async () => {
    const { input, onCancel } = setup()
    fireEvent.pointerDown(document.body)
    input.blur()
    expect(onCancel).not.toHaveBeenCalled()
    fireEvent.pointerUp(document.body)
    expect(onCancel).not.toHaveBeenCalled()
    await waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1))
  })

  // A click away starts a save; while it waits the box is editable, so a second name can be typed
  // there and the row left by a click again. That second name is added once the first settles,
  // never dropped by the first save closing the row (review on #183).
  test('a name typed while a click-away save waits, then left by a click, is added after it', async () => {
    const finishes = []
    const onSubmit = vi.fn(() => new Promise((resolve) => { finishes.push(resolve) }))
    const today = getDueBounds().today
    const { input, onCancel } = setup({ onSubmit, defaultDueAt: today })
    const clickAway = () => {
      fireEvent.pointerDown(document.body)
      act(() => { input.blur() })
      fireEvent.pointerUp(document.body)
    }
    fireEvent.change(input, { target: { value: 'First task' } })
    clickAway()
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith('First task', { dueAt: today, recurrence: null }))
    act(() => { input.focus() })
    fireEvent.change(input, { target: { value: 'Second task' } })
    clickAway()
    await act(async () => { finishes[0]() })
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith('Second task', { dueAt: today, recurrence: null }))
    expect(onSubmit).toHaveBeenCalledTimes(2)
    expect(onCancel).not.toHaveBeenCalled()
    await act(async () => { finishes[1]() })
    await waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1))
  })

  // Left by keyboard while a save waits, a name typed meanwhile stays a draft, as Tab keeps one.
  test('a name typed while a save waits, then left by keyboard, stays a draft', async () => {
    let finish
    const onSubmit = vi.fn(() => new Promise((resolve) => { finish = resolve }))
    const { input, onCancel } = setup({ onSubmit, defaultDueAt: getDueBounds().today })
    input.focus()
    fireEvent.change(input, { target: { value: 'First task' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.change(input, { target: { value: 'Second task' } })
    act(() => { input.blur() })
    await act(async () => { finish() })
    expect(onSubmit).toHaveBeenCalledTimes(1)
    expect(onCancel).not.toHaveBeenCalled()
    expect(input.value).toBe('Second task')
  })

  // The last way out decides: a click-away save, then a newer name left by Tab, keeps that name as
  // a draft, as Tab always does (review on #183).
  test('a click-away save, then a newer name left by keyboard, keeps that name as a draft', async () => {
    const finishes = []
    const onSubmit = vi.fn(() => new Promise((resolve) => { finishes.push(resolve) }))
    const { input, onCancel } = setup({ onSubmit, defaultDueAt: getDueBounds().today })
    fireEvent.change(input, { target: { value: 'First task' } })
    fireEvent.pointerDown(document.body)
    act(() => { input.blur() })
    fireEvent.pointerUp(document.body)
    fireEvent.click(document.body)
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    act(() => { input.focus() })
    fireEvent.change(input, { target: { value: 'Second task' } })
    act(() => { input.blur() })
    await act(async () => { finishes[0]() })
    await act(async () => {})
    expect(onSubmit).toHaveBeenCalledTimes(1)
    expect(onCancel).not.toHaveBeenCalled()
    expect(input.value).toBe('Second task')
  })

  // Tab, or a script moving focus, is not a click elsewhere: the draft stays for the owner.
  test('leaving the row by keyboard with a name in it keeps the draft', () => {
    const { input, onSubmit, onCancel } = setup()
    fireEvent.change(input, { target: { value: 'Buy milk' } })
    fireEvent.blur(input)
    expect(onCancel).not.toHaveBeenCalled()
    expect(onSubmit).not.toHaveBeenCalled()
    expect(input.value).toBe('Buy milk')
  })

  // As in Asana's list: a click away adds what was typed. A mouse takes focus on the press, so the
  // task is added on the release, and the row closes once it is saved.
  test("a click elsewhere adds the named task on the group's date after the release, then closes the row", async () => {
    const today = getDueBounds().today
    const { input, onSubmit, onCancel } = setup({ defaultDueAt: today })
    input.focus()
    fireEvent.change(input, { target: { value: 'Buy milk' } })
    fireEvent.pointerDown(document.body)
    input.blur()
    expect(onSubmit).not.toHaveBeenCalled()
    fireEvent.pointerUp(document.body)
    expect(onSubmit).toHaveBeenCalledWith('Buy milk', { dueAt: today, recurrence: null })
    await waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1))
  })

  // A touch moves focus on the tap after the release, before the click.
  test('a tap elsewhere adds the named task at once', async () => {
    const { input, onSubmit, onCancel } = setup()
    input.focus()
    fireEvent.change(input, { target: { value: 'Buy milk' } })
    fireEvent.pointerDown(document.body)
    fireEvent.pointerUp(document.body)
    input.blur()
    expect(onSubmit).toHaveBeenCalledWith('Buy milk', { dueAt: null, recurrence: null })
    await waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1))
  })

  test('a click elsewhere whose create fails keeps the row, the name, and the error', async () => {
    const onSubmit = vi.fn().mockRejectedValue(new Error('Nope'))
    const { input, onCancel } = setup({ onSubmit })
    input.focus()
    fireEvent.change(input, { target: { value: 'Buy milk' } })
    fireEvent.pointerDown(document.body)
    input.blur()
    fireEvent.pointerUp(document.body)
    expect(await screen.findByText('Nope')).toBeTruthy()
    expect(input.value).toBe('Buy milk')
    expect(onCancel).not.toHaveBeenCalled()
  })

  test('a press released back in the row adds nothing', () => {
    const { input, onSubmit, onCancel } = setup()
    input.focus()
    fireEvent.change(input, { target: { value: 'Buy milk' } })
    fireEvent.pointerDown(document.body)
    input.blur()
    fireEvent.pointerUp(input)
    expect(onSubmit).not.toHaveBeenCalled()
    expect(onCancel).not.toHaveBeenCalled()
  })

  test('Tomorrow submits the title with tomorrow and no recurrence', async () => {
    const { input, onSubmit } = setup()
    await openPicker(input)
    fireEvent.click(screen.getByRole('button', { name: 'Tomorrow' }))
    expect(onSubmit).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Add task' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit).toHaveBeenCalledWith('Buy milk', { dueAt: getDueBounds().tomorrow, recurrence: null })
  })

  test('a repeat chosen in the panel goes with the day', async () => {
    const { input, onSubmit } = setup()
    await openPicker(input)
    fireEvent.click(screen.getByRole('button', { name: 'Today' }))
    fireEvent.change(screen.getByRole('combobox', { name: 'Repeats' }), { target: { value: 'daily' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add task' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalled())
    expect(onSubmit).toHaveBeenCalledWith('Buy milk', { dueAt: getDueBounds().today, recurrence: 'daily' })
  })

  test('Add time opens a time box, and the day picked next carries the time', async () => {
    const { input, onSubmit } = setup()
    await openPicker(input)
    fireEvent.click(screen.getByRole('button', { name: 'Add time' }))
    const time = screen.getByLabelText('Time')
    expect(document.activeElement).toBe(time)
    fireEvent.change(time, { target: { value: '09:30' } })
    fireEvent.click(screen.getByRole('button', { name: 'Tomorrow' }))
    fireEvent.click(screen.getByRole('button', { name: 'Add task' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith('Buy milk', { dueAt: `${getDueBounds().tomorrow}T09:30`, recurrence: null }))
  })

  test('Enter in the time box keeps the group date', async () => {
    const today = getDueBounds().today
    const { input, onSubmit } = setup({ defaultDueAt: today })
    await openPicker(input)
    fireEvent.click(screen.getByRole('button', { name: 'Add time' }))
    const time = screen.getByLabelText('Time')
    fireEvent.change(time, { target: { value: '18:00' } })
    fireEvent.keyDown(time, { key: 'Enter' })
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith('Buy milk', { dueAt: `${today}T18:00`, recurrence: null }))
  })

  test('a half-typed time keeps the last whole one for the pick', async () => {
    const { input, onSubmit } = setup()
    await openPicker(input)
    fireEvent.click(screen.getByRole('button', { name: 'Add time' }))
    const time = screen.getByLabelText('Time')
    fireEvent.change(time, { target: { value: '09:30' } })
    Object.defineProperty(time, 'validity', { configurable: true, value: { badInput: true, valid: false } })
    fireEvent.change(time, { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: 'Today' }))
    fireEvent.click(screen.getByRole('button', { name: 'Add task' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith('Buy milk', { dueAt: `${getDueBounds().today}T09:30`, recurrence: null }))
  })

  test('Remove time drops the time again and puts focus back on Add time', async () => {
    const { input, onSubmit } = setup()
    await openPicker(input)
    fireEvent.click(screen.getByRole('button', { name: 'Add time' }))
    fireEvent.change(screen.getByLabelText('Time'), { target: { value: '09:30' } })
    fireEvent.click(screen.getByRole('button', { name: 'Remove time' }))
    expect(screen.queryByLabelText('Time')).toBeNull()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Add time' }))
    fireEvent.click(screen.getByRole('button', { name: 'Today' }))
    fireEvent.click(screen.getByRole('button', { name: 'Add task' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith('Buy milk', { dueAt: getDueBounds().today, recurrence: null }))
  })

  test('No date submits a null date', async () => {
    const { input, onSubmit } = setup()
    await openPicker(input)
    fireEvent.click(screen.getByRole('button', { name: 'No date' }))
    fireEvent.click(screen.getByRole('button', { name: 'Add task' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith('Buy milk', { dueAt: null, recurrence: null }))
  })

  test('Escape closes the popover, keeps the title, and calls nothing', async () => {
    const { input, onSubmit, onCancel } = setup()
    await openPicker(input)
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(input.value).toBe('Buy milk')
    expect(onSubmit).not.toHaveBeenCalled()
    expect(onCancel).not.toHaveBeenCalled()
  })

  // Leaving the picker is not Esc: a click outside it that lands in the row keeps the picks on the
  // row, adds nothing, and the next add uses them (CONTRIBUTING.md, "Leaving an edit").
  test('a click from the picker into the row keeps the day and repeat picked, and the next add uses them', async () => {
    const { input, onSubmit } = setup()
    await openPicker(input)
    pickInPicker('Tomorrow')
    fireEvent.change(screen.getByRole('combobox', { name: 'Repeats' }), { target: { value: 'daily' } })
    fireEvent.pointerDown(input)
    fireEvent.mouseDown(input)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    input.focus()
    fireEvent.pointerUp(input)
    fireEvent.click(input)
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)))
    expect(onSubmit).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: /^Due date: / })).toBeTruthy()
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith('Buy milk', { dueAt: getDueBounds().tomorrow, recurrence: 'daily' }))
  })

  // The row that once sat with its name and day, unsaved, until it was clicked back into: focus
  // is in the picker, so the name has no blur, and the press that closes the picker adds the task.
  test('a click outside the picker and the row adds the task once with the picks, on the release', async () => {
    const { input, onSubmit, onCancel } = setup()
    input.focus()
    await openPicker(input)
    pickInPicker('Tomorrow')
    fireEvent.pointerDown(document.body)
    fireEvent.mouseDown(document.body)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(onSubmit).not.toHaveBeenCalled()
    fireEvent.pointerUp(document.body)
    fireEvent.click(document.body)
    await waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1))
    expect(onSubmit).toHaveBeenCalledTimes(1)
    expect(onSubmit).toHaveBeenCalledWith('Buy milk', { dueAt: getDueBounds().tomorrow, recurrence: null })
  })

  // A tap on the tab bar's Board switches the view on its click, which takes the row away, so the
  // add cannot wait past the tap's mousedown.
  test('a tap outside the picker on a control that takes the row away still adds the task', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined)
    function Harness() {
      const [shown, setShown] = useState(true)
      return (
        <>
          <button type="button" onClick={() => setShown(false)}>Board</button>
          {shown && <InlineTaskInput onSubmit={onSubmit} onCancel={() => {}} gridTemplateColumns="1fr 1fr" />}
        </>
      )
    }
    render(<Harness />)
    await openPicker(screen.getByRole('textbox', { name: 'New task name' }))
    pickInPicker('Tomorrow')
    const board = screen.getByRole('button', { name: 'Board' })
    fireEvent.pointerDown(board)
    fireEvent.pointerUp(board)
    await act(async () => { fireEvent.mouseDown(board) })
    fireEvent.click(board)
    expect(screen.queryByRole('textbox', { name: 'New task name' })).toBeNull()
    expect(onSubmit).toHaveBeenCalledTimes(1)
    expect(onSubmit).toHaveBeenCalledWith('Buy milk', { dueAt: getDueBounds().tomorrow, recurrence: null })
  })

  test('a tap from the picker into the row keeps the picks and adds nothing', async () => {
    const { input, onSubmit } = setup()
    await openPicker(input)
    pickInPicker('Tomorrow')
    fireEvent.pointerDown(input)
    fireEvent.pointerUp(input)
    await act(async () => { fireEvent.mouseDown(input) })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    fireEvent.click(input)
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)))
    expect(onSubmit).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: /^Due date: / })).toBeTruthy()
  })

  // A touch reaches the picker's outside-press check only after the release.
  test('a tap outside the picker and the row adds the task once with the picks', async () => {
    const { input, onSubmit, onCancel } = setup()
    await openPicker(input)
    pickInPicker('Tomorrow')
    fireEvent.pointerDown(document.body)
    fireEvent.pointerUp(document.body)
    fireEvent.mouseDown(document.body)
    await waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1))
    expect(onSubmit).toHaveBeenCalledTimes(1)
    expect(onSubmit).toHaveBeenCalledWith('Buy milk', { dueAt: getDueBounds().tomorrow, recurrence: null })
  })

  test('Escape in the picker drops the picks', async () => {
    const { input, onSubmit } = setup()
    await openPicker(input)
    fireEvent.click(screen.getByRole('button', { name: 'Tomorrow' }))
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith('Buy milk', { dueAt: null, recurrence: null }))
  })

  test('Escape in the title cancels', () => {
    const { input, onCancel } = setup()
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(onCancel).toHaveBeenCalled()
  })

  test('defaultDueAt is the pressed day', async () => {
    const { input } = setup({ defaultDueAt: '2026-10-14' })
    await openPicker(input)
    const day = document.querySelector('[data-date="2026-10-14"]')
    expect(day.getAttribute('aria-pressed')).toBe('true')
  })

  // A weekday picked in Custom stays that weekday when the first due date is another day: the rule
  // names it, rather than a plain weekly that would follow the date (review on #66).
  test('a custom weekday stays when a different first day is picked', async () => {
    const { input, onSubmit } = setup({ defaultDueAt: '2026-10-14' })
    await openPicker(input)
    fireEvent.change(screen.getByRole('combobox', { name: 'Repeats' }), { target: { value: 'custom' } })
    expect(screen.getByRole('button', { name: 'Wednesday' }).getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(document.querySelector('[data-date="2026-10-16"]'))
    fireEvent.click(screen.getByRole('button', { name: 'Add task' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalled())
    expect(onSubmit.mock.calls[0][1]).toEqual({ dueAt: '2026-10-16', recurrence: 'FREQ=WEEKLY;BYDAY=WE' })
  })

  // The date, time, and repeat are one draft: Esc drops the repeat a day move changed along with
  // the day, rather than keeping a Friday repeat on a Wednesday task (review on #75).
  test('Esc drops a repeat moved by a day picked with it, and the reopened picker starts clean', async () => {
    const { input, onSubmit } = setup({ defaultDueAt: '2026-10-14' })
    await openPicker(input)
    fireEvent.change(screen.getByRole('combobox', { name: 'Repeats' }), { target: { value: 'weekly' } })
    fireEvent.click(document.querySelector('[data-date="2026-10-16"]'))
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await openPicker(input)
    expect(document.querySelector('[data-date="2026-10-14"]').getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('combobox', { name: 'Repeats' }).value).toBe('none')
    fireEvent.click(screen.getByRole('button', { name: 'Add task' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith('Buy milk', { dueAt: '2026-10-14', recurrence: null }))
  })

  // Custom on the group's Wednesday is the plain weekly rule for that day too. Esc drops it; it
  // does not come back as a plain repeat that would follow the next day picked (review on #75).
  test('Esc drops a Custom repeat, so a day picked after reopening moves no rule', async () => {
    const { input, onSubmit } = setup({ defaultDueAt: '2026-10-14' })
    await openPicker(input)
    fireEvent.change(screen.getByRole('combobox', { name: 'Repeats' }), { target: { value: 'custom' } })
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await openPicker(input)
    expect(screen.getByRole('combobox', { name: 'Repeats' }).value).toBe('none')
    fireEvent.click(document.querySelector('[data-date="2026-10-16"]'))
    fireEvent.click(screen.getByRole('button', { name: 'Add task' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith('Buy milk', { dueAt: '2026-10-16', recurrence: null }))
  })

  // A failed create keeps the draft Add task handed over: the picker reopens on the day picked,
  // with the repeat still in Custom, so a rule that reads as the plain weekly for that day keeps its
  // weekday when another day is picked on the retry (review on #75).
  test('a retry after a failed create keeps a Custom repeat that looks plain', async () => {
    const onSubmit = vi.fn().mockRejectedValueOnce(new Error('Nope')).mockResolvedValue(undefined)
    const { input } = setup({ onSubmit, defaultDueAt: '2026-10-14' })
    await openPicker(input)
    fireEvent.change(screen.getByRole('combobox', { name: 'Repeats' }), { target: { value: 'custom' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add task' }))
    expect(await screen.findByText('Nope')).toBeTruthy()
    expect(onSubmit).toHaveBeenLastCalledWith('Buy milk', { dueAt: '2026-10-14', recurrence: 'FREQ=WEEKLY;BYDAY=WE' })
    await openPicker(input)
    expect(screen.getByRole('combobox', { name: 'Repeats' }).value).toBe('custom')
    fireEvent.click(document.querySelector('[data-date="2026-10-16"]'))
    fireEvent.click(screen.getByRole('button', { name: 'Add task' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2))
    expect(onSubmit).toHaveBeenLastCalledWith('Buy milk', { dueAt: '2026-10-16', recurrence: 'FREQ=WEEKLY;BYDAY=WE' })
  })

  test('a retry after a failed create reopens on the day picked, with the repeat that followed it', async () => {
    const onSubmit = vi.fn().mockRejectedValueOnce(new Error('Nope')).mockResolvedValue(undefined)
    const { input } = setup({ onSubmit, defaultDueAt: '2026-10-14' })
    await openPicker(input)
    fireEvent.change(screen.getByRole('combobox', { name: 'Repeats' }), { target: { value: 'weekly' } })
    fireEvent.click(document.querySelector('[data-date="2026-10-16"]'))
    fireEvent.click(screen.getByRole('button', { name: 'Add task' }))
    expect(await screen.findByText('Nope')).toBeTruthy()
    await openPicker(input)
    expect(document.querySelector('[data-date="2026-10-16"]').getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('combobox', { name: 'Repeats' }).value).toBe('weekly')
    fireEvent.click(screen.getByRole('button', { name: 'Add task' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2))
    expect(onSubmit).toHaveBeenLastCalledWith('Buy milk', { dueAt: '2026-10-16', recurrence: 'FREQ=WEEKLY;BYDAY=FR' })
  })

  test('a failed submit shows the error and keeps the title', async () => {
    const onSubmit = vi.fn().mockRejectedValue(new Error('Nope'))
    const { input } = setup({ onSubmit })
    await openPicker(input)
    fireEvent.click(screen.getByRole('button', { name: 'Today' }))
    fireEvent.click(screen.getByRole('button', { name: 'Add task' }))
    expect(await screen.findByText('Nope')).toBeTruthy()
    expect(input.value).toBe('Buy milk')
  })

  test('a tap on a day selects it, and a second tap on it adds the task', async () => {
    const { input, onSubmit } = setup({ defaultDueAt: '2026-10-14' })
    await openPicker(input)
    const day = document.querySelector('[data-date="2026-10-16"]')
    fireEvent.click(day)
    expect(day.getAttribute('aria-pressed')).toBe('true')
    expect(onSubmit).not.toHaveBeenCalled()
    fireEvent.click(day)
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith('Buy milk', { dueAt: '2026-10-16', recurrence: null }))
  })

  // Enter in the title, then Enter on the day the calendar focuses, keeps the group's date.
  test("a second pick of the group's date adds the task", async () => {
    const { input, onSubmit } = setup({ defaultDueAt: '2026-10-14' })
    await openPicker(input)
    fireEvent.click(document.querySelector('[data-date="2026-10-14"]'))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith('Buy milk', { dueAt: '2026-10-14', recurrence: null }))
  })

  test('Weekly follows the day picked after it, and the next dates are tinted on the month', async () => {
    const api = { previewRecurrence: vi.fn().mockResolvedValue({ dates: ['2026-10-23', '2026-10-30', '2026-11-06'] }) }
    const { input, onSubmit } = setup({ defaultDueAt: '2026-10-14', api })
    await openPicker(input)
    fireEvent.change(screen.getByRole('combobox', { name: 'Repeats' }), { target: { value: 'weekly' } })
    fireEvent.click(document.querySelector('[data-date="2026-10-16"]'))
    expect(screen.getByRole('button', { name: 'Friday' }).getAttribute('aria-pressed')).toBe('true')
    await waitFor(() => expect(document.querySelector('[data-date="2026-10-23"]').hasAttribute('data-repeat')).toBe(true))
    expect(document.querySelector('[data-date="2026-10-23"]').getAttribute('aria-label')).toMatch(/, repeats$/)
    expect(api.previewRecurrence).toHaveBeenLastCalledWith('FREQ=WEEKLY;BYDAY=FR', '2026-10-16', 3)
    fireEvent.click(screen.getByRole('button', { name: 'Add task' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith('Buy milk', { dueAt: '2026-10-16', recurrence: 'FREQ=WEEKLY;BYDAY=FR' }))
  })

  test('the due date button beside the name opens the picker once there is a name', async () => {
    const { input } = setup({ defaultDueAt: getDueBounds().today })
    const due = screen.getByRole('button', { name: 'Due date: Today' })
    expect(due.disabled).toBe(true)
    fireEvent.change(input, { target: { value: 'Buy milk' } })
    fireEvent.click(due)
    expect(await screen.findByRole('dialog', { name: 'Due date for Buy milk' })).toBeTruthy()
  })
})

describe('InlineTaskInput under the manual sort', () => {
  test('takes an empty leading cell so its title starts under the names, past the handle column', () => {
    const { input } = setup({ handleColumn: true, gridTemplateColumns: '44px 44px 1fr' })
    const row = input.closest('.inline-add-row')
    expect(row.children[0].getAttribute('aria-hidden')).toBe('true')
    expect(row.children[1].className).toBe('inline-add-check')
    expect(input.closest('.inline-add').style.gridColumn).toBe('3')
  })
})
