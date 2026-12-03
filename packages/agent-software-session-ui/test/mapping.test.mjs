/**
 * mapping.test.mjs — employee ↔ DSH-session mapping rules.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeRoles, resolveMapping, roleLabelOf, titleSyncPlan } from '../lib/mapping.js'

const ROLES = [
  { id: 'CEO', name: 'Lin Zong', sessionId: 'sess-ceo' },
  { id: 'CFO', name: 'Qian Cai', sessionId: 'sess-cfo' },
  { id: 'qa_engineer', name: '测试', sessionId: null },
]

test('resolveMapping prefers the recorded session id', () => {
  const mapping = resolveMapping({ sessionId: 'sess-cfo', sessionTitle: '完全无关的标题', roles: ROLES })
  assert.deepEqual(mapping, { roleId: 'CFO', name: 'Qian Cai', mappedBy: 'recorded-session-id' })
})

test('resolveMapping falls back to the session name (role id)', () => {
  const mapping = resolveMapping({ sessionId: 'sess-x', sessionTitle: 'CEO', roles: ROLES })
  assert.deepEqual(mapping, { roleId: 'CEO', name: 'Lin Zong', mappedBy: 'session-name' })
})

test('resolveMapping matches the role display name too, case-insensitively', () => {
  const mapping = resolveMapping({ sessionId: 'sess-y', sessionTitle: 'lin zong', roles: ROLES })
  assert.equal(mapping.roleId, 'CEO')
  assert.equal(mapping.mappedBy, 'session-name')
})

test('resolveMapping returns null for non-employee sessions', () => {
  assert.equal(resolveMapping({ sessionId: 'sess-z', sessionTitle: 'README 转 HTML', roles: ROLES }), null)
  assert.equal(resolveMapping({ sessionId: '', sessionTitle: 'CEO', roles: ROLES }), null)
  assert.equal(resolveMapping({ sessionId: 'sess-z', sessionTitle: null, roles: [] }), null)
})

test('titleSyncPlan pins titles to role ids and is idempotent', () => {
  const titles = new Map([
    ['sess-ceo', '你是「Lin Zong」，岗位：首席'],
    ['sess-cfo', 'CFO'],
  ])
  const plan = titleSyncPlan({ roles: ROLES, currentTitleOf: id => titles.get(id) ?? null })
  assert.deepEqual(plan, [{ sessionId: 'sess-ceo', roleId: 'CEO', from: '你是「Lin Zong」，岗位：首席', to: 'CEO' }])
  // After applying, the plan is empty.
  titles.set('sess-ceo', 'CEO')
  const second = titleSyncPlan({ roles: ROLES, currentTitleOf: id => titles.get(id) ?? null })
  assert.deepEqual(second, [])
})

test('titleSyncPlan skips roles without a recorded session', () => {
  const plan = titleSyncPlan({ roles: [{ id: 'HR', sessionId: null }], currentTitleOf: () => 'x' })
  assert.deepEqual(plan, [])
})

test('normalizeRoles keeps ids and sessions, drops id-less rows', () => {
  const normalized = normalizeRoles([
    { id: 'CEO', name: 'Lin Zong', sessionId: 'sess-ceo', retired: true },
    { roleId: 'HR', sessionId: 'sess-hr' },
    { name: 'no-id' },
    null,
  ])
  assert.deepEqual(normalized, [
    { id: 'CEO', name: 'Lin Zong', sessionId: 'sess-ceo', retired: true },
    { id: 'HR', name: 'HR', sessionId: 'sess-hr', retired: false },
  ])
})

test('roleLabelOf reads the frozen subagent descriptor label', () => {
  const events = [
    { type: 'session', seq: 1 },
    { type: 'subagent/descriptor', seq: 2, data: { version: 3, mode: 'continuable', label: 'role:qa_engineer' } },
  ]
  assert.equal(roleLabelOf(events), 'qa_engineer')
  assert.equal(roleLabelOf([{ type: 'session', seq: 1 }]), null)
  assert.equal(roleLabelOf([{ type: 'subagent/descriptor', data: { label: 'role:' } }]), null)
  assert.equal(roleLabelOf([]), null)
  assert.equal(roleLabelOf(undefined), null)
})

test('resolveMapping matches by subagent label when the title is wrong', () => {
  const events = [{ type: 'subagent/descriptor', seq: 2, data: { label: 'role:CEO' } }]
  const mapping = resolveMapping({
    sessionId: 'sess-x',
    sessionTitle: '你是「Lin Zong」，岗位：首席', // the auto-titler's wrong title
    events,
    roles: ROLES,
  })
  assert.deepEqual(mapping, { roleId: 'CEO', name: 'Lin Zong', mappedBy: 'subagent-label' })
})

test('resolveMapping prefers the recorded id over the subagent label', () => {
  const events = [{ type: 'subagent/descriptor', seq: 2, data: { label: 'role:CFO' } }]
  const mapping = resolveMapping({ sessionId: 'sess-ceo', sessionTitle: null, events, roles: ROLES })
  assert.equal(mapping.mappedBy, 'recorded-session-id')
  assert.equal(mapping.roleId, 'CEO')
})

test('titleSyncPlan covers sessions created after install (new hires)', () => {
  const roles = [...ROLES, { id: 'frontend_dev_1', name: '前端开发', sessionId: 'sess-dev-new' }]
  const titles = new Map([
    ['sess-ceo', 'CEO'], // already pinned
    ['sess-cfo', '你是「Qian Cai」，岗位：首席'], // still wrong
    ['sess-dev-new', '你是「前端开发」，岗位：前端'], // brand-new hire, wrongly titled
  ])
  const plan = titleSyncPlan({ roles, currentTitleOf: id => titles.get(id) ?? null })
  assert.deepEqual(plan.map(item => item.roleId).sort(), ['CFO', 'frontend_dev_1'])
})

test('titleSyncPlan re-pins a title that drifted after pinning', () => {
  const titles = new Map([
    ['sess-ceo', '你是「Lin Zong」，岗位：首席'], // drifted back to the auto title
    ['sess-cfo', 'CFO'], // still pinned
  ])
  const plan = titleSyncPlan({ roles: ROLES, currentTitleOf: id => titles.get(id) ?? null })
  assert.deepEqual(plan.map(item => item.to), ['CEO'])
})
