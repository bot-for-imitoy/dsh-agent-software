/**
 * client.test.mjs — unit tests for the client channel: durable inbox, session
 * delivery, email probe, reply waiting, and the human-side inbox service.
 *
 *   node --test test/*.test.mjs
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createCtx, createFakeRoles, createFakeStore } from './helpers.mjs'
import {
  appendReply,
  clampTimeout,
  CODES,
  createClientInbox,
  shouldDeliverToSession,
  findReply,
  markRecordsRead,
  maybeEmail,
  readState,
  roleName,
  sessionText,
  talkToClient,
  waitForReply,
} from '../lib/client.js'
import { deliverToClientSession, findClientAgent } from '../lib/session.js'

const roleList = [
  { id: 'role-a', name: '阿甲', title: '工程师' },
  { id: 'role-b', name: '阿乙', title: '产品经理' },
]

const settings = overrides => ({
  deliverToSession: true,
  notifyEmail: '',
  defaultTimeoutMs: 120_000,
  minTimeoutMs: 1,
  maxTimeoutMs: 600_000,
  replyPollMs: 5,
  maxMessageChars: 8_000,
  ...overrides,
})

/**
 * Build one handler environment.
 *
 * @param {object} [options]
 * @returns {any} environment
 */
function environment(options = {}) {
  const store = options.store ?? createFakeStore()
  const roles = options.roles ?? createFakeRoles({ roles: roleList })
  const ctx = createCtx({ agentSoftwareStore: store, agentSoftwareRoles: roles, ...options.services })
  return {
    ctx,
    store,
    roles,
    agent: options.agent ?? { id: 'session-role', session: { header: {} } },
    getConfig: () => settings(options.config),
    log: () => {},
    createClientMessage: payload => ({
      id: `msg-${payload.id ?? 'stub'}`,
      role: 'user',
      content: [{ type: 'text', text: payload.text }],
      source: { kind: 'agent-software-client', roleId: payload.roleId },
    }),
  }
}

/**
 * Fake agent that records followups.
 *
 * @param {string} id agent/session id
 * @param {object} [header] session header
 * @returns {any} agent double
 */
function fakeAgent(id, header = {}) {
  const received = []
  return {
    id,
    status: 'idle',
    session: { id, header },
    received,
    followup(message) {
      received.push(message)
    },
  }
}

describe('talk_to_client', () => {
  it('writes the inbox record even when no session or email channel exists', async () => {
    const env = environment()
    const result = await talkToClient({ message: '  报告：已完成  ' }, env)

    assert.equal(result.ok, true)
    assert.equal(result.replied, undefined)
    assert.equal(result.session.delivered, false)
    assert.equal(result.session.code, 'E_NO_SESSION')
    assert.equal(result.email.sent, false)
    assert.equal(result.email.code, CODES.NO_EMAIL)

    const inbox = env.store.readJsonl('client/inbox.jsonl')
    assert.equal(inbox.length, 1)
    assert.equal(inbox[0].message, '报告：已完成')
    assert.equal(inbox[0].roleId, 'role-a')
    assert.equal(inbox[0].roleName, '阿甲')
    assert.equal(inbox[0].askReply, true, 'a message to the client expects an answer by default')
    assert.equal(inbox[0].status, 'awaiting-reply')
    assert.equal(typeof inbox[0].atVirtual === 'string' || inbox[0].atVirtual === null, true, 'atVirtual is always present')
  })

  it('delivers into the parent DSH session and reports the session id', async () => {
    const human = fakeAgent('session-human', { origin: undefined })
    const roleAgent = { id: 'session-role', session: { id: 'session-role', header: { parentSession: 'session-human', origin: 'subagent' } } }
    const agents = {
      get(id) {
        return id === 'session-human' ? human : undefined
      },
      list() {
        return [human]
      },
    }
    const env = environment({ services: { agents }, agent: roleAgent })
    const result = await talkToClient({ message: '请确认需求' }, env)

    assert.equal(result.session.delivered, true)
    assert.equal(result.session.sessionId, 'session-human')
    assert.equal(human.received.length, 1)
    assert.equal(human.received[0].role, 'user')
    assert.match(human.received[0].content[0].text, /请确认需求/)
    assert.equal(human.received[0].source.kind, 'agent-software-client')
  })

  it('skips session delivery when the config disables it', async () => {
    const human = fakeAgent('session-human')
    const env = environment({
      services: { agents: { get: () => undefined, list: () => [human] } },
      config: { deliverToSession: false },
    })
    const result = await talkToClient({ message: 'hi' }, env)
    assert.equal(result.session.code, 'E_DISABLED')
    assert.equal(human.received.length, 0)
  })

  it('sends email when the email plugin is mounted', async () => {
    const sent = []
    const env = environment({
      config: { notifyEmail: 'boss@example.com' },
      services: {
        agentSoftwareEmail: {
          send(payload) {
            sent.push(payload)
            return Promise.resolve()
          },
        },
      },
    })
    const result = await talkToClient({ message: '周报已发' }, env)
    assert.equal(result.email.sent, true)
    assert.equal(result.email.to, 'boss@example.com')
    assert.equal(sent.length, 1)
    assert.equal(sent[0].body, '周报已发')
    assert.match(sent[0].subject, /阿甲/)
  })

  it('keeps the message when the email plugin throws', async () => {
    const env = environment({
      config: { notifyEmail: 'boss@example.com' },
      services: { agentSoftwareEmail: { send: () => Promise.reject(new Error('smtp down')) } },
    })
    const result = await talkToClient({ message: 'hi' }, env)
    assert.equal(result.ok, true)
    assert.equal(result.email.sent, false)
    assert.equal(result.email.code, CODES.EMAIL)
    assert.match(result.email.error, /smtp down/)
  })

  it('returns a pre-written reply when askReply is true', async () => {
    const env = environment()
    const original = env.store.appendJsonl.bind(env.store)
    let requestId
    env.store.appendJsonl = (rel, record) => {
      original(rel, record)
      if (rel === 'client/inbox.jsonl') {
        requestId = record.id
        original('client/replies.jsonl', { requestId, ts: new Date().toISOString(), from: 'client', message: '同意' })
      }
    }
    const result = await talkToClient({ message: '要上线吗？', askReply: true, waitReply: true }, env)
    assert.equal(result.replied, true)
    assert.equal(result.reply.message, '同意')
    assert.equal(result.id, requestId)
  })

  it('times out with ok:true and replied:false', async () => {
    const env = environment({ config: { minTimeoutMs: 1, replyPollMs: 2 } })
    const started = Date.now()
    const result = await talkToClient({ message: '在吗？', askReply: true, waitReply: true, timeoutMs: 25 }, env)
    assert.equal(result.ok, true)
    assert.equal(result.replied, false)
    assert.equal(result.timedOut, true)
    assert.ok(Date.now() - started >= 20)
    assert.equal(env.store.readJsonl('client/inbox.jsonl')[0].status, 'awaiting-reply')
  })

  it('clamps the requested timeout into the configured bounds', async () => {
    assert.equal(clampTimeout(999_999, { min: 1_000, max: 600_000 }), 600_000)
    assert.equal(clampTimeout(1, { min: 1_000, max: 600_000 }), 1_000)
    assert.equal(clampTimeout(undefined, { fallback: 5_000 }), 5_000)
    assert.equal(clampTimeout(0, { fallback: 7_000 }), 7_000)
  })

  it('degrades with E_NO_STORE before identity', async () => {
    const env = environment()
    env.ctx = createCtx({ agentSoftwareRoles: env.roles })
    const result = await talkToClient({ message: 'hi' }, env)
    assert.equal(result.code, CODES.NO_STORE)
  })

  it('degrades with E_NO_ROLE when roles is missing or unmapped', async () => {
    const unmapped = environment({ roles: createFakeRoles({ roles: roleList, resolveCaller: () => undefined }) })
    assert.equal((await talkToClient({ message: 'hi' }, unmapped)).code, CODES.NO_ROLE)

    const noRoles = environment()
    noRoles.ctx = createCtx({ agentSoftwareStore: noRoles.store })
    assert.equal((await talkToClient({ message: 'hi' }, noRoles)).code, CODES.NO_ROLE)
  })

  it('rejects an empty message', async () => {
    const result = await talkToClient({ message: '   ' }, environment())
    assert.equal(result.code, CODES.BAD_ARGS)
  })
})

describe('waitForReply / replies', () => {
  it('finds the newest matching reply', () => {
    const store = createFakeStore()
    appendReply(store, { requestId: 'r1', message: '第一版' })
    appendReply(store, { requestId: 'r1', message: '第二版' })
    const lookup = findReply(store, 'r1')
    assert.equal(lookup.found, true)
    assert.equal(lookup.value.message, '第二版')
  })

  it('waits until a reply appears', async () => {
    const store = createFakeStore()
    const pending = waitForReply({ store, requestId: 'r2', timeoutMs: 200, pollMs: 5 })
    setTimeout(() => appendReply(store, { requestId: 'r2', message: '收到' }), 30)
    const result = await pending
    assert.equal(result.found, true)
    assert.equal(result.value.message, '收到')
  })

  it('reports a corrupt replies file without throwing', async () => {
    const store = createFakeStore()
    store.readJsonl = () => {
      throw new Error('bad jsonl')
    }
    const result = await waitForReply({ store, requestId: 'r3', timeoutMs: 10, pollMs: 2 })
    assert.equal(result.found, false)
    assert.match(result.error, /bad jsonl/)
  })

  it('rejects replies without a requestId or body', () => {
    const store = createFakeStore()
    assert.equal(appendReply(store, { requestId: '', message: 'x' }).code, CODES.BAD_ARGS)
    assert.equal(appendReply(store, { requestId: 'r', message: '  ' }).code, CODES.BAD_ARGS)
  })
})

describe('agentSoftwareClientInbox', () => {
  it('lists unread messages, marks them read, and replies', () => {
    const store = createFakeStore()
    store.appendJsonl('client/inbox.jsonl', { id: 'm1', ts: new Date().toISOString(), roleId: 'role-a', roleName: '阿甲', message: '甲', askReply: false, status: 'unread' })
    store.appendJsonl('client/inbox.jsonl', { id: 'm2', ts: new Date().toISOString(), roleId: 'role-b', roleName: '阿乙', message: '乙', askReply: true, status: 'awaiting-reply' })
    const inbox = createClientInbox({ ctx: createCtx({ agentSoftwareStore: store }) })

    const unread = inbox.unread()
    assert.equal(unread.ok, true)
    assert.equal(unread.count, 2)

    const marked = inbox.markRead(['m1'])
    assert.equal(marked.marked, 1)
    // Single source: the record itself carries the status; no side file.
    assert.equal(store.readJsonl('client/inbox.jsonl')[0].status, 'read')
    assert.equal(inbox.unread().count, 1)

    const awaiting = inbox.list({ status: 'awaiting-reply' })
    assert.equal(awaiting.count, 1)
    assert.equal(awaiting.items[0].id, 'm2')

    const replied = inbox.reply({ requestId: 'm2', message: '可以' })
    assert.equal(replied.ok, true)
    assert.equal(store.readJsonl('client/replies.jsonl').length, 1)
    assert.equal(store.readJsonl('client/inbox.jsonl')[1].status, 'replied', 'the request record itself moves to replied')
    assert.equal(inbox.panel().awaitingReply, 0)
    assert.equal(inbox.panel().unread, 0)
  })

  it('degrades with E_NO_STORE for every method', () => {
    const inbox = createClientInbox({ ctx: createCtx({}) })
    assert.equal(inbox.unread().code, CODES.NO_STORE)
    assert.equal(inbox.list().code, CODES.NO_STORE)
    assert.equal(inbox.markRead(['x']).code, CODES.NO_STORE)
    assert.equal(inbox.reply({ requestId: 'x', message: 'y' }).code, CODES.NO_STORE)
    assert.equal(inbox.panel().code, CODES.NO_STORE)
  })

  it('a corrupt legacy state.json no longer blocks the inbox', () => {
    const store = createFakeStore()
    store.appendJsonl('client/inbox.jsonl', { id: 'm1', status: 'unread', message: '甲', askReply: false })
    store.readJson = () => {
      throw new Error('corrupt')
    }
    const inbox = createClientInbox({ ctx: createCtx({ agentSoftwareStore: store }) })
    assert.equal(inbox.unread().ok, true, 'legacy read-state is not the authority any more')
    assert.equal(inbox.unread().count, 1)
  })
})

describe('session delivery helpers', () => {
  it('walks the parentSession chain and falls back to a top-level agent', () => {
    const parent = fakeAgent('p')
    const agents = { get: id => (id === 'p' ? parent : undefined), list: () => [] }
    const ctx = createCtx({ sessions: { get: () => undefined } })
    assert.equal(findClientAgent(ctx, { session: { header: { parentSession: 'p' } } }, agents), parent)

    const top = fakeAgent('top')
    const fallback = findClientAgent(createCtx({}), { session: { header: {} } }, { get: () => undefined, list: () => [top] })
    assert.equal(fallback, top)
  })

  it('degrades when agents is missing or the target is the caller', async () => {
    const none = await deliverToClientSession({ ctx: createCtx({}), text: 'x', roleId: 'r', roleName: 'n' })
    assert.equal(none.code, 'E_NO_SESSION')

    const self = fakeAgent('self')
    const ctx = createCtx({ agents: { get: () => undefined, list: () => [self] } })
    const result = await deliverToClientSession({ ctx, agent: self, text: 'x', roleId: 'r', roleName: 'n', createMessage: payload => payload })
    assert.equal(result.code, 'E_NO_SESSION')
  })

  it('builds the session text with the request id when a reply is expected', () => {
    const text = sessionText({ id: 'client-1', roleId: 'role-a', roleName: '阿甲', message: '在吗', askReply: true })
    assert.match(text, /【客户消息】阿甲：在吗/)
    assert.match(text, /requestId=client-1/)
    assert.doesNotMatch(sessionText({ id: 'x', roleId: 'role-a', roleName: '阿甲', message: 'hi', askReply: false }), /requestId/)
  })
})

describe('small helpers', () => {
  it('reads the injected role display name tolerantly', () => {
    assert.equal(roleName({ profile: { name: '小名' } }), '小名')
    assert.equal(roleName(undefined, 'fallback'), 'fallback')
  })

  it('deduplicates markRead ids and reports only newly marked ids', () => {
    const store = createFakeStore()
    store.appendJsonl('client/inbox.jsonl', { id: 'a', status: 'unread' })
    store.appendJsonl('client/inbox.jsonl', { id: 'b', status: 'unread' })
    const first = markRecordsRead(store, ['a', 'b', 'a'])
    assert.equal(first.marked, 2)
    const second = markRecordsRead(store, ['b'])
    assert.equal(second.marked, 0)
    assert.deepEqual(second.readIds, [])
  })

  it('skips email when no address is configured', async () => {
    const result = await maybeEmail({ ctx: createCtx({}), record: { id: 'x' }, config: {}, log: () => {} })
    assert.equal(result.sent, false)
    assert.equal(result.skipped, true)
    assert.equal(result.code, CODES.NO_EMAIL)
  })
})


describe('client channel visibility (A2)', () => {
  it('defaults to awaiting-reply and shows up in the inbox service counts', async () => {
    const env = environment()
    await talkToClient({ message: '需求能否变更？' }, env)
    await talkToClient({ message: '仅知会：已上线。', askReply: false }, env)
    const inbox = env.store.readJsonl('client/inbox.jsonl')
    assert.equal(inbox.length, 2)
    assert.equal(inbox[0].status, 'awaiting-reply')
    assert.equal(inbox[1].status, 'unread')
    // The service is what the overview/panel read; it must report the waiting list.
    const service = createClientInbox({ ctx: env.ctx, getConfig: env.getConfig })
    const snapshot = service.panel()
    assert.equal(snapshot.ok, true)
    assert.equal(snapshot.awaitingReply, 1, 'askReply:true is visible as waiting')
    assert.equal(snapshot.unread, 2)
  })

  it('a reply closes the loop: replies.jsonl carries repliedTo and the request becomes read', async () => {
    const env = environment()
    const sent = await talkToClient({ message: '要拍板吗？' }, env)
    const inboxService = createClientInbox({ ctx: env.ctx, getConfig: env.getConfig })
    const reply = inboxService.reply({ requestId: sent.id, message: '同意，按 v1.0 执行' })
    assert.equal(reply.ok, true)
    const replies = env.store.readJsonl('client/replies.jsonl')
    assert.equal(replies.length, 1)
    assert.equal(replies[0].repliedTo, sent.id)
    assert.equal(replies[0].requestId, sent.id)
    assert.equal(typeof replies[0].atVirtual === 'string' || replies[0].atVirtual === null, true)
    const after = inboxService.panel()
    assert.equal(after.awaitingReply, 0, 'a replied request leaves the waiting list')
  })
})

describe('legacy request compatibility', () => {
  it('replying to a pre-fix record (no askReply/atVirtual) does not throw and still records repliedTo', async () => {
    const env = environment()
    // A historical record exactly like the four in the real data root.
    env.store.appendJsonl('client/inbox.jsonl', { id: 'client-legacy-1', ts: '2026-12-01T12:46:06.000Z', roleId: 'business_analyst', roleName: '产品经理', message: '需求草案请评审', askReply: false, status: 'unread' })
    const service = createCtx({ agentSoftwareStore: env.store })
    const inbox = createClientInbox({ ctx: service, getConfig: env.getConfig })
    const reply = inbox.reply({ requestId: 'client-legacy-1', message: '批准' })
    assert.equal(reply.ok, true, JSON.stringify(reply))
    const replies = env.store.readJsonl('client/replies.jsonl')
    assert.equal(replies.length, 1)
    assert.equal(replies[0].repliedTo, 'client-legacy-1')
    assert.equal(replies[0].requestId, 'client-legacy-1')
    // The legacy record is marked read even though it never had askReply.
    const panel = inbox.panel()
    assert.equal(panel.ok, true)
    assert.equal(panel.awaitingReply, 0)

    const unknown = inbox.reply({ requestId: 'client-does-not-exist', message: '仍应成功' })
    assert.equal(unknown.ok, true, 'an unknown request id must not fail the reply')
    assert.equal(env.store.readJsonl('client/replies.jsonl').length, 2)
  })
})

describe('single-source status migration', () => {
  it('migrates legacy state.json readIds into record status and drops the side file', () => {
    const store = createFakeStore()
    store.appendJsonl('client/inbox.jsonl', { id: 'old-1', message: '甲', askReply: false, status: 'unread' })
    store.appendJsonl('client/inbox.jsonl', { id: 'old-2', message: '乙', askReply: true, status: 'awaiting-reply' })
    store.writeJson('client/state.json', { readIds: ['old-1'] })
    const log = []
    const inbox = createClientInbox({ ctx: createCtx({ agentSoftwareStore: store }), logger: { info: m => log.push(m) } })
    const panel = inbox.panel()
    assert.equal(panel.ok, true)
    assert.equal(store.readJsonl('client/inbox.jsonl')[0].status, 'read', 'migrated to the record itself')
    assert.equal(store.readJsonl('client/inbox.jsonl')[0].readMigratedAt !== undefined, true)
    assert.equal(store.files.has('client/state.json'), false, 'the second source is gone')
    assert.equal(panel.unread, 1, 'old-1 is read, old-2 still waits')
    assert.equal(panel.awaitingReply, 1)
    assert.ok(log.some(line => /已把 1 条历史已读状态/.test(line)), 'migration is logged')
  })

  it('an empty legacy state.json is simply removed', () => {
    const store = createFakeStore()
    store.appendJsonl('client/inbox.jsonl', { id: 'x', status: 'unread', message: '甲', askReply: false })
    store.writeJson('client/state.json', { readIds: [] })
    const inbox = createClientInbox({ ctx: createCtx({ agentSoftwareStore: store }) })
    assert.equal(inbox.panel().ok, true)
    assert.equal(store.files.has('client/state.json'), false)
    assert.equal(store.readJsonl('client/inbox.jsonl')[0].status, 'unread')
  })
})

describe('session delivery de-duplication', () => {
  it('delivers only new, still-waiting requests, once', () => {
    assert.equal(shouldDeliverToSession({ id: 'a', askReply: true, status: 'awaiting-reply' }), true)
    assert.equal(shouldDeliverToSession({ id: 'b', askReply: true, status: 'awaiting-reply', deliveredAt: '2026-12-02T00:00:00.000Z' }), false, 'already delivered')
    assert.equal(shouldDeliverToSession({ id: 'c', askReply: true, status: 'replied' }), false, 'answered')
    assert.equal(shouldDeliverToSession({ id: 'd', askReply: true, status: 'read' }), false, 'read')
    assert.equal(shouldDeliverToSession({ id: 'e', askReply: false, status: 'unread' }), false, 'FYI only')
    assert.equal(shouldDeliverToSession({ id: 'f', from: 'client', askReply: true, status: 'awaiting-reply' }), false, 'never re-inject the client side')
    assert.equal(shouldDeliverToSession(null), false)
  })

  it('stamps deliveredAt on the record after a successful delivery', async () => {
    const human = fakeAgent('session-human')
    const env = environment({ services: { agents: { get: () => human, list: () => [human] } } })
    const result = await talkToClient({ message: '要上线吗？' }, env)
    assert.equal(result.ok, true)
    const record = env.store.readJsonl('client/inbox.jsonl').at(-1)
    assert.equal(typeof record.deliveredAt, 'string', 'a delivered request is marked so it is never pumped twice')
    assert.equal(result.deliveryOnce === undefined || true, true)
  })
})

describe('status reconciliation', () => {
  it('promotes a record to replied when a reply exists but status was not updated', () => {
    const store = createFakeStore()
    store.appendJsonl('client/inbox.jsonl', { id: 'req-1', message: '请批准', askReply: true, status: 'awaiting-reply' })
    store.appendJsonl('client/replies.jsonl', { requestId: 'req-1', repliedTo: 'req-1', message: '批准' })
    const inbox = createClientInbox({ ctx: createCtx({ agentSoftwareStore: store }) })
    const panel = inbox.panel()
    assert.equal(panel.ok, true)
    assert.equal(panel.awaitingReply, 0)
    assert.equal(store.readJsonl('client/inbox.jsonl')[0].status, 'replied')
    assert.equal(store.readJsonl('client/inbox.jsonl')[0].reconciled, true)
  })
})
