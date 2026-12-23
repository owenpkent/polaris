import { test, expect } from './fixtures.js'
import { TOKEN } from './server.js'
import { VIEWS, applyViewSettings, boardCardExtras, clippedContent, createTask, danglingLines, endPosition, hiddenFocusRings, fakeUpdate, isPhone, LONG_SUFFIX, longNames, openKeyboard, closeKeyboard, openTask, openView, pinServerClock, seedThread, smallTargets } from './support.js'

// Nothing is cut off (CONTRIBUTING.md, "Nothing is cut off"): every view, panel, sheet, and menu
// is checked with clippedContent (e2e/support.js), which fails on text a box hides, content off
// the side of the screen or out of a scroll box's reach, and a control that cannot be scrolled
// into full view or has something drawn over it. @all-widths runs a group in every viewport
// project: desktop and phone, which take any test not tagged for an extra project, plus 320px and
// a phone turned sideways, whose projects select it by that tag (playwright.config.js). The
// widths between the breakpoint and the desktop viewport, where a sidebar and a full toolbar
// share the least room, are covered by the last group. e2e/conventions.test.js lists the suite
// per project and fails if these groups stop running at any of the four sizes.

// The long and awkward titles of the "UI Test Text" project (command-center/src/dev/seed-ui-test.ts).
const URL_TITLE =
  'https://example.com/' +
  'a/very/long/path/that/keeps/going/to/check/how/the/dashboard/handles/an/unbroken/url/' +
  'as/a/task/title/without/wrapping/or/causing/horizontal/scroll/on/a/narrow/phone/screen'

// A long title made of ordinary words, the kind that is really typed.
const WORDY = 'Call the insurance company about the wheelchair van lift repair claim and ask whether the second quote counts'

// Content, focus rings, and the lines between rows, in one list so a failure shows them all.
// The check focuses and photographs every control on the page, and a worker's database keeps the
// tasks its earlier tests made, so late in a CI part a whole page of My tasks takes more than the
// 30 seconds a test has: whichever test checked last in a part timed out (three different tests on
// #251, as added tests moved where the parts are cut). So a test that checks a whole page gets the
// time test.slow() gives, whichever test it is. Never shortened, and not multiplied when a test
// checks twice or is marked slow already.
const WHOLE_PAGE_CHECK_MS = 90000
async function expectNothingCutOff(page) {
  const info = test.info()
  if (info.timeout < WHOLE_PAGE_CHECK_MS) info.setTimeout(WHOLE_PAGE_CHECK_MS)
  expect([...(await clippedContent(page)), ...(await danglingLines(page)), ...(await hiddenFocusRings(page))]).toEqual([])
}

// A text box that grows with its text (useFitToText.js) refits in a ResizeObserver callback, a
// frame or so after its width or its text changes. Wait until it holds its whole text before the
// one-shot cut-off sweep, so the sweep measures the settled box; a box that never fits still
// fails here, after the wait.
async function expectFitsItsText(box) {
  await expect.poll(() => box.evaluate((el) => el.scrollHeight - el.clientHeight), { message: 'the box never grew to hold its text' }).toBeLessThanOrEqual(1)
}

test.describe('nothing is cut off', { tag: ['@a11y', '@all-widths'] }, () => {
  for (const view of VIEWS) {
    test(`${view.label}`, async ({ page }) => {
      await openView(page, view.id)
      await expect(page.getByRole('main').getByText(view.loading, { exact: true })).toHaveCount(0)
      await expectNothingCutOff(page)
    })
  }

  test('Settings', async ({ page }) => {
    await openView(page, 'settings')
    await expect(page.getByRole('navigation', { name: 'Settings sections' })).toBeVisible()
    await expectNothingCutOff(page)
  })

  test('Settings, About with the clock notice', async ({ page }) => {
    await pinServerClock(page, 10 * 60 * 1000)
    await openView(page, 'settings')
    await page.getByRole('navigation', { name: 'Settings sections' }).getByRole('button', { name: 'About' }).click()
    await expect(page.getByRole('region', { name: 'About' }).getByRole('status')).toBeVisible()
    await expectNothingCutOff(page)
  })

  test('My tasks with the long titles shown', async ({ page }) => {
    await openView(page)
    await page.getByRole('button', { name: 'Expand No due date' }).click()
    await expect(page.getByRole('button', { name: `Open ${URL_TITLE}`, exact: true })).toBeVisible()
    await expectNothingCutOff(page)
  })

  test('the task panel', async ({ page }) => {
    await openView(page)
    await openTask(page, 'Reply to accessibility audit feedback')
    await expectNothingCutOff(page)
  })

  test('the task panel for a long URL title', async ({ page }) => {
    await openView(page)
    await page.getByRole('button', { name: 'Expand No due date' }).click()
    await openTask(page, URL_TITLE)
    await expectNothingCutOff(page)
  })

  // Switching task reloads the panel, which unmounts the title and assignee boxes and mounts new
  // ones. A new box with the same text as the last must still be fitted to it (useFitToText.js
  // follows the box, not a ref): a subtask with its parent's assignee is the everyday case. The
  // fit must then hold through a change of width.
  test('the task panel after opening a subtask with the same long assignee', async ({ page, request }, testInfo) => {
    const headers = { Authorization: `Bearer ${TOKEN}` }
    const assignee = 'Someone whose name is long enough to wrap onto several lines of the assignee box'
    const parentTitle = await createTask(request, testInfo, 'shared assignee parent', { assignee })
    const listed = await request.get('/api/tasks', { headers })
    expect(listed.ok()).toBeTruthy()
    const parent = (await listed.json()).tasks.find((t) => t.title === parentTitle)
    const subtaskTitle = `${parentTitle} subtask`
    const created = await request.post('/api/tasks', { headers, data: { title: subtaskTitle, assignee, parentId: parent.id } })
    expect(created.ok(), `create subtask failed: ${created.status()}`).toBeTruthy()

    await openView(page)
    await openTask(page, parentTitle)
    const panel = page.getByRole('dialog', { name: 'Task details' })
    await expect(panel.getByRole('textbox', { name: 'Assignee' })).toHaveValue(assignee)
    await expectNothingCutOff(page)

    await panel.getByRole('button', { name: subtaskTitle, exact: true }).click()
    await expect(panel.getByRole('textbox', { name: 'Task title' })).toHaveValue(subtaskTitle)
    await expect(panel.getByRole('textbox', { name: 'Assignee' })).toHaveValue(assignee)
    await expectFitsItsText(panel.getByRole('textbox', { name: 'Assignee' }))
    await expectNothingCutOff(page)

    // Narrower, the box refits a frame after the resize (CI caught it at 101px holding 244px).
    const { width, height } = testInfo.project.use.viewport
    await page.setViewportSize({ width: Math.max(320, width - 70), height })
    await expect(panel.getByRole('textbox', { name: 'Assignee' })).toHaveValue(assignee)
    await expectFitsItsText(panel.getByRole('textbox', { name: 'Assignee' }))
    await expectNothingCutOff(page)
  })

  test('a long title of ordinary words, in the list and the panel', async ({ page, request }, testInfo) => {
    const title = await createTask(request, testInfo, WORDY)
    await openView(page)
    await expect(page.getByRole('button', { name: `Open ${title}`, exact: true })).toBeVisible()
    await expectNothingCutOff(page)
    await openTask(page, title)
    await expectNothingCutOff(page)
  })

  // A long name with Waiting and a subtask count after it (TaskRow.jsx): the name is shortened,
  // never what follows it, and the subtasks shown under it, indented, keep their columns.
  test('a long waiting title with its subtasks shown under it', async ({ page, request }, testInfo) => {
    const headers = { Authorization: `Bearer ${TOKEN}` }
    const title = await createTask(request, testInfo, `${WORDY} parent`, { status: 'waiting' })
    const parent = (await (await request.get('/api/tasks', { headers })).json()).tasks.find((t) => t.title === title)
    for (const sub of [`${WORDY} first subtask`, `${WORDY} second subtask`]) {
      const res = await request.post('/api/tasks', { headers, data: { title: `${sub} ${testInfo.project.name}`, parentId: parent.id } })
      expect(res.ok()).toBeTruthy()
    }
    await openView(page)
    const toggle = page.getByRole('button', { name: `2 open subtasks of ${title}`, exact: true })
    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-expanded', 'true')
    await expect(page.getByRole('button', { name: `Open ${WORDY} first subtask ${testInfo.project.name}`, exact: true })).toBeVisible()
    await expectNothingCutOff(page)
  })

  // The Add subtask row after the shown subtasks (AddSubtaskRow.jsx), at rest and with its box
  // open on a long title: it keeps the subtasks' columns and its line closes.
  test('the Add subtask row, at rest and open on a long name', async ({ page, request }, testInfo) => {
    // Two whole-page scans, each photographing every focus ring: past 30s on the CI runner.
    test.slow()
    const headers = { Authorization: `Bearer ${TOKEN}` }
    const title = await createTask(request, testInfo, `${WORDY} add subtask parent`)
    const parent = (await (await request.get('/api/tasks', { headers })).json()).tasks.find((t) => t.title === title)
    const res = await request.post('/api/tasks', { headers, data: { title: `${WORDY} only subtask ${testInfo.project.name}`, parentId: parent.id } })
    expect(res.ok()).toBeTruthy()
    await openView(page)
    await page.getByRole('button', { name: `1 open subtask of ${title}`, exact: true }).click()
    const add = page.getByRole('button', { name: `Add subtask to ${title}`, exact: true })
    await expect(add).toBeVisible()
    await expectNothingCutOff(page)
    await add.click()
    await page.getByRole('textbox', { name: `New subtask of ${title}`, exact: true }).fill(`A new step${LONG_SUFFIX}${LONG_SUFFIX}`)
    await expectNothingCutOff(page)
  })

  test('the sort, filter, and group menus', async ({ page }) => {
    await openView(page)
    for (const name of ['Sort', 'Filter', 'Group']) {
      await page.getByRole('button', { name, exact: true }).click()
      await expectNothingCutOff(page)
      await page.keyboard.press('Escape')
    }
  })

  // The manual sort adds the handle column before the check at every width, and a handle's menu.
  test('My tasks under the manual sort, with a reorder menu open', async ({ page }) => {
    await openView(page)
    // Manual is the default sort.
    await expect(page.getByRole('button', { name: /^Reorder / }).first()).toBeVisible()
    await expectNothingCutOff(page)
    await page.getByRole('button', { name: /^Reorder / }).first().click()
    await expect(page.getByRole('menu', { name: /^Reorder / })).toBeVisible()
    await expectNothingCutOff(page)
    await page.keyboard.press('Escape')
  })

  // The right-click menu on a row: due, priority, and project groups, at every width.
  test('My tasks with the task context menu open', async ({ page, request }, testInfo) => {
    const title = await createTask(request, testInfo, 'context menu')
    await openView(page)
    const row = page.locator('[data-task-id]').filter({ has: page.getByRole('button', { name: `Rename ${title}`, exact: true }) })
    await row.scrollIntoViewIfNeeded()
    await row.click({ button: 'right', position: { x: 200, y: 10 } })
    await expect(page.getByRole('menu', { name: `Actions for ${title}` })).toBeVisible()
    await expectNothingCutOff(page)
    await page.keyboard.press('Escape')
  })

  // A held row, its copy over the list, and the gap the rows open for it, at every width.
  test('My tasks with a row held', async ({ page, request }, testInfo) => {
    const title = await createTask(request, testInfo, 'held row')
    await openView(page)
    const handle = page.getByRole('button', { name: `Reorder ${title}` })
    await handle.evaluate((el) => el.scrollIntoView({ block: 'center' }))
    const from = await handle.boundingBox()
    const x = from.x + from.width / 2
    await page.mouse.move(x, from.y + from.height / 2)
    await page.mouse.down()
    await page.mouse.move(x, from.y + from.height * 2, { steps: 6 })
    const row = page.locator('[data-task-id]').filter({ has: handle })
    await expect(row).toHaveClass(/is-dragging/)
    expect([...(await clippedContent(page)), ...(await danglingLines(page))]).toEqual([])
    await page.keyboard.press('Escape')
    await page.mouse.up()
    await expect(row).not.toHaveClass(/is-dragging/)
  })

  // A row dropped into Next 7 days opens the date picker on it, at every width.
  test('My tasks with the date picker open on a row dropped into a range', async ({ page, request }, testInfo) => {
    const day = new Date()
    day.setDate(day.getDate() + 1)
    const tomorrow = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`
    const title = await createTask(request, testInfo, 'drop range', { dueAt: tomorrow, position: endPosition() })
    await openView(page)
    // The row is last in Tomorrow, so ArrowDown drops it into Next 7 days, which asks for a day.
    const handle = page.getByRole('button', { name: `Reorder ${title}` })
    await handle.scrollIntoViewIfNeeded()
    await handle.focus()
    await page.keyboard.press('ArrowDown')
    await expect(page.getByRole('dialog', { name: `Due date for ${title}` })).toBeVisible()
    await expectNothingCutOff(page)
    await page.keyboard.press('Escape')
  })

  // A name being edited takes the room of the title, and the panel button after it stays a whole
  // target, on a name that fills the cell.
  test('My tasks with a long name in edit mode and its panel button', async ({ page, request }, testInfo) => {
    // Two full scans of My tasks, which ran past the 30s limit on CI's Windows runner.
    test.slow()
    const title = await createTask(request, testInfo, `rename ${LONG_SUFFIX.trim()}`)
    await openView(page)
    const open = page.getByRole('button', { name: `Open ${title}`, exact: true })
    await open.scrollIntoViewIfNeeded()
    await expect(open).toBeVisible()
    expect(await smallTargets(page.locator('body'), '.mytasks-open')).toEqual([])
    await expectNothingCutOff(page)
    await page.getByRole('button', { name: `Rename ${title}` }).click()
    await expect(page.getByRole('textbox', { name: 'Task name' })).toBeFocused()
    await expect(open).toBeVisible()
    await expectNothingCutOff(page)
    await page.keyboard.press('Escape')
  })

  // With the sidebar hidden (desktop only) the content takes the whole width and the toggle stays.
  test('My tasks with the sidebar hidden', async ({ page }) => {
    test.skip((page.viewportSize()?.width ?? 0) <= 640, 'the phone has no sidebar')
    await page.addInitScript(() => localStorage.setItem('cc-sidebar-v1', 'hidden'))
    await openView(page)
    await expect(page.getByRole('button', { name: 'Show sidebar' })).toBeVisible()
    await expectNothingCutOff(page)
  })

  // A subtask row shown under its parent has no handle, so under the manual sort its name cell
  // takes the handle column too: at 320px three levels down the title still has room and the
  // deeper toggle is clickable, not covered by the due date.
  test('My tasks under the manual sort with three levels of subtasks shown', async ({ page, request }, testInfo) => {
    // 24s of the 30s limit on CI's Windows runner.
    test.slow()
    const headers = { Authorization: `Bearer ${TOKEN}` }
    const suffix = testInfo.project.name
    const parentTitle = await createTask(request, testInfo, 'nested parent')
    const idOf = async (title) => (await (await request.get('/api/tasks', { headers })).json()).tasks.find((t) => t.title === title).id
    let parentId = await idOf(parentTitle)
    const titles = ['Level one', 'Level two', 'Leaf of the nested rows'].map((t) => `${t} ${suffix} ${parentTitle.slice(-2)}`)
    for (const title of titles) {
      const res = await request.post('/api/tasks', { headers, data: { title, parentId } })
      expect(res.ok()).toBeTruthy()
      parentId = await idOf(title)
    }
    await openView(page)
    // Each toggle is pressed by pointer, so a control covering it would fail the click.
    const toggleOf = (title) => page.getByRole('button', { name: `1 open subtask of ${title}`, exact: true }).first()
    for (const title of [parentTitle, titles[0], titles[1]]) {
      await toggleOf(title).scrollIntoViewIfNeeded()
      await toggleOf(title).click()
      await expect(toggleOf(title)).toHaveAttribute('aria-expanded', 'true')
    }
    // The leaf, shown under its parent (its own row elsewhere in the list has no nesting).
    const leaf = page.locator('[data-subtask-id]').filter({ has: page.getByRole('button', { name: `Rename ${titles[2]}`, exact: true }) }).first()
    const title = leaf.getByText(titles[2])
    await expect(title).toBeVisible()
    const before = (await title.boundingBox()).width
    expect(before).toBeGreaterThan(0)
    // Every nested name keeps some width of its own at every depth, 320px included: a phone cell
    // too narrow for a name beside the panel button stacks them instead of squeezing the name to nothing.
    for (const nested of [titles[0], titles[1]]) {
      const row = page.locator('[data-subtask-id]').filter({ has: page.getByRole('button', { name: `Rename ${nested}`, exact: true }) }).first()
      expect((await row.getByText(nested).boundingBox()).width).toBeGreaterThan(0)
    }

    // Manual is the default sort.
    await expect(page.getByRole('button', { name: /^Reorder / }).first()).toBeVisible()
    // The deepest toggle still takes a click in the manual layout: closed, then open again.
    await toggleOf(titles[1]).scrollIntoViewIfNeeded()
    await toggleOf(titles[1]).click()
    await expect(toggleOf(titles[1])).toHaveAttribute('aria-expanded', 'false')
    await toggleOf(titles[1]).click()
    await expect(toggleOf(titles[1])).toHaveAttribute('aria-expanded', 'true')
    await expect(title).toBeVisible()
    // A subtask's check, and the Add subtask row under it, sit to the right of its parent's check.
    const checkX = async (name) => (await page.getByRole('checkbox', { name: `Complete ${name}`, exact: true }).first().boundingBox()).x
    const parentX = await checkX(parentTitle)
    const nestedCheck = page.locator('[data-subtask-id]').getByRole('checkbox', { name: `Complete ${titles[0]}`, exact: true }).first()
    expect((await nestedCheck.boundingBox()).x).toBeGreaterThan(parentX + 8)
    const addToParent = page.getByRole('button', { name: `Add subtask to ${parentTitle}`, exact: true })
    expect((await addToParent.boundingBox()).x).toBeGreaterThan(parentX + 8)
    // The handle column takes no room from a nested title: its name cell spans that column too.
    expect((await title.boundingBox()).width).toBeGreaterThanOrEqual(before)
    await expectNothingCutOff(page)
  })

  test('a waiting task nested one level down, with its own subtasks and a due date: its count takes the click, not the date', async ({ page, request }, testInfo) => {
    const headers = { Authorization: `Bearer ${TOKEN}` }
    const suffix = testInfo.project.name
    const parentTitle = await createTask(request, testInfo, 'nested waiting parent')
    const idOf = async (title) => (await (await request.get('/api/tasks', { headers })).json()).tasks.find((t) => t.title === title).id
    const parentId = await idOf(parentTitle)
    const waitingTitle = `Waiting one level down ${suffix} ${parentTitle.slice(-2).trim()}`
    expect((await request.post('/api/tasks', { headers, data: { title: waitingTitle, parentId, status: 'waiting', dueAt: new Date().toISOString().slice(0, 10) } })).ok()).toBeTruthy()
    const waitingId = await idOf(waitingTitle)
    for (const child of ['First child', 'Second child']) {
      expect((await request.post('/api/tasks', { headers, data: { title: `${child} ${suffix} ${parentTitle.slice(-2).trim()}`, parentId: waitingId } })).ok()).toBeTruthy()
    }
    await openView(page)
    const parentToggle = page.getByRole('button', { name: `1 open subtask of ${parentTitle}`, exact: true }).first()
    await parentToggle.scrollIntoViewIfNeeded()
    await parentToggle.click()
    await expect(parentToggle).toHaveAttribute('aria-expanded', 'true')
    // The nested waiting row: Waiting and its count share the little room after the check and the
    // indent, and wrap within it rather than reaching under the due date control. A pointer click
    // on the count opens the children; it never lands on the date.
    const nested = page.locator('[data-subtask-id]').filter({ has: page.getByRole('button', { name: `Rename ${waitingTitle}`, exact: true }) }).first()
    const escaped = waitingTitle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const count = nested.getByRole('button', { name: new RegExp('^2 open subtasks? of ' + escaped + '$') })
    await count.scrollIntoViewIfNeeded()
    await count.click()
    await expect(count).toHaveAttribute('aria-expanded', 'true')
    await expect(page.getByRole('dialog', { name: /^Due date for / })).toHaveCount(0)
    expect((await nested.getByText(waitingTitle).boundingBox()).width).toBeGreaterThan(0)
    await expectNothingCutOff(page)
  })

  // The narrowest Name column, above the phone layout, with the reorder handles and without: what
  // follows the name wraps inside the cell at every subtask level and never reaches into the Due
  // date column, and each Add subtask row starts where the subtasks above it do.
  test('waiting subtasks three levels down in the narrowest Name column', async ({ page, request }, testInfo) => {
    test.skip(isPhone(testInfo), 'the phone has no columns to resize')
    // A whole-page scan, photographing every focus ring, after the checks at two widths.
    test.slow()
    const headers = { Authorization: `Bearer ${TOKEN}` }
    const parentTitle = await createTask(request, testInfo, 'narrow column parent')
    const taskNamed = async (title) => (await (await request.get('/api/tasks', { headers })).json()).tasks.find((t) => t.title === title)
    const root = await taskNamed(parentTitle)
    const titles = ['Narrow one', 'Narrow two', 'Narrow three'].map((t) => `${t} ${parentTitle.slice(-2).trim()}`)
    let parentId = root.id
    for (const title of titles) {
      expect((await request.post('/api/tasks', { headers, data: { title, parentId, status: 'waiting', dueAt: root.dueAt } })).ok()).toBeTruthy()
      parentId = (await taskNamed(title)).id
    }
    await page.addInitScript(() => localStorage.setItem('cc-mytasks-columns-v1', JSON.stringify({ widths: { name: 160 }, hidden: {} })))
    await openView(page)
    // A subtask's row under its parent, one or none: each also has a row of its own in its day's
    // group, which is never opened here.
    const nested = (title) => page.locator('[data-subtask-id]').filter({ has: page.getByRole('button', { name: `Rename ${title}`, exact: true }) })
    const toggleIn = (scope, title) => scope.getByRole('button', { name: `1 open subtask of ${title}`, exact: true })
    const openAll = async () => {
      for (const toggle of [toggleIn(page, parentTitle), toggleIn(nested(titles[0]), titles[0]), toggleIn(nested(titles[1]), titles[1])]) {
        if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click()
        await expect(toggle).toHaveAttribute('aria-expanded', 'true')
      }
      await expect(nested(titles[2])).toHaveCount(1)
    }
    const left = async (control) => (await control.boundingBox()).x
    const right = async (control) => { const box = await control.boundingBox(); return box.x + box.width }
    const { width: fullWidth, height } = page.viewportSize()
    const checkRows = async (sort) => {
      // The project's own width, then the narrowest window with columns.
      for (const width of [fullWidth, 641]) {
        await page.setViewportSize({ width, height })
        for (const [i, title] of titles.entries()) {
          const row = nested(title)
          const where = `${title}, sorted by ${sort}, at ${width}px`
          // The line before the Due date column: the column starts 12px before its control.
          const edge = async () => (await left(row.getByRole('button', { name: /due date/i }))) - 12
          const inCell = [row.getByText('Waiting', { exact: true }), row.getByRole('button', { name: `Open ${title}`, exact: true })]
          if (title !== titles[2]) inCell.push(toggleIn(row, title))
          for (const control of inCell) {
            await expect.poll(async () => (await right(control)) - (await edge()), { message: where }).toBeLessThanOrEqual(1)
          }
          const check = row.getByRole('checkbox', { name: `Complete ${title}`, exact: true })
          const add = page.getByRole('button', { name: `Add subtask to ${[parentTitle, ...titles][i]}`, exact: true })
          await expect.poll(async () => Math.abs((await left(add)) - (await left(check))), { message: `the Add subtask row under ${where}` }).toBeLessThanOrEqual(1)
          const outer = i === 0 ? page.getByRole('checkbox', { name: `Complete ${parentTitle}`, exact: true }) : nested(titles[i - 1]).getByRole('checkbox')
          expect(await left(check), `the indent of ${where}`).toBeGreaterThan((await left(outer)) + 8)
        }
      }
    }
    await openAll()
    await checkRows('hand')
    // Sorted by name with no groups there is no handle, so a subtask's name cell has that much less room.
    await page.setViewportSize({ width: fullWidth, height })
    await page.getByRole('button', { name: 'Sort', exact: true }).click()
    await page.getByRole('dialog', { name: 'Sort tasks' }).getByRole('combobox', { name: 'Sort by' }).selectOption('name')
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: 'Group', exact: true }).click()
    await page.getByRole('dialog', { name: 'Group tasks' }).getByRole('combobox', { name: 'Group by' }).selectOption('none')
    await page.keyboard.press('Escape')
    await expect(page.getByRole('button', { name: /^Reorder / })).toHaveCount(0)
    await openAll()
    await checkRows('name')
    await expectNothingCutOff(page)
  })

  // The Filter popover at its tallest, every long group open, and the toolbar with all three
  // settings applied, where each button carries its value and an X and the row has to wrap.
  test('the filter menu with every group open, and the toolbar with settings applied', async ({ page }) => {
    await openView(page)
    await page.getByRole('button', { name: 'Filter', exact: true }).click()
    const pop = page.getByRole('dialog', { name: 'Filter tasks' })
    for (const name of ['Project', 'Goal', 'Source', 'Assignee']) await pop.getByRole('button', { name: `${name}, any` }).click()
    await expectNothingCutOff(page)
    await page.keyboard.press('Escape')

    await applyViewSettings(page)
    await expectNothingCutOff(page)
    await page.getByRole('button', { name: 'Sort: Name, descending' }).click()
    await expectNothingCutOff(page)
    await page.keyboard.press('Escape')
  })

  // The due date picker opens on the month, which has to fit seven 44px days at 320px (the
  // Popover's gutter shrinks to 0 there, DueDateMenu.jsx). Seen as it opens, before the cut-off
  // check scrolls anything: the popover is not scrolled sideways and sits inside the window.
  test('the due date menu', async ({ page }) => {
    await openView(page)
    await page.getByRole('button', { name: 'Change due date for Reply to accessibility audit feedback' }).click()
    const menu = page.getByRole('dialog', { name: 'Due date for Reply to accessibility audit feedback' })
    await expect(menu.getByRole('grid')).toBeVisible()
    expect(await menu.evaluate((el) => {
      const pop = el.closest('[data-popover]')
      const box = pop.getBoundingClientRect()
      return { scrollLeft: pop.scrollLeft, inside: box.left >= 0 && box.right <= window.innerWidth }
    })).toEqual({ scrollLeft: 0, inside: true })
    expect(await smallTargets(menu, 'button')).toEqual([])
    await expectNothingCutOff(page)
  })

  // A task with a due time (the demo seed's Draft ADR-003): the time box filled, and Remove time.
  test('the due date menu with a time', async ({ page }) => {
    await openView(page)
    await page.getByRole('button', { name: 'Change due date for Draft ADR-003 hosting options' }).click()
    const menu = page.getByRole('dialog', { name: 'Due date for Draft ADR-003 hosting options' })
    await expect(menu.getByRole('button', { name: 'Remove time' })).toBeVisible()
    expect(await smallTargets(menu, 'button, input')).toEqual([])
    await expectNothingCutOff(page)
  })

  // Repeats, the picker's second view in place of the month: a weekly rule shows its weekday
  // buttons, and Custom the whole builder with Ends, which make the picker grow after it has been
  // placed. The date view has the repeat button naming the rule, in the left column on desktop. The next dates of the rule
  // come from the server a moment after the picker opens (useRecurrencePreview in
  // RepeatBuilder.jsx); their line holds its place from the start, and the sweep waits for them
  // all the same, so it measures the picker as the owner sees it once it has settled.
  test('the due date menu with a repeat, and with Custom open', async ({ page, request }, testInfo) => {
    const title = await createTask(request, testInfo, 'due picker repeat', { recurrence: 'FREQ=WEEKLY;BYDAY=MO,TH' })
    await openView(page)
    await page.getByRole('button', { name: `Change due date for ${title}` }).click()
    const menu = page.getByRole('dialog', { name: `Due date for ${title}` })
    const open = menu.getByRole('button', { name: /^Repeats weekly on / })
    await expect(open).toBeVisible()
    expect(await smallTargets(menu, 'button, select')).toEqual([])
    await expectNothingCutOff(page)
    await open.click()
    await expect(menu.getByRole('button', { name: 'Thursday', exact: true })).toHaveAttribute('aria-pressed', 'true')
    await expect(menu.getByRole('status')).toHaveText(/^Next: /)
    expect(await smallTargets(menu, 'button, select')).toEqual([])
    await expectNothingCutOff(page)
    await menu.getByLabel('Repeats', { exact: true }).selectOption('custom')
    await expect(menu.getByRole('button', { name: /^More options/ })).toBeVisible()
    await expect(menu.getByRole('status')).toHaveText(/^Next: /)
    expect(await smallTargets(menu, 'button, select')).toEqual([])
    await expectNothingCutOff(page)
    // More options open, in the 308px column: Counts from and Ends under the hairline.
    await menu.getByRole('button', { name: /^More options/ }).click()
    await expect(menu.getByRole('group', { name: 'Ends' })).toBeVisible()
    expect(await smallTargets(menu, 'button, select')).toEqual([])
    await expectNothingCutOff(page)
  })

  test('the goal menu in the task panel', async ({ page }) => {
    await openView(page)
    await openTask(page, 'Reply to accessibility audit feedback')
    await page.getByRole('dialog', { name: 'Task details' }).getByRole('button', { name: 'Add to goal' }).click()
    await expect(page.getByRole('menu', { name: 'Add to goal' }).getByRole('menuitem').first()).toBeVisible()
    await expectNothingCutOff(page)
  })

  test('adding a task', async ({ page }, testInfo) => {
    // 28s of the 30s limit on CI's Windows runner.
    test.slow()
    await openView(page)
    if (isPhone(testInfo)) {
      await page.getByRole('button', { name: 'New task' }).click()
      await expect(page.getByRole('dialog', { name: 'New task' })).toBeVisible()
    } else {
      await page.getByRole('button', { name: 'Add task' }).first().click()
    }
    await page.getByRole('textbox', { name: 'New task name' }).fill(WORDY)
    await expectNothingCutOff(page)
  })

  // "When is it due?" after a title (AddDuePanel.jsx): the desktop row's popover, which spans a
  // 320px window, and the phone sheet's date step, with the custom repeat builder open in both.
  test('the due date step of a new task', async ({ page }, testInfo) => {
    await openView(page)
    let scope
    if (isPhone(testInfo)) {
      await page.getByRole('button', { name: 'New task' }).click()
      scope = page.getByRole('dialog', { name: 'New task' })
      await scope.getByRole('textbox', { name: 'New task name' }).fill(WORDY)
      await scope.getByRole('textbox', { name: 'New task name' }).press('Enter')
    } else {
      await page.getByRole('button', { name: 'Add task' }).first().click()
      await page.getByRole('textbox', { name: 'New task name' }).fill(WORDY)
      await page.getByRole('button', { name: /^Due date(: .+)?$/ }).click()
      scope = page.getByRole('dialog', { name: `Due date for ${WORDY}` })
    }
    await expect(scope.getByRole('heading', { name: 'When is it due?' })).toBeVisible()
    await expectNothingCutOff(page)
    await scope.getByRole('combobox', { name: 'Repeats' }).selectOption('custom')
    await scope.getByRole('combobox', { name: 'Repeat unit' }).selectOption('month')
    await expect(scope.getByRole('combobox', { name: 'Day of the month' })).toBeVisible()
    await expectNothingCutOff(page)
  })

  // A group's Add task row is there on a phone too, and its date step is a popover that has to
  // fit seven 44px days at 320px (the Popover's gutter of 0 on a phone in InlineTaskInput.jsx).
  test('the due date step from an Add task row', async ({ page }) => {
    await openView(page)
    await page.getByRole('button', { name: 'Add task' }).first().click()
    await page.getByRole('textbox', { name: 'New task name' }).fill(WORDY)
    await page.getByRole('button', { name: /^Due date(: .+)?$/ }).click()
    const due = page.getByRole('dialog', { name: `Due date for ${WORDY}` })
    await expect(due.getByRole('heading', { name: 'When is it due?' })).toBeVisible()
    // Seen as it opens, before the cut-off check scrolls any control into view: the popover is not
    // scrolled sideways, and the heading and Today sit inside it (review on #67, where a 400px cap
    // left the date step scrolled 142px with its left side out of sight).
    expect(await due.evaluate((el) => {
      const pop = el.closest('[data-popover]')
      const box = pop.getBoundingClientRect()
      const inside = (node) => { const r = node.getBoundingClientRect(); return r.left >= box.left - 0.5 && r.right <= box.right + 0.5 }
      const today = [...el.querySelectorAll('button')].find((b) => b.firstChild?.textContent.trim() === 'Today')
      return { scrollLeft: pop.scrollLeft, heading: inside(el.querySelector('h3')), today: inside(today) }
    })).toEqual({ scrollLeft: 0, heading: true, today: true })
    expect(await smallTargets(due, 'button, select')).toEqual([])
    await expectNothingCutOff(page)
  })

  // Add time opened under the month: the time box and Remove time beside or under each other.
  test('the due date step with a time box', async ({ page }) => {
    await openView(page)
    await page.getByRole('button', { name: 'Add task' }).first().click()
    await page.getByRole('textbox', { name: 'New task name' }).fill(WORDY)
    await page.getByRole('button', { name: /^Due date(: .+)?$/ }).click()
    const due = page.getByRole('dialog', { name: `Due date for ${WORDY}` })
    await due.getByRole('button', { name: 'Add time' }).click()
    await expect(due.getByLabel('Time', { exact: true })).toBeFocused()
    expect(await smallTargets(due, 'button, select, input')).toEqual([])
    await expectNothingCutOff(page)
  })

  // The custom repeat builder grows while it is open (day to week adds the weekday buttons). As a
  // popover it widened in place and put Save 53px off a 390px screen (review on #66); in the
  // panel's column it has to stay inside the screen's width, with Save whole, before anything
  // scrolls.
  test('the custom repeat builder after its unit changes', async ({ page, request }, testInfo) => {
    const title = await createTask(request, testInfo, 'repeat resize', { recurrence: 'daily' })
    await openView(page)
    await openTask(page, title)
    await page.getByRole('dialog', { name: 'Task details' }).getByRole('button', { name: /^Repeat, / }).click()
    await page.getByRole('menuitemradio', { name: 'Custom' }).click()
    const builder = page.getByRole('group', { name: 'Custom repeat' })
    await builder.getByRole('combobox', { name: 'Repeat unit' }).selectOption('week')
    await expect(builder.getByRole('button', { name: 'Sunday' })).toBeVisible()
    await expect.poll(() => builder.evaluate((el) => {
      const box = el.getBoundingClientRect()
      const save = [...el.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Save').getBoundingClientRect()
      return box.left >= 0 && box.right <= window.innerWidth && save.left >= 0 && save.right <= window.innerWidth
    })).toBe(true)
    await expectNothingCutOff(page)
  })

  // The Repeat menu's quick picks are long ("Every weekday (Monday to Friday)"): they wrap inside
  // the menu at 320px rather than running off it.
  test('the Repeat menu with its quick picks', async ({ page, request }, testInfo) => {
    const title = await createTask(request, testInfo, 'repeat picks clip', { dueAt: '2026-10-14' })
    await openView(page)
    await openTask(page, title)
    await page.getByRole('dialog', { name: 'Task details' }).getByRole('button', { name: 'Repeat, never' }).click()
    await expect(page.getByRole('menuitemradio', { name: 'Every weekday (Monday to Friday)' })).toBeVisible()
    await expectNothingCutOff(page)
  })

  // The builder's newer sections: counting from the finish (a note in place of the day choices)
  // and Ends with its date box, then with its count, at every width.
  test('the custom repeat builder counting from the finish, with an end', async ({ page, request }, testInfo) => {
    const title = await createTask(request, testInfo, 'repeat ends clip', { recurrence: 'FREQ=MONTHLY;BYDAY=-1FR;UNTIL=20261231' })
    await openView(page)
    await openTask(page, title)
    await page.getByRole('dialog', { name: 'Task details' }).getByRole('button', { name: /^Repeat, / }).click()
    await page.getByRole('menuitemradio', { name: 'Custom' }).click()
    const builder = page.getByRole('group', { name: 'Custom repeat' })
    await expectNothingCutOff(page)
    await builder.getByRole('button', { name: /^More options/ }).click()
    await expect(builder.getByLabel('End date')).toHaveValue('2026-12-31')
    expect(await smallTargets(builder, 'button, select, input[type="date"]')).toEqual([])
    await expectNothingCutOff(page)
    await builder.getByRole('radio', { name: 'The day I finish it' }).check()
    await builder.getByRole('combobox', { name: 'Number of times' }).selectOption('12')
    await expect(builder.getByText('Each one is due a month after the day you finish the one before.')).toBeVisible()
    await expectNothingCutOff(page)
  })

  test('the navigation drawer', async ({ page }, testInfo) => {
    test.skip(!isPhone(testInfo), 'the drawer is the phone navigation')
    await openView(page)
    await page.getByRole('button', { name: 'Open navigation' }).click()
    await expect(page.getByRole('dialog', { name: 'Navigation' })).toBeVisible()
    await expectNothingCutOff(page)
  })

  test('the inbox accept form', async ({ page }) => {
    await openView(page, 'inbox')
    await page.getByRole('button', { name: 'Accept' }).first().click()
    await expect(page.getByRole('button', { name: 'Accept as task' })).toBeVisible()
    await expectNothingCutOff(page)
  })

  // Compact density (src/density.js) packs the rows and cards; nothing in them may be cut off.
  // One test per view: two full scans in one ran past the timeout on slower CI runners.
  test('My tasks on the long titles under Compact density', async ({ page }) => {
    // Even alone, the My tasks scan with a panel button on every row ran past 30s on CI's Windows
    // runner, as the scan with every group open did (test.slow there too).
    test.slow()
    await page.addInitScript(() => localStorage.setItem('cc-density-v1', 'compact'))
    await openView(page)
    await page.getByRole('button', { name: 'Expand No due date' }).click()
    await expect(page.getByRole('button', { name: `Open ${URL_TITLE}`, exact: true })).toBeVisible()
    await expectNothingCutOff(page)
  })

  test('the Board on the long titles under Compact density', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('cc-density-v1', 'compact'))
    await openView(page, 'board')
    await page.getByRole('combobox', { name: 'Project' }).selectOption({ label: 'UI Test Text' })
    await expect(page.getByRole('region', { name: 'No section', exact: true })).toBeVisible()
    await expectNothingCutOff(page)
  })

  test('the Board on the long titles', async ({ page }) => {
    await openView(page, 'board')
    await page.getByRole('combobox', { name: 'Project' }).selectOption({ label: 'UI Test Text' })
    await expect(page.getByRole('region', { name: 'No section', exact: true })).toBeVisible()
    await expectNothingCutOff(page)
  })

  test('the Board cards with due dates, a repeat, and assignees', async ({ page }) => {
    await boardCardExtras(page)
    await openView(page, 'board')
    await expect(page.getByRole('region', { name: 'Backlog', exact: true }).getByText('Today')).toBeVisible()
    await expectNothingCutOff(page)
  })

  test("the Board with a lane's Add task open on a long name", async ({ page }) => {
    await openView(page, 'board')
    await page.getByRole('combobox', { name: 'Project' }).selectOption({ label: 'UI Test Text' })
    const lane = page.getByRole('region', { name: 'No section', exact: true })
    await lane.getByRole('button', { name: 'Add task to No section' }).click()
    await lane.getByRole('textbox', { name: 'New task in No section' }).fill(`A new card${LONG_SUFFIX}${LONG_SUFFIX}`)
    await expectNothingCutOff(page)
  })

  test('the update panel', async ({ page }) => {
    await fakeUpdate(page)
    await openView(page)
    await page.getByRole('button', { name: 'Update available' }).click()
    await expect(page.getByRole('dialog', { name: 'Update available' })).toBeVisible()
    await expectNothingCutOff(page)
  })

  // The top bar with every icon it can hold, on each view: the title must still show whole. One test
  // a view, because opening all of them in one took 19 to 23 of a test's 30 seconds on a CI runner
  // and ran out of time on a slow one.
  for (const view of VIEWS) {
    test(`the top bar with the update icon and Search, on ${view.label}`, async ({ page }) => {
      await fakeUpdate(page)
      await openView(page, view.id)
      await expect(page.getByRole('button', { name: 'Update available' })).toBeVisible()
      await expect(page.getByRole('button', { name: 'Search tasks' })).toBeVisible()
      expect(await clippedContent(page, page.getByRole('banner'))).toEqual([])
    })
  }

  // The search dialog empty, with nothing found, and with results that include a title with no
  // place to break and a very long one, which wrap inside their rows.
  test('the search dialog', async ({ page, request }, testInfo) => {
    const title = await createTask(request, testInfo, `search clipping${LONG_SUFFIX}`, { notes: 'vermilion' })
    const wordy = await createTask(request, testInfo, `search clipping ${WORDY}`, { notes: 'vermilion' })
    await openView(page)
    await page.getByRole('button', { name: 'Search tasks' }).click()
    const dialog = page.getByRole('dialog', { name: 'Search tasks' })
    await expect(dialog).toBeVisible()
    await expectNothingCutOff(page)
    const box = dialog.getByRole('textbox', { name: 'Search tasks' })
    await box.fill('zzqqxx no such task')
    await expect(dialog.getByRole('status')).toHaveText('No tasks match.')
    await expectNothingCutOff(page)
    await box.fill('vermilion')
    await expect(dialog.getByRole('button', { name: title })).toBeVisible()
    await expect(dialog.getByRole('button', { name: wordy })).toBeVisible()
    await expectNothingCutOff(page)
    // A common word fills the list, which then scrolls under the box in a short window.
    await page.setViewportSize({ width: page.viewportSize().width, height: 420 })
    await box.fill('the')
    await expect(dialog.getByRole('button').nth(3)).toBeVisible()
    await expect.poll(() => dialog.evaluate((el) => el.lastElementChild.scrollHeight > el.lastElementChild.clientHeight)).toBe(true)
    await expectNothingCutOff(page)
  })
})

// The task panel opens from four views; each is checked with it open. Names are matched by their
// start, so the same steps work with longNames on.
const startsWith = (text) => new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`)
let made = 0
const PANELS = [
  {
    name: 'from My tasks',
    open: async (page) => {
      await openView(page)
      await page.getByRole('button', { name: startsWith('Open Reply to accessibility audit feedback') }).first().click()
    },
  },
  {
    // The seed assigns this one, so the Assignee field holds a name and the header shows Take back.
    name: 'for an assigned task',
    open: async (page) => {
      await openView(page)
      await page.getByRole('button', { name: startsWith('Open Draft ADR-003 hosting options') }).first().click()
    },
  },
  {
    name: 'from the Board',
    open: async (page) => {
      await openView(page, 'board')
      await page.getByRole('button', { name: startsWith('Board card gamma') }).click()
    },
  },
  {
    name: 'from Threads',
    open: async (page, request, testInfo) => {
      const { title } = await seedThread(request, testInfo, 'clip', [{ type: 'claim', body: 'A claim long enough to wrap onto a second line in the panel at every width.', confidence: 'medium' }])
      await openView(page, 'threads')
      await page.getByRole('button', { name: startsWith(`Open ${title}`) }).click()
    },
  },
  {
    // A subtask in the list, the count chip and + in the Subtasks header, and the name box open
    // under the list, in the panel's own column.
    name: 'with the Add subtask box open',
    open: async (page, request, testInfo) => {
      const title = await createTask(request, testInfo, 'clip subtasks')
      await openView(page)
      await page.getByRole('button', { name: startsWith(`Open ${title}`) }).first().click()
      const dialog = page.getByRole('dialog', { name: 'Task details' })
      await dialog.getByRole('button', { name: 'Add subtask' }).first().click()
      const box = dialog.getByRole('textbox', { name: 'Subtask name' })
      await box.fill('A first step with a name long enough to wrap onto a second line in the panel')
      await box.press('Enter')
      await expect(dialog.getByRole('checkbox', { name: startsWith('Complete A first step') })).toBeVisible()
      await expect(box).toBeFocused()
    },
  },
  {
    name: 'from Checklists',
    open: async (page, request, testInfo) => {
      const name = `UI test checklist clip ${testInfo.project.name} ${++made}`
      const res = await request.post('/api/checklists', { headers: { Authorization: `Bearer ${TOKEN}` }, data: { name, items: ['Passport', 'Phone charger'] } })
      expect(res.ok(), `create checklist failed: ${res.status()}`).toBeTruthy()
      await openView(page, 'checklists')
      await page.getByRole('button', { name: startsWith(`Start ${name}`) }).click()
      await page.getByRole('form', { name: startsWith(`Start ${name}`) }).getByRole('button', { name: 'Start', exact: true }).click()
    },
  },
]

for (const long of [false, true]) {
  test.describe(long ? 'nothing is cut off with long names' : 'nothing is cut off with the task panel open', { tag: ['@a11y', '@all-widths'] }, () => {
    for (const panel of PANELS) {
      test(`the task panel ${panel.name}`, async ({ page, request }, testInfo) => {
        if (long) await longNames(page)
        await panel.open(page, request, testInfo)
        await expect(page.getByRole('dialog', { name: 'Task details' })).toBeVisible()
        await expectNothingCutOff(page)
      })
    }
    if (!long) return
    for (const view of [...VIEWS.map((v) => v.id), 'settings']) {
      test(`${view}`, async ({ page }) => {
        // My tasks took 27s of the 30s limit at desktop on CI's Windows runner on main, and ran out
        // of it on a pull request that changed nothing it checks, so the view scans get the time.
        test.slow()
        await longNames(page)
        await openView(page, view)
        await expectNothingCutOff(page)
      })
    }
    test('My tasks with every group open', async ({ page }) => {
      // Every row of every group, each name made long, checked one element at a time: on CI's
      // Windows runner it took about 21s of the 30s limit on main, and the rows other tests in the
      // same worker add push it over. The check is the point, so it gets the time, not a cut.
      test.slow()
      await longNames(page)
      await openView(page)
      for (const name of ['Expand Later', 'Expand No due date']) await page.getByRole('button', { name, exact: true }).click()
      await expectNothingCutOff(page)
    })
    test('the Board on the long titles', async ({ page }) => {
      await longNames(page)
      await openView(page, 'board')
      await page.getByRole('combobox', { name: 'Project' }).selectOption({ label: `UI Test Text${LONG_SUFFIX}` })
      await expectNothingCutOff(page)
    })
  })
}

// Just over the breakpoint the sidebar is in and the content column is at its narrowest; a
// toolbar or a table that fits at 1280 runs out of room here first. Desktop project only.
test.describe('nothing is cut off between the breakpoint and the desktop width', { tag: ['@a11y'] }, () => {
  for (const width of [641, 800, 1024]) {
    for (const view of ['mytasks', 'inbox', 'board', 'goals', 'projects', 'checklists', 'threads', 'rules', 'digest', 'github', 'settings']) {
      test(`${view} at ${width}px`, async ({ page }, testInfo) => {
        // My tasks took 27s of the 30s limit on CI's Windows runner at two of these widths on main, and
        // ran out of it at the third. The other views take under 10s, so they keep the usual limit.
        if (view === 'mytasks') test.slow()
        test.skip(testInfo.project.use.viewport.width !== 1280, 'desktop project only')
        await page.setViewportSize({ width, height: 800 })
        await openView(page, view)
        await expectNothingCutOff(page)
      })
    }
    test(`the task panel at ${width}px`, async ({ page }, testInfo) => {
      test.skip(testInfo.project.use.viewport.width !== 1280, 'desktop project only')
      await page.setViewportSize({ width, height: 800 })
      await openView(page)
      await openTask(page, 'Reply to accessibility audit feedback')
      await expectNothingCutOff(page)
    })
  }
})

// The check itself, on a page made of known cut-offs: each kind must be reported, and each thing
// that only looks like one must not. Without this, a check that quietly stopped seeing anything
// would pass every test above.
test.describe('nothing is cut off by the completed toast', { tag: ['@a11y', '@all-widths'] }, () => {
  // The toast may cover the list for its few seconds, so the sweep of the whole page waits until
  // it has gone. While it shows, it has to fit, and what stays usable has to stay reachable.
  test('a long title wraps, the toast clears the bottom bar, and the list is whole once it goes', async ({ page, request }, testInfo) => {
    // The sweep of the whole page at the end checks every row the worker's earlier tests added:
    // late in a shard of clipping tests on CI's Windows runner it ran past 30s (about 12s early in one).
    test.slow()
    const title = await createTask(request, testInfo, `${WORDY} ${LONG_SUFFIX}`)
    await openView(page)
    await page.getByRole('checkbox', { name: `Complete ${title}` }).click()
    const undo = page.getByRole('button', { name: `Undo completing ${title}` })
    await expect(undo).toBeVisible()
    await undo.hover() // holds the toast's timer
    const toast = page.getByRole('status').filter({ has: undo })
    expect([...(await clippedContent(page, toast)), ...(await hiddenFocusRings(page, toast))]).toEqual([])
    await undo.click({ trial: true })
    for (const name of ['New task', 'More views']) {
      const control = page.getByRole('button', { name, exact: true })
      if (await control.isVisible()) await control.click({ trial: true })
    }
    await undo.focus()
    await page.keyboard.press('Escape')
    await expect(undo).toHaveCount(0)
    await expectNothingCutOff(page)
  })

  // A repeating task's toast also says when the next one is due, after the long title.
  test('a repeating task toast with a long title and its next date fits, Undo whole', async ({ page, request }, testInfo) => {
    const title = await createTask(request, testInfo, `${WORDY} ${LONG_SUFFIX}`, { recurrence: 'FREQ=DAILY;INTERVAL=2;X-FROM=COMPLETION' })
    try {
      await openView(page)
      await page.getByRole('checkbox', { name: `Complete ${title}` }).click()
      const undo = page.getByRole('button', { name: `Undo completing ${title}` })
      await expect(undo).toBeVisible()
      await undo.hover() // holds the toast's timer
      const toast = page.getByRole('status').filter({ has: undo })
      await expect(toast).toContainText('The next one is due')
      expect([...(await clippedContent(page, toast)), ...(await hiddenFocusRings(page, toast))]).toEqual([])
      await undo.click({ trial: true })
    } finally {
      // The worker's database is shared with later specs, and the keyboard sweep of My tasks
      // counts Tab stops per open row, so the copy the repeat made is dropped (completing it would
      // make another), and the task too if the test stopped before completing it.
      const headers = { Authorization: `Bearer ${TOKEN}` }
      const list = await (await request.get('/api/tasks', { headers })).json()
      for (const t of list.tasks) {
        if (t.title === title && t.status === 'open') await request.patch(`/api/tasks/${t.id}`, { headers, data: { status: 'dropped' } })
      }
    }
  })

  // The move toast carries two buttons, View and Undo, beside a long title and where it went.
  test('a move toast with a long title fits, View and Undo whole', async ({ page, request }, testInfo) => {
    const title = await createTask(request, testInfo, `${WORDY} ${LONG_SUFFIX}`)
    await openView(page)
    const row = page.locator('[data-task-id]').filter({ has: page.getByRole('button', { name: `Rename ${title}`, exact: true }) })
    await row.scrollIntoViewIfNeeded()
    await row.click({ button: 'right', position: { x: 120, y: 10 } })
    await page.getByRole('menu', { name: `Actions for ${title}` }).getByRole('menuitem', { name: 'No due date' }).click()
    const undo = page.getByRole('button', { name: `Undo moving ${title} to No due date` })
    await expect(undo).toBeVisible()
    await undo.hover() // holds the toast's timer
    const toast = page.getByRole('status').filter({ has: undo })
    expect([...(await clippedContent(page, toast)), ...(await hiddenFocusRings(page, toast))]).toEqual([])
    await expect(page.getByRole('button', { name: `View ${title} in No due date` })).toBeInViewport({ ratio: 1 })
    await expect(undo).toBeInViewport({ ratio: 1 })
  })

  test('a stack of failed Undos stays on screen, and every Retry and Dismiss can be reached', async ({ page, request }, testInfo) => {
    await page.emulateMedia({ reducedMotion: 'reduce' })
    const failing = []
    for (let i = 0; i < 8; i++) failing.push(await createTask(request, testInfo, `stack ${i} ${WORDY}`))
    const newest = await createTask(request, testInfo, 'stack newest')
    await openView(page)
    await page.route(/\/api\/tasks\/[^/]+\/reopen(\?|$)/, (route) => route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":{"message":"no"}}' }))
    for (const title of failing) {
      await page.getByRole('checkbox', { name: `Complete ${title}` }).click()
      await page.getByRole('button', { name: `Undo completing ${title}` }).click()
      await expect(page.getByRole('button', { name: `Retry reopening ${title}` })).toBeVisible()
    }
    const retry = (title) => page.getByRole('button', { name: `Retry reopening ${title}` })
    const dismiss = (title) => page.getByRole('button', { name: `Dismiss, ${title} stays completed` })
    // The newest failure is the one in view.
    await expect(retry(failing.at(-1))).toBeInViewport({ ratio: 1 })

    // A newer completion's Undo sits below the stack, whole and reachable, and the stack fits.
    await page.getByRole('checkbox', { name: `Complete ${newest}` }).click()
    const undo = page.getByRole('button', { name: `Undo completing ${newest}` })
    await undo.hover() // holds its timer
    await expect(undo).toBeInViewport({ ratio: 1 })
    const region = page.getByRole('status').filter({ has: undo })
    expect((await region.boundingBox()).y).toBeGreaterThanOrEqual(0)
    expect(await clippedContent(page, region)).toEqual([])

    for (const title of failing) {
      await retry(title).click({ trial: true })
      await expect(retry(title)).toBeInViewport({ ratio: 1 })
      await dismiss(title).click({ trial: true })
      await expect(dismiss(title)).toBeInViewport({ ratio: 1 })
    }
    expect(await hiddenFocusRings(page, page.getByRole('status').filter({ has: retry(failing[0]) }))).toEqual([])
  })

  test('a failed Undo shows whole, with Retry and Dismiss', async ({ page, request }, testInfo) => {
    // It ends with the whole of My tasks checked, in a list as long as the worker's earlier tests
    // have made it: late in a CI part that is more than 30 seconds of focusing and photographing.
    test.slow()
    const title = await createTask(request, testInfo, `${WORDY} ${LONG_SUFFIX}`)
    // The toast slides in, and a focus ring measured during that would be measured in the wrong place.
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await openView(page)
    await page.route(/\/api\/tasks\/[^/]+\/reopen(\?|$)/, (route) => route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":{"message":"no"}}' }))
    await page.getByRole('checkbox', { name: `Complete ${title}` }).click()
    await page.getByRole('button', { name: `Undo completing ${title}` }).click()
    const retry = page.getByRole('button', { name: `Retry reopening ${title}` })
    await expect(retry).toBeVisible()
    const toast = page.getByRole('status').filter({ has: retry })
    expect([...(await clippedContent(page, toast)), ...(await hiddenFocusRings(page, toast))]).toEqual([])
    // A failure stays until it is dismissed, and may cover the end of the list until then.
    await page.getByRole('button', { name: `Dismiss, ${title} stays completed` }).click()
    await expect(retry).toHaveCount(0)
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await expectNothingCutOff(page)
  })
})

test.describe('the cut-off check', { tag: ['@a11y'] }, () => {
  test('reports each kind of cut-off and nothing else', async ({ page }) => {
    await page.setViewportSize({ width: 400, height: 300 })
    await page.setContent(`
      <style>
        body { margin: 0; overflow-x: hidden; font: 16px sans-serif; }
        .box { width: 80px; overflow: hidden; white-space: nowrap; }
        .ellipsis { width: 80px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
        .bar { position: fixed; left: 0; right: 0; bottom: 0; height: 60px; background: #333; }
        .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
        :focus-visible { outline: 2px solid #4a8cff; outline-offset: 2px; }
        .cols { display: flex; height: 40px; }
        .cols > span { width: 90px; }
        .cols > span + span { border-left: 1px solid #888; }
      </style>
      <button style="margin: 8px">Ring in the clear</button>
      <div><button style="display: block; width: 160px; height: 44px">Ring under the next row</button><div style="position: relative; height: 44px; width: 200px; background: #555"></div></div>
      <div class="cols"><span>a</span><span>Row left open</span></div>
      <div style="height: 8px"></div>
      <div class="cols" style="border-bottom: 1px solid #888"><span>b</span><span>Row closed by a line</span></div>
      <div class="box">Clipped without an ellipsis</div>
      <div class="ellipsis">Shortened with no way to read it</div>
      <div class="ellipsis" title="Shortened with the whole text in a title">Shortened with the whole text in a title</div>
      <div style="width: 60px; height: 30px; overflow: hidden"><button style="width: 120px">Half hidden button</button></div>
      <div style="margin-left: 360px; white-space: nowrap">Off the right edge</div>
      <div style="display: flex; justify-content: center; width: 100px; overflow-x: auto"><span style="flex: none; width: 300px">Before the start of its scroller</span></div>
      <div style="position: relative; width: 50px; height: 20px"><div style="overflow: hidden; width: 50px"><span style="position: absolute; white-space: nowrap">Escapes a static clip</span></div></div>
      <span class="sr">Read by screen readers only, never shown</span>
      <div style="position: fixed; top: 200px; left: 0; width: 120px"><button>Menu item one</button><br><button>Menu item two</button><br><button>Menu item three</button><br><button>Menu item four</button><br><button>Menu item five</button></div>
      <button style="position: fixed; right: 0; bottom: 10px">Under the bar</button>
      <div style="display: flex; flex-direction: column; height: 10px"><div style="height: 30px; flex: none"></div><textarea aria-label="Squeezed box" style="overflow: hidden; height: 30px; padding: 0; border: 0">Shut</textarea></div>
      <div role="dialog" aria-label="Panel"><input aria-label="Long value" style="width: 80px" value="A value far too long for its box"><textarea aria-label="Grown box" rows="1" style="overflow: hidden; height: 20px; width: 80px">Line one of several lines that need more room than one row</textarea></div>
      <div class="bar"></div>
    `)
    const found = [...(await clippedContent(page)), ...(await danglingLines(page)), ...(await hiddenFocusRings(page))].join('\n')
    expect(found).toContain('text "Clipped without an ellipsis" is cut off')
    expect(found).toContain('text "Shortened with no way to read it" is cut off')
    expect(found).not.toContain('Shortened with the whole text in a title')
    expect(found).toContain('button "Half hidden button"')
    expect(found).toContain('text "Off the right edge"')
    expect(found).toContain('text "Before the start of its scroller" starts')
    expect(found).not.toContain('Escapes a static clip')
    expect(found).not.toContain('Read by screen readers only')
    expect(found).toContain('button "Menu item five" runs')
    expect(found).toContain('button "Under the bar" is covered')
    expect(found).not.toContain('Ring in the clear')
    expect(found).toContain('focus ring of button "Ring under the next row" is 100% hidden along its bottom side')
    expect(found).toContain('row "aRow left open"')
    expect(found).not.toContain('Row closed by a line')
    expect(found).toContain('the value of input "Long value" is cut off')
    expect(found).toContain('the text in textarea "Grown box" is cut off')
    expect(found).toContain('textarea "Squeezed box" is squeezed to 0px tall')
  })
})

// Inside the Android app the page runs edge to edge and --safe-top is the status bar's height
// (src/index.css, .topbar). A browser has none, so the inset is set by hand here and the bar's
// controls must start below it, not be centred across the enlarged bar.
test.describe('the top bar under a status bar', { tag: ['@flow'] }, () => {
  test('its controls start below the inset, as inside the Android app', async ({ page }) => {
    await openView(page)
    await page.addStyleTag({ content: ':root { --safe-top: 40px; }' })
    const banner = page.getByRole('banner')
    await expect.poll(async () => (await banner.boundingBox()).height).toBeGreaterThanOrEqual(96)
    for (const control of [banner.getByRole('button').first(), banner.getByRole('heading', { level: 1 })]) {
      expect((await control.boundingBox()).y).toBeGreaterThanOrEqual(40)
    }
    await expectNothingCutOff(page)
  })

  // A menu is placed by script (Popover in Menu.jsx), which has to read the inset as well: the
  // date picker of a row low on the screen opens upward, and slid up behind the phone's clock.
  // On a phone the picker is a sheet from the bottom edge (DueDateMenu.jsx), whose height leaves
  // the inset clear. The window is made short so the picker has to go as high as it is allowed to.
  test('a date picker that opens upward stops below the inset', async ({ page, request }, testInfo) => {
    const title = await createTask(request, testInfo, 'picker under status bar')
    await page.setViewportSize({ width: page.viewportSize().width, height: 560 })
    await openView(page)
    await page.addStyleTag({ content: ':root { --safe-top: 40px; }' })
    const trigger = page.getByRole('button', { name: `Change due date for ${title}` })
    await trigger.scrollIntoViewIfNeeded()
    await trigger.click()
    const menu = page.getByRole('dialog', { name: `Due date for ${title}` })
    await expect(menu).toBeVisible()
    // 8px under the bar, and the picker's own 1px border.
    await expect.poll(async () => (await menu.boundingBox()).y).toBeGreaterThanOrEqual(48)
    await page.keyboard.press('Escape')
  })
})

// With a phone's on-screen keyboard open the app's WebView is only about 400px tall, and everything
// above the keyboard belongs to what is being typed (src/index.css, html[data-keyboard='open'];
// docs/phone-keyboard-and-system-bars.md). openKeyboard in e2e/support.js shortens the window the
// way the app's keyboard does, with a text field already focused.
test.describe('nothing is cut off with the keyboard open', { tag: ['@a11y', '@all-widths'] }, () => {
  // With the keyboard "up", the sweep without its focus rings: hiddenFocusRings focuses every control,
  // and a real keyboard would follow focus to a button and go away, which ends the layout under
  // test. The rings are checked once the keyboard is closed again.
  async function expectNothingCutOffUp(page) {
    expect([...(await clippedContent(page)), ...(await danglingLines(page))]).toEqual([])
  }

  // The box lies whole inside the visible height.
  async function expectInView(page, box, what) {
    const height = page.viewportSize().height
    const r = await box.boundingBox()
    expect(r, `${what} is on screen`).not.toBeNull()
    expect(r.y, `${what}: top`).toBeGreaterThanOrEqual(-0.5)
    expect(r.y + r.height, `${what}: bottom`).toBeLessThanOrEqual(height + 0.5)
  }

  test('the New task sheet keeps the title, the quick dates, and Create in view', async ({ page }, testInfo) => {
    test.skip(!isPhone(testInfo), 'the keyboard layout is for a phone')
    await openView(page)
    await page.getByRole('button', { name: 'New task' }).click()
    const sheet = page.getByRole('dialog', { name: 'New task' })
    const title = sheet.getByRole('textbox', { name: 'New task name' })
    await title.fill(WORDY)
    await title.focus()
    await openKeyboard(page)
    await expectInView(page, sheet, 'the sheet')
    await expectInView(page, title, 'the title box')
    await expectInView(page, sheet.getByRole('button', { name: 'Tomorrow', exact: true }), 'Tomorrow')
    await expectInView(page, sheet.getByRole('button', { name: 'Create', exact: true }), 'Create')
    await expectInView(page, sheet.getByRole('button', { name: 'Cancel', exact: true }), 'Cancel')
    expect((await sheet.getByRole('button', { name: 'Create', exact: true }).boundingBox()).height).toBeGreaterThanOrEqual(44)
    await expectNothingCutOffUp(page)
    // Create stays in reach with the notes box focused too, which scrolls the sheet.
    await sheet.getByRole('textbox', { name: 'Notes' }).fill(`${WORDY}\n${WORDY}\n${WORDY}`)
    await expectInView(page, sheet.getByRole('button', { name: 'Create', exact: true }), 'Create with long notes')
    await expectInView(page, sheet.getByRole('textbox', { name: 'Notes' }), 'the notes box')
    await closeKeyboard(page)
    await expectNothingCutOff(page)
  })

  test('the task panel starts at the top, and the title, notes, subtask, and comment boxes show whole', async ({ page, request }, testInfo) => {
    test.skip(!isPhone(testInfo), 'the keyboard layout is for a phone')
    const title = await createTask(request, testInfo, 'keyboard panel')
    await openView(page)
    await openTask(page, title)
    const panel = page.getByRole('dialog', { name: 'Task details' })
    // A task with no comments shows a quiet row that opens the box. It is opened first: a real
    // keyboard follows focus, but openKeyboard's shortened window does not close when focus leaves
    // a field for a button, so a button pressed with the keyboard "up" would read as a short window.
    await panel.getByRole('button', { name: 'Add a comment' }).click()
    const comment = panel.getByRole('textbox', { name: 'Add a comment' })
    await expect(comment).toBeFocused()
    await comment.fill('Draft') // a draft keeps the box open when focus leaves it
    const titleBox = panel.getByRole('textbox', { name: 'Task title' })
    await titleBox.focus()
    await openKeyboard(page)
    // The top bar no longer sticks (it scrolls away), the panel covers it from the top of the
    // screen, and the panel's header scrolls with its content.
    expect(await page.getByRole('banner').evaluate((el) => getComputedStyle(el).position)).toBe('static')
    expect((await panel.boundingBox()).y).toBeLessThanOrEqual(0.5)
    await expectInView(page, titleBox, 'the title box')
    await expectNothingCutOffUp(page)

    const notes = panel.getByRole('textbox', { name: 'Notes' })
    await notes.focus()
    await page.waitForTimeout(500)
    await expectInView(page, notes, 'the notes box')

    await panel.getByRole('button', { name: 'Add subtask' }).last().click()
    await page.waitForTimeout(600)
    const subtask = panel.getByRole('textbox', { name: 'Subtask name' })
    await expect(subtask).toBeFocused()
    await page.waitForTimeout(400)
    await expectInView(page, subtask, 'the subtask box')

    await comment.focus()
    await page.waitForTimeout(400)
    await expectInView(page, comment, 'the comment box')
    // The panel's header is not stuck: Close has scrolled away with it.
    expect((await panel.getByRole('button', { name: 'Close task details' }).boundingBox()).y).toBeLessThan(0)
    await expectNothingCutOffUp(page)

    // Putting the keyboard away brings the top bar's place and the stuck header back.
    await closeKeyboard(page)
    expect(await page.getByRole('banner').evaluate((el) => getComputedStyle(el).position)).toBe('sticky')
    expect((await panel.boundingBox()).y).toBeGreaterThanOrEqual(56)
    await expectNothingCutOff(page)
  })

  test('the status bar strip stays at the top when the top bar scrolls away', async ({ page }, testInfo) => {
    test.skip(!isPhone(testInfo), 'the keyboard layout is for a phone')
    await openView(page)
    await page.addStyleTag({ content: ':root { --safe-top: 40px; }' })
    await page.getByRole('button', { name: 'Search tasks' }).click()
    const field = page.getByRole('dialog', { name: 'Search tasks' }).getByRole('textbox', { name: 'Search tasks' })
    await field.focus()
    await openKeyboard(page)
    const strip = await page.evaluate(() => {
      const s = getComputedStyle(document.body, '::before')
      return { position: s.position, height: s.height, background: s.backgroundColor }
    })
    expect(strip.position).toBe('fixed')
    expect(strip.height).toBe('40px')
    expect(strip.background).not.toBe('rgba(0, 0, 0, 0)')
    // The search box is below the strip, not under the status bar.
    expect((await field.boundingBox()).y).toBeGreaterThanOrEqual(40)
    await closeKeyboard(page)
    expect(await page.evaluate(() => getComputedStyle(document.body, '::before').position)).not.toBe('fixed')
  })

  test('the search dialog keeps its box and its results inside the visible height', async ({ page }, testInfo) => {
    test.skip(!isPhone(testInfo), 'the keyboard layout is for a phone')
    await openView(page)
    await page.getByRole('button', { name: 'Search tasks' }).click()
    const dialog = page.getByRole('dialog', { name: 'Search tasks' })
    const field = dialog.getByRole('textbox', { name: 'Search tasks' })
    await field.fill('audit')
    await field.focus()
    await openKeyboard(page)
    await expectInView(page, dialog, 'the dialog')
    await expectInView(page, field, 'the search box')
    await expectNothingCutOffUp(page)
    await closeKeyboard(page)
  })

  test('the connect form keeps its first field in view', async ({ page }, testInfo) => {
    test.skip(!isPhone(testInfo), 'the keyboard layout is for a phone')
    // No saved server, so the Board shows the connect screen (NotConnected.jsx).
    await page.goto('/?view=board')
    const url = page.getByRole('textbox', { name: 'Server URL' })
    await expect(url).toBeVisible()
    await url.focus()
    await openKeyboard(page)
    await expectInView(page, url, 'the first field of the connect form')
    await expectNothingCutOffUp(page)
  })
})

// A refused create keeps its reason with the buttons: the New task sheet's error line is in the
// stuck foot (NewTaskSheet.jsx, .sheet-foot), over Cancel and Create, so it is never below the
// fold of the scrolling fields.
test.describe('a refused New task keeps its reason in sight', { tag: ['@a11y', '@all-widths'] }, () => {
  const REFUSAL =
    'The server refused this task: the title is fine, but the project it was filed under has been archived, ' +
    'so no new task can be added to it until an owner switches Track as project back on for that repository, ' +
    'and then every task that was filed there earlier will show again. Unbrokenwordthatkeepsgoingwithoutanyplacetobreakatall'

  async function refuseCreates(page) {
    await page.route('**/api/tasks', (route) =>
      route.request().method() === 'POST'
        ? route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: { code: 'invalid', message: REFUSAL } }) })
        : route.fallback())
  }

  async function expectReasonBesideCreate(page, sheet) {
    const alert = sheet.getByRole('alert')
    await expect(alert).toBeVisible()
    const height = page.viewportSize().height
    const reason = await alert.boundingBox()
    const create = await sheet.getByRole('button', { name: 'Create', exact: true }).boundingBox()
    expect(reason.y, 'the reason starts on screen').toBeGreaterThanOrEqual(-0.5)
    expect(reason.y + reason.height, 'the reason ends on screen').toBeLessThanOrEqual(height + 0.5)
    expect(reason.y + reason.height, 'the reason is above Create').toBeLessThanOrEqual(create.y + 0.5)
    expect(create.y + create.height, 'Create is on screen').toBeLessThanOrEqual(height + 0.5)
    expect(create.height, 'Create keeps its height').toBeGreaterThanOrEqual(44)
    expect([...(await clippedContent(page, sheet)), ...(await danglingLines(page, sheet))]).toEqual([])
  }

  test('with the sheet scrolled to the top, the reason shows over Create', async ({ page }, testInfo) => {
    test.skip(!isPhone(testInfo), 'the sheet is a phone layout')
    await refuseCreates(page)
    await openView(page)
    await page.getByRole('button', { name: 'New task' }).click()
    const sheet = page.getByRole('dialog', { name: 'New task' })
    await sheet.getByRole('textbox', { name: 'New task name' }).fill('Book the van service')
    await sheet.evaluate((el) => { el.scrollTop = 0 })
    await sheet.getByRole('button', { name: 'Create', exact: true }).click()
    await expectReasonBesideCreate(page, sheet)
    // Nothing scrolled to show it: the sheet is still at the top.
    expect(await sheet.evaluate((el) => el.scrollTop)).toBe(0)
  })

  test('with the keyboard open, the reason shows over Create and the fields still scroll under the foot', async ({ page }, testInfo) => {
    test.skip(!isPhone(testInfo), 'the sheet is a phone layout')
    await refuseCreates(page)
    await openView(page)
    await page.getByRole('button', { name: 'New task' }).click()
    const sheet = page.getByRole('dialog', { name: 'New task' })
    const title = sheet.getByRole('textbox', { name: 'New task name' })
    await title.fill('Book the van service')
    await title.focus()
    await openKeyboard(page)
    // A click would move focus to the button and a real keyboard would follow it away; this one
    // presses Create without taking the focus.
    await sheet.getByRole('button', { name: 'Create', exact: true }).dispatchEvent('click')
    await expectReasonBesideCreate(page, sheet)
    // The title box is still reachable above the foot, which has grown by the reason.
    await expect.poll(async () => {
      const box = await title.boundingBox()
      const create = await sheet.getByRole('button', { name: 'Create', exact: true }).boundingBox()
      return box.y >= -0.5 && box.y + box.height <= create.y
    }).toBe(true)
    await closeKeyboard(page)
  })

  // The foot's bottom padding grows when the keyboard goes (12px to 20px plus the safe area) while
  // its content stays the same size, so the measure has to follow the border box.
  test('after the keyboard goes, the fields keep clear of the foot as it is then', async ({ page }, testInfo) => {
    test.skip(!isPhone(testInfo), 'the sheet is a phone layout')
    await refuseCreates(page)
    await openView(page)
    await page.getByRole('button', { name: 'New task' }).click()
    const sheet = page.getByRole('dialog', { name: 'New task' })
    const title = sheet.getByRole('textbox', { name: 'New task name' })
    await title.fill('Book the van service')
    await title.focus()
    await openKeyboard(page)
    await sheet.getByRole('button', { name: 'Create', exact: true }).dispatchEvent('click')
    await expect(sheet.getByRole('alert')).toBeVisible()
    await closeKeyboard(page)
    await expect.poll(async () => sheet.getByRole('button', { name: 'Create', exact: true }).evaluate((create) => {
      const foot = create.parentElement.parentElement
      const form = foot.parentElement
      const margin = parseFloat(form.style.getPropertyValue('--sheet-foot'))
      return margin - (foot.offsetHeight + 4)
    }), { message: '--sheet-foot is smaller than the foot and a ring' }).toBeGreaterThanOrEqual(0)
  })

  // A refusal taller than 40vh scrolls inside its own box. Tab must reach it, or the last lines
  // cannot be read by a keyboard where scrollers are not focusable.
  test('a refusal taller than its box can be focused and scrolled to its last line', async ({ page }, testInfo) => {
    test.skip(!isPhone(testInfo), 'the sheet is a phone layout')
    await refuseCreates(page)
    await openView(page)
    await page.getByRole('button', { name: 'New task' }).click()
    const sheet = page.getByRole('dialog', { name: 'New task' })
    const title = sheet.getByRole('textbox', { name: 'New task name' })
    await title.fill('Book the van service')
    await title.focus()
    // A short window makes 40vh small, so the refusal overflows its box.
    await openKeyboard(page, { height: 320 })
    await sheet.getByRole('button', { name: 'Create', exact: true }).dispatchEvent('click')
    const alert = sheet.getByRole('alert')
    await expect(alert).toBeVisible()
    await expect.poll(() => alert.evaluate((el) => el.scrollHeight > el.clientHeight), { message: 'the refusal does not overflow its box' }).toBe(true)
    await expect(alert).toHaveAttribute('tabindex', '0')

    // By the keyboard, as its user gets there: it is the stop before Cancel.
    await sheet.getByRole('button', { name: 'Cancel' }).focus()
    await page.keyboard.press('Shift+Tab')
    await expect(alert).toBeFocused()
    await page.keyboard.press('End')
    await expect.poll(() => alert.evaluate((el) => el.scrollTop + el.clientHeight >= el.scrollHeight - 1), { message: 'the last line is not reached' }).toBe(true)
    // Its ring shows, and is drawn inside, so its own scrolling box does not clip it. (This window
    // is shorter than a phone with a keyboard leaves, to make the refusal overflow, so the rest of
    // the sheet is not checked here: the tests above do that at the real height.)
    const ring = await alert.evaluate((el) => {
      const style = getComputedStyle(el)
      return { shown: style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0, offset: parseFloat(style.outlineOffset) }
    })
    expect(ring.shown, 'the focused refusal shows no ring').toBe(true)
    expect(ring.offset, 'the ring of the focused refusal is outside its scrolling box').toBeLessThan(0)
    await closeKeyboard(page)
  })

  // The refusal stays while the owner goes back to correct a field. On a short screen with a status
  // bar, at 40vh it left 73px for a notes box that is never under 80px.
  test('with a long refusal, a short screen, and a status bar, the notes box still shows whole above the foot', async ({ page }, testInfo) => {
    test.skip(!isPhone(testInfo), 'the sheet is a phone layout')
    await refuseCreates(page)
    await openView(page)
    await page.evaluate(() => document.documentElement.style.setProperty('--safe-top', '40px'))
    await page.getByRole('button', { name: 'New task' }).click()
    const sheet = page.getByRole('dialog', { name: 'New task' })
    const title = sheet.getByRole('textbox', { name: 'New task name' })
    await title.fill('Book the van service')
    await title.focus()
    await openKeyboard(page, { height: 320 })
    await sheet.getByRole('button', { name: 'Create', exact: true }).dispatchEvent('click')
    const alert = sheet.getByRole('alert')
    await expect(alert).toBeVisible()
    const notes = sheet.getByRole('textbox', { name: 'Notes' })
    await notes.focus()
    await expect.poll(async () => {
      const box = await notes.boundingBox()
      const edges = await alert.evaluate((el) => {
        const foot = el.parentElement.getBoundingClientRect()
        return { top: Math.max(40, el.closest('[role="dialog"]').getBoundingClientRect().top), foot: foot.top }
      })
      // The foot's own top, not Create's: the refusal is part of the foot and covers just as well.
      return { above: box.y >= edges.top - 0.5, below: box.y + box.height <= edges.foot + 0.5 }
    }, { message: 'the notes box is cut off' }).toEqual({ above: true, below: true })
    // What is left for the refusal is still enough to read it in.
    expect((await alert.boundingBox()).height).toBeGreaterThanOrEqual(32)
    await closeKeyboard(page)
  })
})

// With the keyboard up the task panel's header does not stick, so a one-line field can sit right
// under the panel's top. Android's Back puts the keyboard away and leaves the focus, the header
// sticks again, and src/keyboard.js (keepFocusedBoxClear) scrolls the field just clear of it.
test.describe('putting the keyboard away keeps the focused field clear of the header', { tag: ['@a11y', '@all-widths'] }, () => {
  test('the Notes box is not left under the header that sticks again', async ({ page, request }, testInfo) => {
    test.skip(!isPhone(testInfo), 'the keyboard layout is for a phone')
    const title = await createTask(request, testInfo, 'keyboard header restore')
    await openView(page)
    await openTask(page, title)
    const panel = page.getByRole('dialog', { name: 'Task details' })
    const notes = panel.getByRole('textbox', { name: 'Notes' })
    await notes.focus()
    await openKeyboard(page)
    // The header scrolls with the panel now. Scroll until the Notes box is 8px under the panel's top.
    await panel.evaluate((el) => {
      const box = Array.from(el.querySelectorAll('textarea')).find((t) => t.getAttribute('placeholder') === 'What is this task about?')
      el.scrollTop += box.getBoundingClientRect().top - el.getBoundingClientRect().top - 8
    })
    await expect.poll(async () => (await notes.boundingBox()).y - (await panel.boundingBox()).y, { message: 'the Notes box is not near the top of the panel' }).toBeLessThan(40)
    await expect(notes).toBeFocused()

    await closeKeyboard(page)
    // No sweep before this: the sweep focuses controls and scrolls them to the middle.
    await expect(notes).toBeFocused()
    const header = panel.getByRole('button', { name: /^(Mark complete|Completed)$/ }).locator('xpath=..')
    await expect.poll(async () => {
      const box = await notes.boundingBox()
      const head = await header.boundingBox()
      return box.y - (head.y + head.height)
    }, { message: 'the Notes box is still under the header' }).toBeGreaterThanOrEqual(-0.5)
  })

  // Seen in the Android app: the scroll that brings a field up from under the keyboard stopped with
  // the field's bottom edge, and its ring, still behind it.
  test('a field brought up from under the keyboard shows whole, its ring included', async ({ page, request }, testInfo) => {
    test.skip(!isPhone(testInfo), 'the keyboard layout is for a phone')
    const title = await createTask(request, testInfo, 'keyboard bottom edge')
    await openView(page)
    await openTask(page, title)
    const panel = page.getByRole('dialog', { name: 'Task details' })
    const notes = panel.getByRole('textbox', { name: 'Notes' })
    await notes.focus()
    await openKeyboard(page)
    const gap = await notes.evaluate((el) => {
      const view = el.closest('[role="dialog"]')
      // Half of the field under the edge, then the scroll src/keyboard.js makes.
      view.scrollTop += el.getBoundingClientRect().top + el.offsetHeight / 2 - window.innerHeight
      const cut = el.getBoundingClientRect().bottom - window.innerHeight
      el.scrollIntoView({ block: 'nearest' })
      return { cut, left: window.innerHeight - el.getBoundingClientRect().bottom }
    })
    expect(gap.cut, 'the field was not cut off to begin with').toBeGreaterThan(5)
    expect(gap.left, 'no room for the ring under the field').toBeGreaterThanOrEqual(4)
    await closeKeyboard(page)
  })

  // Notes keeps focus while the owner scrolls down to read later subtasks; Back then puts the
  // keyboard away, and the reader must stay where they are, not be taken back up to Notes.
  // A task with 25 subtasks open in its panel, Notes focused and the keyboard up.
  async function openLongPanel(page, request, testInfo, name) {
    const headers = { Authorization: `Bearer ${TOKEN}` }
    const title = await createTask(request, testInfo, name)
    const parent = (await (await request.get('/api/tasks', { headers })).json()).tasks.find((t) => t.title === title)
    for (let i = 1; i <= 25; i += 1) {
      const res = await request.post('/api/tasks', { headers, data: { title: `Subtask ${i} of ${title}`, parentId: parent.id } })
      expect(res.ok()).toBeTruthy()
    }
    await openView(page)
    await openTask(page, title)
    const panel = page.getByRole('dialog', { name: 'Task details' })
    const notes = panel.getByRole('textbox', { name: 'Notes' })
    await notes.focus()
    await openKeyboard(page)
    return { panel, notes }
  }

  test('a field just above the panel top edge is left there', async ({ page, request }, testInfo) => {
    test.skip(!isPhone(testInfo), 'the keyboard layout is for a phone')
    const { panel, notes } = await openLongPanel(page, request, testInfo, 'keyboard long panel edge')
    // Scroll until the bottom of Notes is 8px above the panel's top edge. When the keyboard goes the
    // panel moves down, so the field is then clipped by the panel while still inside the window.
    await panel.evaluate((el) => {
      const box = Array.from(el.querySelectorAll('textarea')).find((t) => t.getAttribute('placeholder') === 'What is this task about?')
      el.scrollTop += box.getBoundingClientRect().bottom - el.getBoundingClientRect().top + 8
    })
    expect(await panel.evaluate((el) => el.scrollHeight - el.scrollTop), 'the list is too short to stay put when the panel grows').toBeGreaterThan(1200)
    await expect.poll(async () => {
      const box = await notes.boundingBox()
      const top = (await panel.boundingBox()).y
      return top - (box.y + box.height)
    }, { message: 'the Notes box is not just above the panel top' }).toBeGreaterThan(4)
    await expect(notes).toBeFocused()
    const before = await panel.evaluate((el) => el.scrollTop)

    await closeKeyboard(page)
    await page.waitForTimeout(300)
    expect(Math.abs((await panel.evaluate((el) => el.scrollTop)) - before), 'the list moved when the keyboard went').toBeLessThanOrEqual(2)
  })

  test('a field scrolled out of sight is left there', async ({ page, request }, testInfo) => {
    test.skip(!isPhone(testInfo), 'the keyboard layout is for a phone')
    const { panel, notes } = await openLongPanel(page, request, testInfo, 'keyboard long panel')
    // Well down the list, but not at its end: the panel gets taller when the keyboard goes, and
    // from the end the browser itself would move the list to fit, which is not what is tested.
    await panel.evaluate((el) => { el.scrollTop = 900 })
    expect(await panel.evaluate((el) => el.scrollHeight - el.scrollTop), 'the list is too short to stay put when the panel grows').toBeGreaterThan(1200)
    await expect.poll(async () => {
      const box = await notes.boundingBox()
      const top = (await panel.boundingBox()).y
      return box.y + box.height < top
    }, { message: 'the Notes box is still in view after scrolling down' }).toBe(true)
    await expect(notes).toBeFocused()
    const before = await panel.evaluate((el) => el.scrollTop)

    await closeKeyboard(page)
    // Give the close timer's scroll its chance to run (SHOW_DELAY_MS has passed; allow a frame).
    await page.waitForTimeout(300)
    const box = await notes.boundingBox()
    expect(box.y + box.height, 'the Notes box was brought back into view').toBeLessThan((await panel.boundingBox()).y)
    expect(Math.abs((await panel.evaluate((el) => el.scrollTop)) - before), 'the list moved when the keyboard went').toBeLessThanOrEqual(2)
  })
})
