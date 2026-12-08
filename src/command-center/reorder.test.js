import { describe, test, expect } from 'vitest'
import { dropTargetAt, planInsert, planReorder, positionAfter, positionBetween, stepSlot, tieRun } from './reorder'
import { heldClass } from './useReorderDrag'

const task = (id, position) => ({ id, position, title: id })
const TASKS = [task('a', 1), task('b', 2), task('c', 3), task('d', 4)]

describe('positionBetween', () => {
  test('the midpoint between two neighbours, or one past the only neighbour', () => {
    expect(positionBetween(1, 2)).toBe(1.5)
    expect(positionBetween(undefined, 2)).toBe(1)
    expect(positionBetween(3, undefined)).toBe(4)
    expect(positionBetween(undefined, undefined)).toBe(0)
  })
})

describe('stepSlot', () => {
  test('one step up or down, or to either end', () => {
    expect(stepSlot(2, 4, 'up')).toBe(1)
    expect(stepSlot(2, 4, 'down')).toBe(4)
    expect(stepSlot(0, 4, 'up')).toBe(0)
    expect(stepSlot(3, 4, 'down')).toBe(4)
    expect(stepSlot(2, 4, 'top')).toBe(0)
    expect(stepSlot(2, 4, 'bottom')).toBe(4)
  })
})

describe('planReorder', () => {
  test('moves one task to the midpoint of its new neighbours', () => {
    const plan = planReorder(TASKS, 'd', 1)
    expect(plan.updates).toEqual([{ id: 'd', position: 1.5 }])
    expect(plan.order).toEqual(['a', 'd', 'b', 'c'])
    expect(plan.index).toBe(1)
  })

  test('moving down counts the slot after the row it passes', () => {
    const plan = planReorder(TASKS, 'a', 3)
    expect(plan.updates).toEqual([{ id: 'a', position: 3.5 }])
    expect(plan.order).toEqual(['b', 'c', 'a', 'd'])
  })

  test('the ends go one past the first or last row', () => {
    expect(planReorder(TASKS, 'c', 0).updates).toEqual([{ id: 'c', position: 0 }])
    expect(planReorder(TASKS, 'b', 4).updates).toEqual([{ id: 'b', position: 5 }])
  })

  test('the slots either side of the row, or an unknown task, are no move', () => {
    expect(planReorder(TASKS, 'b', 1)).toBeNull()
    expect(planReorder(TASKS, 'b', 2)).toBeNull()
    expect(planReorder(TASKS, 'zz', 0)).toBeNull()
  })

  test('a slot past the ends is held to them', () => {
    expect(planReorder(TASKS, 'c', 99).order).toEqual(['a', 'b', 'd', 'c'])
    expect(planReorder(TASKS, 'c', -5).order).toEqual(['c', 'a', 'b', 'd'])
  })

  test('when the neighbours leave no room between them, the whole group is numbered again in its new order', () => {
    const tight = [task('a', 1), task('b', 1), task('c', 1), task('d', 7)]
    const plan = planReorder(tight, 'd', 1)
    expect(plan.order).toEqual(['a', 'd', 'b', 'c'])
    expect(plan.updates).toEqual([
      { id: 'a', position: 1 }, { id: 'd', position: 2 }, { id: 'b', position: 3 }, { id: 'c', position: 4 },
    ])
  })

  test('a task with no position yet counts as 0', () => {
    const plan = planReorder([{ id: 'a' }, task('b', 1)], 'b', 0)
    expect(plan.updates).toEqual([{ id: 'b', position: -1 }])
  })

  // A task just added under a sort is shown at the end with the first position (review on #209).
  test('rows shown out of position order are numbered again in their new order', () => {
    const plan = planReorder([task('a', -2), task('b', -1), task('g', -3)], 'a', 3)
    expect(plan.order).toEqual(['b', 'g', 'a'])
    expect(plan.updates).toEqual([{ id: 'b', position: -3 }, { id: 'g', position: -2 }, { id: 'a', position: -1 }])
  })
})

describe('heldClass', () => {
  test('marks the held row in the group it came from, and nothing else', () => {
    expect(heldClass(null, 'g', 'b')).toBe('')
    const drag = { id: 'b', group: 'g', target: 'h', whole: false }
    expect(heldClass(drag, 'g', 'b')).toBe(' is-dragging')
    expect(heldClass(drag, 'g', 'a')).toBe('')
    expect(heldClass(drag, 'h', 'b')).toBe('')
  })
})

describe('dropTargetAt', () => {
  const box = (top, id) => ({ id, top, height: 40 })
  // Today: header at 0, rows at 40, 80, 120. Tomorrow: header at 200, a row at 240. Later: a header
  // at 320 and nothing in it.
  const groups = [
    { id: 'today', header: box(0), rows: [box(40, 'a'), box(80, 'b'), box(120, 'c')] },
    { id: 'tomorrow', header: box(200), rows: [box(240, 'd')] },
    { id: 'later', header: box(320), rows: [] },
  ]
  const b = { groupId: 'today', id: 'b' }
  const at = (top, held = b, list = groups) => dropTargetAt(list, held, top, 40)

  test('a row at home stays there until its leading edge crosses the middle of the next', () => {
    expect(at(80)).toEqual({ groupId: 'today', slot: 1 })
    expect(at(100)).toEqual({ groupId: 'today', slot: 1 })
    expect(at(101)).toEqual({ groupId: 'today', slot: 3 })
    expect(at(60)).toEqual({ groupId: 'today', slot: 1 })
    expect(at(59)).toEqual({ groupId: 'today', slot: 0 })
  })

  test('past a header it joins that group at the top going down, and the one before at the end going up', () => {
    expect(at(181)).toEqual({ groupId: 'tomorrow', slot: 0 })
    expect(at(221)).toEqual({ groupId: 'tomorrow', slot: 1 })
    const d = { groupId: 'tomorrow', id: 'd' }
    expect(at(221, d)).toEqual({ groupId: 'tomorrow', slot: 0 })
    expect(at(219, d)).toEqual({ groupId: 'today', slot: 3 })
    expect(at(139, d)).toEqual({ groupId: 'today', slot: 2 })
  })

  test('an empty group takes it, and past either end it stays in the last group that way', () => {
    expect(at(301)).toEqual({ groupId: 'later', slot: 0 })
    expect(at(9000)).toEqual({ groupId: 'later', slot: 0 })
    expect(at(-9000)).toEqual({ groupId: 'today', slot: 0 })
  })

  test('groups left out are passed over, and one group alone confines it', () => {
    expect(at(9000, b, groups.slice(0, 1))).toEqual({ groupId: 'today', slot: 3 })
    expect(at(-9000, { groupId: 'later', id: 'z' }, [groups[0], { id: 'later', header: box(320), rows: [box(360, 'z')] }])).toEqual({ groupId: 'today', slot: 0 })
    expect(at(230, { groupId: 'later', id: 'z' }, [groups[0], { id: 'later', header: box(320), rows: [box(360, 'z')] }])).toEqual({ groupId: 'today', slot: 3 })
  })

  test('a list with no headers works by its rows', () => {
    const flat = [{ id: '_all', header: null, rows: groups[0].rows }]
    expect(at(-50, { groupId: '_all', id: 'b' }, flat)).toEqual({ groupId: '_all', slot: 0 })
    expect(at(500, { groupId: '_all', id: 'b' }, flat)).toEqual({ groupId: '_all', slot: 3 })
  })
})

describe('planInsert', () => {
  test('a task dropped between two rows of another group takes the midpoint', () => {
    expect(planInsert([task('x', 10), task('y', 20)], 'a', 1)).toEqual({ updates: [{ id: 'a', position: 15 }], order: ['x', 'a', 'y'], index: 1 })
  })
  test('the top, the bottom, and an empty group', () => {
    expect(planInsert([task('x', 10)], 'a', 0).updates).toEqual([{ id: 'a', position: 9 }])
    expect(planInsert([task('x', 10)], 'a', 5).updates).toEqual([{ id: 'a', position: 11 }])
    expect(planInsert([], 'a', 0).updates).toEqual([{ id: 'a', position: 0 }])
  })
  test('numbers the group again when the gap is used up', () => {
    const plan = planInsert([task('x', 1), task('y', 1)], 'a', 1)
    expect(plan.order).toEqual(['x', 'a', 'y'])
    expect(plan.updates).toEqual([{ id: 'x', position: 1 }, { id: 'a', position: 2 }, { id: 'y', position: 3 }])
  })
  test('numbers the group again when its rows are shown out of position order', () => {
    const plan = planInsert([task('x', 5), task('y', 2)], 'a', 2)
    expect(plan.updates).toEqual([{ id: 'x', position: 2 }, { id: 'y', position: 3 }, { id: 'a', position: 4 }])
  })
})

describe('positionAfter', () => {
  const t = (id, position) => ({ id, position })

  test('goes after the last of the group and before the next task in the shared order', () => {
    const peers = [t('a', 1), t('b', 3)]
    const all = [...peers, t('x', 2), t('y', 7), t('z', 9)]
    expect(positionAfter(peers, all)).toBe(5)
  })

  test('goes one past the last when nothing comes after it', () => {
    expect(positionAfter([t('a', -4), t('b', -2)], [t('a', -4), t('b', -2), t('x', -9)])).toBe(-1)
  })

  test('leaves an empty group to the store', () => {
    expect(positionAfter([], [t('x', 1)])).toBeUndefined()
  })
})

describe('tieRun', () => {
  const rows = [{ k: 1 }, { k: 2 }, { k: 2 }, { k: 2 }, { k: 3 }]
  const tie = (a, b) => a.k === b.k

  test('the rows either side that tie with the row', () => {
    expect(tieRun(rows, 2, tie)).toEqual({ start: 1, end: 4 })
    expect(tieRun(rows, 0, tie)).toEqual({ start: 0, end: 1 })
    expect(tieRun(rows, 4, tie)).toEqual({ start: 4, end: 5 })
  })

  test('with no tie the whole list is one run, and an index out of range has none', () => {
    expect(tieRun(rows, 4, null)).toEqual({ start: 0, end: 5 })
    expect(tieRun(rows, 5, tie)).toBeNull()
    expect(tieRun(rows, -1, null)).toBeNull()
  })
})
