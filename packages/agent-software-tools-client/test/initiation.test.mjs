/**
 * initiation.test.mjs — A: client talk/email, live-talk lock, End chat.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createClientInitiation, LOCK_FILE, readLock } from '../lib/initiation.js'
import { INBOX_FILE } from '../lib/client.js'
import { createFakeStore } from './helpers.mjs'

function env() {
  const store = createFakeStore()
  const roles = {
    listAdmitted: () => [
      { id: 'CEO', name: 'Lin', group: 'Leadership Group', state: 'idle' },
      { id: 'COO', name: 'Chen', group: 'Leadership Group', state: 'idle' },
      { id: 'dev', name: 'Dev', group: 'Engineering', state: 'idle' },
    ],
    get: id => ({ CEO: { id: 'CEO', name: 'Lin' }, COO: { id: 'COO', name: 'Chen' }, dev: { id: 'dev', name: 'Dev' } })[id],
    isAdmitted: id => ['CEO', 'COO', 'dev'].includes(id),
    wake: async (id, text) => { roles.wakes.push({ id, text }) },
    wakes: [],
  }
  const email = { calls: [], async send(input) { this.calls.push(input); return { ok: true } } }
  const ctx = { get: name => ({ agentSoftwareStore: store, agentSoftwareRoles: roles, agentSoftwareEmail: email, companyClock: { now: () => ({ date: '2026-01-05', time: '09:00' }) } })[name] }
  return { store, roles, email, initiation: createClientInitiation({ ctx }) }
}

test('targets only admitted, Leadership first', () => {
  const { initiation } = env()
  const rows = initiation.targets()
  assert.deepEqual(rows.map(row => row.roleId), ['CEO', 'COO', 'dev'])
})

test('talk acquires the live lock, writes a thread record and wakes the role', async () => {
  const { initiation, store, roles } = env()
  const result = await initiation.sendToRole({ roleId: 'CEO', mode: 'talk', text: 'hello' })
  assert.equal(result.ok, true)
  assert.equal(result.delivery.delivered, true)
  assert.equal(result.lock.active, true)
  assert.equal(result.lock.roleId, 'CEO')
  assert.deepEqual(roles.wakes[0], { id: 'CEO', text: 'hello' })
  const inbox = store.readJsonl(INBOX_FILE)
  assert.equal(inbox[0].direction, 'to_role')
  assert.equal(inbox[0].mode, 'talk')
  assert.equal(readLock(store).roleId, 'CEO')
})

test('a second live talk is refused until End chat; email does not take the lock', async () => {
  const { initiation, email } = env()
  await initiation.sendToRole({ roleId: 'CEO', mode: 'talk', text: 'one' })
  const busy = await initiation.sendToRole({ roleId: 'COO', mode: 'talk', text: 'two' })
  assert.equal(busy.ok, false)
  assert.equal(busy.code, 'E_CLIENT_BUSY')

  const mail = await initiation.sendToRole({ roleId: 'COO', mode: 'email', text: 'mail' })
  assert.equal(mail.ok, true)
  assert.equal(mail.lock.roleId, 'CEO', 'email must not steal the live-talk lock')
  assert.equal(email.calls.length, 1)

  const end = initiation.endChat({ reason: 'test' })
  assert.equal(end.ok, true)
  const next = await initiation.sendToRole({ roleId: 'COO', mode: 'talk', text: 'now' })
  assert.equal(next.ok, true)
  assert.equal(next.lock.roleId, 'COO')
})

test('out/disabled/unknown targets are refused', async () => {
  const { initiation, roles } = env()
  assert.equal((await initiation.sendToRole({ roleId: 'ghost', mode: 'talk', text: 'x' })).ok, false)
  roles.isAdmitted = () => false
  assert.equal((await initiation.sendToRole({ roleId: 'CEO', mode: 'talk', text: 'x' })).code, 'E_NOT_ADMITTED')
  assert.equal((await initiation.sendToRole({ roleId: '', mode: 'talk', text: 'x' })).code, 'E_BAD_ARGS')
  assert.equal((await initiation.sendToRole({ roleId: 'CEO', mode: 'email', text: '' })).code, 'E_BAD_ARGS')
})
