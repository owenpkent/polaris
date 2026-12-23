import { useEffect, useRef, useState } from 'react'
import { X, Calendar } from 'lucide-react'
import { dueDateOnly, dueTimeOnly, formatTime, getDueBounds, withDueDate } from './dueDates'
import { oneLine, useFitToText } from './useFitToText'
import AddDuePanel, { nextMondayIso } from './AddDuePanel'
import { clearNewTaskDraft, readNewTaskDraft, writeNewTaskDraft } from './newTaskDraft'
import { RepeatPicker } from './RepeatBuilder'
import { followDate } from './recurrenceRules'
import { isTextEntry } from '../keyboard'

const FOCUSABLE = 'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled)'

// The picked date in full, with its time when it has one: "Mon, Oct 19, 2026, 9:00 AM".
function dateLabel(iso) {
  const d = new Date(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)) - 1, Number(iso.slice(8, 10)))
  const day = d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })
  const time = dueTimeOnly(iso)
  return time ? `${day}, ${formatTime(time)}` : day
}

// The browser counts a field behind the stuck foot as visible, so focusing one does not scroll it
// out. This does, clear of the foot by its scroll margin (--sheet-foot). Only a field that is typed
// in: a button or a picker that moved under a finger would lose the press. jsdom has no scrollIntoView.
function showClearOfFoot(e) {
  const foot = e.currentTarget.querySelector('.sheet-foot')
  if (!foot || !isTextEntry(e.target) || typeof e.target.scrollIntoView !== 'function') return
  if (e.target.getBoundingClientRect().bottom > foot.getBoundingClientRect().top) e.target.scrollIntoView({ block: 'nearest' })
}

// A link shown as host and path; the full address is in the line's title.
function linkLabel(url) {
  try {
    const u = new URL(url)
    const path = u.pathname === '/' ? '' : u.pathname
    return u.hostname + path
  } catch {
    return url
  }
}

// The phone's "new task" dialog, opened by the floating Add task button on My tasks. Title, a due
// date picked from chips or the calendar, a repeat rule, project, and notes. A new draft is due
// today, the same as the toolbar's Add task on a wide screen; No date is one chip away. Enter in the title
// opens "When is it due?" (AddDuePanel.jsx) in place of the form, as the desktop's inline row does;
// Done there sets the date, and the repeat made with it, and comes back to the form with Create
// focused. Back keeps what was picked, as leaving a picker does (CONTRIBUTING.md, "Leaving an
// edit"); Esc there comes back without changing either. Esc on the form closes it, Tab
// stays inside, and focus goes back to the button that opened it.
//
// A task is created only by Create, never by closing the sheet. The backdrop, the X, and Esc keep the draft (title, notes, date, repeat, project): the
// sheet stays mounted while closed, and the next opening shows it again. Cancel throws the draft
// away, a Create that goes through clears it, and a new share (`seed`) replaces it. The draft is kept in
// sessionStorage too (newTaskDraft.js), so a reload of the tab, such as the background update
// onto a new build (newBuild.js), keeps it as well. `onCreate` receives the create
// payload and may throw. When it resolves the sheet closes itself through `onClose`. Each opening
// is numbered, and a create that finishes after the sheet was closed and opened again leaves the
// new draft alone: it neither closes it nor puts the old request's error or busy state on it.
//
// `initial` ({ title, notes, sourceUrl } or null) starts the draft from a share (shareIntake.js).
// Its link is kept with the draft, shown as one read-only line, and sent as `sourceUrl`. A new
// `seed` while the sheet is open starts the draft again from the current `initial`, as a new
// opening: a create still in flight for the old draft then leaves the new one alone.
export default function NewTaskSheet({ open, onClose, onCreate, projects = [], openButtonRef, initial = null, seed = 0, api }) {
  const [title, setTitle] = useState('')
  const [dueAt, setDueAt] = useState(null)
  const [recurrence, setRecurrence] = useState('')
  const [customRepeat, setCustomRepeat] = useState(false)
  const [step, setStep] = useState('form')
  const createRef = useRef(null)
  const pickRef = useRef(null)
  // Where focus goes when the date step closes: Create after a pick, the button that opened it otherwise.
  const returnFocusRef = useRef(null)
  const [projectId, setProjectId] = useState('')
  const [notes, setNotes] = useState('')
  const [sourceUrl, setSourceUrl] = useState(null)
  const initialRef = useRef(initial)
  initialRef.current = initial
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const containerRef = useRef(null)
  const titleRef = useRef(null)
  const wasOpenRef = useRef(open)
  const openingRef = useRef(0)
  // Measured when the box mounts (the sheet opening) and as the title changes; titleRef is for
  // focusing it.
  const attachTitle = useFitToText(title, titleRef)

  // Set when the sheet was dismissed (backdrop, X, Esc) rather than finished or cancelled, so the
  // next opening keeps the draft. The sheet stays mounted while closed, so the draft is simply the
  // state below. `seededRef` is the share the form was last started from.
  // A draft stored before a reload counts as kept, so the first opening after it restores it.
  const keptRef = useRef(null)
  if (keptRef.current === null) keptRef.current = Boolean(readNewTaskDraft())
  const seededRef = useRef(seed)
  // Set by a dismissal that keeps the draft, while the state below is that draft: only then is it
  // written to storage. A draft restored after a reload is in storage only until the sheet opens.
  const keepingRef = useRef(false)
  // Numbers each fresh draft. The date step's picks go back only to the draft they were made for:
  // a share that arrives while the step is open starts a new draft, and the step closing as it
  // does must not put the old draft's date and repeat on the share (review on #166).
  const draftRef = useRef(0)

  // Each time it opens the form is the draft that was kept, else a fresh one; a new share replaces
  // a kept draft, since it is input the owner just sent. The title is focused either way.
  useEffect(() => {
    if (!open) return
    openingRef.current += 1
    const fresh = !keptRef.current || seed !== seededRef.current
    seededRef.current = seed
    keptRef.current = false
    keepingRef.current = false
    // After a reload the state is empty and the stored copy is the draft.
    const stored = fresh ? null : readNewTaskDraft()
    if (stored) {
      setTitle(stored.title)
      setDueAt(stored.dueAt)
      setRecurrence(stored.recurrence)
      setCustomRepeat(stored.customRepeat)
      setProjectId(stored.projectId)
      setNotes(stored.notes)
      setSourceUrl(stored.sourceUrl)
    }
    if (fresh) {
      clearNewTaskDraft()
      draftRef.current += 1
      setTitle(initialRef.current?.title || '')
      // A new task is for today unless the owner says otherwise (No date is one tap away); the
      // toolbar's Add task on a wide screen starts on today as well. A kept draft keeps its own.
      setDueAt(getDueBounds().today)
      setRecurrence('')
      setCustomRepeat(false)
      setProjectId('')
      setNotes(initialRef.current?.notes || '')
      setSourceUrl(initialRef.current?.sourceUrl || null)
    }
    setStep('form')
    setBusy(false)
    setError(null)
    titleRef.current?.focus()
  }, [open, seed])

  // While the sheet is closed with a kept draft, the stored copy follows it: the date step's picks
  // land just after the close, as its panel unmounts.
  useEffect(() => {
    if (open || !keepingRef.current) return
    writeNewTaskDraft({ title, notes, dueAt, recurrence, customRepeat, projectId, sourceUrl })
  }, [open, title, notes, dueAt, recurrence, customRepeat, projectId, sourceUrl])

  useEffect(() => {
    if (wasOpenRef.current && !open) openButtonRef?.current?.focus()
    wasOpenRef.current = open
  }, [open, openButtonRef])

  useEffect(() => {
    if (!open) return undefined
    function handleKeyDown(e) {
      if (e.key === 'Escape') {
        e.preventDefault()
        if (step === 'date') closeDateStep()
        else dismiss()
        return
      }
      if (e.key !== 'Tab' || !containerRef.current) return
      const focusables = Array.from(containerRef.current.querySelectorAll(FOCUSABLE))
      if (focusables.length === 0) return
      const first = focusables[0]
      const last = focusables[focusables.length - 1]
      const active = document.activeElement
      const inside = containerRef.current.contains(active)
      if (e.shiftKey) {
        if (active === first || !inside) {
          e.preventDefault()
          last.focus()
        }
      } else if (active === last || !inside) {
        e.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [open, onClose, step, busy])

  // The foot grows with an error in it, so its height is measured into --sheet-foot (plus 4px for
  // an outward focus ring) and a field scrolled into view by focus stops clear of it
  // (scroll-margin-bottom in index.css; 80px is the fallback). jsdom has no ResizeObserver.
  const footRef = useRef(null)
  const [errorScrolls, setErrorScrolls] = useState(false)
  useEffect(() => {
    const form = containerRef.current
    const foot = footRef.current
    if (!open || step !== 'form' || !form || !foot || typeof ResizeObserver === 'undefined') return undefined
    const fit = () => {
      form.style.setProperty('--sheet-foot', `${foot.offsetHeight + 4}px`)
      // A refusal taller than its box scrolls on its own; it is reachable by Tab only then.
      const note = foot.querySelector('[role="alert"]')
      setErrorScrolls(!!note && note.scrollHeight > note.clientHeight)
    }
    fit()
    // The border box, so the foot's padding changing (the keyboard going away) is seen too.
    const observer = new ResizeObserver(fit)
    observer.observe(foot, { box: 'border-box' })
    return () => observer.disconnect()
  }, [open, step, error])

  // The date step opens on the day already picked (or today), focused, so Enter keeps it.
  useEffect(() => {
    if (step === 'date') containerRef.current?.querySelector('[data-cal-focus]')?.focus()
  }, [step])

  // Back on the form, focus goes where the date step said: Create after a pick, else its opener.
  useEffect(() => {
    if (step !== 'form' || !returnFocusRef.current) return
    returnFocusRef.current.current?.focus()
    returnFocusRef.current = null
  }, [step])

  function openDateStep(fromRef) {
    returnFocusRef.current = fromRef
    setStep('date')
  }

  // Done in the date step (a date, or null for No date) brings the choice back to the form, with
  // the repeat set beside it, where Create is next once there is a title to create with.
  function pickDate(value, draft) {
    setDueAt(value)
    setRecurrence(draft.recurrence)
    setCustomRepeat(draft.customRepeat)
    returnFocusRef.current = title.trim() ? createRef : pickRef
    setStep('form')
  }

  // A quick date on the form; a plain repeat moves with it, as it does in the date step, and one
  // made in Custom stays.
  function chooseChip(value) {
    if (recurrence && !customRepeat && value) setRecurrence(followDate(recurrence, dueDateOnly(dueAt) || getDueBounds().today, value))
    setDueAt(withDueDate(dueAt, value))
  }

  // Back, or Esc, leaves the date step. The panel calls keepPicks as it unmounts for any way out
  // but Esc, so Back keeps what was picked and Esc leaves the date and the repeat as they were.
  function closeDateStep() {
    setStep('form')
  }

  function keepPicksFor(forDraft) {
    return (value, draft) => {
      if (draftRef.current !== forDraft) return
      keepPicks(value, draft)
    }
  }

  function keepPicks(value, draft) {
    setDueAt(value)
    setRecurrence(draft.recurrence)
    setCustomRepeat(draft.customRepeat)
  }

  // The backdrop, the X, and Esc close the sheet without creating anything and keep the draft for
  // the next opening; only Cancel, and a Create that went through, let it go. A create in flight has
  // the draft, so nothing is kept then.
  function dismiss() {
    keptRef.current = !busy
    keepingRef.current = !busy
    onClose()
  }

  // Cancel throws the draft away, the stored copy with it.
  function cancel() {
    clearNewTaskDraft()
    onClose()
  }

  if (!open) return null

  const bounds = getDueBounds()
  const chips = [
    { key: 'none', label: 'No date', value: null },
    { key: 'today', label: 'Today', value: bounds.today },
    { key: 'tomorrow', label: 'Tomorrow', value: bounds.tomorrow },
    { key: 'monday', label: 'Next Monday', value: nextMondayIso() },
  ]

  async function submit(e) {
    e?.preventDefault()
    const trimmed = title.trim()
    if (!trimmed || busy) return
    setBusy(true)
    setError(null)
    const payload = { title: trimmed, dueAt }
    if (recurrence) payload.recurrence = recurrence
    if (projectId) payload.projectId = projectId
    if (notes.trim()) payload.notes = notes.trim()
    if (sourceUrl) payload.sourceUrl = sourceUrl
    const opening = openingRef.current
    try {
      await onCreate(payload)
      if (opening === openingRef.current) {
        clearNewTaskDraft()
        onClose()
      }
    } catch (err) {
      if (opening !== openingRef.current) return
      setError(err.message || 'Could not add task.')
      setBusy(false)
    }
  }

  return (
    <>
      <div className="sheet-backdrop" onClick={dismiss} />
      <form
        ref={containerRef}
        role="dialog"
        aria-modal="true"
        aria-label="New task"
        className={step === 'date' ? 'sheet sheet-cal' : 'sheet sheet-has-foot'}
        onSubmit={submit}
        onFocus={showClearOfFoot}
      >
        {step === 'date' ? (
          <>
            <div className="sheet-header">
              <h2 className="sheet-title">New task</h2>
              <button type="button" className="icon-btn" aria-label="Close new task" onClick={dismiss} style={{ color: 'var(--t1)' }}>
                <X size={20} aria-hidden="true" />
              </button>
            </div>
            <p className="sheet-draft-title">{title.trim()}</p>
            <AddDuePanel dueAt={dueAt} onPick={pickDate} onLeave={keepPicksFor(draftRef.current)} recurrence={recurrence} customRepeat={customRepeat} api={api} submitLabel="Done" />
            <div className="sheet-actions">
              <button type="button" className="btn" onClick={closeDateStep}>Back</button>
            </div>
          </>
        ) : (
        <>
        <div className="sheet-header">
          <h2 className="sheet-title">New task</h2>
          <button type="button" className="icon-btn" aria-label="Close new task" onClick={dismiss} style={{ color: 'var(--t1)' }}>
            <X size={20} aria-hidden="true" />
          </button>
        </div>

        <div className="field">
          <label htmlFor="new-task-title">Title</label>
          {/* Grows with its text, so a long title is seen whole while it is typed; Enter goes on to
              the due date, as it does in the desktop's add row. */}
          <textarea
            id="new-task-title"
            ref={attachTitle}
            rows={1}
            value={title}
            onChange={(e) => setTitle(oneLine(e.target.value))}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' || e.nativeEvent.isComposing) return
              e.preventDefault()
              if (title.trim() && !busy) openDateStep(titleRef)
            }}
            disabled={busy}
            placeholder="Task name"
            aria-label="New task name"
            autoComplete="off"
            // minHeight: the sheet gives its text boxes room for notes; a title starts one 44px line.
            style={{ resize: 'none', overflow: 'hidden', overflowWrap: 'anywhere', flexShrink: 0, minHeight: 'var(--target)' }}
          />
        </div>

        <div className="field">
          <span id="new-task-due-label" className="field-label">Due date</span>
          <div className="sheet-chips" role="group" aria-labelledby="new-task-due-label">
            {chips.map((chip) => (
              <button
                key={chip.key}
                type="button"
                className="sheet-chip"
                aria-pressed={dueDateOnly(dueAt) === chip.value}
                disabled={busy}
                // A quick date keeps a time already picked; No date drops both.
                onClick={() => chooseChip(chip.value)}
              >
                {chip.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            ref={pickRef}
            className="btn sheet-pick-date"
            disabled={busy}
            onClick={() => openDateStep(pickRef)}
          >
            <Calendar size={16} aria-hidden="true" />
            <span>{dueAt && (dueTimeOnly(dueAt) || !chips.some((chip) => chip.value === dueAt)) ? dateLabel(dueAt) : 'Pick a date'}</span>
          </button>
        </div>

        <div className="field">
          <RepeatPicker id="new-task-repeat" value={recurrence} onChange={setRecurrence} dueIso={dueDateOnly(dueAt) || undefined} api={api} disabled={busy} initialCustom={customRepeat} onCustomChange={setCustomRepeat} />
        </div>

        <div className="field">
          <label htmlFor="new-task-project">Project</label>
          <select id="new-task-project" value={projectId} disabled={busy} onChange={(e) => setProjectId(e.target.value)}>
            <option value="">None</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>{p.name}</option>
            ))}
          </select>
        </div>

        <div className="field">
          <label htmlFor="new-task-notes">Notes</label>
          <textarea id="new-task-notes" value={notes} disabled={busy} rows={3} onChange={(e) => setNotes(e.target.value)} />
        </div>

        {sourceUrl && (
          <p className="field-label sheet-link" title={sourceUrl}>Link: {linkLabel(sourceUrl)}</p>
        )}

        {/* Stuck to the bottom of the sheet (.sheet-foot), so Create stays in reach while the
            fields scroll, and above the on-screen keyboard. The error is in it too, over the
            buttons, so a refusal is never out of sight below the fold. */}
        <div className="sheet-foot" ref={footRef}>
          {error && <p className="sheet-error" role="alert" tabIndex={errorScrolls ? 0 : undefined}>{error}</p>}
          <div className="sheet-actions">
            <button type="button" className="btn" onClick={cancel} disabled={busy}>Cancel</button>
            <button type="submit" ref={createRef} className="btn btn-primary" disabled={busy || !title.trim()}>Create</button>
          </div>
        </div>
        </>
        )}
      </form>
    </>
  )
}
