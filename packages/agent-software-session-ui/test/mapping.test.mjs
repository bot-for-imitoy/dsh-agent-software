/**
 * mapping.test.mjs — employee ↔ DSH-session mapping rules.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { employeeNameOf, normalizeRoles, resolveMapping, roleLabelOf, titleSyncPlan, broadTitleSyncPlan } from '../lib/mapping.js'

const ROLES = [
  { id: 'CEO', name: 'Lin Zong', sessionId: 'sess-ceo' },
  { id: 'CFO', name: 'Qian Cai', sessionId: 'sess-cfo' },
  { id: 'qa_engineer', name: '测试', sessionId: null },
]

test('resolveMapping prefers the recorded session id', () => {
  const mapping = resolveMapping({ sessionId: 'sess-cfo', sessionTitle: '完全无关的标题', roles: ROLES })
  assert.deepEqual(mapping, { roleId: 'CFO', name: 'Qian Cai', employee: 'CFO', mappedBy: 'recorded-session-id' })
})

test('resolveMapping falls back to the session name (role id)', () => {
  const mapping = resolveMapping({ sessionId: 'sess-x', sessionTitle: 'CEO', roles: ROLES })
  assert.deepEqual(mapping, { roleId: 'CEO', name: 'Lin Zong', employee: 'CEO', mappedBy: 'session-name' })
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
    { id: 'CEO', name: 'Lin Zong', templateId: undefined, sessionId: 'sess-ceo', retired: true },
    { id: 'HR', name: 'HR', templateId: undefined, sessionId: 'sess-hr', retired: false },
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
  assert.deepEqual(mapping, { roleId: 'CEO', name: 'Lin Zong', employee: 'CEO', mappedBy: 'subagent-label' })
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

test('employeeNameOf: the canonical employee name is the template id, not the instance role id', () => {
  assert.equal(employeeNameOf({ id: 'business-analyst', templateId: 'business_analyst' }), 'business_analyst')
  assert.equal(employeeNameOf({ id: 'CEO', templateId: 'CEO' }), 'CEO')
  assert.equal(employeeNameOf({ id: 'solo' }), 'solo')
})

test('titleSyncPlan targets the employee name even when the role id is hyphenated', () => {
  const roles = [
    { id: 'business-analyst', name: '产品经理', templateId: 'business_analyst', sessionId: 'sess-ba' },
    { id: 'qa-engineer', name: '测试', templateId: 'qa_engineer', sessionId: 'sess-qa' },
    { id: 'CEO', name: 'Lin Zong', templateId: 'CEO', sessionId: 'sess-ceo' },
  ]
  const titles = new Map([
    ['sess-ba', 'business-analyst'], // pinned to the instance role id — still wrong
    ['sess-qa', 'qa_engineer'],      // already the employee name — settled
    ['sess-ceo', 'CEO'],             // already the employee name — settled
  ])
  const plan = titleSyncPlan({ roles, currentTitleOf: id => titles.get(id) ?? null })
  assert.deepEqual(plan, [{ sessionId: 'sess-ba', roleId: 'business-analyst', from: 'business-analyst', to: 'business_analyst' }])
})

test('resolveMapping matches the employee name of a hyphenated role id', () => {
  const roles = [{ id: 'business-analyst', name: '产品经理', templateId: 'business_analyst', sessionId: null }]
  const mapping = resolveMapping({ sessionId: 'sess-x', sessionTitle: 'business_analyst', roles })
  assert.equal(mapping.roleId, 'business-analyst')
  assert.equal(mapping.employee, 'business_analyst')
  assert.equal(mapping.mappedBy, 'session-name')
})

test('broadTitleSyncPlan renames stale-titled employee sessions by subagent label', () => {
  const roles = [
    { id: 'CEO', name: 'Lin Zong', sessionId: 'sess-recorded' },
    { id: 'qa_engineer', name: '测试', sessionId: 'sess-qa' },
  ]
  const plan = broadTitleSyncPlan({
    roles,
    sessions: [
      // Orphaned role session (frozen role: label, not the recorded id) with a stale auto-title.
      { id: 'sess-orphan-ceo', title: '你是「Lin Zong」，岗位：首席', label: 'CEO' },
      // Already named -> idempotent skip.
      { id: 'sess-qa', title: 'qa_engineer', label: 'qa_engineer' },
      // Task/test session with no employee mapping -> skipped.
      { id: 'session-task', title: '验证招聘申请批准降级链路', label: null },
    ],
  })
  assert.equal(plan.length, 1)
  assert.deepEqual(plan[0], { sessionId: 'sess-orphan-ceo', roleId: 'CEO', from: '你是「Lin Zong」，岗位：首席', to: 'CEO' })
})

test('broadTitleSyncPlan accepts a raw role: label and a stripped one alike', () => {
  const roles = [{ id: 'HR', name: 'Wang Renshi', sessionId: null }]
  const stripped = broadTitleSyncPlan({ roles, sessions: [{ id: 'a', title: '你是「Wang Renshi」，岗位：人', label: 'HR' }] })
  const raw = broadTitleSyncPlan({ roles, sessions: [{ id: 'a', title: '你是「Wang Renshi」，岗位：人', label: 'role:HR' }] })
  assert.equal(stripped.length, 1)
  assert.deepEqual(stripped[0], raw[0])
  assert.equal(stripped[0].to, 'HR')
})
