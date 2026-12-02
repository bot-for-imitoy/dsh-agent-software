/**
 * episode.test.mjs — the project boundary and the derived project day.
 *
 * R3-1: opening a new project inside the same company showed the previous
 * project's tasks on the board. R3-2/R2-6: `dayIndex` / "project day" / wall
 * clock kept getting mixed. Here the episode owns a start day, projectDay is
 * always derived, and starting a new episode *archives* tasks instead of
 * deleting them.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createStore } from '../../agent-software-core/lib/store.js'
import { readConfig } from '../lib/config.js'
import { createRolesService } from '../lib/roles.js'
import { createEpisode, dayLabel, projectDayOf, readEpisode } from '../lib/episode.js'
import { createHarness, fakeContext, TEMPLATES } from './helpers.mjs'

test('the episode is created on first use and stamped on every task', async () => {
  const h = createHarness()
  try {
    const role = await h.service.hire('architect', { name: 'Ada' })
    const task = await h.service.assign(role.id, { title: '写代码' })
    const episode = readEpisode(h.store)
    assert.ok(episode, 'episode.json must exist')
    assert.equal(typeof episode.id, 'string')
    const stored = h.store.readJson('roles/ada/tasks.json')
    assert.equal(stored[0].episode, episode.id)
    assert.equal(task.episode, episode.id, 'the returned record carries its episode')
    const view = h.service.episode()
    assert.equal(view.id, episode.id)
    assert.equal(view.dayIndex, 1, 'the fake clock reports dayIndex 1')
    assert.equal(view.projectDay, 1)
    assert.match(view.label, /项目第 1 天（dayIndex=1）/)
  } finally {
    h.cleanup()
  }
})

test('starting a new episode archives tasks (archive, never delete) and resets the board', async () => {
  const h = createHarness()
  try {
    const role = await h.service.hire('architect', { name: 'Ada' })
    const first = await h.service.assign('ada', { title: '第一单任务' })
    h.service.completeTask('ada', first.id, { result: '做完了' })
    const oldEpisode = readEpisode(h.store).id

    const outcome = h.service.startEpisode()
    assert.equal(outcome.tasks, 1)
    assert.match(outcome.archived, /^archive\/tasks-.*\.json$/)
    assert.notEqual(outcome.episode.id, oldEpisode)

    // The current board is empty…
    assert.equal(h.service.tasks().counts.total, 0)
    assert.deepEqual(h.store.readJson('roles/ada/tasks.json'), [])
    // …but the archive still has the task, under the old episode.
    const archive = h.store.readJson(outcome.archived)
    assert.equal(archive.episode.id, oldEpisode)
    assert.equal(archive.tasks.ada[0].title, '第一单任务')
    assert.equal(archive.tasks.ada[0].status, 'done')

    // New work lands in the new episode only.
    await h.service.assign('ada', { title: '第二单任务' })
    const board = h.service.tasks()
    assert.equal(board.counts.total, 1)
    assert.equal(board.rows[0].title, '第二单任务')
    assert.equal(h.store.readJson('roles/ada/tasks.json')[0].episode, outcome.episode.id)
    assert.equal(role.id, 'ada')
  } finally {
    h.cleanup()
  }
})

test('projectDay is derived from clock.dayIndex and never persisted', () => {
  assert.equal(projectDayOf({ startedDayIndex: 6 }, 6), 1)
  assert.equal(projectDayOf({ startedDayIndex: 6 }, 9), 4)
  assert.equal(projectDayOf({ startedDayIndex: 6 }, 2), 1, 'never below 1')
  assert.equal(projectDayOf({ startedDayIndex: 6 }, null), null)
  assert.equal(projectDayOf(null, 7), null)
  assert.equal(dayLabel(2, 7), '项目第 2 天（dayIndex=7）')
  assert.equal(dayLabel(null, 7), 'dayIndex=7')
  assert.equal(dayLabel(2, null), '项目第 2 天')
})

test('episode.json stores only the start day: no projectDay field to drift', () => {
  const { store, cleanup } = (() => {
    // Reuse the harness store shape through a throwaway harness.
    const h = createHarness({ withRoleTools: false })
    return { store: h.store, cleanup: h.cleanup }
  })()
  try {
    const record = createEpisode(store, { nowIso: '2026-12-06T00:00:00.000Z', clock: { dayIndex: 6, date: '2026-12-06', time: '08:00' } })
    assert.equal(record.startedDayIndex, 6)
    assert.equal(record.id.startsWith('ep-'), true)
    const saved = store.readJson('episode.json')
    assert.deepEqual(Object.keys(saved).sort(), ['id', 'startedAt', 'startedDayIndex', 'startedVirtual'])
    assert.equal('projectDay' in saved, false, 'projectDay must stay derived')
  } finally {
    cleanup()
  }
})

test('historical talk duplicates are deduped by (title, body prefix, 2s)', async () => {
  const { dedupeInbox } = await import('../lib/inbox.js')
  const base = { title: '来自 测试 的消息', body: '门禁确认：已按约定只做测试准备' }
  const records = [
    { ...base, kind: 'talk', at: '2026-12-01T00:06:21.000Z' },
    { ...base, kind: 'task', at: '2026-12-01T00:06:21.500Z' },
    { ...base, kind: 'talk', at: '2026-12-01T00:10:00.000Z' },
    { ...base, title: '另一件事', body: '门禁确认：已按约定只做测试准备', kind: 'talk', at: '2026-12-01T00:06:21.600Z' },
  ]
  const { kept, dropped } = dedupeInbox(records)
  assert.equal(kept.length, 3, 'the 0.5s copy collapses; the later message and the other title stay')
  assert.equal(dropped.length, 1)
  assert.equal(kept[0].kind, 'talk')
})
