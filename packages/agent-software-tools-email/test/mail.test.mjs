/**
 * mail.test.mjs — normal, error, permission, and degradation paths of the
 * mailbox handlers.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  createEmailService,
  fetchEmail,
  inboxPath,
  keyForAddress,
  listEmail,
  readEmail,
  sendEmail,
} from '../lib/mail.js'
import { createFakeRoles, createFakeStore, environment, makeRole } from './helpers.mjs'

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
 * Read every message from one mailbox.
 *
 * @param {any} store store
 * @param {string} address mailbox address
 * @returns {object[]} records
 */
function mailbox(store, address) {
  return store.readJsonl(inboxPath(address))
}

describe('send_email', () => {
  it('delivers internally, writes outbox, role inbox, and wakes the recipient', async t => {
    const env = fixture(t)
    const result = await sendEmail({ to: 'bob', subject: '评审安排', body: '下午三点。' }, env)
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.from.address, 'ada@agent-software.local')
    assert.deepEqual(result.to, ['bob@agent-software.local'])
    assert.equal(result.local.delivered.length, 1)
    assert.equal(result.status, 'local')
    assert.match(result.notice, /本地模式/)

    const received = mailbox(env.store, 'bob@agent-software.local')
    assert.equal(received.length, 1)
    assert.equal(received[0].subject, '评审安排')
    assert.equal(received[0].from.address, 'ada@agent-software.local')

    const outbox = env.store.readJsonl('mail/outbox.jsonl')
    assert.equal(outbox.length, 1)
    assert.equal(outbox[0].id, result.id)

    const roleInbox = env.store.readJsonl('roles/bob/inbox.jsonl')
    assert.equal(roleInbox.length, 1)
    assert.equal(roleInbox[0].kind, 'email')
    assert.equal(roleInbox[0].mailId, result.id)
    assert.equal(env.roles.wakes.length, 1)
    assert.equal(env.roles.wakes[0].id, 'bob')
  })

  it('resolves role names, ids, and addresses', async t => {
    const env = fixture(t)
    const byName = await sendEmail({ to: 'Bob', subject: 'a', body: 'b' }, env)
    assert.equal(byName.ok, true, JSON.stringify(byName))
    const byAddress = await sendEmail({ to: 'bob@agent-software.local' }, env)
    const missing = await sendEmail({ to: 'nobody', subject: 'a', body: 'b' }, env)
    assert.equal(missing.code, 'E_UNKNOWN_RECIPIENT')
    assert.equal(byAddress.ok, false)
    assert.equal(byAddress.code, 'E_BAD_ARGS')
  })

  it('keeps external mail local and says so when SMTP is not configured', async t => {
    const env = fixture(t, { config: { allowExternal: true } })
    const result = await sendEmail({ to: 'client@example.com', subject: '报价', body: '见附件' }, env)
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.status, 'local-only')
    assert.equal(result.remote.code, 'E_NO_SMTP')
    assert.match(result.notice, /未配置 SMTP/)
    assert.equal(mailbox(env.store, 'client@example.com').length, 0, 'external addresses have no local mailbox')
    assert.equal(env.store.readJsonl('mail/outbox.jsonl')[0].status, 'local-only')
  })

  it('uses the injected SMTP transport for external recipients only', async t => {
    const calls = []
    const env = fixture(t, {
      config: { smtpHost: 'smtp.example.com', smtpPort: 2525, allowExternal: true },
      sendSmtp: async options => {
        calls.push(options)
        return { accepted: options.message.to.map(item => item.address), response: 'queued' }
      },
    })
    const result = await sendEmail({ to: 'bob, client@example.com', subject: '外发', body: '正文' }, env)
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.remote.sent, true)
    assert.equal(result.status, 'sent')
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0].message.to.map(item => item.address), ['client@example.com'])
    assert.equal(calls[0].config.smtpHost, 'smtp.example.com')
    // Internal delivery still happens locally.
    assert.equal(mailbox(env.store, 'bob@agent-software.local').length, 1)
  })

  it('records an SMTP failure but keeps the local copy', async t => {
    const env = fixture(t, {
      config: { smtpHost: 'smtp.example.com', allowExternal: true },
      sendSmtp: async () => {
        const error = new Error('认证失败')
        error.code = 'E_SMTP_AUTH'
        throw error
      },
    })
    const result = await sendEmail({ to: 'client@example.com', subject: 'x', body: 'y' }, env)
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.remote.sent, false)
    assert.equal(result.remote.code, 'E_SMTP_AUTH')
    assert.match(result.warning, /SMTP 发送失败/)
    assert.equal(env.store.readJsonl('mail/outbox.jsonl')[0].status, 'local-only')
  })

  it('rejects invalid arguments before writing anything', async t => {
    const env = fixture(t)
    const cases = [
      [{ to: '', subject: 's', body: 'b' }, 'E_BAD_ARGS'],
      [{ to: 'bob', subject: '', body: 'b' }, 'E_BAD_ARGS'],
      [{ to: 'bob', subject: 's', body: '   ' }, 'E_BAD_ARGS'],
      [{ to: 'not-an-address', subject: 's', body: 'b' }, 'E_UNKNOWN_RECIPIENT'],
      [{ to: '../../etc@example.com', subject: 's', body: 'b' }, 'E_BAD_ADDRESS'],
      [{ to: 'bob', subject: 's', body: 'x'.repeat(30) }, 'E_TOO_LARGE', { maxBodyChars: 10 }],
      [{ to: 'a@example.com, b@example.com', cc: 'c@example.com', subject: 's', body: 'b' }, 'E_RECIPIENT_LIMIT', { maxRecipients: 2 }],
    ]
    for (const [args, code, config] of cases) {
      const scoped = environment({ store: env.store, roles: env.roles, config: config ?? {}, agent: env.agent })
      const result = await sendEmail(args, scoped)
      assert.equal(result.ok, false, JSON.stringify(args))
      assert.equal(result.code, code, JSON.stringify(args))
    }
    assert.equal(env.store.exists('mail/outbox.jsonl'), false)
  })

  it('refuses external recipients when allowExternal=false', async t => {
    const env = fixture(t, { config: { allowExternal: false } })
    const result = await sendEmail({ to: 'client@example.com', subject: 's', body: 'b' }, env)
    assert.equal(result.code, 'E_EXTERNAL')
  })

  it('requires a role identity and refuses retired roles', async t => {
    const env = fixture(t)
    const human = await sendEmail({ to: 'bob', subject: 's', body: 'b' }, { ...env, agent: { id: 'human-root' } })
    assert.equal(human.code, 'E_NO_ROLE')

    const store = createFakeStore()
    t.after(() => store.dispose())
    const roles = createFakeRoles({ roles: [makeRole({ retired: true })] })
    const retiredEnv = environment({ store, roles, agent: { id: 'session-ada' } })
    const retired = await sendEmail({ to: 'bob', subject: 's', body: 'b' }, retiredEnv)
    assert.equal(retired.code, 'E_ROLE_RETIRED')
  })

  it('derives a path-safe mailbox key', () => {
    const key = keyForAddress('../../evil@example.com')
    assert.equal(key.includes('/'), false)
    assert.equal(key.includes('..'), false)
    assert.match(inboxPath('../../evil@example.com'), /^mail\/inbox\/[^/]+\.jsonl$/)
  })
})

describe('list_email / read_email', () => {
  it('lists newest first, counts unread, and marks a message read', async t => {
    const env = fixture(t)
    await sendEmail({ to: 'bob', subject: '第一封', body: '一' }, env)
    await new Promise(resolve => setTimeout(resolve, 5))
    await sendEmail({ to: 'bob', subject: '第二封', body: '二' }, { ...env, agent: { id: 'session-ada' } })

    const bob = { ...env, agent: { id: 'session-bob' } }
    const listed = await listEmail({}, bob)
    assert.equal(listed.ok, true, JSON.stringify(listed))
    assert.equal(listed.count, 2)
    assert.equal(listed.unread, 2)
    assert.equal(listed.items[0].subject, '第二封')

    const unreadOnly = await listEmail({ unreadOnly: true, limit: 1 }, bob)
    assert.equal(unreadOnly.count, 1)

    const read = await readEmail({ id: listed.items[0].id }, bob)
    assert.equal(read.ok, true, JSON.stringify(read))
    assert.equal(read.mail.subject, '第二封')
    assert.equal(read.mail.read, true)

    const after = await listEmail({ unreadOnly: true }, bob)
    assert.equal(after.count, 1)
    assert.equal(after.unread, 1)
  })

  it('lists and reads the caller own outbox only', async t => {
    const env = fixture(t)
    const sent = await sendEmail({ to: 'bob', subject: '已发', body: 'b' }, env)
    const outbox = await listEmail({ box: 'outbox' }, env)
    assert.equal(outbox.ok, true)
    assert.equal(outbox.count, 1)
    assert.equal(outbox.items[0].status, 'local')

    const detail = await readEmail({ id: sent.id, box: 'outbox' }, env)
    assert.equal(detail.ok, true, JSON.stringify(detail))
    assert.equal(detail.mail.subject, '已发')

    const bobOutbox = await listEmail({ box: 'outbox' }, { ...env, agent: { id: 'session-bob' } })
    assert.equal(bobOutbox.count, 0)
    const denied = await readEmail({ id: sent.id, box: 'outbox' }, { ...env, agent: { id: 'session-bob' } })
    assert.equal(denied.code, 'E_NO_EMAIL')
  })

  it('reports missing mail, bad boxes, and bad limits', async t => {
    const env = fixture(t)
    assert.equal((await readEmail({ id: 'nope' }, env)).code, 'E_NO_EMAIL')
    assert.equal((await listEmail({ box: 'trash' }, env)).code, 'E_BAD_ARGS')
    assert.equal((await listEmail({ limit: 0 }, env)).code, 'E_BAD_ARGS')
    assert.equal((await listEmail({ since: 'not-a-date' }, env)).code, 'E_BAD_ARGS')
  })
})

describe('fetch_email', () => {
  it('degrades to local mode with an explicit notice when IMAP is not configured', async t => {
    const env = fixture(t)
    const result = await fetchEmail({}, env)
    assert.equal(result.ok, true)
    assert.equal(result.mode, 'local')
    assert.equal(result.fetched, 0)
    assert.match(result.notice, /未配置 IMAP/)
  })

  it('imports IMAP messages once per UID', async t => {
    let calls = 0
    const env = fixture(t, {
      config: { imapHost: 'imap.example.com' },
      fetchImap: async () => {
        calls += 1
        return {
          mailbox: 'INBOX',
          markedSeen: true,
          fetched: [{
            uid: '4',
            message: {
              subject: '外部来信',
              from: { name: 'Client', address: 'client@example.com' },
              to: [{ name: '', address: 'ada@agent-software.local' }],
              cc: [],
              date: '2026-11-27T09:00:00.000Z',
              messageId: '<x@example.com>',
              body: '正文内容',
            },
          }],
        }
      },
    })
    const first = await fetchEmail({}, env)
    assert.equal(first.ok, true, JSON.stringify(first))
    assert.equal(first.mode, 'imap')
    assert.equal(first.imported, 1)
    assert.equal(first.markedSeen, true)

    const inbox = mailbox(env.store, 'ada@agent-software.local')
    assert.equal(inbox.length, 1)
    assert.equal(inbox[0].subject, '外部来信')
    assert.equal(env.store.readJsonl('mail/inbound.jsonl').length, 1)

    const second = await fetchEmail({}, env)
    assert.equal(second.imported, 0)
    assert.equal(second.duplicates, 1)
    assert.equal(calls, 2)
  })

  it('reports an IMAP failure while keeping the local mailbox usable', async t => {
    const env = fixture(t, {
      config: { imapHost: 'imap.example.com' },
      fetchImap: async () => {
        const error = new Error('登录失败')
        error.code = 'E_IMAP_AUTH'
        throw error
      },
    })
    const result = await fetchEmail({}, env)
    assert.equal(result.ok, false)
    assert.equal(result.code, 'E_IMAP')
    assert.match(result.error, /IMAP 同步失败/)
    assert.match(result.notice, /本地邮箱仍可用/)
  })
})

describe('agentSoftwareEmail service', () => {
  it('sends as the company system sender and reports local mode', async t => {
    const env = fixture(t, { config: { allowExternal: true } })
    const service = createEmailService({ ctx: env.ctx, getConfig: () => ({ allowExternal: true }), log: () => {} })
    const result = await service.send({
      to: 'client@example.com',
      subject: '客户通知',
      body: '内容',
      requestId: 'req-1',
      roleId: 'ada',
    })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.from.address, 'noreply@agent-software.local')
    assert.equal(result.remote.code, 'E_NO_SMTP')

    const status = service.status()
    assert.equal(status.mode, 'local')
    assert.equal(status.smtp.configured, false)
    assert.match(status.note, /本地模式/)

    const panel = service.panel()
    assert.equal(panel.ok, true)
    assert.equal(panel.counts.outbox, 1)
    assert.equal(panel.recent[0].subject, '客户通知')
  })

  it('throws a coded error when nothing could be stored', async t => {
    const store = createFakeStore()
    t.after(() => store.dispose())
    const env = environment({ store, withRoles: false })
    const service = createEmailService({ ctx: env.ctx, getConfig: () => ({ allowExternal: true }), log: () => {} })
    await assert.rejects(service.send({ to: 'client@example.com', subject: '', body: 'x' }), error => {
      assert.equal(error.code, 'E_BAD_ARGS')
      return true
    })

    const noStore = createEmailService({
      ctx: { get: () => undefined },
      getConfig: () => ({}),
      log: () => {},
    })
    await assert.rejects(noStore.send({ to: 'client@example.com', subject: 's', body: 'b' }), error => {
      assert.equal(error.code, 'E_NO_STORE')
      return true
    })
  })
})
