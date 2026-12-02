/**
 * recruitment.test.mjs — HR asks, the human approves, and a deterministic
 * fallback chain takes over when the hire cannot start a session.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createHarness } from './helpers.mjs'
import { chooseFallbackRole, foldRecruitmentRequests, REQUESTS_FILE } from '../lib/recruitment.js'

const TEMPLATES = [
  { id: 'HR', title: 'CHRO', titleZh: '人力资源', group: 'Leadership Group', responsibilities: 'x', personality: 'y', skills: [], defaultTools: ['talk'], isDefault: true },
  { id: 'frontend_dev_1', title: 'FE', titleZh: '前端', group: 'Frontend Development Group', responsibilities: 'x', personality: 'y', skills: [], defaultTools: ['talk'] },
  { id: 'qa_engineer', title: 'QA', titleZh: '测试', group: 'Testing Group', responsibilities: 'x', personality: 'y', skills: [], defaultTools: ['talk'] },
]

test('HR request is visible as pending and does not create a role', async () => {
  const h = createHarness({ templates: TEMPLATES })
  try {
    const hr = await h.service.hire('HR', { name: 'Wang' })
    const tool = h.tool('request_recruitment')
    const result = await tool.execute(
      { templateId: 'frontend_dev_1', group: 'Frontend Development Group', justification: 'readme.html 需要开发' },
      { agent: { id: hr.sessionId } },
    )
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.status, 'pending')
    assert.equal(result.requestedBy, hr.id)
    const events = h.store.readJsonl(REQUESTS_FILE)
    assert.equal(events.length, 1)
    const pending = h.service.recruitmentRequests({ status: 'pending' })
    assert.equal(pending.length, 1)
    assert.equal(pending[0].templateId, 'frontend_dev_1')
    // Nothing hired yet.
    assert.deepEqual(h.service.list().map(role => role.id), [hr.id])
    assert.equal(h.service.panel().recruitment.pending, 1)
  } finally {
    h.cleanup()
  }
})

test('the human approves and a real role lands; approving twice is idempotent', async () => {
  const h = createHarness({ templates: TEMPLATES })
  try {
    const request = h.service.requestRecruitment({ templateId: 'qa_engineer', requestedBy: 'hr' })
    const tool = h.tool('approve_recruitment')
    const first = await tool.execute({ requestId: request.id }, { agent: h.parent })
    assert.equal(first.ok, true, JSON.stringify(first))
    assert.equal(first.action, 'hired')
    assert.match(first.roleId, /^qa[-_]engineer/)
    const rolesAfterFirst = h.service.list().length
    assert.equal(rolesAfterFirst, 1)

    const second = await tool.execute({ requestId: request.id }, { agent: h.parent })
    assert.equal(second.ok, true)
    assert.equal(second.action, 'already-approved')
    assert.equal(second.roleId, first.roleId)
    assert.equal(h.service.list().length, rolesAfterFirst, 'no duplicate hire')
  } finally {
    h.cleanup()
  }
})

test('the human rejects: request closes, nothing is hired', async () => {
  const h = createHarness({ templates: TEMPLATES })
  try {
    const request = h.service.requestRecruitment({ templateId: 'frontend_dev_1', requestedBy: 'hr' })
    const tool = h.tool('reject_recruitment')
    const result = await tool.execute({ requestId: request.id, reason: '本季度不扩编' }, { agent: h.parent })
    assert.equal(result.ok, true)
    assert.equal(result.status, 'rejected')
    assert.equal(h.service.list().length, 0)
    const folded = foldRecruitmentRequests(h.store.readJsonl(REQUESTS_FILE))
    assert.equal(folded[0].status, 'rejected')
    assert.equal(folded[0].reason, '本季度不扩编')
  } finally {
    h.cleanup()
  }
})

test('a failed hire rolls the role back to roles/_failed and keeps the roster honest', async () => {
  const h = createHarness({ templates: TEMPLATES, subagentsFail: true })
  try {
    await assert.rejects(
      () => h.service.hire('frontend_dev_1', { parent: h.parent, strictSession: true }),
      error => error.code === 'E_SESSION_START' && /_failed/.test(error.message),
    )
    assert.deepEqual(h.service.list(), [], 'the roster must not count a person who cannot be woken')
    const failedDirs = h.store.list('roles/_failed')
    assert.equal(failedDirs.length, 1, `expected one archive, got ${JSON.stringify(failedDirs)}`)
    const archive = h.store.readJson(`roles/_failed/${failedDirs[0]}/failure.json`)
    assert.equal(archive.templateId, 'frontend_dev_1')
    assert.match(archive.reason, /runtime owner/)
  } finally {
    h.cleanup()
  }
})

test('a failed hire falls back to a same-group idle role and logs the decision', async () => {
  const h = createHarness({ templates: TEMPLATES })
  try {
    // One idle debugger in the same group, one elsewhere; then make hiring fail.
    const fe = await h.service.hire('frontend_dev_1', { name: 'Existing FE' })
    await h.service.hire('qa_engineer', { name: 'Existing QA' })
    const request = h.service.requestRecruitment({ templateId: 'frontend_dev_1', group: 'Frontend Development Group', requestedBy: 'hr' })
    h.ctx.provided.get('subagents').startActivation = async () => { throw new Error('agent has no active runtime owner') }
    const result = await h.service.approveRecruitment(request.id, { parent: h.parent })
    assert.equal(result.action, 'reuse-same-group')
    assert.equal(result.roleId, fe.id)
    const log = h.store.readJsonl('hr/staffing-log.jsonl')
    assert.equal(log.length, 1)
    assert.equal(log[0].action, 'reuse-same-group')
    assert.equal(log[0].roleId, fe.id)
    assert.match(log[0].hireError, /runtime owner/)
    // Every decision leaves an approve event plus a fallback event.
    const events = h.store.readJsonl(REQUESTS_FILE)
    assert.deepEqual(events.map(event => event.type), ['request', 'approve', 'fallback'])
    assert.equal(events[1].roleId, null, 'the approve event records that no role was created')
    // And the chosen role is actually told about the work (task + wake).
    const tasks = h.store.readJson(`roles/${fe.id}/tasks.json`, [])
    assert.equal(tasks.length, 1)
    assert.match(tasks[0].title, /承接招聘申请/)
  } finally {
    h.cleanup()
  }
})

test('when nobody is idle the chain escalates to the human', () => {
  const decision = chooseFallbackRole({ roles: [{ id: 'a', group: 'G', state: 'working' }], group: 'G' })
  assert.equal(decision.action, 'escalate')
  assert.equal(decision.roleId, null)
})

test('a role session cannot approve or reject recruitment requests', async () => {
  const h = createHarness({ templates: TEMPLATES })
  try {
    const hr = await h.service.hire('HR', { name: 'Wang' })
    const request = h.service.requestRecruitment({ templateId: 'qa_engineer', requestedBy: 'hr' })
    const asRole = await h.tool('approve_recruitment').execute({ requestId: request.id }, { agent: { id: hr.sessionId } })
    assert.equal(asRole.ok, false)
    assert.equal(asRole.code, 'E_ROLE_CALLER')
    const rejectAsRole = await h.tool('reject_recruitment').execute({ requestId: request.id }, { agent: { id: hr.sessionId } })
    assert.equal(rejectAsRole.code, 'E_ROLE_CALLER')
  } finally {
    h.cleanup()
  }
})

test('role ids stay valid even when the template title slugs to a digit', async () => {
  const h = createHarness({ templates: [
    { id: 'fullstack_dev_2', title: 'Full-Stack Dev 2', titleZh: '全栈工程师 2', group: 'Full-Stack Development Group', responsibilities: 'x', personality: 'y', skills: [], defaultTools: [] },
  ] })
  try {
    const role = await h.service.hire('fullstack_dev_2', { name: '全栈工程师 2' })
    assert.equal(role.id, 'fullstack-dev-2', 'falls back to the template slug, which is valid')
    assert.match(role.id, /^[A-Za-z][A-Za-z0-9._-]*$/)
  } finally {
    h.cleanup()
  }
})
