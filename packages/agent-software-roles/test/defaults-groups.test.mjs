/**
 * defaults-groups.test.mjs — upstream parity behaviours:
 * `addDefaultRoles()` (4 seeded defaults, idempotent) and group semantics
 * (Leadership first), plus `list_templates --group`.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createHarness } from './helpers.mjs'

/** Four default templates shaped like the upstream role_templates.json entries. */
const TEMPLATES = [
  { id: 'CEO', title: 'CEO / User Alignment Officer', titleZh: '首席执行官', personaName: 'Lin Zong', username: 'linzong', group: 'Leadership Group', responsibilities: 'x', personality: 'y', skills: ['strategy'], defaultTools: ['talk'], isDefault: true },
  { id: 'COO', title: 'COO / Task Dispatcher', titleZh: '首席运营官', personaName: 'Chen Zong', username: 'chenzong', group: 'Leadership Group', responsibilities: 'x', personality: 'y', skills: ['dispatch'], defaultTools: ['talk'], isDefault: true },
  { id: 'HR', title: 'CHRO / Chief Human Resources Officer', titleZh: '人力资源', personaName: 'Wang Renshi', username: 'wangrenshi', group: 'Leadership Group', responsibilities: 'x', personality: 'y', skills: ['hiring'], defaultTools: ['talk'], isDefault: true },
  { id: 'CFO', title: 'CFO / Budget Controller', titleZh: '首席财务官', personaName: 'Qian Cai', username: 'qiancai', group: 'Leadership Group', responsibilities: 'x', personality: 'y', skills: ['budget'], defaultTools: ['talk'], isDefault: true },
  { id: 'frontend_dev_1', title: 'Frontend Dev', titleZh: '前端工程师', group: 'Frontend Development Group', responsibilities: 'x', personality: 'y', skills: ['js'], defaultTools: ['talk'], isDefault: false },
  { id: 'qa_engineer', title: 'QA', titleZh: '质量工程师', group: 'Testing Group', responsibilities: 'x', personality: 'y', skills: ['test'], defaultTools: ['talk'], isDefault: false },
]

test('registerDefaultRoles creates exactly the four isDefault roles and is idempotent', () => {
  const h = createHarness({ templates: TEMPLATES })
  try {
    const first = h.service.registerDefaultRoles()
    assert.deepEqual(first.created.sort(), ['CEO', 'CFO', 'COO', 'HR'])
    const roles = h.service.list()
    assert.equal(roles.length, 4)
    for (const role of roles) {
      assert.equal(role.isDefault ?? h.store.readJson(`roles/${role.id}/profile.json`).isDefault, true)
      assert.equal(role.group, 'Leadership Group')
      assert.equal(role.state, 'offline')
      assert.equal(role.sessionId, null)
    }
    const second = h.service.registerDefaultRoles()
    assert.deepEqual(second.created, [])
    assert.equal(second.skipped.length, 4)
    assert.equal(h.service.list().length, 4, 'a re-run must not duplicate anybody')
  } finally {
    h.cleanup()
  }
})

test('the seed_default_roles tool attaches sessions to the seeded defaults only', async () => {
  const h = createHarness({ templates: TEMPLATES })
  try {
    h.service.registerDefaultRoles()
    const tool = h.tool('seed_default_roles')
    assert.ok(tool, 'seed_default_roles must be registered')
    const result = await tool.execute({}, { agent: h.parent })
    assert.equal(result.ok, true)
    assert.deepEqual(result.hired.sort(), ['CEO', 'CFO', 'COO', 'HR'])
    const ceo = h.service.get('CEO')
    assert.equal(ceo.state, 'idle')
    assert.match(ceo.sessionId, /^session-child-/)
    const again = await tool.execute({}, { agent: h.parent })
    assert.deepEqual(again.hired, [])
    assert.equal(again.skipped.length, 4, 'sessions are not rebuilt twice')
  } finally {
    h.cleanup()
  }
})

test('a role session cannot seed default roles', async () => {
  const h = createHarness({ templates: TEMPLATES })
  try {
    await h.service.registerDefaultRoles()
    const role = await h.service.hire('frontend_dev_1', { name: 'FE' })
    const result = await h.tool('seed_default_roles').execute({}, { agent: { id: role.sessionId } })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'E_ROLE_CALLER')
  } finally {
    h.cleanup()
  }
})

test('groupRoster puts Leadership first, then the rest alphabetically', async () => {
  const h = createHarness({ templates: TEMPLATES })
  try {
    h.service.registerDefaultRoles()
    await h.service.hire('frontend_dev_1', { name: 'FE' })
    await h.service.hire('qa_engineer', { name: 'QA' })
    const roster = h.service.groupRoster()
    assert.equal(roster.groups[0].group, 'Leadership Group')
    assert.equal(roster.groups[0].count, 4)
    assert.deepEqual(roster.groups.slice(1).map(g => g.group), ['Frontend Development Group', 'Testing Group'])
    assert.equal(roster.total, 6)
    assert.deepEqual(h.service.panel().groups.groups[0].group, 'Leadership Group')
  } finally {
    h.cleanup()
  }
})

test('list_templates supports a group filter and exposes isDefault', async () => {
  const h = createHarness({ templates: TEMPLATES })
  try {
    const all = await h.tool('list_templates').execute({}, { agent: h.parent })
    assert.equal(all.count, 6)
    assert.equal(all.templates.filter(t => t.isDefault).length, 4)
    const lead = await h.tool('list_templates').execute({ group: 'leadership group' }, { agent: h.parent })
    assert.equal(lead.count, 4)
    assert.deepEqual(lead.templates.map(t => t.id).sort(), ['CEO', 'CFO', 'COO', 'HR'])
    const testing = await h.tool('list_templates').execute({ group: 'Testing Group' }, { agent: h.parent })
    assert.deepEqual(testing.templates.map(t => t.id), ['qa_engineer'])
  } finally {
    h.cleanup()
  }
})
