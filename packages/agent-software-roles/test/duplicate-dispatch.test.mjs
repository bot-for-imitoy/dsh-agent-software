/**
 * duplicate-dispatch.test.mjs — round-1 rerun regressions (board card 86):
 *
 * 1) Duplicate dispatch: the round-1 dev received "two identical tasks"
 *    (08:17/08:19). Root cause found in the r1 trajectories: the CEO and the
 *    COO each dispatched the same deliverable (`client/snake/index.html`) two
 *    minutes apart with different wording, and `assign()` had no idempotency at
 *    all. Contract now: **the same task is never assigned twice to the same
 *    role** — same normalized title, or the same named deliverable path, while
 *    the first is still open.
 *
 * 2) Opening-task timestamp: the r1 CEO「客户沟通」task recorded
 *    `startedVirtual = 19:15` (wall clock) instead of virtual 08:00, because
 *    the clock plugin is not registered yet when the roles plugin seeds the
 *    opening records. Contract now: **opening tasks stamp virtual time at
 *    creation**, and when the clock binds later the stamp is filled in then —
 *    wall-clock time never leaks into a `*Virtual` field.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { assignTask } from '../lib/tools.js'
import { findDuplicateOpenTask, normalizeTaskTitle, titleDeliverables } from '../lib/tasks.js'
import { createHarness } from './helpers.mjs'

/** The four upstream default roles for company-creation tests. */
const DEFAULTS = [
  { id: 'CEO', title: 'CEO', titleZh: '首席执行官', group: 'Leadership Group', isDefault: true, skills: [], defaultTools: [] },
  { id: 'COO', title: 'COO', titleZh: '首席运营官', group: 'Leadership Group', isDefault: true, skills: [], defaultTools: [] },
  { id: 'HR', title: 'HR', titleZh: '人力资源', group: 'Leadership Group', isDefault: true, skills: [], defaultTools: [] },
  { id: 'CFO', title: 'CFO', titleZh: '首席财务官', group: 'Leadership Group', isDefault: true, skills: [], defaultTools: [] },
]

test('identity rules: normalized titles and title deliverables', () => {
  assert.equal(normalizeTaskTitle('  实现   index.html  '), normalizeTaskTitle('实现 index.html'))
  assert.deepEqual(
    [...titleDeliverables('实现 client/snake/index.html（单文件贪吃蛇），跑 verify-snake.mjs 自测直到 PASS')],
    ['client/snake/index.html', 'verify-snake.mjs'],
  )
  assert.equal(titleDeliverables('写一份日报').size, 0, 'a title without paths has no deliverables')
  assert.equal(findDuplicateOpenTask([], '任意任务'), undefined)
})

test('regression: the same task is never assigned twice to the same role', async t => {
  const h = createHarness({ withRoleTools: false })
  t.after(h.cleanup)
  const role = await h.service.hire('architect', { name: 'Ada', parent: h.parent })

  const first = await h.service.assign(role.id, { title: '做网页版贪吃蛇', body: '单文件 index.html' })
  const again = await h.service.assign(role.id, { title: '做网页版贪吃蛇', body: '单文件 index.html' })

  assert.equal(again.duplicateSuppressed, true, 'the second assign must be suppressed as a duplicate')
  assert.equal(again.duplicateOf, first.id, 'it must fold into the existing task')
  assert.equal(again.id, first.id, 'it must return the existing record, not a new one')
  assert.equal(h.store.readJson(`roles/${role.id}/tasks.json`, []).length, 1, 'the board must hold exactly one task')

  // The duplicate must not wake the role a second time.
  const agent = h.live.get(h.service.get(role.id).sessionId)
  assert.equal(agent.calls.length, 1, 'the duplicate dispatch must not wake the role again')
})

test('regression: the r1 pair (different words, same deliverable) is one task', async t => {
  const h = createHarness({ withRoleTools: false })
  t.after(h.cleanup)
  const role = await h.service.hire('architect', { name: '前端开发', parent: h.parent })

  // The exact pair the r1 dev received at 08:17 and 08:19.
  const fromCoo = await h.service.assign(role.id, {
    title: '实现 client/snake/index.html（单文件贪吃蛇），跑 verify-snake.mjs 自测直到 PASS',
    body: '## 任务（第 2 棒 / 共 2 棒，严格串行）',
  })
  const fromCeo = await h.service.assign(role.id, {
    title: '实现 client/snake/index.html 单文件贪吃蛇，自测 verify-snake.mjs 全 PASS',
    body: '## 任务：实现《网页版贪吃蛇》单文件游戏并自测到 PASS',
  })

  assert.equal(fromCeo.duplicateSuppressed, true, 'same deliverable to the same role must be suppressed')
  assert.equal(fromCeo.duplicateOf, fromCoo.id)
  const board = h.store.readJson(`roles/${role.id}/tasks.json`, [])
  assert.equal(board.length, 1, 'the r1 duplicate pair must collapse to one task')
})

test('a completed task does not block a later assignment of the same title', async t => {
  const h = createHarness({ withRoleTools: false })
  t.after(h.cleanup)
  const role = await h.service.hire('architect', { name: 'Ada', parent: h.parent })

  const first = await h.service.assign(role.id, { title: '写日报' })
  h.service.completeTask(role.id, first.id, { result: 'done', by: 'ada' })
  const second = await h.service.assign(role.id, { title: '写日报' })

  assert.notEqual(second.duplicateSuppressed, true, 'a repeat after completion is legitimate work')
  assert.notEqual(second.id, first.id)
  assert.equal(h.store.readJson(`roles/${role.id}/tasks.json`, []).length, 2)
})

test('different deliverables to the same role are not over-suppressed', async t => {
  const h = createHarness({ withRoleTools: false })
  t.after(h.cleanup)
  const role = await h.service.hire('architect', { name: 'Ada', parent: h.parent })

  await h.service.assign(role.id, { title: '写 client/snake/REQUIREMENTS.md' })
  const second = await h.service.assign(role.id, { title: '写 client/snake/QA-REPORT.md' })
  assert.notEqual(second.duplicateSuppressed, true, 'different deliverables must both assign')
  assert.equal(h.store.readJson(`roles/${role.id}/tasks.json`, []).length, 2)
})

test('assign_task reports the suppression instead of silently double-dispatching', async t => {
  const h = createHarness({ withRoleTools: false })
  t.after(h.cleanup)
  const role = await h.service.hire('architect', { name: 'Ada', parent: h.parent })
  const env = { service: h.service }

  const first = await assignTask({ roleId: 'ada', title: '做网页版贪吃蛇' }, { agent: h.parent }, env)
  const second = await assignTask({ roleId: 'ada', title: '做网页版贪吃蛇' }, { agent: h.parent }, env)

  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  assert.equal(second.duplicate, true, 'the tool must flag the duplicate')
  assert.equal(second.task.id, first.task.id)
  assert.match(second.message, /未重复派单/)
  assert.match(second.message, /complete_task/, 'the caller must be told how to change the assignment')
})

test('regression: the opening task stamps virtual time when the clock is already bound', async t => {
  const h = createHarness({ templates: DEFAULTS, withRoleTools: false })
  t.after(h.cleanup)

  h.service.registerDefaultRoles()
  const board = h.store.readJson('roles/CEO/tasks.json', [])
  const kickoff = board.find(task => task?.kind === 'customer-communication')
  assert.ok(kickoff, 'the CEO must hold the customer-communication kickoff task')

  // The fake clock says 2026-01-05 09:00 — the wall clock never does.
  assert.equal(kickoff.startedVirtual, '2026-01-05T09:00:00', 'startedVirtual must be virtual time')
  assert.equal(kickoff.atVirtual, '2026-01-05T09:00:00')
  assert.notEqual(kickoff.pendingVirtualStamp, true)
})

test('regression: the opening task is virtual-stamped when the clock binds after creation (r1 case)', async t => {
  const h = createHarness({ templates: DEFAULTS, withRoleTools: false, clock: false })
  t.after(h.cleanup)

  // The clock plugin has not activated yet when the company is created —
  // exactly the r1 load order that produced startedVirtual = wall 19:15.
  h.service.registerDefaultRoles()
  const before = h.store.readJson('roles/CEO/tasks.json', []).find(task => task?.kind === 'customer-communication')
  assert.ok(before, 'the kickoff must exist immediately, so the queue is never empty at creation')
  assert.equal(before.atVirtual, null, 'unstamped fields stay null, never wall time')
  assert.equal(before.startedVirtual, null)
  assert.equal(before.pendingVirtualStamp, true)

  // The clock plugin activates now.
  h.ctx.provide('companyClock', h.clock)

  const after = h.store.readJson('roles/CEO/tasks.json', []).find(task => task?.kind === 'customer-communication')
  assert.equal(after.startedVirtual, '2026-01-05T09:00:00', 'the virtual stamp is filled in at clock bind')
  assert.equal(after.atVirtual, '2026-01-05T09:00:00')
  assert.equal(after.pendingVirtualStamp, undefined)

  // The episode record gets the same treatment.
  const episode = h.store.readJson('episode.json', {})
  assert.equal(episode.startedVirtual, '2026-01-05T09:00:00')
})
