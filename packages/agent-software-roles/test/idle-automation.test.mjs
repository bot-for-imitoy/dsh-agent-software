/**
 * idle-automation.test.mjs — the roles half of the "no more running empty"
 * automation, plus the end-to-end company cycle on the real clock:
 *
 *   scenario 4  company creation runs: `registerDefaultRoles` gives the CEO
 *               the customer-communication kickoff task, so the task queue is
 *               not empty and the company starts running;
 *   guard       the day's daily summary is generated at most once per
 *               role × date, no matter how many `shift-end` paths fire;
 *   wiring      `assign()` / `reply()` announce new work to the clock so a
 *               `waiting-for-tasks` pause auto-resumes;
 *   cycle       scenarios 1–4 on a real `companyClock` end to end.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createStore } from '../../agent-software-core/lib/store.js'
import { createClock } from '../../agent-software-clock/lib/clock.js'
import { fakeIntervals, fakeNow } from '../../agent-software-clock/test/helpers.mjs'
import { readConfig } from '../lib/config.js'
import { createRolesService } from '../lib/roles.js'
import { createHarness, fakeContext } from './helpers.mjs'

/** The four upstream default roles, seeded at company creation. */
const DEFAULTS = [
  { id: 'CEO', title: 'CEO', titleZh: '首席执行官', group: 'Leadership Group', isDefault: true, skills: [], defaultTools: [] },
  { id: 'COO', title: 'COO', titleZh: '首席运营官', group: 'Leadership Group', isDefault: true, skills: [], defaultTools: [] },
  { id: 'HR', title: 'HR', titleZh: '人力资源', group: 'Leadership Group', isDefault: true, skills: [], defaultTools: [] },
  { id: 'CFO', title: 'CFO', titleZh: '首席财务官', group: 'Leadership Group', isDefault: true, skills: [], defaultTools: [] },
]

test('scenario 4: company creation gives the CEO the customer-communication task and runs', async t => {
  const h = createHarness({ templates: DEFAULTS, withRoleTools: false })
  t.after(h.cleanup)

  const seeded = h.service.registerDefaultRoles()
  assert.deepEqual(seeded.created.sort(), ['CEO', 'CFO', 'COO', 'HR'])

  // The CEO is assigned the customer-communication task at creation…
  const board = h.store.readJson('roles/CEO/tasks.json', [])
  const kickoff = board.filter(task => task?.kind === 'customer-communication')
  assert.equal(kickoff.length, 1, 'the CEO must hold the customer-communication kickoff task')
  assert.match(kickoff[0].title, /客户沟通|Customer communication/)
  assert.equal(kickoff[0].status, 'in_progress', 'the kickoff task is upcoming work, not history')
  assert.equal(kickoff[0].roleId, 'CEO')

  // …so the task queue is not empty and the company starts running: the
  // day-start "waiting for tasks" auto-pause must not fire at creation.
  assert.equal(h.service.taskQueue().pending, 1, 'the queue must see the kickoff task')
  assert.equal(h.clock.taskQueue().pending, 1, 'the clock probe must see the same queue')

  // Idempotent: re-running initialization never duplicates the task.
  const again = h.service.registerDefaultRoles()
  assert.deepEqual(again.created, [])
  assert.equal(h.store.readJson('roles/CEO/tasks.json', []).filter(task => task?.kind === 'customer-communication').length, 1)

  // The other default roles carry no task.
  assert.equal(h.store.readJson('roles/COO/tasks.json', []).length, 0)
})

test('the task queue counts open tasks only and drains on completion', async t => {
  const h = createHarness({ withRoleTools: false })
  t.after(h.cleanup)
  const role = await h.service.hire('architect', { name: 'Ada', parent: h.parent })
  assert.equal(h.service.taskQueue().pending, 0, 'an empty board is an empty queue')

  const task = await h.service.assign(role.id, { title: '写架构文档', body: '输出 docs/arch.md' })
  assert.equal(h.service.taskQueue().pending, 1)
  assert.deepEqual(h.service.taskQueue().open.map(entry => entry.id), [task.id])

  h.service.completeTask(role.id, task.id, { result: 'done', by: 'ada' })
  assert.equal(h.service.taskQueue().pending, 0, 'a completed task is no longer upcoming work')
  assert.equal(h.service.taskQueue().total, 1, 'the record stays on the board as history')
})

test('assign and reply announce new work to the clock (auto-resume wiring)', async t => {
  const h = createHarness({ withRoleTools: false })
  t.after(h.cleanup)
  const role = await h.service.hire('architect', { name: 'Ada', parent: h.parent })

  await h.service.assign(role.id, { title: '写架构文档' })
  assert.ok(h.clock.workArrivals.some(arrival => arrival?.source === 'task'), 'assign must announce a task arrival')

  await h.service.reply(role.id, '客户：请先做原型', {})
  assert.ok(h.clock.workArrivals.some(arrival => arrival?.source === 'client'), 'a customer message must be announced')

  await h.service.wake(role.id, { title: '继续', body: '继续做' })
  assert.equal(h.clock.workArrivals.length, 3, 'every wake is new work')
})

test('guard: the day’s daily summary is generated at most once per role and date', async t => {
  const h = createHarness({ withRoleTools: false })
  t.after(h.cleanup)
  const role = await h.service.hire('architect', { name: 'Ada', parent: h.parent })

  const first = h.service.dailyWrap(role.id, { date: '2026-01-05' })
  assert.equal(first.alreadyWrapped, false)
  const second = h.service.dailyWrap(role.id, { date: '2026-01-05' })
  assert.equal(second.alreadyWrapped, true, 'the second generation for the same date must be a no-op')
  assert.equal(second.messages, first.messages)

  const journal = readFileSync(path.join(h.dir, 'journals/2026-01-05/ada.md'), 'utf8')
  assert.equal(journal.split('日终总结').length - 1, 1, 'exactly one daily summary may exist per date')

  // A different date is summarized again (the guard is per date, not global).
  const next = h.service.dailyWrap(role.id, { date: '2026-01-06' })
  assert.equal(next.alreadyWrapped, false)
})

// ---------------------------------------------------------------------------
// End-to-end company cycle on the real clock (scenarios 1–4 together).
// ---------------------------------------------------------------------------

/**
 * Build a small company over a real `companyClock` and a real store.
 *
 * @returns {object} fixture
 */
function companyFixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'as-company-cycle-'))
  const time = fakeNow(Date.UTC(2026, 0, 5, 3, 0)) // 2026-01-05 03:00 UTC → first tick lands at 08:00
  const intervals = fakeIntervals()
  let clock
  const store = createStore({ root: dir, templates: DEFAULTS, language: 'zh-CN', getClock: () => clock })
  store.ensureLayout()
  clock = createClock({
    settings: {
      tickMs: 1000,
      startHour: 8,
      endHour: 18,
      timezone: 'UTC',
      autoStart: false,
      initializeAtShiftStart: true,
      autoAdvanceDay: true,
      autoSkipIdleDay: true,
      autoPauseWithoutWork: true,
      idlePollMs: 1000,
      maxWaitMs: 5000,
    },
    store,
    now: time.now,
    setIntervalFn: intervals.setIntervalFn,
    clearIntervalFn: intervals.clearIntervalFn,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  })
  const ctx = fakeContext({ services: { agentSoftwareStore: store, companyClock: clock } })
  // One minimal live role session, so `assign()` can wake the CEO like the real
  // hire path would.
  const ceoAgent = {
    id: 'session-ceo',
    status: 'idle',
    session: { header: { id: 'session-ceo' }, meta: { origin: 'subagent' } },
    ctx: { tools: { restrict: () => () => {} } },
    async followup() {},
    async steer() {},
  }
  ctx.provided.set('agents', {
    get: id => (id === ceoAgent.id ? ceoAgent : undefined),
    currentInitiator: () => undefined,
  })
  const roles = createRolesService({ ctx, settings: readConfig({}), store, logger: ctx.logger })
  return { dir, store, clock, roles, ctx, time, ceoAgent, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

test('company cycle: creation runs → idle skips to summary → waiting for tasks → work resumes', async t => {
  const f = companyFixture()
  t.after(f.cleanup)

  // ── scenario 4: creation → runs ──────────────────────────────────────────
  f.roles.registerDefaultRoles()
  const kickoff = f.store.readJson('roles/CEO/tasks.json', []).find(task => task?.kind === 'customer-communication')
  assert.ok(kickoff, 'the CEO must hold the customer-communication task at creation')

  f.clock.start()
  assert.equal(f.clock.now().date, '2026-01-05')
  assert.equal(f.clock.now().dayIndex, 1)
  assert.equal(f.clock.now().paused, false, 'a freshly created company runs')
  assert.equal(f.clock.now().waitingForTasks, false)

  // A day start while the kickoff task is still open keeps the company
  // running: "the CEO is assigned the customer-communication task, so the
  // company starts running".
  f.clock.advanceToNextDay()
  assert.equal(f.clock.now().date, '2026-01-06')
  assert.equal(f.clock.now().paused, false, 'the CEO customer-communication task keeps the company running')
  assert.equal(f.clock.now().waitingForTasks, false)

  // ── scenario 1: idle + empty queue → summary, then skip the day ──────────
  f.roles.resume('CEO') // on duty, so the day-end wrap covers the CEO
  f.roles.completeTask('CEO', kickoff.id, { result: '已与客户对齐需求', by: 'CEO' })
  assert.equal(f.roles.taskQueue().pending, 0, 'the queue is truly empty now')
  f.clock.setTime('2026-01-06T09:00:00.000Z')
  f.clock.tick() // no grace period: idle + empty queue skips the rest of the day

  assert.equal(f.clock.now().date, '2026-01-07', 'the rest of day 2 is skipped')
  assert.equal(f.clock.now().time, '08:00')

  // The day's summary was generated before the skip and exactly once.
  const journal = readFileSync(path.join(f.dir, 'journals/2026-01-06/CEO.md'), 'utf8')
  assert.equal(journal.split('日终总结').length - 1, 1, 'exactly one daily summary for the skipped day')
  assert.match(journal, /2026-01-06/)

  // A second wrap trigger for the same date cannot duplicate the summary
  // (the guard against generating it twice).
  const repeat = f.roles.dailyWrap('CEO', { date: '2026-01-06' })
  assert.equal(repeat.alreadyWrapped, true)
  const journalAgain = readFileSync(path.join(f.dir, 'journals/2026-01-06/CEO.md'), 'utf8')
  assert.equal(journalAgain.split('日终总结').length - 1, 1)

  // ── scenario 2: the new day starts with an empty queue → auto-pause ──────
  assert.equal(f.clock.now().paused, true, 'empty queue at day start auto-pauses the company')
  assert.equal(f.clock.now().waitingForTasks, true)
  assert.equal(f.clock.now().pauseReason, 'waiting-for-tasks')
  assert.equal(f.clock.panel().waitingForTasks, true)

  // ── scenario 3: a customer message arrives → auto-resume ─────────────────
  await f.roles.reply('CEO', '客户：下周要做一个报销系统', {})
  assert.equal(f.clock.now().paused, false, 'the customer message auto-resumes the company')
  assert.equal(f.clock.now().waitingForTasks, false)

  // And a new task keeps it running past the next tick.
  f.roles.resume('CEO')
  // Attach the minimal live session so `assign()` can wake the CEO.
  f.store.writeJson('roles/CEO/state.json', {
    ...f.store.readJson('roles/CEO/state.json', {}),
    sessionId: f.ceoAgent.id,
    state: 'idle',
  })
  await f.roles.assign('CEO', { title: '梳理报销系统需求', body: '输出需求清单' })
  f.clock.tick()
  assert.equal(f.clock.now().date, '2026-01-07', 'queued work keeps the resumed company on its day')
  assert.equal(f.clock.now().paused, false)
})
