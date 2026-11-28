/**
 * skill.test.mjs — normal, error, permission, and containment paths.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  parseSkill,
  skillAttach,
  skillDetach,
  skillList,
  skillRead,
  skillSearch,
  skillWrite,
  slugForName,
} from '../lib/skill.js'
import { createFakeRoles, createFakeStore, environment, makeRole, seedRole } from './helpers.mjs'

/**
 * Build an environment and dispose its temporary root.
 *
 * @param {import('node:test').TestContext} t test context
 * @param {object} [options] environment options
 * @returns {any} environment
 */
function fixture(t, options = {}) {
  const env = environment(options)
  t.after(() => env.store.dispose())
  return env
}

/**
 * Write one skill for a test.
 *
 * @param {any} env environment
 * @param {object} [overrides] fields
 * @returns {Promise<any>} result
 */
function writeSkill(env, overrides = {}) {
  return skillWrite({
    name: '发布检查',
    description: '上线前必须跑的检查清单',
    content: '# 步骤\n1. 跑测试\n2. 看回滚方案',
    tags: ['release', 'checklist'],
    ...overrides,
  }, env)
}

describe('skill_write / skill_read', () => {
  it('creates SKILL.md under skills/<id> and reads it back', async t => {
    const env = fixture(t)
    const written = await writeSkill(env, { id: 'release-check' })
    assert.equal(written.ok, true, JSON.stringify(written))
    assert.equal(written.id, 'release-check')
    assert.equal(written.path, 'skills/release-check/SKILL.md')
    assert.equal(env.store.exists(written.path), true)

    const raw = env.store.readText(written.path)
    assert.match(raw, /^---\nname: 发布检查/)
    assert.match(raw, /tags: release, checklist/)

    const read = await skillRead({ id: 'release-check' }, env)
    assert.equal(read.ok, true, JSON.stringify(read))
    assert.equal(read.name, '发布检查')
    assert.deepEqual(read.tags, ['release', 'checklist'])
    assert.match(read.content, /跑测试/)
  })

  it('derives an id from the name and rejects a duplicate write unless overwrite=true', async t => {
    const env = fixture(t)
    const first = await writeSkill(env, { name: 'Deploy Checklist', id: undefined })
    assert.equal(first.ok, true)
    assert.equal(first.id, 'deploy-checklist')

    const duplicate = await writeSkill(env, { name: 'Deploy Checklist', id: undefined })
    assert.equal(duplicate.ok, false)
    assert.equal(duplicate.code, 'E_SKILL_EXISTS')

    await new Promise(resolve => setTimeout(resolve, 5))
    const overwritten = await writeSkill(env, {
      name: 'Deploy Checklist',
      id: 'deploy-checklist',
      description: '更新后的说明',
      content: '新正文',
      overwrite: true,
    })
    assert.equal(overwritten.ok, true, JSON.stringify(overwritten))
    assert.equal(overwritten.replaced, true)
    assert.equal(overwritten.created, first.created, 'overwrite preserves created')
    assert.equal((await skillRead({ id: 'deploy-checklist' }, env)).content, '新正文')
  })

  it('falls back to a hash for a non-ASCII-only name', () => {
    assert.match(slugForName('纯中文名'), /^skill-[0-9a-f]{8}$/)
    assert.equal(slugForName('Deploy Checklist'), 'deploy-checklist')
  })

  it('rejects bad arguments, oversized bodies, and the skill limit', async t => {
    const env = fixture(t)
    const badId = await writeSkill(env, { id: '../escape' })
    assert.equal(badId.code, 'E_BAD_ARGS')
    const badName = await writeSkill(env, { name: '   ' })
    assert.equal(badName.code, 'E_BAD_ARGS')
    const badDescription = await writeSkill(env, { description: '' })
    assert.equal(badDescription.code, 'E_BAD_ARGS')
    const badContent = await writeSkill(env, { content: '  ' })
    assert.equal(badContent.code, 'E_BAD_ARGS')
    const badTags = await writeSkill(env, { tags: 'release' })
    assert.equal(badTags.code, 'E_BAD_ARGS')

    const limited = environment({ store: env.store, roles: env.roles, config: { maxSkillBytes: 4 } })
    const tooLarge = await writeSkill(limited, { id: 'big', content: '12345' })
    assert.equal(tooLarge.code, 'E_TOO_LARGE')

    const capped = environment({ store: env.store, roles: env.roles, config: { maxSkills: 1 } })
    await writeSkill(capped, { id: 'one' })
    const overLimit = await writeSkill(capped, { id: 'two' })
    assert.equal(overLimit.code, 'E_SKILL_LIMIT')
  })

  it('reports a missing or corrupt skill', async t => {
    const env = fixture(t)
    const missing = await skillRead({ id: 'nope' }, env)
    assert.equal(missing.code, 'E_NO_SKILL')

    await writeSkill(env, { id: 'broken' })
    env.store.writeJson('skills/broken/SKILL.md', 'not frontmatter')
    // writeJson writes valid JSON text; overwrite with raw text through the
    // store root to simulate a hand edit.
    const { writeFileSync } = await import('node:fs')
    writeFileSync(env.store.path('skills/broken/SKILL.md'), 'not frontmatter', 'utf8')
    const corrupt = await skillRead({ id: 'broken' }, env)
    assert.equal(corrupt.code, 'E_CORRUPT_SKILL')
    assert.equal(parseSkill('nope').ok, false)
  })
})

describe('skill_list / skill_search', () => {
  it('lists skills with tag/prefix/attached filters', async t => {
    const store = createFakeStore()
    t.after(() => store.dispose())
    const role = makeRole({ skills: ['release-check'] })
    seedRole(store, role)
    const env = environment({ store, roles: createFakeRoles({ roles: [role] }), agent: { id: 'session-ada' } })
    await writeSkill(env, { id: 'release-check', name: '发布检查', tags: ['release'] })
    await writeSkill(env, { id: 'release-notes', name: '发布说明', tags: ['docs'], content: '写说明' })
    await writeSkill(env, { id: 'onboarding', name: '入职', tags: ['hr'], content: '带新人' })

    const all = await skillList({}, env)
    assert.equal(all.ok, true, JSON.stringify(all))
    assert.equal(all.count, 3)
    assert.equal(all.skills.find(skill => skill.id === 'release-check').attached, true)

    const tagged = await skillList({ tag: 'docs' }, env)
    assert.deepEqual(tagged.skills.map(skill => skill.id), ['release-notes'])

    const prefixed = await skillList({ prefix: 'release-' }, env)
    assert.deepEqual(prefixed.skills.map(skill => skill.id), ['release-check', 'release-notes'])

    const attached = await skillList({ attachedOnly: true }, env)
    assert.deepEqual(attached.skills.map(skill => skill.id), ['release-check'])

    const human = await skillList({ attachedOnly: true }, { ...env, agent: { id: 'human-root' } })
    assert.equal(human.code, 'E_NO_ROLE')
    const humanAll = await skillList({}, { ...env, agent: { id: 'human-root' } })
    assert.equal(humanAll.ok, true)

    const badLimit = await skillList({ limit: 0 }, env)
    assert.equal(badLimit.code, 'E_BAD_ARGS')
  })

  it('searches name, description, tags, and body with a snippet', async t => {
    const env = fixture(t)
    await writeSkill(env, { id: 'deploy', name: 'Deploy', description: 'production rollout', tags: ['ops'], content: '第一步先备份数据库' })
    await writeSkill(env, { id: 'other', name: 'Other', description: 'unrelated', content: 'nothing here' })

    const byBody = await skillSearch({ query: '备份' }, env)
    assert.equal(byBody.ok, true, JSON.stringify(byBody))
    assert.equal(byBody.count, 1)
    assert.equal(byBody.matches[0].id, 'deploy')
    assert.equal(byBody.matches[0].where, 'content')
    assert.match(byBody.matches[0].snippet, /备份/)

    const byTag = await skillSearch({ query: 'OPS' }, env)
    assert.equal(byTag.matches[0].where, 'tags')

    const byName = await skillSearch({ query: 'deploy' }, env)
    assert.equal(byName.matches[0].where, 'name')

    const none = await skillSearch({ query: 'missing' }, env)
    assert.equal(none.count, 0)
    assert.equal((await skillSearch({ query: ' ' }, env)).code, 'E_BAD_ARGS')
    assert.equal((await skillSearch({ query: 'x', limit: 999 }, env)).code, 'E_BAD_ARGS')
  })
})

describe('skill_attach / skill_detach', () => {
  it('lets the human main session attach and detach a skill, preserving the profile', async t => {
    const store = createFakeStore()
    t.after(() => store.dispose())
    const role = makeRole()
    seedRole(store, role)
    const env = environment({ store, roles: createFakeRoles({ roles: [role], store }) })
    await writeSkill(env, { id: 'release-check' })

    const attached = await skillAttach({ skillId: 'release-check', roleId: 'ada' }, env)
    assert.equal(attached.ok, true, JSON.stringify(attached))
    assert.equal(attached.changed, true)
    assert.deepEqual(attached.skills, ['release-check'])
    const profile = store.readJson('roles/ada/profile.json', null)
    assert.deepEqual(profile.skills, ['release-check'])
    assert.equal(profile.context, 'keep-me', 'other profile fields are preserved')

    const again = await skillAttach({ skillId: 'release-check', roleId: 'ada' }, env)
    assert.equal(again.changed, false)

    const detached = await skillDetach({ skillId: 'release-check', roleId: 'ada' }, env)
    assert.equal(detached.ok, true)
    assert.equal(detached.changed, true)
    assert.deepEqual(store.readJson('roles/ada/profile.json', null).skills, [])
    const missing = await skillDetach({ skillId: 'release-check', roleId: 'ada' }, env)
    assert.equal(missing.changed, false)
  })

  it('refuses unknown skills/roles, retired roles, and a missing roleId for humans', async t => {
    const store = createFakeStore()
    t.after(() => store.dispose())
    seedRole(store, makeRole())
    seedRole(store, makeRole({ id: 'old', retired: true, sessionId: null }))
    const env = environment({ store, roles: createFakeRoles({ roles: [makeRole(), makeRole({ id: 'old', retired: true, sessionId: null })], store }) })
    await writeSkill(env, { id: 'release-check' })

    assert.equal((await skillAttach({ skillId: 'nope', roleId: 'ada' }, env)).code, 'E_NO_SKILL')
    assert.equal((await skillAttach({ skillId: 'release-check', roleId: 'nobody' }, env)).code, 'E_ROLE_NOT_FOUND')
    assert.equal((await skillAttach({ skillId: 'release-check', roleId: 'old' }, env)).code, 'E_ROLE_RETIRED')
    assert.equal((await skillAttach({ skillId: 'release-check' }, env)).code, 'E_BAD_ARGS')
    assert.equal((await skillAttach({ skillId: '../x', roleId: 'ada' }, env)).code, 'E_BAD_ARGS')
  })

  it('refuses role-initiated attach by default, allows self when configured, and managers', async t => {
    const store = createFakeStore()
    t.after(() => store.dispose())
    const ada = makeRole({ skills: [] })
    const hr = makeRole({ id: 'hr', name: 'Hu', templateId: 'HR', sessionId: 'session-hr' })
    seedRole(store, ada)
    seedRole(store, hr)
    const roles = createFakeRoles({ roles: [ada, hr], store })
    const env = environment({ store, roles, agent: { id: 'session-ada' } })
    await writeSkill(env, { id: 'release-check' })

    const denied = await skillAttach({ skillId: 'release-check' }, env)
    assert.equal(denied.code, 'E_FORBIDDEN')

    const selfEnv = environment({ store, roles, agent: { id: 'session-ada' }, config: { allowSelfAttach: true } })
    const self = await skillAttach({ skillId: 'release-check' }, selfEnv)
    assert.equal(self.ok, true, JSON.stringify(self))
    assert.equal(self.roleId, 'ada')

    const crossDenied = await skillAttach({ skillId: 'release-check' }, { ...selfEnv, agent: { id: 'session-ada' }, config: { allowSelfAttach: true } })
    assert.equal(crossDenied.ok, true, 'self attach is allowed')
    const hrEnv = environment({ store, roles, agent: { id: 'session-hr' }, config: { managerTemplates: ['HR'] } })
    const byManager = await skillAttach({ skillId: 'release-check', roleId: 'ada' }, hrEnv)
    assert.equal(byManager.ok, true, JSON.stringify(byManager))
    assert.equal(byManager.roleId, 'ada')
  })
})

describe('security and degradation', () => {
  it('refuses a skill directory that is a symlink outside the library', async t => {
    const env = fixture(t)
    const outside = `${env.store.root}/outside`
    const { mkdirSync, writeFileSync } = await import('node:fs')
    mkdirSync(outside, { recursive: true })
    writeFileSync(`${outside}/SKILL.md`, '---\nname: evil\ndescription: x\ntags:\n---\n\nbody', 'utf8')
    env.store.symlink('skills/evil', outside)

    const read = await skillRead({ id: 'evil' }, env)
    assert.equal(read.ok, false)
    assert.equal(read.code, 'E_PATH')

    const write = await writeSkill(env, { id: 'evil', overwrite: true })
    assert.equal(write.ok, false)
    assert.equal(write.code, 'E_PATH')
  })

  it('returns E_NO_STORE when the store is missing', async t => {
    const store = createFakeStore()
    t.after(() => store.dispose())
    const env = environment({ store, withStore: false })
    assert.equal((await skillWrite({ name: 'a', description: 'b', content: 'c' }, env)).code, 'E_NO_STORE')
    assert.equal((await skillRead({ id: 'a' }, env)).code, 'E_NO_STORE')
    assert.equal((await skillList({}, env)).code, 'E_NO_STORE')
    assert.equal((await skillSearch({ query: 'a' }, env)).code, 'E_NO_STORE')
    assert.equal((await skillAttach({ skillId: 'a', roleId: 'ada' }, env)).code, 'E_NO_STORE')
  })
})
