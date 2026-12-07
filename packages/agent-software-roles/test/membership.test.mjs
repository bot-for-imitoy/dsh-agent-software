/**
 * membership.test.mjs — R1 fixed-roster admission model.
 *
 * Covers: roster templates ∪ profiles, initial cohort = management − disabled
 * CFO, out/disabled filtering, groupRoster, wake rejection, audit log.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createHarness } from './helpers.mjs'

const T = [
  { id: 'CEO', title: 'CEO', titleZh: '首席执行官', group: 'Leadership Group', isDefault: true, skills: [], defaultTools: [] },
  { id: 'COO', title: 'COO', titleZh: '首席运营官', group: 'Leadership Group', isDefault: true, skills: [], defaultTools: [] },
  { id: 'HR', title: 'HR', titleZh: '人力资源', group: 'Leadership Group', isDefault: true, skills: [], defaultTools: [] },
  { id: 'CFO', title: 'CFO', titleZh: '首席财务官', group: 'Leadership Group', isDefault: true, skills: [], defaultTools: [] },
  { id: 'CTO', title: 'CTO', titleZh: '首席技术官', group: 'Leadership Group', isDefault: false, skills: [], defaultTools: [] },
  { id: 'business_analyst', title: 'BA', titleZh: '业务分析师', group: 'Leadership Group', isDefault: false, skills: [], defaultTools: [] },
  { id: 'frontend_dev_1', title: 'FE', titleZh: '前端', group: 'Frontend Development Group', isDefault: false, skills: [], defaultTools: [] },
]

test('initial cohort is management minus the disabled CFO', () => {
  const h = createHarness({ templates: T })
  try {
    const seeded = h.service.registerDefaultRoles()
    assert.deepEqual(seeded.created.sort(), ['CEO', 'COO', 'CTO', 'HR', 'business_analyst'])
    const roster = h.service.roster({ includeOut: true })
    assert.equal(roster.counts.admitted, 5)
    assert.equal(roster.counts.disabled, 1)
    const cfo = roster.employees.find(entry => entry.templateId === 'CFO')
    assert.equal(cfo.membership, 'out')
    assert.equal(cfo.disabled, true)
    const fe = roster.employees.find(entry => entry.templateId === 'frontend_dev_1')
    assert.equal(fe.membership, 'out')
    assert.equal(fe.hasProfile, false)
    assert.equal(h.service.isAdmitted('CEO'), true)
    assert.equal(h.service.isAdmitted('CFO'), false)
    assert.equal(h.service.isAdmitted('frontend_dev_1'), false)
  } finally {
    h.cleanup()
  }
})

test('the seed tool attaches sessions to admitted management only', async () => {
  const h = createHarness({ templates: T })
  try {
    h.service.registerDefaultRoles()
    const result = await h.tool('seed_default_roles').execute({}, { agent: h.parent })
    assert.equal(result.ok, true)
    assert.deepEqual(result.hired.sort(), ['CEO', 'COO', 'CTO', 'HR', 'business_analyst'])
    assert.equal(h.service.get('CFO'), undefined, 'disabled CFO is not instantiated')
  } finally {
    h.cleanup()
  }
})

test('out members are rejected by wake/assign and filtered from groups', async () => {
  const h = createHarness({ templates: T })
  try {
    h.service.registerDefaultRoles()
    const role = await h.service.hire('frontend_dev_1', { name: 'FE' })
    assert.equal(h.service.get(role.id).membership, 'in')
    h.service.setMembership(role.id, 'out', { by: 'HR', reason: 'test' })
    assert.equal(h.service.get(role.id).membership, 'out')
    await assert.rejects(h.service.wake(role.id, 'x'), error => error.code === 'E_NOT_ADMITTED')
    await assert.rejects(h.service.assign(role.id, { title: 'x' }), error => error.code === 'E_NOT_ADMITTED')

    const groups = h.service.groupRoster()
    assert.equal(groups.groups.some(group => group.roles.some(item => item.id === role.id)), false)
    const withOut = h.service.groupRoster({ includeOut: true })
    assert.equal(withOut.groups.some(group => group.roles.some(item => item.id === role.id)), true)
  } finally {
    h.cleanup()
  }
})

test('admit creates a session, remove deactivates it, re-admit reuses the profile', async () => {
  const h = createHarness({ templates: T })
  const ensured = []
  h.ctx.provided.set('agentSoftwareIdentity', { ensure: id => { ensured.push(id); return { ok: true } } })
  try {
    h.service.registerDefaultRoles()
    const admitted = await h.service.admit('frontend_dev_1', { parent: h.parent, by: 'HR' })
    assert.deepEqual(ensured, [admitted.id], 'admission creates the stable identity')
    assert.equal(admitted.membership, 'in')
    assert.match(admitted.sessionId, /^session-child-/)
    const removed = await h.service.remove(admitted.id, { by: 'HR', reason: 'test' })
    assert.equal(removed.membership, 'out')
    assert.equal(removed.sessionId, null)
    assert.equal(removed.state, 'offline')
    const again = await h.service.admit(admitted.id, { parent: h.parent, by: 'HR' })
    assert.equal(again.membership, 'in')
    assert.match(again.sessionId, /^session-child-/)
  } finally {
    h.cleanup()
  }
})

test('the disabled CFO cannot be hired', async () => {
  const h = createHarness({ templates: T })
  try {
    await assert.rejects(h.service.hire('CFO', { parent: h.parent }), error => error.code === 'E_DISABLED')
  } finally {
    h.cleanup()
  }
})

test('recruitment tools are disabled unless the flag is on', async () => {
  const h = createHarness({ templates: T, config: { enableRecruitment: false } })
  try {
    const result = await h.tool('hire_role').execute({ templateId: 'frontend_dev_1' }, { agent: h.parent })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'E_HIRING_DISABLED')
  } finally {
    h.cleanup()
  }
})

test('dev profile edits are allowlisted and audited', () => {
  const h = createHarness({ templates: T })
  try {
    h.service.registerDefaultRoles()
    const updated = h.service.updateProfile('CEO', { name: 'New CEO', systemPromptExtra: '简短回答' }, { by: 'dev' })
    assert.equal(updated.name, 'New CEO')
    assert.equal(updated.systemPromptExtra, '简短回答')
    assert.equal(updated.revision, 2)
    const audit = h.store.readJsonl('roles/CEO/profile-audit.jsonl')
    assert.equal(audit.length, 1)
    assert.deepEqual(audit[0].fields.sort(), ['name', 'systemPromptExtra'])
  } finally {
    h.cleanup()
  }
})

test('membership changes are append-only audited', () => {
  const h = createHarness({ templates: T })
  try {
    h.service.registerDefaultRoles()
    h.service.setMembership('CEO', 'out', { by: 'HR', reason: 'test' })
    const log = h.store.readJsonl('membership/log.jsonl')
    assert.ok(log.length >= 1)
    const last = log.at(-1)
    assert.equal(last.roleId, 'CEO')
    assert.equal(last.action, 'remove')
    assert.equal(last.to, 'out')
    assert.ok(Number.isInteger(last.seq))
  } finally {
    h.cleanup()
  }
})
