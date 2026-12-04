/**
 * customer.test.mjs — the single human window adapter (v1).
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createCustomer } from '../lib/customer.js'

function ctxWith() {
  const calls = []
  const items = [
    { id: 'req-1', roleId: 'CEO', roleName: 'Lin Zong', message: '需要你确认预算', askReply: true, status: 'open', at: '2026-12-01T08:00:00Z', read: false },
    { id: 'req-2', roleId: 'COO', roleName: 'Chen Zong', message: '排期请确认', askReply: true, status: 'open', at: '2026-12-01T09:00:00Z', read: true },
  ]
  const replies = [{ requestId: 'req-1', roleId: 'CEO', message: '批准', at: '2026-12-01T08:10:00Z' }]
  const services = {
    agentSoftwareClientInbox: { list: () => ({ ok: true, items, replies }) },
    agentSoftwareRoles: {
      reply: async (roleId, text, options) => { calls.push({ roleId, text, options }); return { ok: true } },
    },
  }
  return { ctx: { get: name => services[name] }, calls }
}

test('threads group calls by employee and mark awaiting', () => {
  const { ctx } = ctxWith()
  const customer = createCustomer({ ctx })
  const result = customer.threads()
  assert.equal(result.ok, true)
  assert.deepEqual(result.threads.map(thread => thread.roleId), ['COO', 'CEO'])
  const ceo = result.threads.find(thread => thread.roleId === 'CEO')
  assert.equal(ceo.awaiting, false, 'req-1 has a reply')
  const coo = result.threads.find(thread => thread.roleId === 'COO')
  assert.equal(coo.awaiting, true)
  assert.equal(coo.unread, 0)
})

test('a thread merges calls and human replies in order', () => {
  const { ctx } = ctxWith()
  const customer = createCustomer({ ctx })
  const result = customer.thread('CEO')
  assert.equal(result.ok, true)
  assert.equal(result.messages.length, 2)
  assert.equal(result.messages[0].direction, 'to_client')
  assert.equal(result.messages[1].direction, 'from_client')
})

test('reply writes through roles.reply with the request id', async () => {
  const { ctx, calls } = ctxWith()
  const customer = createCustomer({ ctx })
  const result = await customer.reply({ requestId: 'req-2', text: '可以' })
  assert.equal(result.ok, true)
  assert.equal(result.roleId, 'COO')
  assert.deepEqual(calls[0], { roleId: 'COO', text: '可以', options: { repliedTo: 'req-2', wake: true } })
})

test('unknown request and empty text are refused', async () => {
  const { ctx } = ctxWith()
  const customer = createCustomer({ ctx })
  assert.equal((await customer.reply({ requestId: 'nope', text: 'x' })).code, 'E_NO_REQUEST')
  assert.equal((await customer.reply({ requestId: 'req-1', text: ' ' })).code, 'E_BAD_ARGS')
})
