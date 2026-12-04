/**
 * talk.test.mjs — unit tests for inbox delivery, dedupe, groups and identity.
 *
 *   node --test test/*.test.mjs
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createCtx, createFakeRoles, createFakeStore } from './helpers.mjs'
import {
  cleanText,
  CODES,
  stampOf,
  findRole,
  isDuplicate,
  listRoles,
  loadGroups,
  normalizeGroups,
  roleName,
  PAIR_WINDOW_MS,
  roleState,
  spendTalkBudget,
  talk,
  talkGroup,
  wakeText,
} from '../lib/talk.js'

const roles = [
  { id: 'role-a', name: '阿甲', title: '工程师', templateId: 'engineer' },
  { id: 'role-b', name: '阿乙', title: '产品经理', templateId: 'pm', state: 'offline' },
  { id: 'role-c', name: '阿丙', title: '设计师', templateId: 'designer' },
]

const config = () => ({ dedupeWindowMs: 60_000, wakeMaxChars: 800, defaultGroups: {} })

/**
 * Build one handler environment.
 *
 * @param {object} [options]
 * @param {any} [options.store] store double
 * @param {any} [options.roles] roles double
 * @param {any} [options.state] shared dedupe state
 * @returns {any} environment
 */
function environment({ store = createFakeStore(), roles: rolesDouble = createFakeRoles({ roles }), state = { dedupe: new Map() } } = {}) {
  const ctx = createCtx({ agentSoftwareStore: store, agentSoftwareRoles: rolesDouble })
  return { ctx, store, roles: rolesDouble, state, agent: { id: 'session-1' }, getConfig: config, log: () => {} }
}

describe('talk', () => {
  it('writes the inbox record and wakes the recipient once', async () => {
    const env = environment()
    const result = await talk({ to: 'role-b', message: '  进度如何？  ' }, env)

    assert.equal(result.ok, true)
    assert.equal(result.delivered, true)
    assert.equal(result.to, 'role-b')
    assert.equal(result.toName, '阿乙')

    const inbox = env.store.readJsonl('roles/role-b/inbox.jsonl')
    assert.equal(inbox.length, 1)
    assert.equal(inbox[0].from, 'role-a')
    assert.equal(inbox[0].to, 'role-b')
    assert.equal(inbox[0].message, '进度如何？')
    assert.equal(inbox[0].kind, 'talk')
    assert.equal(env.roles.wakes.length, 1)
    assert.equal(env.roles.wakes[0].id, 'role-b')
    assert.deepEqual(env.roles.wakes[0].text, { title: '来自 阿甲 的消息', body: '进度如何？' })
  })

  it('accepts a unique display name as the recipient', async () => {
    const env = environment()
    const result = await talk({ to: '阿丙', message: '晚上好' }, env)
    assert.equal(result.ok, true)
    assert.equal(result.to, 'role-c')
  })

  it('deduplicates the same body from the same sender inside the window', async () => {
    const env = environment()
    const first = await talk({ to: 'role-b', message: '同样的话' }, env)
    const second = await talk({ to: 'role-b', message: '同样的话' }, env)

    assert.equal(first.ok, true)
    assert.equal(second.ok, true)
    assert.equal(second.duplicate, true)
    assert.equal(env.store.readJsonl('roles/role-b/inbox.jsonl').length, 1)
    assert.equal(env.roles.wakes.length, 1)
  })

  it('deduplicates across a Host restart by scanning the recent inbox tail', async () => {
    const store = createFakeStore()
    store.appendJsonl('roles/role-b/inbox.jsonl', {
      id: 'msg-1',
      ts: new Date().toISOString(),
      kind: 'talk',
      from: 'role-a',
      to: 'role-b',
      message: '重启前说过',
    })
    const env = environment({ store })
    const result = await talk({ to: 'role-b', message: '重启前说过' }, env)
    assert.equal(result.duplicate, true)
    assert.equal(store.readJsonl('roles/role-b/inbox.jsonl').length, 1)
  })

  it('honours dedupeWindowMs = 0 by always delivering', async () => {
    const env = environment()
    env.getConfig = () => ({ dedupeWindowMs: 0, wakeMaxChars: 10, defaultGroups: {} })
    await talk({ to: 'role-b', message: '再来一次' }, env)
    const second = await talk({ to: 'role-b', message: '再来一次' }, env)
    assert.equal(second.duplicate, undefined)
    assert.equal(env.store.readJsonl('roles/role-b/inbox.jsonl').length, 2)
  })

  it('degrades with E_NO_STORE when the store is missing', async () => {
    const ctx = createCtx({ agentSoftwareRoles: createFakeRoles({ roles }) })
    const result = await talk({ to: 'role-b', message: 'hi' }, { ctx, agent: {}, getConfig: config, log: () => {} })
    assert.equal(result.ok, false)
    assert.equal(result.code, CODES.NO_STORE)
  })

  it('reports a refused wake without failing the delivery', async () => {
    const roleService = createFakeRoles({ roles, resolveCaller: () => 'role-a' })
    roleService.wake = () => Promise.reject(Object.assign(new Error('角色在休息'), { code: 'E_ROLE_RESTING' }))
    const env = environment({ roles: roleService })
    const result = await talk({ to: 'role-b', message: '醒醒' }, env)

    assert.equal(result.ok, true)
    assert.equal(result.woken, false)
    assert.equal(result.wakeError.code, 'E_ROLE_RESTING')
    assert.match(result.wakeError.error, /休息/)
    assert.equal(env.store.readJsonl('roles/role-b/inbox.jsonl').length, 1)
  })

  it('degrades with E_NO_ROLE when the caller cannot be mapped', async () => {
    const env = environment({ roles: createFakeRoles({ roles, resolveCaller: () => undefined }) })
    const result = await talk({ to: 'role-b', message: 'hi' }, env)
    assert.equal(result.ok, false)
    assert.equal(result.code, CODES.NO_ROLE)
  })

  it('degrades with E_NO_ROLE when the roles service is missing', async () => {
    const store = createFakeStore()
    const result = await talk({ to: 'role-b', message: 'hi' }, {
      ctx: createCtx({ agentSoftwareStore: store }), agent: {}, getConfig: config, log: () => {},
    })
    assert.equal(result.code, CODES.NO_ROLE)
  })

  it('rejects unknown recipients and self-talk', async () => {
    const env = environment()
    const missing = await talk({ to: 'nobody', message: 'hi' }, env)
    assert.equal(missing.code, CODES.NO_TARGET)
    assert.deepEqual(missing.available, ['role-a', 'role-b', 'role-c'])

    const self = await talk({ to: 'role-a', message: 'hi' }, env)
    assert.equal(self.code, CODES.SELF_TALK)
  })

  it('rejects empty arguments before touching services', async () => {
    const result = await talk({ to: '', message: '   ' }, { ctx: createCtx({}), agent: {} })
    assert.equal(result.code, CODES.BAD_ARGS)
  })
})

describe('talk_group', () => {
  it('seeds groups.json from config and fans out to every member but the sender', async () => {
    const env = environment()
    env.getConfig = () => ({
      dedupeWindowMs: 60_000,
      wakeMaxChars: 800,
      defaultGroups: { team: { members: ['role-a', 'role-b', 'role-c'], description: '全员' } },
    })

    const result = await talkGroup({ group: 'team', message: '周会改到三点' }, env)
    assert.equal(result.ok, true)
    assert.deepEqual(result.delivered, ['role-b', 'role-c'])
    assert.deepEqual(result.duplicates, [])
    assert.deepEqual(result.missing, [])
    assert.equal(env.store.readJsonl('roles/role-a/inbox.jsonl').length, 0)
    assert.equal(env.store.readJsonl('roles/role-b/inbox.jsonl').length, 1)
    assert.equal(env.store.readJsonl('roles/role-c/inbox.jsonl').length, 1)

    const groups = env.store.readJson('groups.json')
    assert.deepEqual(groups.groups.team.members, ['role-a', 'role-b', 'role-c'])
  })

  it('reports unknown groups with the available names', async () => {
    const env = environment()
    env.getConfig = () => ({ dedupeWindowMs: 60_000, wakeMaxChars: 800, defaultGroups: { team: { members: [] } } })
    const result = await talkGroup({ group: 'nope', message: 'hi' }, env)
    assert.equal(result.ok, false)
    assert.equal(result.code, CODES.NO_GROUP)
    assert.deepEqual(result.available, ['team'])
  })

  it('lists members that no longer exist and deduplicates repeats per member', async () => {
    const env = environment()
    env.getConfig = () => ({ dedupeWindowMs: 60_000, wakeMaxChars: 800, defaultGroups: { team: { members: ['role-b', 'ghost'] } } })
    const first = await talkGroup({ group: 'team', message: '同步一下' }, env)
    assert.deepEqual(first.delivered, ['role-b'])
    assert.deepEqual(first.missing, ['ghost'])

    const second = await talkGroup({ group: 'team', message: '同步一下' }, env)
    assert.deepEqual(second.delivered, [])
    assert.deepEqual(second.duplicates, ['role-b'])
  })

  it('keeps an existing groups.json untouched', async () => {
    const store = createFakeStore()
    store.writeJson('groups.json', { groups: { custom: { members: ['role-c'], description: '手写' } } })
    const env = environment({ store })
    env.getConfig = () => ({ dedupeWindowMs: 60_000, wakeMaxChars: 800, defaultGroups: { team: { members: ['role-a'] } } })

    const result = await talkGroup({ group: 'custom', message: 'hello' }, env)
    assert.deepEqual(result.delivered, ['role-c'])
    assert.deepEqual(store.readJson('groups.json').groups, { custom: { members: ['role-c'], description: '手写' } })
  })
})

describe('list_roles', () => {
  it('marks the caller and exposes title and state', () => {
    const env = environment()
    const result = listRoles({}, env)
    assert.equal(result.ok, true)
    assert.equal(result.me, 'role-a')
    assert.equal(result.count, 3)
    assert.deepEqual(result.roles[1], { id: 'role-b', name: '阿乙', title: '产品经理', group: '', state: 'offline' })
  })

  it('degrades with E_NO_ROLE without the roles service', () => {
    const result = listRoles({}, { ctx: createCtx({}) })
    assert.equal(result.code, CODES.NO_ROLE)
  })
})

describe('helpers', () => {
  it('normalizes both groups.json shapes', () => {
    assert.deepEqual(normalizeGroups({ groups: { a: { members: ['x', 'x', 'y'] } } }).a.members, ['x', 'y'])
    assert.deepEqual(normalizeGroups({ b: { members: ['z'] } }).b.members, ['z'])
    assert.deepEqual(normalizeGroups(null), {})
  })

  it('finds roles by id first and only by a unique name', () => {
    const rolesDouble = createFakeRoles({
      roles: [...roles, { id: 'role-d', name: '阿甲' }],
    })
    assert.equal(findRole(rolesDouble, 'role-b')?.id, 'role-b')
    assert.equal(findRole(rolesDouble, '阿丙')?.id, 'role-c')
    assert.equal(findRole(rolesDouble, '阿甲'), undefined)
  })

  it('bounds text and wake summaries', () => {
    assert.equal(cleanText('  a  '), 'a')
    assert.equal(cleanText(42), '')
    assert.deepEqual(wakeText({ from: 'role-a', fromName: '阿甲', message: 'x'.repeat(10) }, 4), {
      title: '来自 阿甲 的消息',
      body: 'xxxx…（完整内容见收件箱）',
    })
    assert.deepEqual(wakeText({ from: 'role-a', fromName: '阿甲', message: '短' }, 10), {
      title: '来自 阿甲 的消息',
      body: '短',
    })
  })

  it('exposes tolerant role field helpers', () => {
    assert.equal(roleName({ profile: { name: '小名' } }), '小名')
    assert.equal(roleState({ profile: { state: 'resting' } }), 'resting')
    assert.equal(roleState({}), 'unknown')
  })

  it('loadGroups degrades to defaults when readJson throws', () => {
    const store = createFakeStore()
    store.readJson = () => { throw new Error('boom') }
    const groups = loadGroups(store, { defaultGroups: { fallback: { members: ['role-a'] } } })
    assert.deepEqual(groups.fallback.members, ['role-a'])
  })

  it('stampOf prefers the company clock', () => {
    const clock = { now: () => ({ date: '2026-01-02', time: '03:04', iso: '2026-01-02T03:04:00.000Z' }) }
    const stamped = stampOf(createCtx({ companyClock: clock }))
    assert.deepEqual(stamped, { at: '2026-01-02T03:04:00.000Z', date: '2026-01-02', time: '03:04' })
    const real = stampOf(createCtx({}))
    assert.match(real.date, /^\d{4}-\d{2}-\d{2}$/)
    assert.match(real.time, /^\d{2}:\d{2}$/)
  })

  it('isDuplicate tolerates a store without readJsonl', () => {
    assert.equal(isDuplicate(new Map(), { readJson: () => undefined }, { to: 'role-a', from: 'role-b', message: 'x' }, 'k', 1000, Date.now()), false)
  })
})

describe('talk budget (role-to-role ack loops)', () => {
  it('spendTalkBudget allows `limit` messages then refuses, and the window slides', () => {
    const state = { dedupe: new Map() }
    const now = Date.parse('2026-12-01T12:00:00.000Z')
    for (let index = 0; index < 12; index += 1) {
      const verdict = spendTalkBudget(state, 'qa', 'pm', 12, now + index)
      assert.equal(verdict.allowed, true, `message ${index + 1} must be allowed`)
    }
    const blocked = spendTalkBudget(state, 'qa', 'pm', 12, now + 20)
    assert.equal(blocked.allowed, false)
    assert.equal(blocked.count, 12)
    // One hour later the window has slid past the old messages.
    const later = spendTalkBudget(state, 'qa', 'pm', 12, now + PAIR_WINDOW_MS + 100)
    assert.equal(later.allowed, true)
    assert.equal(later.count, 1)
    // limit 0 disables the guard.
    assert.equal(spendTalkBudget(state, 'qa', 'pm', 0, now).allowed, true)
  })

  it('talk returns E_TALK_LIMIT instead of writing a 13th acknowledgement', async () => {
    const env = environment()
    env.getConfig = () => ({ ...config(), maxPerPairPerHour: 3 })
    for (let index = 0; index < 3; index += 1) {
      const ok = await talk({ to: 'role-b', message: `第 ${index} 次确认` }, env)
      assert.equal(ok.ok, true)
    }
    const blocked = await talk({ to: 'role-b', message: '第 4 次确认' }, env)
    assert.equal(blocked.ok, false)
    assert.equal(blocked.code, 'E_TALK_LIMIT')
    assert.match(blocked.error, /不要再互相确认/)
    const inbox = env.store.readJsonl('roles/role-b/inbox.jsonl')
    assert.equal(inbox.length, 3, 'a refused message must not be written')
    assert.equal(env.roles.wakes.length, 3, 'a refused message must not wake anyone')
  })

  it('the budget is per pair, not global', async () => {
    const env = environment()
    env.getConfig = () => ({ ...config(), maxPerPairPerHour: 1 })
    assert.equal((await talk({ to: 'role-b', message: 'A→B' }, env)).ok, true)
    assert.equal((await talk({ to: 'role-c', message: 'A→C' }, env)).ok, true)
    assert.equal((await talk({ to: 'role-b', message: 'A→B again' }, env)).code, 'E_TALK_LIMIT')
  })
})

describe('inbox single-write (A1)', () => {
  it('one talk adds exactly one inbox record, with from and both clocks', async () => {
    const env = environment()
    const before = env.store.readJsonl('roles/role-b/inbox.jsonl').length
    const result = await talk({ to: 'role-b', message: '评审请回：方案 A 还是 B？' }, env)
    assert.equal(result.ok, true)
    const inbox = env.store.readJsonl('roles/role-b/inbox.jsonl')
    assert.equal(inbox.length, before + 1, 'talk must not also write a kind=task copy')
    assert.equal(inbox.at(-1).kind, 'talk')
    assert.equal(inbox.at(-1).from, 'role-a')
    assert.equal(typeof inbox.at(-1).atVirtual, 'string')
    assert.equal(typeof inbox.at(-1).at, 'string')
    // The wake itself must not append another record.
    assert.equal(env.roles.wakes.length, 1)
    assert.deepEqual(env.roles.wakes[0].options, { skipInbox: true })
  })
})

describe('group semantics on talk records (upstream parity)', () => {
  it('records fromGroup/toGroup/sameGroup', async () => {
    const env = environment()
    // Give the fake roles a group so the record can carry it.
    env.roles.list = () => ([
      { id: 'role-a', name: '阿甲', group: 'Frontend Development Group' },
      { id: 'role-b', name: '阿乙', group: 'Frontend Development Group' },
      { id: 'role-c', name: '阿丙', group: 'Testing Group' },
    ])
    env.roles.get = id => env.roles.list().find(role => role.id === id)
    const inside = await talk({ to: 'role-b', message: '组内同步' }, env)
    assert.equal(inside.ok, true)
    const recordIn = env.store.readJsonl('roles/role-b/inbox.jsonl').at(-1)
    assert.equal(recordIn.fromGroup, 'Frontend Development Group')
    assert.equal(recordIn.toGroup, 'Frontend Development Group')
    assert.equal(recordIn.sameGroup, true)

    const across = await talk({ to: 'role-c', message: '跨组同步' }, env)
    assert.equal(across.ok, false)
    assert.equal(across.code, 'E_CROSS_GROUP')
    assert.equal(across.fromGroup, 'Frontend Development Group')
    assert.equal(across.toGroup, 'Testing Group')
    assert.equal(env.store.readJsonl('roles/role-c/inbox.jsonl').length, 0)
  })
})
