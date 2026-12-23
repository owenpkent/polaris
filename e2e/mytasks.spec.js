import { test, expect } from './fixtures.js'
import { openView, isPhone, createTask, clippedContent, endPosition, createGoal, listTaskTitles, openTask, smallTargets } from './support.js'
import { TOKEN } from './global-setup.js'

const row = (page, title) => page.getByRole('button', { name: `Open ${title}`, exact: true })
// The row's own element, which wears the drag classes (the Open button is only its panel target).
const rowEl = (page, title) => page.locator('[data-task-id]').filter({ has: page.getByRole('button', { name: `Rename ${title}`, exact: true }) })

test.describe('My tasks', { tag: ['@flow'] }, () => {
  test('groups the seeded tasks by due date', async ({ page }) => {
    await openView(page)
    await expect(row(page, 'Renew domain for the portfolio site')).toBeVisible()
    await expect(row(page, 'Reply to accessibility audit feedback')).toBeVisible()
    await expect(row(page, 'Draft ADR-003 hosting options')).toBeVisible()
    await expect(row(page, 'Clean up stale branches across repos')).toBeVisible()
    for (const group of ['Overdue', 'Today', 'Tomorrow', 'Next 7 days']) {
      await expect(page.getByRole('button', { name: `Collapse ${group}` })).toBeVisible()
    }
    // Later and No due date start collapsed, so their rows are not rendered yet.
    await expect(page.getByRole('button', { name: 'Expand Later' })).toBeVisible()
    await expect(row(page, 'Plan next marketing post')).toHaveCount(0)
  })

  test('a collapsed group expands on click and collapses again', async ({ page }) => {
    await openView(page)
    await page.getByRole('button', { name: 'Expand Later' }).click()
    await expect(row(page, 'Plan next marketing post')).toBeVisible()
    await page.getByRole('button', { name: 'Collapse Later' }).click()
    await expect(row(page, 'Plan next marketing post')).toHaveCount(0)
  })

  test('due cells read Today and Tomorrow for those days and a date for overdue tasks', async ({ page }) => {
    await openView(page)
    await expect(page.getByRole('button', { name: 'Change due date for Reply to accessibility audit feedback' })).toHaveText('Today')
    // The demo seed gives this one a time, which follows the day.
    await expect(page.getByRole('button', { name: 'Change due date for Draft ADR-003 hosting options' })).toHaveText(/^Tomorrow 9:00\sAM$/)
    await expect(page.getByRole('button', { name: 'Change due date for Renew domain for the portfolio site' })).not.toHaveText(/Today|Tomorrow/)
  })

  // As in Asana's list: Enter adds the task on the group's date at once, and the row empties for
  // the next one, so several can be typed in a row. Esc then closes the empty row.
  test('Add task creates tasks from the keyboard, one after another, on the group date', async ({ page, request }, testInfo) => {
    const first = `UI test typed ${testInfo.project.name}`
    const second = `UI test typed next ${testInfo.project.name}`
    await openView(page)
    await page.getByRole('button', { name: 'Add task' }).first().click()
    const input = page.getByRole('textbox', { name: 'New task name' })
    await expect(input).toBeFocused()
    await expect(input).toHaveAttribute('placeholder', 'Write a task name')
    await input.fill(first)
    await input.press('Enter')
    await expect(row(page, first)).toBeVisible()
    await expect(page.getByRole('button', { name: `Change due date for ${first}` })).toHaveText('Today')
    await expect(input).toHaveValue('')
    await expect(input).toBeFocused()
    await input.fill(second)
    await input.press('Enter')
    await expect(row(page, second)).toBeVisible()
    await expect(page.getByRole('button', { name: `Change due date for ${second}` })).toHaveText('Today')
    await input.press('Escape')
    await expect(input).toHaveCount(0)
    const titles = await listTaskTitles(request)
    expect(titles).toContain(first)
    expect(titles).toContain(second)
  })

  test("a group's Add task opens the new row where it was, on its date, and what is added stays just above it", async ({ page, request }, testInfo) => {
    const title = `UI test tomorrow add ${testInfo.project.name}`
    await openView(page)
    const tomorrow = page.locator('section').filter({ has: page.getByRole('button', { name: 'Collapse Tomorrow' }) })
    await tomorrow.getByRole('button', { name: 'Add task' }).click()
    const input = tomorrow.getByRole('textbox', { name: 'New task name' })
    await expect(input).toBeFocused()
    // In place, below the group's rows.
    const lastRow = tomorrow.getByRole('button', { name: /^Open / }).last()
    expect((await input.boundingBox()).y).toBeGreaterThan((await lastRow.boundingBox()).y)
    await expect(tomorrow.getByRole('button', { name: 'Due date: Tomorrow' })).toBeVisible()
    await input.fill(title)
    await input.press('Enter')
    await expect(page.getByRole('button', { name: `Change due date for ${title}` })).toHaveText('Tomorrow')
    await expect(input).toHaveValue('')
    await expect(tomorrow.getByRole('button', { name: /^Open / }).last()).toHaveAccessibleName(`Open ${title}`)
    expect((await input.boundingBox()).y).toBeGreaterThan((await row(page, title).boundingBox()).y)
    // Leaving the empty row closes it with nothing more saved.
    const before = (await listTaskTitles(request)).length
    await input.blur()
    await expect(input).toHaveCount(0)
    expect((await listTaskTitles(request)).length).toBe(before)
  })

  test('a click away saves a comment and the notes in the task panel', async ({ page, request }, testInfo) => {
    const title = await createTask(request, testInfo, 'click away saves')
    await openView(page)
    await openTask(page, title)
    const panel = page.getByRole('dialog', { name: 'Task details' })
    // A task with no comments shows a row that opens the box.
    await panel.getByRole('button', { name: 'Add a comment' }).click()
    const comment = panel.getByRole('textbox', { name: 'Add a comment' })
    await comment.fill('Saved by the click away')
    await panel.getByText('Comments', { exact: true }).click()
    await expect(panel.getByText('Saved by the click away')).toBeVisible()
    await expect(comment).toHaveValue('')

    const notes = panel.getByRole('textbox', { name: 'Notes' })
    await notes.fill('Notes saved the same way')
    await panel.getByText('Comments', { exact: true }).click()
    await expect(notes).not.toBeFocused()
    await page.keyboard.press('Escape')
    await expect(panel).toHaveCount(0)
    await openTask(page, title)
    await expect(panel.getByRole('textbox', { name: 'Notes' })).toHaveValue('Notes saved the same way')
  })

  // The open empty comment box closes when it is left, which shrinks the panel. It waits for the
  // release, so a press on a control below it still lands where it was pressed. A real press and
  // release, at the height where closing it on the press moved Start a thread from under the pointer.
  test('leaving an empty comment box by a press below it still clicks what was pressed', async ({ page, request }, testInfo) => {
    await page.setViewportSize({ width: 1280, height: 1000 })
    const title = await createTask(request, testInfo, 'empty comment press')
    await openView(page)
    await openTask(page, title)
    const panel = page.getByRole('dialog', { name: 'Task details' })
    await panel.getByRole('button', { name: 'Add a comment' }).click()
    await expect(panel.getByRole('textbox', { name: 'Add a comment' })).toBeFocused()

    const start = panel.getByRole('button', { name: 'Start a thread' })
    await start.scrollIntoViewIfNeeded()
    const box = await start.boundingBox()
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.down()
    await page.mouse.up()

    await expect(panel.getByText('No posts yet.')).toBeVisible()
    await expect(panel.getByRole('textbox', { name: 'Add a comment' })).toHaveCount(0)
    await expect(panel.getByRole('button', { name: 'Add a comment' })).toBeVisible()
  })

  // A task with open subtasks shows their count after its name, as Asana's list does, and the
  // count is the button that shows them under it.
  test('a subtask count after a name shows the subtasks under the row', async ({ page, request }, testInfo) => {
    const headers = { Authorization: `Bearer ${TOKEN}` }
    const parentTitle = await createTask(request, testInfo, 'subtask parent')
    const parent = (await (await request.get('/api/tasks?limit=1000', { headers })).json()).tasks.find((t) => t.title === parentTitle)
    const subs = [`${parentTitle} first step`, `${parentTitle} second step`]
    for (const sub of subs) {
      const res = await request.post('/api/tasks', { headers, data: { title: sub, parentId: parent.id } })
      expect(res.ok()).toBeTruthy()
    }
    await openView(page)
    const toggle = page.getByRole('button', { name: `2 open subtasks of ${parentTitle}`, exact: true })
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(await smallTargets(rowEl(page, parentTitle), 'button')).toEqual([])
    await toggle.focus()
    await page.keyboard.press('Enter')
    await expect(toggle).toHaveAttribute('aria-expanded', 'true')
    // The panel did not open: the count is its own control.
    await expect(page.getByRole('dialog', { name: 'Task details' })).toHaveCount(0)
    const shown = page.getByRole('button', { name: `Open ${subs[0]}`, exact: true })
    await expect(shown).toBeVisible()
    await expect(page.getByRole('button', { name: `Open ${subs[1]}`, exact: true })).toBeVisible()
    await shown.click()
    await expect(page.getByRole('dialog', { name: 'Task details' }).getByRole('textbox', { name: 'Task title' })).toHaveValue(subs[0])
    await page.keyboard.press('Escape')
    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await expect(shown).toHaveCount(0)
  })

  // The subtasks shown under a task end with an Add subtask row: Enter adds one and keeps the box
  // open for the next, and Esc closes it.
  test('Add subtask after the shown subtasks adds several under the task', async ({ page, request }, testInfo) => {
    const headers = { Authorization: `Bearer ${TOKEN}` }
    const parentTitle = await createTask(request, testInfo, 'add subtask parent')
    const parent = (await (await request.get('/api/tasks?limit=1000', { headers })).json()).tasks.find((t) => t.title === parentTitle)
    const existing = `${parentTitle} existing step`
    expect((await request.post('/api/tasks', { headers, data: { title: existing, parentId: parent.id } })).ok()).toBeTruthy()
    await openView(page)
    const add = page.getByRole('button', { name: `Add subtask to ${parentTitle}`, exact: true })
    await expect(add).toHaveCount(0)
    const toggle = page.getByRole('button', { name: `1 open subtask of ${parentTitle}`, exact: true })
    await toggle.click()
    expect((await add.boundingBox()).height).toBeGreaterThanOrEqual(43.5)
    await add.click()
    const box = page.getByRole('textbox', { name: `New subtask of ${parentTitle}`, exact: true })
    await expect(box).toBeFocused()
    const added = [`${parentTitle} added one`, `${parentTitle} added two`]
    for (const title of added) {
      await box.fill(title)
      await box.press('Enter')
      await expect(page.getByRole('button', { name: `Open ${title}`, exact: true })).toBeVisible()
      await expect(box).toHaveValue('')
    }
    await expect(page.getByRole('button', { name: `3 open subtasks of ${parentTitle}`, exact: true })).toHaveAttribute('aria-expanded', 'true')
    await box.press('Escape')
    await expect(box).toHaveCount(0)
    await expect(add).toBeVisible()
  })

  test('Add task asks when it is due, and a repeat and a day picked there are saved', async ({ page, request }, testInfo) => {
    test.skip(isPhone(testInfo), 'the inline Add task row is a desktop control')
    const title = `UI test repeat add ${testInfo.project.name}`
    await openView(page)
    await page.getByRole('button', { name: 'Add task' }).first().click()
    const input = page.getByRole('textbox', { name: 'New task name' })
    await input.fill(title)
    await page.getByRole('button', { name: /^Due date(: .+)?$/ }).click()
    const due = page.getByRole('dialog', { name: `Due date for ${title}` })
    expect(await smallTargets(due, 'button, select')).toEqual([])
    await due.getByRole('button', { name: 'Tomorrow', exact: true }).click()
    await due.getByRole('combobox', { name: 'Repeats' }).selectOption({ label: 'Daily' })
    await due.getByRole('button', { name: 'Add task' }).click()
    await expect(due).toHaveCount(0)
    await expect(page.getByRole('button', { name: `Change due date for ${title}, repeats daily` })).toHaveText('Tomorrow')
    const res = await request.get('/api/tasks?limit=1000', { headers: { Authorization: `Bearer ${TOKEN}` } })
    const created = (await res.json()).tasks.find((t) => t.title === title)
    expect(created.recurrence).toBe('daily')
  })

  test('in the ungrouped list a task just added keeps its reorder handle while the Add task row is open', async ({ page }, testInfo) => {
    test.skip(isPhone(testInfo), 'the inline Add task row is a desktop control')
    const title = `UI test held handle ${testInfo.project.name}`
    await openView(page)
    await page.getByRole('button', { name: 'Group', exact: true }).click()
    await page.getByRole('dialog', { name: 'Group tasks' }).getByRole('combobox', { name: 'Group by' }).selectOption('none')
    await page.keyboard.press('Escape')
    await expect(page.getByRole('button', { name: /^Reorder / }).first()).toBeVisible()
    await page.getByRole('button', { name: 'Add task' }).first().click()
    const input = page.getByRole('textbox', { name: 'New task name' })
    await input.fill(title)
    await input.press('Enter')
    await expect(input).toBeFocused()
    await expect(page.getByRole('button', { name: `Reorder ${title}`, exact: true })).toBeVisible()
  })

  // A held task moved by its handle goes where it was moved, while the Add task row stays open
  // with the next name typed in it, and a second move goes on from there.
  test('a task just added and moved up by its handle shows where it was moved, and the draft stays', async ({ page }, testInfo) => {
    test.skip(isPhone(testInfo), 'the inline Add task row is a desktop control')
    const title = `UI test held move ${testInfo.project.name}`
    const draft = `UI test held draft ${testInfo.project.name}`
    await openView(page)
    await page.getByRole('button', { name: 'Group', exact: true }).click()
    await page.getByRole('dialog', { name: 'Group tasks' }).getByRole('combobox', { name: 'Group by' }).selectOption('none')
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: 'Add task' }).first().click()
    const input = page.getByRole('textbox', { name: 'New task name' })
    await input.fill(title)
    await input.press('Enter')
    await expect(page.getByRole('button', { name: `Reorder ${title}`, exact: true })).toBeVisible()
    await input.fill(draft)
    const order = () => page.getByRole('button', { name: /^Open / }).evaluateAll((els) => els.map((el) => el.getAttribute('aria-label')))
    const indexOf = async () => (await order()).indexOf(`Open ${title}`)
    const start = await indexOf()
    expect(start).toBeGreaterThan(1)
    // Focus moves to the handle by keyboard, which keeps the draft and the row open.
    await page.getByRole('button', { name: `Reorder ${title}`, exact: true }).focus()
    await page.keyboard.press('ArrowUp')
    await expect.poll(indexOf).toBe(start - 1)
    await page.keyboard.press('ArrowUp')
    await expect.poll(indexOf).toBe(start - 2)
    await expect(input).toHaveValue(draft)
  })

  test('of two tasks just added, the first moved down by its handle shows under the second', async ({ page }, testInfo) => {
    test.skip(isPhone(testInfo), 'the inline Add task row is a desktop control')
    const first = `UI test held pair A ${testInfo.project.name}`
    const second = `UI test held pair B ${testInfo.project.name}`
    const draft = `UI test held pair C ${testInfo.project.name}`
    await openView(page)
    await page.getByRole('button', { name: 'Group', exact: true }).click()
    await page.getByRole('dialog', { name: 'Group tasks' }).getByRole('combobox', { name: 'Group by' }).selectOption('none')
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: 'Add task' }).first().click()
    const input = page.getByRole('textbox', { name: 'New task name' })
    for (const title of [first, second]) {
      await input.fill(title)
      await input.press('Enter')
      await expect(page.getByRole('button', { name: `Reorder ${title}`, exact: true })).toBeVisible()
    }
    await input.fill(draft)
    const order = () => page.getByRole('button', { name: /^Open UI test held pair / }).evaluateAll((els) => els.map((el) => el.getAttribute('aria-label')))
    await expect.poll(order).toEqual([`Open ${first}`, `Open ${second}`])
    await page.getByRole('button', { name: `Reorder ${first}`, exact: true }).focus()
    await page.keyboard.press('ArrowDown')
    await expect.poll(order).toEqual([`Open ${second}`, `Open ${first}`])
    await expect(input).toHaveValue(draft)
  })

  test('a task already in the list moved down past two just added shows between them', async ({ page, request }, testInfo) => {
    test.skip(isPhone(testInfo), 'the inline Add task row is a desktop control')
    const existing = await createTask(request, testInfo, 'held among', { position: endPosition() })
    const first = `UI test held among A ${testInfo.project.name}`
    const second = `UI test held among B ${testInfo.project.name}`
    const draft = `UI test held among C ${testInfo.project.name}`
    await openView(page)
    await page.getByRole('button', { name: 'Group', exact: true }).click()
    await page.getByRole('dialog', { name: 'Group tasks' }).getByRole('combobox', { name: 'Group by' }).selectOption('none')
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: 'Add task' }).first().click()
    const input = page.getByRole('textbox', { name: 'New task name' })
    for (const title of [first, second]) {
      await input.fill(title)
      await input.press('Enter')
      await expect(page.getByRole('button', { name: `Reorder ${title}`, exact: true })).toBeVisible()
    }
    await input.fill(draft)
    const names = [existing, first, second].map((t) => `Open ${t}`)
    const order = () => page.getByRole('button', { name: /^Open / }).evaluateAll((els, keep) => els.map((el) => el.getAttribute('aria-label')).filter((n) => keep.includes(n)), names)
    await expect.poll(order).toEqual([`Open ${existing}`, `Open ${first}`, `Open ${second}`])
    await page.getByRole('button', { name: `Reorder ${existing}`, exact: true }).focus()
    await page.keyboard.press('ArrowDown')
    await expect.poll(order).toEqual([`Open ${first}`, `Open ${existing}`, `Open ${second}`])
    await page.keyboard.press('ArrowDown')
    await expect.poll(order).toEqual([`Open ${first}`, `Open ${second}`, `Open ${existing}`])
    await expect(input).toHaveValue(draft)
  })

  // As in Asana: the date button beside the name opens the picker, a day only selects, and a plain
  // Weekly follows the day picked after it, with its next dates tinted on the month.
  test('the due date button opens the picker, and Weekly follows the day picked', async ({ page, request }, testInfo) => {
    test.skip(isPhone(testInfo), 'the inline Add task row is a desktop control')
    const title = `UI test weekly add ${testInfo.project.name}`
    await openView(page)
    await page.getByRole('button', { name: 'Add task' }).first().click()
    await page.getByRole('textbox', { name: 'New task name' }).fill(title)
    await page.getByRole('button', { name: /^Due date(: .+)?$/ }).click()
    const due = page.getByRole('dialog', { name: `Due date for ${title}` })
    await due.getByRole('combobox', { name: 'Repeats' }).selectOption('weekly')
    await due.getByRole('button', { name: 'Next month' }).click()
    const day = due.getByRole('grid').getByRole('button', { name: /\b15, \d{4}/ })
    await day.click()
    await expect(day).toHaveAttribute('aria-pressed', 'true')
    await expect(due.getByRole('grid').getByRole('button', { name: /\b22, \d{4}, repeats$/ })).toBeVisible()
    await due.getByRole('button', { name: 'Add task' }).click()
    await expect(due).toHaveCount(0)
    // The task is saved after the picker closes, and a month ahead it sits in the collapsed Later group.
    await expect.poll(() => listTaskTitles(request)).toContain(title)
    const created = await (async () => {
      const res = await request.get('/api/tasks?limit=1000', { headers: { Authorization: `Bearer ${TOKEN}` } })
      return (await res.json()).tasks.find((t) => t.title === title)
    })()
    expect(created.dueAt).toMatch(/-15$/)
    const weekday = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'][new Date(`${created.dueAt}T12:00`).getDay()]
    expect(created.recurrence).toBe(`FREQ=WEEKLY;BYDAY=${weekday}`)
  })

  test('Esc on the due step goes back to the title without adding anything', async ({ page, request }, testInfo) => {
    test.skip(isPhone(testInfo), 'the inline Add task row is a desktop control')
    await openView(page)
    const before = (await listTaskTitles(request)).length
    await page.getByRole('button', { name: 'Add task' }).first().click()
    const input = page.getByRole('textbox', { name: 'New task name' })
    await input.fill('UI test not yet')
    await page.getByRole('button', { name: /^Due date(: .+)?$/ }).click()
    const due = page.getByRole('dialog', { name: 'Due date for UI test not yet' })
    await expect(due).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(due).toHaveCount(0)
    await expect(input).toBeFocused()
    await expect(input).toHaveValue('UI test not yet')
    await input.press('Escape')
    expect((await listTaskTitles(request)).length).toBe(before)
  })

  // As in Asana's list: a click elsewhere adds what was typed and closes the row, and the click
  // still does what it was for (here, expanding Later).
  test('a click elsewhere adds the typed task and closes the row', async ({ page, request }, testInfo) => {
    const title = `UI test clicked away ${testInfo.project.name}`
    await openView(page)
    await page.getByRole('button', { name: 'Add task' }).first().click()
    const input = page.getByRole('textbox', { name: 'New task name' })
    await input.fill(title)
    await page.getByRole('button', { name: 'Expand Later' }).click()
    await expect(row(page, 'Plan next marketing post')).toBeVisible()
    await expect(input).toHaveCount(0)
    await expect(row(page, title)).toBeVisible()
    expect(await listTaskTitles(request)).toContain(title)
  })

  // Focus is in "When is it due?", not the name, so it is the click that closes the picker that
  // adds the task, with the day picked there. It once left the row unsaved, name and day showing,
  // until it was clicked back into.
  test('a click elsewhere with "When is it due?" open adds the task on the day picked', async ({ page, request }, testInfo) => {
    test.skip(isPhone(testInfo), 'the picker covers the list on a phone; the unit tests cover a tap')
    const title = `UI test picked then clicked away ${testInfo.project.name}`
    await openView(page)
    await page.getByRole('button', { name: 'Add task' }).first().click()
    const input = page.getByRole('textbox', { name: 'New task name' })
    await input.fill(title)
    await page.getByRole('button', { name: /^Due date(: .+)?$/ }).click()
    const due = page.getByRole('dialog', { name: `Due date for ${title}` })
    await due.getByRole('button', { name: 'Tomorrow', exact: true }).click()
    await page.getByRole('button', { name: 'Expand Later' }).click()
    await expect(due).toHaveCount(0)
    await expect(input).toHaveCount(0)
    await expect(row(page, title)).toBeVisible()
    const res = await request.get(`/api/tasks?text=${encodeURIComponent(title)}`, { headers: { Authorization: `Bearer ${TOKEN}` } })
    const [task] = (await res.json()).tasks.filter((t) => t.title === title)
    const tomorrow = await page.evaluate(() => {
      const d = new Date()
      d.setDate(d.getDate() + 1)
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    })
    expect(task?.dueAt).toBe(tomorrow)
  })

  test('Esc cancels Add task without creating anything', async ({ page, request }) => {
    await openView(page)
    const before = (await listTaskTitles(request)).length
    await page.getByRole('button', { name: 'Add task' }).first().click()
    const input = page.getByRole('textbox', { name: 'New task name' })
    await input.fill('Should never exist')
    await input.press('Escape')
    await expect(input).toHaveCount(0)
    expect((await listTaskTitles(request)).length).toBe(before)
  })

  test('on a phone, Add task opens a sheet that creates with a due date and a project', async ({ page, request }, testInfo) => {
    test.skip(!isPhone(testInfo), 'phone layout only')
    const title = `UI test sheet ${testInfo.project.name}`
    await openView(page)
    await page.getByRole('button', { name: 'New task' }).click()
    const sheet = page.getByRole('dialog', { name: 'New task' })
    await expect(sheet).toBeVisible()
    expect(await smallTargets(sheet, 'button, select, input:not([type="date"])')).toEqual([])
    await sheet.getByRole('textbox', { name: 'New task name' }).fill(title)
    await sheet.getByRole('button', { name: 'Tomorrow', exact: true }).click()
    await sheet.getByRole('combobox', { name: 'Project' }).selectOption({ label: 'UI Test Project' })
    await sheet.getByRole('button', { name: 'Create' }).click()
    await expect(sheet).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'New task' })).toBeFocused()
    await expect(page.getByRole('button', { name: `Change due date for ${title}` })).toHaveText('Tomorrow')
    const res = await request.get('/api/tasks?limit=1000', { headers: { Authorization: `Bearer ${TOKEN}` } })
    const created = (await res.json()).tasks.find((t) => t.title === title)
    expect(created.projectId).toBeTruthy()
  })

  // Quick add from a share: the web app manifest's share_target and the Android app both open the
  // dashboard with these parameters (src/command-center/shareIntake.js).
  test('a share in the URL opens the sheet prefilled, strips the parameters, and creates with the link', async ({ page, request }, testInfo) => {
    const title = `UI test share ${testInfo.project.name}`
    await openView(page, 'mytasks', `share-text=${encodeURIComponent(`${title} https://example.com/shared/page`)}`)
    const sheet = page.getByRole('dialog', { name: 'New task' })
    await expect(sheet).toBeVisible()
    await expect(sheet.getByRole('textbox', { name: 'New task name' })).toHaveValue(title)
    await expect(sheet.getByText('Link: example.com/shared/page')).toBeVisible()
    expect(new URL(page.url()).searchParams.has('share-text')).toBe(false)
    await sheet.getByRole('button', { name: 'Create' }).click()
    await expect(sheet).toHaveCount(0)
    await expect(page.getByText(title).first()).toBeVisible()
    const res = await request.get('/api/tasks?limit=1000', { headers: { Authorization: `Bearer ${TOKEN}` } })
    const created = (await res.json()).tasks.find((t) => t.title === title)
    expect(created.sourceUrl).toBe('https://example.com/shared/page')
    expect(created.untrustedText).toBe(false)
  })

  // A reminder tap in the Android app, and ?task=<id> in the URL, open that task's panel.
  test('a task link in the URL opens that task and strips the parameter', async ({ page, request }, testInfo) => {
    const title = await createTask(request, testInfo, 'task link')
    const res = await request.get('/api/tasks?limit=1000', { headers: { Authorization: `Bearer ${TOKEN}` } })
    const id = (await res.json()).tasks.find((t) => t.title === title).id
    await openView(page, 'mytasks', `task=${id}`)
    const panel = page.getByRole('dialog', { name: 'Task details' })
    await expect(panel).toBeVisible()
    await expect(panel.getByRole('textbox', { name: 'Task title' })).toHaveValue(title)
    expect(new URL(page.url()).searchParams.has('task')).toBe(false)
  })

  test('on a phone, a new task is due today by default, and one with No date or a date in Later is shown', async ({ page }, testInfo) => {
    test.skip(!isPhone(testInfo), 'phone layout only')
    // Both groups start collapsed (DEFAULT_COLLAPSED in MyTasksTab.jsx): the new task's group
    // opens, or a good save looks like a failed one.
    await openView(page)
    await expect(page.getByRole('button', { name: 'Expand Later' })).toBeVisible()
    const sheet = page.getByRole('dialog', { name: 'New task' })

    const today = `UI test default date ${testInfo.project.name}`
    await page.getByRole('button', { name: 'New task' }).click()
    await sheet.getByRole('textbox', { name: 'New task name' }).fill(today)
    await expect(sheet.getByRole('button', { name: 'Today', exact: true })).toHaveAttribute('aria-pressed', 'true')
    await sheet.getByRole('button', { name: 'Create' }).click()
    await expect(sheet).toHaveCount(0)
    await expect(page.getByRole('button', { name: `Change due date for ${today}` })).toHaveText('Today')

    const noDate = `UI test no date ${testInfo.project.name}`
    await page.getByRole('button', { name: 'New task' }).click()
    await sheet.getByRole('textbox', { name: 'New task name' }).fill(noDate)
    await sheet.getByRole('button', { name: 'No date', exact: true }).click()
    await sheet.getByRole('button', { name: 'Create' }).click()
    await expect(sheet).toHaveCount(0)
    await expect(row(page, noDate)).toBeVisible()
    await expect(page.getByRole('button', { name: 'Collapse No due date' })).toBeVisible()

    const later = `UI test later date ${testInfo.project.name}`
    await page.getByRole('button', { name: 'New task' }).click()
    await sheet.getByRole('textbox', { name: 'New task name' }).fill(later)
    // The 15th of next month is always past the next seven days.
    await sheet.getByRole('button', { name: 'Pick a date' }).click()
    await sheet.getByRole('button', { name: 'Next month' }).click()
    await sheet.getByRole('grid').getByRole('button', { name: /\b15, \d{4}$/ }).click()
    await sheet.getByRole('button', { name: 'Done' }).click()
    await expect(sheet.getByRole('button', { name: 'Create' })).toBeFocused()
    await sheet.getByRole('button', { name: 'Create' }).click()
    await expect(sheet).toHaveCount(0)
    await expect(row(page, later)).toBeVisible()
    await expect(page.getByRole('button', { name: 'Collapse Later' })).toBeVisible()
  })

  test('on a phone, an open sheet keeps its draft when the viewport turns to landscape and back', async ({ page }, testInfo) => {
    test.skip(!isPhone(testInfo), 'phone layout only')
    await openView(page)
    await page.getByRole('button', { name: 'New task' }).click()
    const sheet = page.getByRole('dialog', { name: 'New task' })
    await sheet.getByRole('textbox', { name: 'New task name' }).fill('UI test rotated draft')
    await sheet.getByRole('textbox', { name: 'Notes' }).fill('kept across the breakpoint')
    await sheet.getByRole('button', { name: 'Tomorrow', exact: true }).click()
    await sheet.getByRole('combobox', { name: 'Project' }).selectOption({ label: 'UI Test Project' })

    await page.setViewportSize({ width: 844, height: 390 })
    await expect(sheet).toBeVisible()
    await page.setViewportSize({ width: 390, height: 844 })

    await expect(sheet).toBeVisible()
    await expect(sheet.getByRole('textbox', { name: 'New task name' })).toHaveValue('UI test rotated draft')
    await expect(sheet.getByRole('textbox', { name: 'Notes' })).toHaveValue('kept across the breakpoint')
    await expect(sheet.getByRole('button', { name: 'Tomorrow', exact: true })).toHaveAttribute('aria-pressed', 'true')
    expect(await sheet.getByRole('combobox', { name: 'Project' }).evaluate((el) => el.selectedOptions[0].label)).toBe('UI Test Project')
    await sheet.getByRole('button', { name: 'Close new task' }).click()
    await expect(sheet).toHaveCount(0)
  })

  test('ticking the checkbox completes the task and it stays gone after a reload', async ({ page, request }, testInfo) => {
    const title = await createTask(request, testInfo, 'complete')
    await openView(page)
    await page.getByRole('checkbox', { name: `Complete ${title}` }).click()
    await expect(row(page, title)).toHaveCount(0)
    await openView(page)
    await expect(row(page, title)).toHaveCount(0)
  })

  test('sorting by name descending reorders rows inside a group', async ({ page }) => {
    await openView(page)
    await page.getByRole('button', { name: 'Sort', exact: true }).click()
    const sort = page.getByRole('dialog', { name: 'Sort tasks' })
    await sort.getByRole('combobox', { name: 'Sort by' }).selectOption('name')
    await sort.getByRole('combobox', { name: 'Direction' }).selectOption('desc')
    await page.keyboard.press('Escape')
    await expect(page.getByRole('button', { name: 'Sort: Name, descending' })).toBeVisible()
    await expect(row(page, 'Review dashboard focus ring contrast')).toBeVisible()
    const labels = await page
      .getByRole('button', { name: /^Open Re(ply to accessibility|view dashboard)/ })
      .evaluateAll((els) => els.map((el) => el.getAttribute('aria-label')))
    expect(labels).toEqual(['Open Review dashboard focus ring contrast', 'Open Reply to accessibility audit feedback'])
  })

  // The manual sort: each row leads with a handle that drags, and whose menu and arrow keys make
  // the same moves. Both tasks are due today, so they share a group and the second (numbered
  // last by position) starts under the first.
  // Manual is the default sort, so a fresh browser already shows the handles.
  async function manualSort(page) {
    await expect(page.getByRole('button', { name: 'Sort', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: /^Reorder / }).first()).toBeVisible()
  }
  const reorderOrder = (page, label) => page
    .getByRole('button', { name: new RegExp(`^Open UI test ${label} `) })
    .evaluateAll((els) => els.map((el) => el.getAttribute('aria-label')))

  test('under the manual sort a handle menu moves a row, and the order survives a reload', async ({ page, request }, testInfo) => {
    const first = await createTask(request, testInfo, 'reorder-menu', { position: endPosition() })
    const second = await createTask(request, testInfo, 'reorder-menu', { position: endPosition() })
    await openView(page)
    await manualSort(page)
    expect(await reorderOrder(page, 'reorder-menu')).toEqual([`Open ${first}`, `Open ${second}`])

    await page.getByRole('button', { name: `Reorder ${second}` }).click()
    const menu = page.getByRole('menu', { name: `Reorder ${second}` })
    await expect(menu.getByRole('menuitem', { name: 'Move down' })).toBeDisabled()
    await menu.getByRole('menuitem', { name: 'Move up' }).click()
    await expect.poll(() => reorderOrder(page, 'reorder-menu')).toEqual([`Open ${second}`, `Open ${first}`])
    await expect(page.getByRole('status').filter({ hasText: `${second} moved to` })).toHaveCount(1)

    await openView(page)
    expect(await reorderOrder(page, 'reorder-menu')).toEqual([`Open ${second}`, `Open ${first}`])
  })

  // Under another sort the rows it ranks the same keep the manual order between them, and a
  // handle moves a row among those: both tasks are due today with no time, so they tie.
  test('under the Due date sort a handle moves a row among those due the same day', async ({ page, request }, testInfo) => {
    const first = await createTask(request, testInfo, 'reorder-tied', { position: endPosition() })
    const second = await createTask(request, testInfo, 'reorder-tied', { position: endPosition() })
    await openView(page)
    await page.getByRole('button', { name: 'Sort', exact: true }).click()
    await page.getByRole('dialog', { name: 'Sort tasks' }).getByRole('combobox', { name: 'Sort by' }).selectOption('due')
    await page.keyboard.press('Escape')
    await expect(page.getByRole('button', { name: 'Sort: Due date, ascending' })).toBeVisible()
    expect(await reorderOrder(page, 'reorder-tied')).toEqual([`Open ${first}`, `Open ${second}`])
    await page.getByRole('button', { name: `Reorder ${second}` }).focus()
    await page.keyboard.press('ArrowUp')
    await expect.poll(() => reorderOrder(page, 'reorder-tied')).toEqual([`Open ${second}`, `Open ${first}`])
    await openView(page)
    await expect(page.getByRole('button', { name: 'Sort: Due date, ascending' })).toBeVisible()
    expect(await reorderOrder(page, 'reorder-tied')).toEqual([`Open ${second}`, `Open ${first}`])
  })

  test('under the manual sort the arrow keys move the focused handle one row', async ({ page, request }, testInfo) => {
    const first = await createTask(request, testInfo, 'reorder-keys', { position: endPosition() })
    const second = await createTask(request, testInfo, 'reorder-keys', { position: endPosition() })
    await openView(page)
    await manualSort(page)
    await page.getByRole('button', { name: `Reorder ${first}` }).focus()
    await page.keyboard.press('ArrowDown')
    await expect.poll(() => reorderOrder(page, 'reorder-keys')).toEqual([`Open ${second}`, `Open ${first}`])
    await expect(page.getByRole('button', { name: `Reorder ${first}` })).toBeFocused()
    await page.keyboard.press('ArrowUp')
    await expect.poll(() => reorderOrder(page, 'reorder-keys')).toEqual([`Open ${first}`, `Open ${second}`])
  })

  test('under the manual sort dragging a handle drops the row where the rows make room', async ({ page, request }, testInfo) => {
    const first = await createTask(request, testInfo, 'reorder-drag', { position: endPosition() })
    const second = await createTask(request, testInfo, 'reorder-drag', { position: endPosition() })
    await openView(page)
    await manualSort(page)
    const handle = page.getByRole('button', { name: `Reorder ${second}` })
    // Other tests' rows push these down the group, so centre the pair before measuring either.
    await rowEl(page, first).evaluate((el) => el.scrollIntoView({ block: 'center' }))
    const from = await handle.boundingBox()
    const target = await rowEl(page, first).boundingBox()
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2)
    await page.mouse.down()
    await page.mouse.move(from.x + from.width / 2, from.y - 10, { steps: 4 })
    await page.mouse.move(from.x + from.width / 2, target.y + 6, { steps: 6 })
    await expect(rowEl(page, second)).toHaveClass(/is-dragging/)
    // The row it passed slides down into the place it came from.
    await expect.poll(async () => Math.round((await rowEl(page, first).boundingBox()).y)).toBe(Math.round(target.y + target.height))
    await page.mouse.up()
    await expect.poll(() => reorderOrder(page, 'reorder-drag')).toEqual([`Open ${second}`, `Open ${first}`])
    await expect(page.getByRole('menu')).toHaveCount(0)
  })

  // The rows slide past the held row rather than the list opening a second space for it, so the
  // list keeps its length, a still pointer has one answer, and nothing jumps on the way or at the
  // end: the row lands where the empty place was.
  test('under the manual sort the rows slide past a held row and the list never grows', async ({ page, request }, testInfo) => {
    const held = await createTask(request, testInfo, 'reorder-slide', { position: endPosition() })
    const middle = await createTask(request, testInfo, 'reorder-slide', { position: endPosition() })
    const last = await createTask(request, testInfo, 'reorder-slide', { position: endPosition() })
    await openView(page)
    await manualSort(page)
    await rowEl(page, middle).evaluate((el) => el.scrollIntoView({ block: 'center' }))
    const top = async (title) => Math.round((await rowEl(page, title).boundingBox()).y)
    const rest = { held: await top(held), middle: await top(middle), last: await top(last) }
    const from = await page.getByRole('button', { name: `Reorder ${held}` }).boundingBox()
    const height = (await rowEl(page, held).boundingBox()).height
    const x = from.x + from.width / 2
    const y = from.y + from.height / 2
    const tops = async () => ({ held: await top(held), middle: await top(middle), last: await top(last) })
    await page.mouse.move(x, y)
    await page.mouse.down()

    // Picked up, before it reaches the next row: the empty groups show as drop targets, and the
    // rows under the pointer stay where they are.
    await page.mouse.move(x, y + 8, { steps: 3 })
    await expect(rowEl(page, held)).toHaveClass(/is-dragging/)
    await expect.poll(tops).toEqual(rest)
    const pageHeight = await page.evaluate(() => document.documentElement.scrollHeight)

    // Most of the way over the next row: it has slid up, and its place is the held row's.
    await page.mouse.move(x, y + height * 0.75, { steps: 4 })
    await expect.poll(tops).toEqual({ held: rest.middle, middle: rest.held, last: rest.last })
    await page.mouse.move(x, y + height * 0.75 + 1)
    await expect.poll(tops).toEqual({ held: rest.middle, middle: rest.held, last: rest.last })
    expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBe(pageHeight)

    // Back: it slides down again. Esc then puts everything where it was.
    await page.mouse.move(x, y + 4, { steps: 4 })
    await expect.poll(tops).toEqual(rest)
    await page.mouse.move(x, y + height * 1.75, { steps: 6 })
    await expect.poll(tops).toEqual({ held: rest.last, middle: rest.held, last: rest.middle })
    await page.keyboard.press('Escape')
    await page.mouse.up()
    await expect(rowEl(page, held)).not.toHaveClass(/is-dragging/)
    await expect.poll(tops).toEqual(rest)

    // Dropped, it stays where the empty place was, and the copy is gone once it has landed.
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x, y + height * 1.75, { steps: 8 })
    await expect.poll(tops).toEqual({ held: rest.last, middle: rest.held, last: rest.middle })
    await page.mouse.up()
    expect(await tops()).toEqual({ held: rest.last, middle: rest.held, last: rest.middle })
    await expect(page.locator('[inert][aria-hidden="true"]')).toHaveCount(0)
    await expect.poll(() => reorderOrder(page, 'reorder-slide')).toEqual([`Open ${middle}`, `Open ${last}`, `Open ${held}`])
  })

  test('a row held still at the edge of the window goes on scrolling the page', async ({ page, request }, testInfo) => {
    const title = await createTask(request, testInfo, 'reorder-scroll', { position: endPosition() })
    // A short window, so the list is longer than it at any width.
    await page.setViewportSize({ width: page.viewportSize().width, height: 480 })
    await openView(page)
    await manualSort(page)
    await rowEl(page, title).evaluate((el) => el.scrollIntoView({ block: 'center' }))
    const from = await page.getByRole('button', { name: `Reorder ${title}`, exact: true }).boundingBox()
    const x = from.x + from.width / 2
    await page.mouse.move(x, from.y + from.height / 2)
    await page.mouse.down()
    await page.mouse.move(x, page.viewportSize().height - 20, { steps: 6 })
    const scrolled = () => page.evaluate(() => window.scrollY)
    const start = await scrolled()
    await expect.poll(scrolled).toBeGreaterThan(start + 100)
    await page.keyboard.press('Escape')
    await page.mouse.up()
    const end = await scrolled()
    await page.evaluate(() => new Promise((done) => { requestAnimationFrame(() => requestAnimationFrame(done)) }))
    expect(await scrolled()).toBe(end)
  })

  // Under the manual sort with the default grouping, a row can leave its day: the group it lands
  // in sets the date (Today and Tomorrow directly, a range through the date picker).
  const dueButton = (page, title) => page.getByRole('button', { name: new RegExp(`^Change due date for ${title}`) })
  const firstInGroup = (page, group) => page.locator(`[data-reorder-group="${group}"] [data-task-id]`).first()

  // Holds a task's handle and moves it to the header of the named group, which a range group
  // only shows once a row is held. Returns with the button still down.
  //
  // The header has to be in the window, clear of the edges where the page scrolls under the pointer,
  // so the row starts near it: at the end of its group, with any group in between collapsed.
  async function dragToHeader(page, title, header) {
    const handle = page.getByRole('button', { name: `Reorder ${title}`, exact: true })
    await rowEl(page, title).evaluate((el) => el.scrollIntoView({ block: 'center' }))
    const from = await handle.boundingBox()
    const x = from.x + from.width / 2
    await page.mouse.move(x, from.y + from.height / 2)
    await page.mouse.down()
    await page.mouse.move(x, from.y + from.height / 2 + 8, { steps: 4 })
    await expect(rowEl(page, title)).toHaveClass(/is-dragging/)
    const target = page.getByRole('button', { name: new RegExp(`^(Collapse|Expand) ${header}$`) })
    await expect(target).toBeVisible()
    const box = await target.boundingBox()
    const y = box.y + box.height / 2
    expect(y > 100 && y < page.viewportSize().height - 100, `the ${header} header is at ${y}px, too near the edge or past it`).toBe(true)
    await page.mouse.move(x, y, { steps: 8 })
  }

  // The store puts a new task first; one added from the list's own row stays where it was typed,
  // at the end of its group, when the row closes and after a reload.
  // A subtask due today is also a row of its own in Today, after its parent: a new task goes after it too.
  test('a task added from the row stays at the end of its group when the row closes', async ({ page, request }, testInfo) => {
    test.skip(isPhone(testInfo), 'the inline Add task row is a desktop control')
    const auth = { Authorization: `Bearer ${TOKEN}` }
    const parent = await createTask(request, testInfo, 'added last parent', { position: endPosition() })
    const listed = async () => (await (await request.get('/api/tasks', { headers: auth })).json()).tasks
    const parentId = (await listed()).find((t) => t.title === parent).id
    // Well after its parent in the one order, as a subtask added later is. The numbers come from
    // the shared counter, so the tasks later tests number last still end their groups.
    for (let i = 0; i < 9; i++) endPosition()
    const sub = await createTask(request, testInfo, 'added last subtask', { parentId, position: endPosition() })
    const title = `UI test added last ${testInfo.project.name}`
    try {
      await openView(page)
      await manualSort(page)
      await page.getByRole('button', { name: 'Add task' }).first().click()
      const input = page.getByRole('textbox', { name: 'New task name' })
      await input.fill(title)
      await input.press('Enter')
      await expect(rowEl(page, title)).toBeVisible()
      await input.press('Escape')
      const lastInToday = page.locator('[data-reorder-group="today"] [data-task-id]').last()
      await expect(lastInToday).toContainText(title)
      await openView(page)
      await expect(lastInToday).toContainText(title)
    } finally {
      // The added task took the number after the subtask's: the counter skips it, and all three
      // are completed, so they leave Today to the tests that follow in this worker.
      endPosition()
      for (const t of await listed()) {
        if ([parent, sub, title].includes(t.title)) await request.post(`/api/tasks/${t.id}/complete`, { headers: auth })
      }
    }
  })

  test('under the manual sort dragging a row onto Tomorrow sets its date and puts it at the top', async ({ page, request }, testInfo) => {
    // At the end of Today, just above Tomorrow's header (a new task goes first): from the top of
    // a long Today on a phone the drag would scroll the page and land under the header.
    const title = await createTask(request, testInfo, 'day-drag', { position: endPosition() })
    await openView(page)
    await manualSort(page)
    await dragToHeader(page, title, 'Tomorrow')
    await expect(rowEl(page, title)).toHaveClass(/is-dragging/)
    await page.mouse.up()
    await expect(dueButton(page, title)).toContainText('Tomorrow')
    await expect(firstInGroup(page, 'tomorrow')).toContainText(title)
    await openView(page)
    await expect(dueButton(page, title)).toContainText('Tomorrow')
    await expect(firstInGroup(page, 'tomorrow')).toContainText(title)
  })

  // Under another sort the row still changes day, and the sort places it in its new group: the
  // header marks the drop, with no gap between rows to say where it would go.
  test('under the Priority sort dragging a row onto Tomorrow sets its date', async ({ page, request }, testInfo) => {
    const title = await createTask(request, testInfo, 'day-drag-priority', { position: endPosition() })
    await openView(page)
    await page.getByRole('button', { name: 'Sort', exact: true }).click()
    await page.getByRole('dialog', { name: 'Sort tasks' }).getByRole('combobox', { name: 'Sort by' }).selectOption('priority')
    await page.keyboard.press('Escape')
    await expect(page.getByRole('button', { name: 'Sort: Priority, ascending' })).toBeVisible()
    await dragToHeader(page, title, 'Tomorrow')
    await expect(rowEl(page, title)).toHaveClass(/is-dragging/)
    await expect(page.locator('[data-reorder-group="tomorrow"] [data-reorder-header]')).toHaveClass(/is-drop-target/)
    await page.mouse.up()
    await expect(dueButton(page, title)).toContainText('Tomorrow')
    await expect(page.locator('[data-reorder-group="tomorrow"]').getByRole('button', { name: `Open ${title}` })).toBeVisible()
    await openView(page)
    await expect(dueButton(page, title)).toContainText('Tomorrow')

    // Up onto the header too, from the group below it: the day is the one under the pointer.
    const soon = new Date(Date.now() + 3 * 86400000)
    const dueAt = [soon.getFullYear(), String(soon.getMonth() + 1).padStart(2, '0'), String(soon.getDate()).padStart(2, '0')].join('-')
    const below = await createTask(request, testInfo, 'day-drag-below', { dueAt, priority: 'urgent' })
    await openView(page)
    await page.getByRole('button', { name: 'Collapse Tomorrow' }).click()
    await dragToHeader(page, below, 'Tomorrow')
    await expect(page.locator('[data-reorder-group="tomorrow"] [data-reorder-header]')).toHaveClass(/is-drop-target/)
    await page.mouse.up()
    await expect(dueButton(page, below)).toContainText('Tomorrow')
  })

  test('dragging a row into Next 7 days opens the date picker on it; Escape puts the row back, a pick saves', async ({ page, request }, testInfo) => {
    const title = await createTask(request, testInfo, 'range-drag', { position: endPosition() })
    await openView(page)
    await manualSort(page)
    await page.getByRole('button', { name: 'Collapse Tomorrow' }).click()
    await dragToHeader(page, title, 'Next 7 days')
    await page.mouse.up()
    const picker = page.getByRole('dialog', { name: `Due date for ${title}` })
    await expect(picker).toBeVisible()
    await expect(dueButton(page, title)).not.toContainText('Today')
    await page.keyboard.press('Escape')
    await expect(picker).toHaveCount(0)
    await expect(dueButton(page, title)).toContainText('Today')
    await expect(page.getByRole('button', { name: `Reorder ${title}` })).toBeFocused()
    await openView(page)
    await expect(dueButton(page, title)).toContainText('Today')

    await dragToHeader(page, title, 'Next 7 days')
    await page.mouse.up()
    await expect(picker).toBeVisible()
    await picker.getByRole('button', { name: 'Tomorrow', exact: true }).click()
    await expect(picker).toHaveCount(0)
    await page.getByRole('button', { name: 'Expand Tomorrow' }).click()
    await expect(dueButton(page, title)).toContainText('Tomorrow')
    await openView(page)
    await expect(dueButton(page, title)).toContainText('Tomorrow')
  })

  test('under the manual sort ArrowDown on the last row of Today moves it to Tomorrow and the handle keeps focus', async ({ page, request }, testInfo) => {
    const title = await createTask(request, testInfo, 'day-keys', { position: endPosition() })
    await openView(page)
    await manualSort(page)
    const handle = page.getByRole('button', { name: `Reorder ${title}` })
    // Numbered last, so it ends its day group.
    await handle.scrollIntoViewIfNeeded()
    await handle.focus()
    await page.keyboard.press('ArrowDown')
    await expect(dueButton(page, title)).toContainText('Tomorrow')
    await expect(firstInGroup(page, 'tomorrow')).toContainText(title)
    await expect(page.getByRole('button', { name: `Reorder ${title}` })).toBeFocused()
    await openView(page)
    await expect(dueButton(page, title)).toContainText('Tomorrow')
  })

  // The name is its own button: a click on the text edits it in place, and above 640px so does a
  // click in the space after the text; the panel button ending the name cell opens the panel.
  test('clicking the title edits the name in place, Enter saves it, and it survives a reload', async ({ page, request }, testInfo) => {
    const title = await createTask(request, testInfo, 'rename')
    await openView(page)
    await page.getByRole('button', { name: `Rename ${title}` }).click()
    const input = page.getByRole('textbox', { name: 'Task name' })
    await expect(input).toBeFocused()
    await expect(page.getByRole('dialog', { name: 'Task details' })).toHaveCount(0)
    await input.fill(`${title} renamed`)
    await input.press('Enter')
    await expect(page.getByRole('button', { name: `Rename ${title} renamed` })).toBeFocused()
    await openView(page)
    await expect(row(page, `${title} renamed`)).toBeVisible()
  })

  test('above 640px a click in the space after a short name edits it, and the caret goes to the end', async ({ page, request }, testInfo) => {
    test.skip(isPhone(testInfo), 'desktop layout only')
    const title = await createTask(request, testInfo, 'wide')
    await openView(page)
    const rename = await page.getByRole('button', { name: `Rename ${title}`, exact: true }).boundingBox()
    const open = await row(page, title).boundingBox()
    // The name's target runs on to the panel button, not only over its words.
    expect(open.x - (rename.x + rename.width)).toBeLessThanOrEqual(12)
    await page.mouse.click(rename.x + rename.width - 8, rename.y + rename.height / 2)
    const input = page.getByRole('textbox', { name: 'Task name' })
    await expect(input).toBeFocused()
    await expect(page.getByRole('dialog', { name: 'Task details' })).toHaveCount(0)
    expect(await input.evaluate((el) => el.selectionStart)).toBe(title.length)
    await input.press('Escape')
  })

  test('Escape leaves the name as it was, and clicking away saves the new one', async ({ page, request }, testInfo) => {
    const title = await createTask(request, testInfo, 'rename-esc')
    await openView(page)
    await page.getByRole('button', { name: `Rename ${title}` }).click()
    await page.getByRole('textbox', { name: 'Task name' }).fill('Never saved')
    await page.keyboard.press('Escape')
    await expect(page.getByRole('button', { name: `Rename ${title}` })).toBeFocused()
    await page.getByRole('button', { name: `Rename ${title}` }).click()
    await page.getByRole('textbox', { name: 'Task name' }).fill(`${title} by blur`)
    await page.getByRole('button', { name: 'Sort', exact: true }).click()
    await page.keyboard.press('Escape')
    await openView(page)
    await expect(row(page, `${title} by blur`)).toBeVisible()
  })

  test('the panel button at the end of the name cell opens the task, and Rename is reached by keyboard', async ({ page, request }, testInfo) => {
    const title = await createTask(request, testInfo, 'open-target')
    await openView(page)
    const open = row(page, title)
    await open.scrollIntoViewIfNeeded()
    await open.click()
    const panel = page.getByRole('dialog', { name: 'Task details' })
    await expect(panel).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(panel).toHaveCount(0)

    const rename = page.getByRole('button', { name: `Rename ${title}` })
    await rename.focus()
    await page.keyboard.press('Enter')
    await expect(page.getByRole('textbox', { name: 'Task name' })).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(rename).toBeFocused()
    await page.keyboard.press('Space')
    await expect(page.getByRole('textbox', { name: 'Task name' })).toBeFocused()
    await page.keyboard.press('Escape')
    // Tab goes on to the panel button, and Enter on it opens the task. On a phone the date comes
    // first, between the name and the panel button, as it does on the screen.
    await page.keyboard.press('Tab')
    if (isPhone(testInfo)) {
      await expect(page.getByRole('button', { name: `Change due date for ${title}` })).toBeFocused()
      await page.keyboard.press('Tab')
    }
    await expect(open).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(panel).toBeVisible()
  })

  test('filtering by Urgent leaves only urgent tasks and Clear filters restores the rest', async ({ page }) => {
    await openView(page)
    await page.getByRole('button', { name: 'Filter' }).click()
    await page.getByRole('dialog', { name: 'Filter tasks' }).getByRole('button', { name: 'Urgent', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Filter: 1' })).toBeVisible()
    await expect(row(page, 'Reply to accessibility audit feedback')).toBeVisible()
    await expect(row(page, 'Renew domain for the portfolio site')).toHaveCount(0)
    await page.getByRole('button', { name: 'Clear filters' }).click()
    await page.keyboard.press('Escape')
    await expect(row(page, 'Renew domain for the portfolio site')).toBeVisible()
  })

  test('a task linked to a goal from its panel is what the Goal filter leaves', async ({ page, request }, testInfo) => {
    const goal = await createGoal(request, testInfo, 'moves')
    const title = await createTask(request, testInfo, 'linked')
    await openView(page)
    await openTask(page, title)
    const panel = page.getByRole('dialog', { name: 'Task details' })
    await panel.getByRole('button', { name: 'Add to goal' }).click()
    await page.getByRole('menuitem', { name: goal }).click()
    await expect(panel.getByRole('button', { name: `Remove from goal ${goal}` })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(panel).toHaveCount(0)

    await page.getByRole('button', { name: 'Filter', exact: true }).click()
    const filter = page.getByRole('dialog', { name: 'Filter tasks' })
    await filter.getByRole('button', { name: 'Goal, any' }).click()
    await filter.getByRole('checkbox', { name: goal }).click()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('button', { name: 'Filter: 1' })).toBeVisible()
    await expect(row(page, title)).toBeVisible()
    await expect(row(page, 'Renew domain for the portfolio site')).toHaveCount(0)

    // Removing the link takes the task out of the filtered list.
    await openTask(page, title)
    await panel.getByRole('button', { name: `Remove from goal ${goal}` }).click()
    await expect(panel.getByRole('button', { name: `Remove from goal ${goal}` })).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(row(page, title)).toHaveCount(0)
  })

  // The seed makes "Assemble the standing desk" depend on "Choose a standing desk". Blocked and
  // Ready are the server's views of those names, so the two filters split the pair, and the panel
  // of the held task names what holds it.
  test('Blocked leaves the held task, whose panel names its blocker, and Ready leaves the blocker', async ({ page }) => {
    await openView(page)
    await page.getByRole('button', { name: 'Filter', exact: true }).click()
    const filter = page.getByRole('dialog', { name: 'Filter tasks' })
    await filter.getByRole('button', { name: 'Blocked', exact: true }).click()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('button', { name: 'Filter: 1' })).toBeVisible()
    await expect(row(page, 'Assemble the standing desk')).toBeVisible()
    await expect(row(page, 'Choose a standing desk')).toHaveCount(0)
    await expect(row(page, 'Reply to accessibility audit feedback')).toHaveCount(0)

    await openTask(page, 'Assemble the standing desk')
    const panel = page.getByRole('dialog', { name: 'Task details' })
    await panel.getByRole('button', { name: 'More details' }).click()
    await expect(panel.getByText('Blocked by')).toBeVisible()
    await expect(panel.getByRole('button', { name: /Choose a standing desk/ })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(panel).toHaveCount(0)

    await page.getByRole('button', { name: 'Filter: 1' }).click()
    await filter.getByRole('button', { name: 'Blocked', exact: true }).click()
    await filter.getByRole('button', { name: 'Ready', exact: true }).click()
    await page.keyboard.press('Escape')
    await expect(row(page, 'Choose a standing desk')).toBeVisible()
    await expect(row(page, 'Reply to accessibility audit feedback')).toBeVisible()
    await expect(row(page, 'Assemble the standing desk')).toHaveCount(0)

    await page.getByRole('button', { name: 'Filter: 1' }).click()
    await page.getByRole('button', { name: 'Clear filters' }).click()
    await page.keyboard.press('Escape')
    await expect(row(page, 'Assemble the standing desk')).toBeVisible()
  })

  test('the sort popover closes on Esc', async ({ page }) => {
    await openView(page)
    await page.getByRole('button', { name: 'Sort', exact: true }).click()
    await expect(page.getByRole('dialog', { name: 'Sort tasks' })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('dialog', { name: 'Sort tasks' })).toHaveCount(0)
  })

  // Asana's toolbar: what is applied shows on the button, and the X beside it clears it.
  test('the toolbar names an applied filter, sort, and grouping, and each X clears its own', async ({ page }) => {
    await openView(page)
    await page.getByRole('button', { name: 'Group', exact: true }).click()
    await page.getByRole('dialog', { name: 'Group tasks' }).getByRole('combobox', { name: 'Group by' }).selectOption('priority')
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: 'Sort', exact: true }).click()
    await page.getByRole('dialog', { name: 'Sort tasks' }).getByRole('combobox', { name: 'Sort by' }).selectOption('priority')
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: 'Filter', exact: true }).click()
    await page.getByRole('dialog', { name: 'Filter tasks' }).getByRole('button', { name: 'Urgent', exact: true }).click()
    await page.keyboard.press('Escape')

    const toolbar = page.getByRole('toolbar', { name: 'Tasks' })
    await expect(toolbar.getByRole('button', { name: 'Filter: 1' })).toBeVisible()
    await expect(toolbar.getByRole('button', { name: 'Sort: Priority, ascending' })).toBeVisible()
    await expect(toolbar.getByRole('button', { name: 'Group: Priority' })).toBeVisible()
    await expect(row(page, 'Renew domain for the portfolio site')).toHaveCount(0)

    // The choices are kept across a reload, in the same saved form as before.
    await page.reload()
    await expect(toolbar.getByRole('button', { name: 'Filter: 1' })).toBeVisible()

    await toolbar.getByRole('button', { name: 'Clear filters' }).click()
    await expect(toolbar.getByRole('button', { name: 'Filter', exact: true })).toBeFocused()
    await toolbar.getByRole('button', { name: 'Reset sort' }).click()
    await expect(toolbar.getByRole('button', { name: 'Sort', exact: true })).toBeFocused()
    await toolbar.getByRole('button', { name: 'Reset grouping' }).click()
    await expect(toolbar.getByRole('button', { name: 'Group', exact: true })).toBeFocused()
    await expect(toolbar.getByRole('button', { name: /^(Clear filters|Reset sort|Reset grouping)$/ })).toHaveCount(0)
  })

  test('priority changes from the row menu and survives a reload', async ({ page, request }, testInfo) => {
    test.skip(isPhone(testInfo), 'the phone tier shows only the name and its due date')
    const title = await createTask(request, testInfo, 'priority')
    await openView(page)
    await page.getByRole('button', { name: `Change priority for ${title}` }).click()
    await page.getByRole('menuitemcheckbox', { name: 'Urgent' }).click()
    await expect(page.getByRole('button', { name: `Change priority for ${title}` })).toHaveText('Urgent')
    await openView(page)
    await expect(page.getByRole('button', { name: `Change priority for ${title}` })).toHaveText('Urgent')
  })

  test('the phone tier has no column header and hides Columns: its columns are fixed, and Sort is in the toolbar', async ({ page }, testInfo) => {
    test.skip(!isPhone(testInfo), 'phone layout only')
    await openView(page)
    for (const name of ['Name column menu', 'Due date column menu', 'Priority column menu']) {
      await expect(page.getByRole('button', { name })).toBeHidden()
    }
    await expect(page.getByRole('button', { name: 'Columns' })).toBeHidden()
    await expect(page.getByRole('button', { name: 'Sort', exact: true })).toBeVisible()
  })

  test('on a phone a long name wraps whole and the due date sits beside it at the middle of the row, before the panel button', async ({ page, request }, testInfo) => {
    test.skip(!isPhone(testInfo), 'phone layout only')
    const title = await createTask(request, testInfo, 'long name that goes on and on and wraps over several lines of a phone row until it is read in full by anyone')
    await openView(page)
    const rowBox = rowEl(page, title)
    await expect(rowBox).toBeVisible()
    expect(await clippedContent(page, rowBox)).toEqual([])
    const rename = await page.getByRole('button', { name: `Rename ${title}`, exact: true }).boundingBox()
    const due = await page.getByRole('button', { name: `Change due date for ${title}` }).boundingBox()
    const open = await row(page, title).boundingBox()
    const whole = await rowBox.boundingBox()
    const middle = (box) => box.y + box.height / 2
    // The name wraps (more than one line tall), and the date is to its right, at the middle of the
    // row's height, so the room above it and under it is the same.
    expect(rename.height).toBeGreaterThan(40)
    expect(due.x).toBeGreaterThanOrEqual(rename.x + rename.width - 1)
    expect(Math.abs(middle(due) - middle(whole))).toBeLessThanOrEqual(1)
    // The panel button follows the date, level with it, at the row's right edge.
    expect(open.x).toBeGreaterThanOrEqual(due.x + due.width - 1)
    expect(Math.abs(middle(open) - middle(due))).toBeLessThanOrEqual(1)
    expect(open.x + open.width).toBeLessThanOrEqual(whole.x + whole.width + 1)
    // Same row, and a 44px target.
    expect(due.y + due.height).toBeLessThanOrEqual(whole.y + whole.height + 1)
    expect(due.height).toBeGreaterThanOrEqual(44)
  })
})

// At every phone width, 320px included: the narrowest is where a squeezed date column shows first.
test.describe('My tasks date buttons on a phone', { tag: ['@flow', '@all-widths'] }, () => {
  // The date button is as wide as its label, but never under the row's height, so "Fri" is not a
  // 40px target.
  test('on a phone every due date button is at least 44px wide, whatever its label says', async ({ page, request }, testInfo) => {
    test.skip(!isPhone(testInfo), 'phone layout only')
    const local = (offset) => {
      const d = new Date()
      d.setDate(d.getDate() + offset)
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    }
    // Every weekday label a week out can take (two to seven days ahead), so the narrowest is among them.
    const weekdays = []
    for (let offset = 2; offset <= 7; offset++) weekdays.push(await createTask(request, testInfo, `weekday ${offset}`, { dueAt: local(offset) }))
    const today = await createTask(request, testInfo, 'today', { dueAt: local(0) })
    const timed = await createTask(request, testInfo, 'timed', { dueAt: `${local(0)}T09:30` })
    await openView(page)
    for (const title of [...weekdays, today, timed]) {
      const button = page.getByRole('button', { name: `Change due date for ${title}` })
      await expect(button).toBeVisible()
      expect(await smallTargets(page, `button[aria-label="Change due date for ${title}"]`)).toEqual([])
      // Which weekday labels fall in the next week depends on the day, and "Fri" is the narrow
      // one, so the floor itself is checked too: the row's height in Comfortable density.
      expect(await button.evaluate((el) => getComputedStyle(el).minWidth)).toBe('44px')
    }
  })

  // The group's own Add task row is the inline row a phone shows (the toolbar and the floating
  // button open the sheet). Its date button keeps a column of its own, so a long date never
  // squeezes the name box and the button never shrinks to its words.
  test('on a phone the Add task row in a group keeps its date button and its name box usable', async ({ page, request }, testInfo) => {
    test.skip(!isPhone(testInfo), 'phone layout only')
    await openView(page)
    await page.locator('section', { has: page.getByRole('button', { name: 'Collapse Today' }) }).getByRole('button', { name: 'Add task' }).click()
    const input = page.getByRole('textbox', { name: 'New task name' })
    await input.fill('UI test phone inline grid')
    const dateButton = page.getByRole('button', { name: /^Due date(: .+)?$/ })
    const measure = async () => {
      const date = await dateButton.boundingBox()
      const name = await input.boundingBox()
      expect(date.width).toBeGreaterThanOrEqual(44)
      expect(date.height).toBeGreaterThanOrEqual(44)
      expect(name.width).toBeGreaterThanOrEqual(44)
      expect(date.x + date.width).toBeLessThanOrEqual(page.viewportSize().width + 1)
    }
    await measure()
    // Pick tomorrow with a time, then leave the picker with a tap outside it. The picker covers the
    // row on a phone, so the tap is outside the row too, and it adds the task with the picks, as
    // leaving does (Esc would discard them).
    await dateButton.click()
    const due = page.getByRole('dialog', { name: 'Due date for UI test phone inline grid' })
    await due.getByRole('button', { name: 'Tomorrow', exact: true }).click()
    await due.getByRole('button', { name: 'Add time' }).click()
    await due.getByLabel('Time').fill('23:59')
    await page.mouse.click(2, 2)
    await expect(due).toHaveCount(0)
    await expect(input).toHaveCount(0)
    const tomorrow = await page.evaluate(() => {
      const d = new Date()
      d.setDate(d.getDate() + 1)
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    })
    const res = await request.get('/api/tasks?text=UI%20test%20phone%20inline%20grid', { headers: { Authorization: `Bearer ${TOKEN}` } })
    const added = (await res.json()).tasks.filter((t) => t.title === 'UI test phone inline grid')
    expect(added.map((t) => t.dueAt)).toEqual([`${tomorrow}T23:59`])
  })

  // A tap on Board switches the view on its click, which takes the row away, so the tap adds the
  // task before that click and does not wait for it (a wait once lost the task).
  test('on a phone a tap on Board with "When is it due?" open adds the task on the day picked', async ({ page, request }, testInfo) => {
    test.skip(!isPhone(testInfo), 'phone layout only')
    const title = `UI test tapped Board ${testInfo.project.name}`
    await openView(page)
    await page.locator('section', { has: page.getByRole('button', { name: 'Collapse Today' }) }).getByRole('button', { name: 'Add task' }).click()
    await page.getByRole('textbox', { name: 'New task name' }).fill(title)
    await page.getByRole('button', { name: /^Due date(: .+)?$/ }).click()
    const due = page.getByRole('dialog', { name: `Due date for ${title}` })
    await due.getByRole('button', { name: 'Tomorrow', exact: true }).tap()
    await page.getByRole('navigation', { name: 'Primary' }).getByRole('button', { name: 'Board' }).tap()
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Board')
    const tomorrow = await page.evaluate(() => {
      const d = new Date()
      d.setDate(d.getDate() + 1)
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    })
    await expect.poll(async () => {
      const res = await request.get(`/api/tasks?text=${encodeURIComponent(title)}`, { headers: { Authorization: `Bearer ${TOKEN}` } })
      return (await res.json()).tasks.filter((t) => t.title === title).map((t) => t.dueAt)
    }).toEqual([tomorrow])
  })
})

test.describe('task details panel', { tag: ['@flow'] }, () => {
  test('opens from a row, closes on Esc, and returns focus to that row', async ({ page }) => {
    await openView(page)
    const target = await openTask(page, 'Reply to accessibility audit feedback')
    const panel = page.getByRole('dialog', { name: 'Task details' })
    await expect(panel.getByRole('textbox', { name: 'Task title' })).toHaveValue('Reply to accessibility audit feedback')
    await page.keyboard.press('Escape')
    await expect(panel).toHaveCount(0)
    await expect(target).toBeFocused()
  })

  test('the Close button closes the panel', async ({ page }) => {
    await openView(page)
    await openTask(page, 'Draft ADR-003 hosting options')
    await page.getByRole('button', { name: 'Close task details' }).click()
    await expect(page.getByRole('dialog', { name: 'Task details' })).toHaveCount(0)
  })

  test('a click on empty space beside the panel closes it and keeps a title typed there', async ({ page, request }, testInfo) => {
    test.skip(isPhone(testInfo), 'on a phone the panel covers the page')
    const title = await createTask(request, testInfo, 'click-away')
    await openView(page)
    await openTask(page, title)
    const panel = page.getByRole('dialog', { name: 'Task details' })
    await panel.getByRole('textbox', { name: 'Task title' }).fill(`${title} kept`)
    await page.getByRole('heading', { name: 'My tasks', level: 1 }).click()
    await expect(panel).toHaveCount(0)
    await expect(row(page, `${title} kept`)).toBeVisible()
  })

  test('opening the panel covers the list and never moves or narrows it, at any width', async ({ page, request }, testInfo) => {
    test.skip(isPhone(testInfo), 'on a phone the panel covers the page')
    const title = await createTask(request, testInfo, 'covers')
    const panel = page.getByRole('dialog', { name: 'Task details' })
    for (const width of [900, 1100, 1440, 1700]) {
      await page.setViewportSize({ width, height: 800 })
      await openView(page)
      const filter = page.getByRole('button', { name: 'Filter' })
      // The name's button fills its cell, so its box changes if the list narrows or a column goes.
      const name = page.getByRole('button', { name: `Rename ${title}`, exact: true })
      const before = { filter: await filter.boundingBox(), name: await name.boundingBox() }
      await openTask(page, title)
      await expect(panel).toBeVisible()
      expect(await filter.boundingBox(), `the toolbar moved at ${width}px`).toEqual(before.filter)
      expect(await name.boundingBox(), `the row changed at ${width}px`).toEqual(before.name)
      await page.keyboard.press('Escape')
      await expect(panel).toHaveCount(0)
    }
  })

  test('Tab stays inside the open panel', async ({ page }) => {
    await openView(page)
    await openTask(page, 'Reply to accessibility audit feedback')
    const panel = page.getByRole('dialog', { name: 'Task details' })
    await expect(panel).toBeVisible()
    // The panel takes focus when it opens; wait for that before the first Tab, since a Tab
    // pressed a moment earlier would move focus from the row, outside the panel.
    await expect.poll(() => panel.evaluate((el) => el.contains(document.activeElement)), { message: 'the panel took focus' }).toBe(true)
    for (let i = 0; i < 20; i++) {
      await page.keyboard.press('Tab')
      const inside = await panel.evaluate((el) => el.contains(document.activeElement))
      expect(inside, `focus left the panel after ${i + 1} Tab presses`).toBe(true)
    }
  })

  test('a renamed task keeps its new title after a reload', async ({ page, request }, testInfo) => {
    const title = await createTask(request, testInfo, 'rename')
    const renamed = `${title} renamed`
    await openView(page)
    await openTask(page, title)
    const field = page.getByRole('textbox', { name: 'Task title' })
    await field.fill(renamed)
    await field.press('Enter')
    await page.keyboard.press('Escape')
    await expect(row(page, renamed)).toBeVisible()
    await openView(page)
    await expect(row(page, renamed)).toBeVisible()
  })

  test('Mark complete removes the task from the list', async ({ page, request }, testInfo) => {
    const title = await createTask(request, testInfo, 'panel complete')
    await openView(page)
    await openTask(page, title)
    await page.getByRole('button', { name: 'Mark complete' }).click()
    await page.keyboard.press('Escape')
    await expect(row(page, title)).toHaveCount(0)
  })

  test('Assign to claude-code claims the task, and Take back releases it', async ({ page, request }, testInfo) => {
    const title = await createTask(request, testInfo, 'assign to ai')
    await openView(page)
    await openTask(page, title)
    const panel = page.getByRole('dialog', { name: 'Task details' })
    await panel.getByRole('button', { name: 'Assign to claude-code' }).click()
    // Take back names who has it in its title, and the live region reads "Assigned to claude-code".
    await expect(panel.getByTitle('Assigned to claude-code. Take back.')).toBeVisible()
    await expect(panel.getByRole('status')).toHaveText('Assigned to claude-code')
    await expect(panel.getByRole('button', { name: 'Take back' })).toBeVisible()
    await expect(panel.getByRole('button', { name: 'Take back' })).toBeFocused()
    await panel.getByRole('button', { name: 'Take back' }).click()
    await expect(panel.getByRole('button', { name: 'Assign to claude-code' })).toBeVisible()
    await expect(panel.getByRole('button', { name: 'Assign to claude-code' })).toBeFocused()
    await expect(panel.getByRole('status')).toHaveText('Assignment cleared')
  })

  test('the + beside Subtasks adds subtasks one after another, and Esc closes only the box', async ({ page, request }, testInfo) => {
    const title = await createTask(request, testInfo, 'add subtasks')
    await openView(page)
    await openTask(page, title)
    const panel = page.getByRole('dialog', { name: 'Task details' })
    await panel.getByRole('button', { name: 'Add subtask' }).first().click()
    const box = panel.getByRole('textbox', { name: 'Subtask name' })
    await expect(box).toBeFocused()
    await box.fill('Pack the charger')
    await box.press('Enter')
    await expect(panel.getByRole('checkbox', { name: 'Complete Pack the charger' })).toBeVisible()
    await expect(box).toHaveValue('')
    await expect(box).toBeFocused()
    await box.fill('Print the tickets')
    await box.press('Enter')
    await expect(panel.getByRole('checkbox', { name: 'Complete Print the tickets' })).toBeVisible()
    await expect(panel.getByText('0 / 2', { exact: true })).toBeVisible()

    await page.keyboard.press('Escape')
    await expect(box).toHaveCount(0)
    await expect(panel).toBeVisible()
    await expect(panel.getByRole('button', { name: 'Add subtask' }).last()).toBeFocused()
  })
})

test.describe('task history', { tag: ['@flow'] }, () => {
  test('Put back restores the title an edit replaced', async ({ page, request }, testInfo) => {
    const title = await createTask(request, testInfo, 'put back')
    const headers = { Authorization: `Bearer ${TOKEN}` }
    const list = await (await request.get('/api/tasks?limit=1000', { headers })).json()
    const task = list.tasks.find((t) => t.title === title)
    const renamed = `${title} renamed`
    expect((await request.patch(`/api/tasks/${task.id}`, { headers, data: { title: renamed } })).ok()).toBeTruthy()

    await openView(page)
    await openTask(page, renamed)
    const panel = page.getByRole('dialog', { name: 'Task details' })
    await panel.getByRole('button', { name: 'More details' }).click()
    await panel.getByRole('button', { name: /^Put back/ }).click()
    await expect(panel.getByRole('textbox', { name: 'Task title' })).toHaveValue(title)
  })
})

test.describe('row density', { tag: ['@flow'] }, () => {
  test('Compact, chosen in Settings, packs the rows, keeps their controls 32px, and lasts a reload', async ({ page }, testInfo) => {
    await openView(page)
    const first = rowEl(page, 'Renew domain for the portfolio site')
    const comfortable = (await first.boundingBox()).height
    // A Comfortable row keeps its controls at 44px, the default size (--target), whatever the floor is.
    expect(await smallTargets(first, 'button', 44)).toEqual([])

    await openView(page, 'settings')
    await page.getByRole('radio', { name: /^Compact/ }).check()
    await openView(page)
    const compact = (await first.boundingBox()).height
    expect(compact).toBeLessThan(comfortable)
    // 32px of controls and the 1px divider under them, as a comfortable row is 44 and 1.
    if (!isPhone(testInfo)) expect(Math.round(compact)).toBe(33)
    expect(await smallTargets(first, 'button')).toEqual([])

    await page.reload()
    expect((await first.boundingBox()).height).toBe(compact)
    await openView(page, 'settings')
    await page.getByRole('radio', { name: /^Comfortable/ }).check()
    await openView(page)
    expect((await first.boundingBox()).height).toBe(comfortable)
  })
})
