/**
 * identity.test.mjs — B1 stable uid/username, membership gate, audit.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createIdentityService, IDENTITY_FILE, IDENTITY_LOG, UID_BASE } from '../lib/identity.js'
import { createTempStore } from './helpers.mjs'

function roles(admitted = ['CEO', 'COO'], roster = ['CEO', 'COO', 'architect']) {
  return {
    isAdmitted: id => admitted.includes(id),
    roster: () => ({ employees: roster.map(id => ({ roleId: id })) }),
    listAdmitted: () => admitted.map(id => ({ id })),
  }
}

test('allocates stable uid/username from roster position and is idempotent', () => {
  const store = createTempStore()
  try {
    const service = createIdentityService({ getStore: () => store, getRoles: () => roles(), logger: { warn() {} } })
    const first = service.ensure('CEO')
    assert.equal(first.ok, true)
    assert.equal(first.identity.uid, UID_BASE)
    assert.equal(first.identity.username, 'ceo')
    assert.equal(first.identity.home, '/home/ceo')
    const again = service.ensure('CEO')
    assert.deepEqual(again.identity, first.identity)
    assert.equal(service.list().length, 1)
    assert.equal(store.readJsonl(IDENTITY_LOG).length, 1)
    assert.equal(store.readJson(IDENTITY_FILE, null).roles.CEO.uid, UID_BASE)
  } finally {
    store.cleanup()
  }
})

test('uid is per roster position, not insertion order; out roles are refused', () => {
  const store = createTempStore()
  try {
    const service = createIdentityService({ getStore: () => store, getRoles: () => roles(['CEO', 'COO']), logger: { warn() {} } })
    const coo = service.ensure('COO')
    assert.equal(coo.identity.uid, UID_BASE + 1)
    assert.equal(service.ensure('architect').code, 'E_NOT_ADMITTED')
    // Remove/re-add (roster unchanged) must keep the same identity.
    const remembered = service.get('COO')
    const again = service.ensure('COO')
    assert.deepEqual(again.identity, remembered)
  } finally {
    store.cleanup()
  }
})

test('reconcile creates only admitted identities', () => {
  const store = createTempStore()
  try {
    const service = createIdentityService({ getStore: () => store, getRoles: () => roles(['CEO']), logger: { warn() {} } })
    service.reconcile()
    assert.deepEqual(service.list().map(row => row.roleId), ['CEO'])
  } finally {
    store.cleanup()
  }
})
