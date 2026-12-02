/**
 * hr.test.mjs — normal, error, and permission paths for the HR handlers.
 *
 * Every test uses a real temporary store and a roles double; nothing starts DSH,
 * a subagent session, or a network connection.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { authorize, fireRole, hireRole, listJobTemplates, listRoster, readHistory, setting } from '../lib/hr.js'
import { createFakeRoles, createFakeStore, environment, makeRole } from './helpers.mjs'

/**
 * Build an environment and clean up its temporary root afterwards.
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

describe('hire_role', () => {
  it('hires through roles.hire() and writes an audit line', async t => {
    const env = fixture(t)
    const result = await hireRole({ templateId: 'architect', name: 'Ada' }, env)
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.roleId, 'hired-1')
    assert.equal(result.template.id, 'architect')
    assert.equal(result.session.id, 'session-hired-1')
    assert.equal(result.via, 'human')
    assert.equal(env.roles.calls.hire.length, 1)
    assert.equal(env.roles.calls.hire[0].options.strictSession, true)
    assert.equal(env.roles.calls.hire[0].options.parent.id, 'human-root')

    const audit = env.store.readJsonl('hr/roster.jsonl')
    assert.equal(audit.length, 1)
    assert.equal(audit[0].action, 'hire')
    assert.equal(audit[0].roleId, 'hired-1')
    assert.equal(audit[0].via, 'human')
  })

  it('rejects an unknown template and an empty templateId', async t => {
    const env = fixture(t)
    const unknown = await hireRole({ templateId: 'nope' }, env)
    assert.equal(unknown.ok, false)
    assert.equal(unknown.code, 'E_UNKNOWN_TEMPLATE')

    const empty = await hireRole({}, env)
    assert.equal(empty.code, 'E_UNKNOWN_TEMPLATE')
  })

  it('refuses a role session by default (no self-expansion)', async t => {
    const env = fixture(t)
    const result = await hireRole({ templateId: 'architect' }, { ...env, agent: { id: 'session-ada' } })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'E_ROLE_CALLER')
    assert.equal(env.roles.calls.hire.length, 0, 'a refused hire must not reach roles.hire()')
  })

  it('allows a configured recruiter template and reports via=recruiter', async t => {
    const store = createFakeStore()
    t.after(() => store.dispose())
    const roles = createFakeRoles({
      store,
      roles: [makeRole({ id: 'hr', templateId: 'HR', name: 'Hu', sessionId: 'session-hr' })],
    })
    const env = environment({
      store,
      roles,
      agent: { id: 'session-hr' },
      config: { recruiterTemplates: ['HR'] },
    })
    const result = await hireRole({ templateId: 'qa_engineer', name: 'Eve' }, env)
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.via, 'recruiter')
    assert.equal(result.hiredBy, 'hr')
  })

  it('rejects a half-configured model route', async t => {
    const env = fixture(t)
    const result = await hireRole({ templateId: 'architect', model: 'x' }, env)
    assert.equal(result.ok, false)
    assert.equal(result.code, 'E_CONFIG')
  })

  it('maps a session-start failure and keeps the registered role id', async t => {
    const store = createFakeStore()
    t.after(() => store.dispose())
    const roles = {
      ...createFakeRoles({ store }),
      async hire(templateId, options) {
        const error = new Error('没有 subagents 服务')
        error.code = 'E_NO_SUBAGENTS'
        error.details = { roleId: 'ada', templateId }
        options.parent = undefined
        throw error
      },
    }
    const env = environment({ store, roles, config: {} })
    const result = await hireRole({ templateId: 'architect', name: 'Ada' }, env)
    assert.equal(result.ok, false)
    assert.equal(result.code, 'E_NO_SUBAGENTS')
    assert.equal(result.roleId, 'ada')
    const audit = store.readJsonl('hr/roster.jsonl')
    assert.equal(audit[0].result, 'session-failed')
  })
})

describe('fire_role', () => {
  it('retires, archives, journals, and audits the employee', async t => {
    const env = fixture(t)
    const result = await fireRole({ roleId: 'ada', reason: '项目结束' }, env)
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.retired, true)
    assert.equal(result.session.released, true)
    assert.equal(result.purged, false)
    assert.equal(env.roles.calls.retire[0], 'ada')
    assert.ok(result.archive?.startsWith('hr/retired/ada-'), result.archive)
    assert.equal(env.store.exists(result.archive), true)
    assert.equal(env.store.exists('journals/2026-11-27/ada.md'), true)

    const archive = env.store.readJson(result.archive, null)
    assert.equal(archive.roleId, 'ada')
    assert.equal(archive.reason, '项目结束')
    assert.equal(archive.snapshot.profile, null, 'missing profile is archived as null, not fatal')

    const audit = env.store.readJsonl('hr/roster.jsonl')
    assert.equal(audit.at(-1).action, 'fire')
    assert.equal(audit.at(-1).roleId, 'ada')
  })

  it('refuses self-dismissal', async t => {
    const env = fixture(t, { agent: { id: 'session-ada' } })
    const result = await fireRole({ roleId: 'ada' }, env)
    assert.equal(result.ok, false)
    assert.equal(result.code, 'E_SELF')
    assert.equal(env.roles.calls.retire.length, 0)
  })

  it('refuses a non-recruiter role', async t => {
    const env = fixture(t)
    const roles = createFakeRoles({ store: env.store, roles: [makeRole(), makeRole({ id: 'eve', name: 'Eve', templateId: 'qa_engineer', sessionId: 'session-eve' })] })
    const scoped = environment({ store: env.store, roles, agent: { id: 'session-ada' } })
    const result = await fireRole({ roleId: 'eve' }, scoped)
    assert.equal(result.ok, false)
    assert.equal(result.code, 'E_FORBIDDEN')
    assert.equal(roles.calls.retire.length, 0)
  })

  it('protects the CEO template', async t => {
    const env = fixture(t)
    const roles = createFakeRoles({ store: env.store, roles: [makeRole({ id: 'ceo', name: 'Boss', templateId: 'CEO', sessionId: 'session-ceo' })] })
    const scoped = environment({ store: env.store, roles, config: { protectedTemplates: ['CEO'] } })
    const result = await fireRole({ roleId: 'ceo' }, scoped)
    assert.equal(result.ok, false)
    assert.equal(result.code, 'E_PROTECTED')
  })

  it('reports unknown, already-retired, and malformed role ids', async t => {
    const env = fixture(t)
    const unknown = await fireRole({ roleId: 'nobody' }, env)
    assert.equal(unknown.code, 'E_ROLE_NOT_FOUND')

    const roles = createFakeRoles({ store: env.store, roles: [makeRole({ id: 'old', retired: true, sessionId: null })] })
    const scoped = environment({ store: env.store, roles })
    const retired = await fireRole({ roleId: 'old' }, scoped)
    assert.equal(retired.code, 'E_ROLE_RETIRED')

    const malformed = await fireRole({ roleId: '../etc' }, env)
    assert.equal(malformed.code, 'E_BAD_ARGS')
    const empty = await fireRole({}, env)
    assert.equal(empty.code, 'E_BAD_ARGS')
  })

  it('purges the role directory while keeping the archive and journal', async t => {
    const env = fixture(t)
    await env.store.writeJson('roles/ada/profile.json', { id: 'ada', name: 'Ada', templateId: 'architect' })
    const result = await fireRole({ roleId: 'ada', purge: true }, env)
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.purged, true)
    assert.equal(env.store.exists('roles/ada'), false)
    assert.equal(env.store.exists(result.archive), true)
    assert.equal(env.store.exists('journals/2026-11-27/ada.md'), true)
  })
})

describe('list_roster', () => {
  it('is readable by the human main session and shows active roles', async t => {
    const env = fixture(t)
    await env.store.writeJson('roles/ada/profile.json', { id: 'ada' })
    const result = await listRoster({}, env)
    assert.equal(result.ok, true)
    assert.equal(result.count, 1)
    assert.equal(result.roles[0].id, 'ada')
    assert.equal(result.roles[0].state, 'idle')
  })

  it('filters by state, group, and retired inclusion', async t => {
    const env = fixture(t)
    const roles = createFakeRoles({
      store: env.store,
      roles: [
        makeRole(),
        makeRole({ id: 'eve', name: 'Eve', templateId: 'qa_engineer', group: 'Quality Group', state: 'working', sessionId: 'session-eve' }),
        makeRole({ id: 'old', name: 'Old', retired: true, sessionId: null }),
      ],
    })
    const scoped = environment({ store: env.store, roles })
    const working = await listRoster({ state: 'working' }, scoped)
    assert.deepEqual(working.roles.map(role => role.id), ['eve'])

    const quality = await listRoster({ group: 'quality group' }, scoped)
    assert.deepEqual(quality.roles.map(role => role.id), ['eve'])

    const withRetired = await listRoster({ includeRetired: true }, scoped)
    assert.equal(withRetired.count, 3)

    const limited = await listRoster({ limit: 1 }, scoped)
    assert.equal(limited.count, 1)

    const invalid = await listRoster({ state: 'sleeping' }, scoped)
    assert.equal(invalid.code, 'E_BAD_ARGS')
    const invalidLimit = await listRoster({ limit: 0 }, scoped)
    assert.equal(invalidLimit.code, 'E_BAD_ARGS')
  })
})

describe('list_job_templates', () => {
  it('lists selection fields and supports detail, keyword, and group filters', async t => {
    const env = fixture(t)
    const brief = await listJobTemplates({}, env)
    assert.equal(brief.ok, true)
    assert.equal(brief.count, 4)
    assert.equal('responsibilities' in brief.templates[0], false)

    const detail = await listJobTemplates({ detail: true }, env)
    assert.equal(detail.templates[0].responsibilities.length > 0, true)
    assert.ok(Array.isArray(detail.templates[0].defaultTools))

    const keyword = await listJobTemplates({ keyword: '测试' }, env)
    assert.deepEqual(keyword.templates.map(template => template.id), ['qa_engineer'])

    const group = await listJobTemplates({ group: 'leadership group' }, env)
    assert.deepEqual(group.templates.map(template => template.id).sort(), ['CEO', 'HR'])

    const limited = await listJobTemplates({ limit: 1 }, env)
    assert.equal(limited.count, 1)
    const invalid = await listJobTemplates({ limit: 9999 }, env)
    assert.equal(invalid.code, 'E_BAD_ARGS')
  })
})

describe('degradation and audit', () => {
  it('returns E_NO_STORE / E_NO_ROLE when services are missing', async t => {
    const store = createFakeStore()
    t.after(() => store.dispose())
    const noStore = environment({ withStore: false, roles: createFakeRoles({ store }) })
    assert.equal((await hireRole({ templateId: 'architect' }, noStore)).code, 'E_NO_STORE')
    assert.equal((await listRoster({}, noStore)).code, 'E_NO_STORE')
    assert.equal((await listJobTemplates({}, noStore)).code, 'E_NO_STORE')

    const noRoles = environment({ store, withRoles: false })
    assert.equal((await hireRole({ templateId: 'architect' }, noRoles)).code, 'E_NO_ROLE')
    assert.equal((await fireRole({ roleId: 'ada' }, noRoles)).code, 'E_NO_ROLE')
    assert.equal((await listRoster({}, noRoles)).code, 'E_NO_ROLE')
  })

  it('readHistory returns newest first and tolerates an empty log', async t => {
    const env = fixture(t)
    assert.deepEqual(readHistory(env.store), [])
    await hireRole({ templateId: 'architect', name: 'Ada' }, env)
    await hireRole({ templateId: 'qa_engineer', name: 'Eve' }, env)
    const history = readHistory(env.store, 10)
    assert.equal(history.length, 2)
    assert.equal(history[0].roleId, 'hired-2')
    assert.equal(history[1].roleId, 'hired-1')
  })
})


describe('reactive config (real DSH passes getter-wrapped values)', () => {
  const roles = {
    resolveCaller: () => 'HR',
    get: id => (id === 'HR' ? { id: 'HR', templateId: 'HR', retired: false } : undefined),
  }

  it('a wrapped recruiterTemplates still authorizes the HR role', () => {
    const config = { recruiterTemplates: { get: () => ['HR'] } }
    const result = authorize({ store: {}, roles, agent: { id: 'x' }, config }, 'hire')
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.via, 'recruiter')
  })

  it('an unwrapped empty list still refuses', () => {
    const result = authorize({ store: {}, roles, agent: { id: 'x' }, config: { recruiterTemplates: [] } }, 'hire')
    assert.equal(result.ok, false)
    assert.equal(result.code, 'E_ROLE_CALLER')
  })

  it('setting() unwraps `.get()` and passes plain values through', () => {
    assert.deepEqual(setting({ get: () => ['HR'] }), ['HR'])
    assert.deepEqual(setting(['HR']), ['HR'])
    assert.equal(setting(undefined), undefined)
  })
})
