# Changelog

Each release is a signed tag `vX.Y.Z` (docs/releases.md). An entry names any schema migration it
carries, because `cc update` snapshots the database before one and a rollback restores it.

## 3.4.0 (2026-12-30)

No migration.

Before updating a server: if `CC_API_TOKEN`, `CC_MCP_TOKEN` or `CC_MCP_READONLY_TOKEN` is set to
fewer than 32 characters, the daemon and `cc serve` now refuse to start, with one line that names
the variable. Through `cc update` that shows as an update that rolls back, because the new daemon
never answers its health check, and `cc update --auto` tries again on later runs with the same
result. The reason is in the daemon's own log, not in the update status. First unset the variable
to use the generated token, or set a longer random value.

The Android app now needs Android 8.0 or newer, where it was 7.0. A phone on Android 7 keeps the
app it has (3.3.0 or older) but cannot take this one, and its updater does not know that: it
downloads each new release, cannot read it as a package, discards it with a message about the
signature although the APK is signed correctly, and tries again at the next check. On such a
phone, turn off Settings, App update, Check for app updates automatically, and let any waiting
edits be sent before moving to another device.

- A new task from the phone's New task sheet (the floating New task button, the Android app, and
  a share) is due today by default, as Add task on a wide screen already was. Before, it landed
  in the collapsed No due date group. No date is one chip away, and a draft that was kept keeps
  the date it had.
- On a phone, the room above the open keyboard goes to what you are typing: the top bar scrolls
  away with the page, the task panel starts at the top of the screen, a sheet may use the full
  height, and toasts sit just above the keyboard. The New task sheet's Cancel and Create are now
  a footer that stays at the bottom of the sheet while the fields scroll.
- The Android app gets back to the server after the phone's network changes (Tailscale switched
  on, for one) without being closed and reopened. Every request now has a deadline, so one that
  hangs on a dead route no longer holds up everything behind it, and the dashboard asks the
  server again when the network comes back, when the page or the app comes to the front, and
  every 10 seconds while offline. The Offline strip has a Try again button, and in the app
  pulling down at the top of a page checks the server and reloads what is showing. The app now
  holds the network state permission, which Android grants without a prompt: it is what tells
  the app's WebView that the network changed, and no code of ours reads the network state.
- An edit whose save got no answer in time is kept and sent later, and the order of your edits to
  a task is kept when one of them arrives late: the page tells the server which edit came first,
  and clocks decide only between different tabs or devices. This needs the server on 3.4.0 too.
  Against an older server the app still sends the edits in order, with the limits listed in pull
  request #250.
- A task's section always belongs to its project. Two devices changing a task's project and
  section at once could leave it in one project with a section of another; the section now loses
  with its project, and an edit that names a section of a project the task is not in is refused.
- The due date calendar fills its last week with the first days of the next month. They are
  muted and can be picked.
- The check of a presented token takes the same time whatever the length of the guess.
- Security and dependency updates: Capacitor 9.2.1 in the Android app (its native bridge now
  takes calls only from the app's own page, GHSA-7h4g-wwcm-g79w), hono 4.13.28 in the server,
  and fixes for seven advisories in development-only tools (tar, minimatch, semver, glob), with
  newer versions of other tools and GitHub Actions.
- Documents: a sweep against the code after 3.3.0 corrected statements in seven documents.
- For contributors: a vulnerability scan in CI counts only if the pinned scanner release ran,
  read every lockfile, and finished its lookup, and the weekly scan now fails on a finding;
  property tests run on fast-check 5 with every run awaited; the top bar check is one test a
  view; and a completed task's late refresh no longer reaches a later dashboard test.

## 3.3.0 (2026-12-08)

No migration.

- Dragging a task in My tasks moves the way you would expect. The rows it passes slide out of its
  way, instead of a second gap opening in the list, and on release it glides into place (unless
  your system asks for reduced motion). Held near the top or bottom of the window, it keeps
  scrolling the page. Subtasks shown under a task move with it. The row's menu and the arrow keys
  work as before.
- The box for adding a subtask in My tasks no longer covers the first letter you type. On a
  computer it is as wide as the Name column instead of the whole list, and a press beside it
  leaves it open. If a subtask cannot be saved, Enter or Esc also works after you have selected
  the error to copy it.
- Under the manual sort, subtasks shown under a task are indented, so they no longer line up with
  the task itself.
- Clicking or tapping away from a new task while "When is it due?" is open adds the task with the
  day you picked. Before, it sat unsaved until you went back to it.
- For development: `npm run mockup` opens already connected again, at http://127.0.0.1:5183 with
  its server on port 8798. Its tasks and its browser storage are separate from the real
  dashboard's. On Windows it still shares the real server's GitHub sign-in and backup passphrase,
  so signing out, or turning backup encryption off, in the demo does it for real.

## 3.2.0 (2026-11-23)

No migration.

- On My tasks, rows can be reordered under every sort, not only Manual. Under Due date, Priority,
  or Project, the tasks the sort ranks the same (one due date, one priority, one project) keep
  your own order between them, and a row's handle moves it among those: drag it, use its menu, or
  the arrow keys. Grouped by due date, a row can still be dragged or moved to another day under
  any sort, which sets its date as before, and the sort puts it in its place there. Sorted by name
  with no grouping, rows have nothing to move past, so there are no handles.
- An edit made offline, or before the first connection, now counts in "changes waiting" only once
  the dashboard's stored copy shows it. Before, a reload in the moment between the two could show
  a task you had just completed as open again until the edit was sent. No edit was lost.

## 3.1.0 (2026-11-19)

No migration.

- On a phone, My tasks shows more tasks at once. The Filter, Sort and Group bar is one row with no
  band around it, the gap before a group is smaller, and the list and the bar reach a little
  further into the page's side margin, so a name wraps later. A task's date chip is as wide as its
  words instead of a fixed width, with every chip still one height and its right edge in line. A
  group's header is 32px tall, and its Add task is a + at the end of that header instead of a row
  of its own under the group. It opens the same inline row at the end of the group, on the
  group's date. Above 640px nothing changes size.
- Edits and comments made offline are sent in the order you made them, even if the device's clock
  was set back while it was offline. Before, an earlier edit could be sent last and win, with no
  conflict recorded. A dashboard tab opened before the update still runs the old version until it
  reloads (a hidden tab does so by itself): its edits keep their order with the new version's
  while the device's clock is unchanged, but not across a clock set back. A device's clock is now measured against the server's when the queue is
  sent, and each edit's time goes out in the server's time, so a conflict is decided by when you
  made the edit and not by how far the device's clock is off. If the server's clock cannot be
  read just then, the last reading is used if it is under an hour old, and otherwise sending
  carries on as before. An edit made before the device's clock was changed while offline still
  gets a time that is wrong by the size of the change.
- Settings, About, has a new Device clock row. It says "Matches the server's clock", or how far
  behind or ahead this device is, and "Not measured yet" before the first reading. From a
  difference of 30 seconds a notice says the clock is not in step and that offline edits are still
  sent in order with their times corrected.
- Undo on the completed toast for a repeating task now also drops the next copy that completing it
  made, so you no longer end up with two of the same task. The copy is dropped only while it is as
  it was made: a copy you have edited, moved or finished, or given a subtask or a comment, stays.
  With the server out of reach nothing is dropped.
- A repeat counted from the finish can no longer put its next copy on the day the completed one
  was due, or earlier. Before, "every 2 days from the finish" with Monday's copy completed on
  Saturday made another copy due Monday, so completing it looked like nothing happened. Now the
  span is counted from the due date in that case: Wednesday.
- If you turned on Tailscale sign-in (`CC_TAILSCALE_LOGIN`), a request now counts as you only when
  it is addressed to a tailnet (ts.net) name. Before, a request from the same machine carrying
  your login header was enough, whatever name it was addressed to. So with sign-in by identity, a
  request addressed by IP address, by a short name, or to localhost is no longer treated as you;
  the token still works for those. This takes away what the server contributed to a DNS rebinding
  attack. It was shown with a hand-written request to the server, not with a real attack through
  a browser, and someone who controls the DNS answers your browser gets is still outside what the
  server can check. Behind `tailscale serve` nothing changes, and the token path and MCP are as
  they were.
- On a phone, the box being typed in shows whole above the keyboard also when text arrives while
  the keyboard is still coming up, as it may from a hardware keyboard with the on-screen one
  showing as well. Before, the lower 13px of the box could stay under the keyboard.
- In the Android app on a WebView older than 140, the status bar's clock and icons can be read
  again when the dashboard's theme and the phone's light or dark setting differ. Before, the dark
  theme on a phone set to light drew white icons on a white strip. Now the app's window, which
  is what shows behind the status bar and the gesture bar there, takes the colour of the
  dashboard's own bars, so the bars look as they do on a current WebView, where nothing changes.
- Rules, the `matches` condition: after a class escape a dash is a plain dash, as in JavaScript's
  RegExp (`[^\s--z]` no longer reads `--z` as a range), and an octal escape such as `\00` is now
  refused when a rule is saved, as a backreference already was. `\0` alone, `\08` and `\09` are
  as before.
- Security and dependency updates: the hono and @hono/node-server fixes that cleared seven open
  security alerts, Capacitor 8.6.2 in the Android app (it carries fixes to how the keyboard and
  the system bars are allowed for on newer WebViews), and newer versions of Vite, Playwright,
  jsdom and other tools and GitHub Actions.
- Documents: a sweep against the code corrected SECURITY.md and the update proposal (a release
  tag may be signed with the EV certificate as well as an SSH key), the HTTP README (who may
  write over Tailscale identity, two more filters of `GET /api/tasks`, `archived` on a new
  project, the `limit` of `GET /api/events`), and smaller statements in four other documents.
  command-center/README.md and CONTRIBUTING.md now describe how a dashboard tab left open in the
  background updates itself, and how its reload waits for an unsaved edit.
- For contributors: a bounded sweep of the pattern engine against RegExp runs with the tests; the
  nightly fuzz run now reports a finding instead of passing in silence, and counts an abort while
  node exits as a pass only after the fuzzer finished cleanly; an Android test that failed on an
  emulator with animations on now waits for the scroll; `npm run test:android:offline` checks the
  offline queue inside the real app on an emulator; a reading list of related projects and a
  proposal for offline edits with a wrong clock are in docs/; and the written conventions now say
  the smallest click target is 32px, no longer 44px.

## 3.0.0 (2026-11-13)

No migration. The version moves to 3 with no breaking change: 2.11 would have followed 2.10.

- On a phone, a task's due date is back on the name's line: the name, then the date chip at its
  right, then the button that opens the panel, so a short task is one line tall again and a long
  name wraps beside its date. Every date chip is one size, with its words centred and a repeat
  glyph inside it, so the dates line up as a column, each at the middle of its row. A chip with a
  time is no taller than one without. Under 380px wide the date still goes under the name.
- The same rule now holds wherever something repeats down a list: it is one size, with its words
  centred, in one column.
  - Board cards show the due date as that chip, first in the foot, with the assignee at the foot's
    right end.
  - A search result's date is the chip at its right, in the words and colours of My tasks.
  - The priority pill is as wide as Urgent.
  - No project is an outlined pill rather than the bare word None.
  - The subtask count is one width and comes before Waiting, now a quiet pill.
  - A goal's status button is one width, and its progress bar takes the whole width with its words
    under it, so every bar starts and ends in the same place.
- The due date picker:
  - It marks today with a dot under its number, which stays when today is the day picked.
  - On a phone its quick dates are four equal pills, two to a line.
  - On a desktop the quick dates, Add time, and Repeat are buttons again, one size down the
    column, as they are in the new task's date step.
- On a desktop a task's name takes its whole cell in My tasks, so a click anywhere between the
  check and the panel button renames it, not only a click on its words. The subtask count and
  Waiting sit at the cell's right end.
- A click on empty space beside an open task panel closes it. That, Close, and Esc each save
  what was typed first, a comment or subtask name left by Tab included.
- Opening a task's panel no longer moves or narrows My tasks at any width: the panel covers the
  list's right side, as it does on Board, and no column is hidden while it is open.
- Under the manual sort the Add task row shows the grip the rows above it have, and a task just
  added to the ungrouped list has its reorder handle while the row is still open.
- In the Android app, a downloaded update now opens an "Update ready" dialog with Later and Install,
  so the owner no longer has to find the notification or the Settings card. If Android has to be
  allowed to install apps first, the install carries on by itself when the owner comes back from
  that page (from the dialog, the notification or the card), and the dialog returns with a line
  asking to allow it if it was still refused. Pressing Later asks for notification permission once
  and keeps the "ready" notification in the tray as the reminder. The notification is posted at
  once rather than through Android's inexact alarm, which held it back by half a minute. Android
  still asks to confirm the install, and nothing installs silently.
- On My tasks, the subtasks shown under a task now end with an Add subtask row. Type a name and
  press Enter to add it under that task, as many times as you like, and Esc closes the box. An
  inbox item still has no subtasks.
- Completing a repeating task on My tasks or Board now says when the next one is due in the
  "Completed" toast, and tints the new copy where it lands. A repeat counted from completion can
  come back on the same day the done one was due, which made the row look as if it was never
  completed.
- In the Android app the keyboard stays up after Enter in the Add task row, the Add subtask row, and a
  Board lane's add box, so the next name can be typed at once. Each box used to turn read-only
  while it saved, which made Android put the keyboard away. A name typed while one saves is kept.

## 2.10.0 (2026-11-12)

No migration.

- Nothing scrolls to a task you just moved, or to one added from the list's own Add task row. A
  task sent to another day, group, or Board lane is tinted where it lands, and the list stays
  where you were working. (The phone's New task sheet still scrolls to the task it made, so a task
  saved out of sight does not look lost.) The toast at the foot
  of the screen says where it went, "Moved <task> to Tomorrow", with View, which opens the group,
  scrolls to the task, and puts focus on it, and Undo, which puts it back. It is a polite status
  message and takes no focus. Drags and arrow-key moves show no toast, since you watch the row go.
- A task added from a group's Add task row, or from the phone's New task sheet, stays where it was
  typed, at the end of its group, instead of jumping to the top when the row closes or the list
  reloads. Tasks created by agents, imports, and the API still go first.
- Text stays in line when an edit opens: the new task row types its name where the names above it
  start and shows its date as a row's date cell does, renaming in place keeps the words where they
  were, and a new Board card is typed after an empty circle, in line with the card titles.
  e2e/alignment.spec.js measures each of these.
- The due date picker's Add time and Repeat are rows of the quick dates' list, and a picked or
  hovered row is a band inside its 44px target. "When is it due?" for a new task uses the same list,
  with each date's weekday or day beside it.
- Right-click the My tasks column header, or press Shift+F10 or the ContextMenu key from a control
  in it, to show or hide columns, the same list as the toolbar's Columns button.
- On a phone, a task's name has the whole width and wraps in full, and its due date sits on a line
  under it; a task with no date shows a quiet Add date there. The open date picker survives a turn
  across the 640px breakpoint without saving a half-typed time.
- The desktop table is quieter: Source starts hidden (where a task came from is in its panel; a
  device that saved its columns hides it once, and the Columns menu brings it back), the lines
  between columns are softer, and group header bands are lighter.

## 2.9.0 (2026-11-11)

No migration.

- Leaving an edit saves it, across the dashboard: a click outside, Done, closing the panel, or
  opening another item saves what was typed or picked, and only Esc in a picker drops it
  (CONTRIBUTING.md, "Leaving an edit"). A time typed in the due date picker used to be saved only
  by Enter. Esc that closes the task panel now saves the title, assignee, recurrence, comment, and
  subtask being typed, not only the notes, and a custom repeat finished in the builder is saved
  when the panel closes or another task opens. "When is it due?" keeps a day or repeat picked there
  when you click outside it. On Goals, a title, status note, or number saves when you leave the
  field, Esc puts the field back, and the refresh never overwrites one you are typing in.
- A thread post is still sent only by Post, but the post box keeps an unsent post per task on the
  device, and it never shows in another task's box. On a phone, closing the New task sheet with
  the backdrop, the X, or Esc keeps the draft for the next opening; Cancel throws it away.
- The due date picker has a Done button. On a desktop its quick dates are a list beside the month,
  each with its weekday or date, and Remove time is a cross beside the time box. On a phone it
  rises from the bottom edge as a sheet over a dimmed page instead of covering the field it came
  from.
- A tab left open in the background reloads itself onto a new build once the server serves one,
  so it is current when you come back. It waits while a dialog or panel is open, a field holds
  text, or a save is still on its way, and a visible tab is never reloaded under you. A New task
  draft kept on closing the sheet survives the reload.
- On My tasks, a row held by its handle under Sort: Manual lifts out: a raised copy follows the
  pointer, the row fades in place, and the rows part around a dashed gap where it will land. A
  hairline divides the columns after the name again, so the eye can run down a column. On a
  phone every due chip is one size, with the day over the time when it has one. The add-due
  popover goes side by side from 640px, so a scrollbar no longer drops it to the taller layout.
- A rule's `matches` pattern reads a repeat count of any length as JavaScript's RegExp does
  (`{0006}` is six), and a count above 100 written with more digits is refused like any other.
- In the Android app, the navigation drawer keeps its Settings row above the system's
  navigation bar instead of drawing it under the buttons or the gesture bar.
- On a phone, the tab bar and the New task button step aside while the on-screen keyboard is
  open, instead of riding on top of it, and come back when it closes
  (docs/phone-keyboard-and-system-bars.md).
- The Today group on My tasks shows the same plain count as every other group again: "n left",
  "m done", and "All clear" are gone, and an empty Today is hidden like any other empty group.
- In the task panel, the Add subtask box scrolls into view as each subtask is added, so a long
  list can be typed without it sliding out of sight.
- In the task panel, Save as checklist is a quiet text button, and a task with no comments shows
  one Add a comment row instead of an empty Comments section. The row opens the comment box, and
  leaving it empty closes it again.

## 2.8.0 (2026-11-08)

No migration.

- Search from the top bar. The Search button, or the `/` key, opens a dialog over whichever view
  is showing and lists the open, in progress, waiting, and done tasks whose title or notes match,
  the ones still to do first. Choosing a result opens that task's panel on My tasks. Inbox items
  are left out. With the server out of reach, the stored copy of My tasks is searched instead,
  and the dialog says that only open tasks were searched.
- Completing a task on My tasks or the Board shows a "Completed <task>" toast with an Undo button
  for about six seconds. Undo reopens the task, also while offline. If the reopen fails, the
  toast says so and offers Retry and Dismiss, and stays until one is chosen.
- My tasks and the Board briefly tint the task you just added, moved, or edited, where it now is,
  and scroll it into view if it left the screen. Changes from another device or an agent do not
  flash.
- The Today group on My tasks shows its progress: "n left", then "m done" once a task due today is
  finished, and "All clear" with a check when nothing is left. A Today left empty by finishing
  everything stays on the page for the day. `GET /api/tasks` gains the read-only
  `completedAfter` and `completedBefore` filters.
- The custom Repeats editor opens with the rule in words and its next dates, shows Every and the
  weekdays, and puts Counts from and Ends behind a More options button that names their values.
  Spacing across the dashboard now comes from shared tokens (`--space-*`, `--gap-*`), with rules
  for them and a UI review checklist in CONTRIBUTING.md.
- Comments save on click-away, as the Add task row does: a click elsewhere adds the comment, Enter
  adds it and keeps focus, Tab keeps the draft, Esc drops it. Notes typed in a panel closed with
  Esc are saved too. A task added from the Add task row stays just above the row, in typed order,
  until the row closes.
- More contrast, in both themes: disabled controls are drawn flat and outlined instead of faded,
  form fields are white in the light theme, unticked checkboxes and radios show against the dark
  theme, and chips, badges, secondary text, comment cards, and the empty progress track meet the
  contrast rules in CONTRIBUTING.md, which carry the new numbers.
- Menus show whole when they can: a popover too tall for the side it opens on slides along the
  window until all of it shows, over its trigger if it must, and on a phone it never covers the
  tab bar. Only content taller than the window scrolls.
- An HTTP error response never carries the text of a caught value that is not an `Error`: the
  GitHub status, the recurrence preview, and the backup check send a fixed string in its place.
  The regex engine's test oracle is left out of CodeQL analysis, whose deliberate patterns it
  flagged.

## 2.7.0 (2026-11-04)

No migration.

- The Android app updates itself, up to the one tap Android asks for: it checks the releases on
  its own, downloads a newer APK into its own storage, checks that it is Polaris signed with the
  same certificate, and offers Install from a notification and from the App update card. Check
  for app updates automatically is on by default and can be turned off in Settings.

## 2.6.0 (2026-11-03)

No migration.

- Phone rows keep their shape: a long task name wraps on its own lines and the panel button stays
  on the first one, instead of dropping under the name and leaving an empty band in the row. The
  column header is gone from the phone tier, where the two columns are fixed and Sort lives in the
  toolbar.
- In the Android app the top bar now sits below the status bar instead of under it, and the status
  bar's icons follow the dashboard's theme.
- `cc update` no longer rolls an update back because the machine was busy: the dashboard unit
  tests it runs give a slow test twenty seconds, and a slow element five, instead of five and one.
- My tasks hides the Today and Tomorrow groups while they are empty, as it already did for the
  other day groups. An empty group still shows while a row is held, as a drop target, and the
  toolbar's Add task still opens its row in Today, which comes back for as long as the row is open.

## 2.5.0 (2026-11-03)

No migration.

- The Android app signs in through Tailscale with no token on the phone. On a server with
  `CC_TAILSCALE_LOGIN` set and `https://localhost` in `CC_CORS_ORIGINS`, type the server URL in
  the app, leave the token empty, and connect: nothing is stored on the phone. The Access token
  field on the connect form is now optional everywhere, and says what to paste when a server
  still wants one. A write over the owner's Tailscale sign-in alone is accepted from the
  dashboard's own origin or from an origin listed in `CC_CORS_ORIGINS`, never from the built-in
  development default (docs/app-identity-proposal.md).

## 2.4.0 (2026-11-03)

No migration.

- The Android app has a signed release APK: `npm run release:apk` builds it and signs it with the
  EV code-signing certificate on the eToken, and a release can carry it. Settings in the app has
  an App update card that checks the public releases when you press it and offers the newer APK
  as a download; Android installs it only over an app signed with the same key.
- More contrast: the dark theme sits a step above near-black, the lines between rows and around
  the sidebar and panels are stronger in both themes, and each My tasks group header has a band
  and a clear rule under it, so the groups read as separate blocks.
- My tasks no longer lets a task be dragged or arrowed into Overdue, so a move never gives a
  task a date in the past by accident. A drag over Overdue lands at the top of Today; tasks
  already in Overdue can still be reordered there or moved out. The due date picker still takes
  a past date.
- Right-click a My tasks row or a Board card, or press Shift+F10 or the ContextMenu key on it, for a menu with Open task, Complete or Reopen, Due, Priority, and Move to project or section.
- A new task goes to the top of the list under Sort: Manual, wherever it is made, offline too.
  A subtask still goes to the bottom of its parent's list, and an import or a repo checklist
  puts its new tasks at the top in the file's order. Tasks you already have keep their order.

## 2.3.0 (2026-11-02)

Migration 14 renumbers every task's position into one order across all projects and sections,
keeping the order they had. `cc update` snapshots the database before it runs; a rollback restores
the old per-project numbers.

- My tasks keeps your own order: Manual is the default sort (a saved view keeps its sort), with
  a handle before each row. Drag a handle to move a row, or use its menu (Move up, Move down, Move
  to top, Move to bottom) or the arrow keys; a screen reader hears where the row landed. Offline
  reorders are queued and replayed.
- Drag a task to another day: dropping it in Today or Tomorrow sets that date (keeping any time),
  No due date clears it, and Overdue, Next 7 days, and Later open the date picker on the row;
  closing the picker without a date puts it back. Group headers, collapsed or empty, take a drop
  at the top, the arrow keys cross from one day to the next, and the handle menu has Move to
  Today, Move to Tomorrow, and Move to No due date.
- Click a task's title to rename it in place (Enter or a click away saves, Esc cancels). An
  always-visible button at the end of the name opens the task panel.
- Hide the sidebar from the top bar or with Ctrl+\ (Cmd+\ on a Mac); each device remembers it.
- Calmer colours: hover, pressed, and dividers each have their own strength in both themes, flat
  buttons, quieter column headers, tabular digits, and ten matched project colours. Compact row
  density, chosen per device in Settings, packs My tasks rows and board cards with 32px controls.
- The add row names the task in the Name column with its due date in the Due date column, and a
  click elsewhere with a title in it adds the task, as Enter does.
- The due date picker shows Repeats in place of the month, with a Back button, so it never needs
  scrolling; a repeating task's Repeat button names its rule.
- A release tag can be signed with the OK Studio EV certificate on the eToken (an X.509
  signature, `scripts/sign-release.ps1`) as well as with the SSH release key. An install verifies
  an X.509 signature itself, against the RSA keys in its pinned `release-signers`, with no
  certificate chain or expiry; the certificate's key is in the committed file. This release itself
  is SSH-signed, because installs on 2.2.0 verify SSH only; after it, either kind verifies.

## 2.2.0 (2026-10-31)

No schema migration.

- My tasks after Asana's list: Add task opens a row at the top of its group with an empty check
  circle, Enter saves on the group's date and opens the next row, and the due date button beside
  the name opens "When is it due?" for another date or a repeat. A row with open subtasks shows
  their count as a button that lists them indented under the parent. The toolbar's Filter, Sort,
  and Group are popovers that name what is applied in a chip with a clear button; saved views
  keep their format.
- The task panel after Asana's task pane: a header that sticks while the panel scrolls, with
  Mark complete, Assign and Hand off as toolbar buttons and Close pinned right; notes with no
  frame at rest; a subtask done count and a + button, so subtasks can be added from the panel
  (queued offline as an ordinary create).
- Board cards complete and reopen in place with the list's check circle, show the due date,
  repeat glyph, and assignee, and every lane has Add task, which opens a blank card and stays
  open for the next name.
- The due date picker opens straight onto the month calendar: quick chips Today, Tomorrow, Next
  Monday, and No date; one tap on a day saves; Add time reveals a time box. Repeats is in the
  picker, with the next dates tinted on the month; a plain repeat follows a newly picked day, and
  a rule the builder cannot show points to the task panel instead. A new task's date and repeat
  are picked the same way, and the repeat picker is laid out in Asana's rows: plain choices
  without a stepper, one strip of weekdays, and a repeat every two or more units reads as Custom.
- Completing a task celebrates a little: the check pops, the row flashes and fades, the panel's
  Mark complete and subtask checks do the same, all off under reduced motion. The check circle
  is empty at rest.
- Fixes: a subtask made offline gets its parent's project; a pending subtask create stays with
  the task it was typed under; the board refreshes for the selected project and keeps the add
  card until the click lands; Enter that confirms an IME composition no longer adds a task; the
  picker's next-dates line no longer moves it once placed.
- The desktop app is removed: the Tauri shell under desktop/, its build and release script, its
  Rust tests and UI tests, their CI workflow, and the cargo dependency updates. The dashboard is
  a web app that installs from the browser, and the daemon runs as a service or in a terminal;
  an installed copy of the old app keeps working against its own daemon but gets no update.
  `GET /api/identity` stays, for the updater's health check. The ignore rules for the old app's
  build output stay, so a checkout that built it is not blocked by untracked files when it
  updates.
- Docs: how to move tasks and their repeat schedules from Asana (docs/asana-import.md), and a
  sweep bringing the docs in line with the code after 2.1.0.
- Tests that read the real clock are pinned, so they no longer go stale as the calendar moves.
- Dependencies: npm audit fixes (body-parser, fast-uri, undici), the MCP SDK, zod, and the
  GitHub Actions used by CI.

## 2.1.0 (2026-10-18)

- Due times: a due date can carry an optional time of day, set and removed in the due date menu,
  the task panel's Due date field, and Add time in "When is it due?" for a new task, and shown
  after the day in rows, board cards, and the panel ("Today 9:00 AM"). It is stored as floating
  local time (`YYYY-MM-DDTHH:MM`, no zone); a value sent with a zone or an offset is stored as
  the local time of that moment in `CC_TZ`, and exactly midnight UTC (a plain date through
  `toISOString()`) as that date. A task due at a time counts as its day for Today,
  Overdue, the digest, rules, and the CLI, and sorts after that day's untimed tasks. `cc add
  --due "YYYY-MM-DD HH:MM"` takes one, and the digest, MCP text, and CLI write it as
  `2026-10-18 09:00`. Migration 13 converts a due written with a zone before this into floating local time in `CC_TZ`, so a rollback restores the snapshot.
- Richer repeating tasks. The Repeat menu and the add-task Repeat choice offer Google Calendar
  style quick picks worded from the due date (Weekly on Wednesday, Monthly on the second
  Wednesday, Annually on October 14, and so on). The custom builder adds Ends (never, on a date,
  or after a number of times), "Next one counts from" the due date or the day you finish it, and
  the last day or last weekday of the month.
- `COUNT` in a recurrence rule is now exact: it counts the occurrences left, the current task
  included. Completing a task gives the next one its rule with `COUNT` one lower, a skip lowers it
  on the task itself, and `COUNT=1` is the last one (it makes no next task and cannot be skipped).
  A late completion no longer uses up the dates it missed. Existing rules with `COUNT` keep their
  number and count down from it.
- New recurrence extension `X-FROM=COMPLETION`: the next due date counts from the day the task is
  finished rather than its due date, INTERVAL days, weeks, months, or years after it (a month held
  to the last day of a shorter one). It cannot be combined with BYDAY, BYMONTHDAY, or BYMONTH, and
  every other `X-` part is still refused. A rule that gives a part twice, or a COUNT or INTERVAL
  with a sign, is now refused. No schema migration.

- Settings has an About card: the dashboard's build (version, commit, and build time, recorded by
  `npm run build`) and the server's version, so a cached or bundled dashboard is easy to tell apart
  from the server it talks to.
- The Windows daemon task installer stops an active pre-rename task and waits for its listener
  to exit before replacing it with Polaris. A stop or wait failure keeps the old registration,
  preventing updates from targeting a new task while the old daemon still owns the port.
- `-Uninstall` on the daemon task installer stops a running daemon, Polaris or pre-rename, and
  waits for port 8788 to clear before it removes that task, so no daemon is left running with
  nothing to stop it. A stop that fails keeps the task registered.

## 2.0.0 (2026-10-15)

The first signed release. Everything on `main` to this point is in it; the entries below are what
an install needs to know before updating onto it.

- `cc update` (docs/update-proposal.md): the owner's command for moving an install forward with a
  checked database snapshot, `npm ci --ignore-scripts` from the lockfiles, the tests, a staged
  dashboard build, a restart of the daemon, a health check, and a rollback on any failure.
  Restarts the Windows logon task, a systemd system unit (one sudoers line), a systemd user unit,
  or waits for the owner.
- Signed releases: `cc update --release` installs the newest release tag that verifies against the
  pinned signers, `--to vX.Y.Z` a named one, and `--check` reports without installing and writes
  what it found to `data/update-status.json`. The committed `release-signers` file is pinned to
  `data/release-signers` on first use and changed only by `cc update --trust-signers`.
- `origin/main` as a target needs new commits and a version that is not older than the running
  one; a release must be strictly newer.
- Also in this release, built before the changelog was kept: agent threads on a task
  (docs/agent-threads-proposal.md), Tailscale identity for the dashboard (docs/tailscale-identity.md),
  the Assign to AI button (docs/assign-to-ai-options.md, stage 1), reusable checklists, the desktop
  shell and the Android app, and the lighter dashboard with one due date picker.
- Migrations: 1 through 12. An install that updates from an older `main` gets the ones it lacks after
  the snapshot. Added since the update work: 11 `update_requests` (the dashboard's update requests,
  for the update icon) and 12 `checklists`.
- The leftover Constellation names are now Polaris: the database `polaris.db`, the Windows folder
  `%APPDATA%\polaris`, backups and pre-update snapshots `polaris-*`, the scheduled tasks
  `Polaris Command Center` and `Polaris Updater`, and the desktop app `com.okstudio.polaris`. New
  installs only create the Polaris names.
- An install from before the rename keeps working. Its database, Windows secrets folder (the GitHub
  sign-in and the backup passphrase), backups and snapshots, and scheduled tasks are still read
  under the old names when the new ones are absent, and nothing is renamed or moved for you. The
  two task installers replace the old tasks when run with the default names, so two daemons or two
  updaters never run, and `-Uninstall` with the default name removes both. The identity check keeps
  its wire string `constellation-identity`, so an updater or desktop app from before the rename
  still verifies the daemon. The desktop app installs beside the old one (new identifier), so
  uninstall the old one.
- `release-signers` carries the first release key, `polaris-release`. Its fingerprint is under
  "Current keys" in docs/releases.md; check it when an install first pins the file.
