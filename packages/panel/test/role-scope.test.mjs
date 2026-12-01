/**
 * role-scope.test.mjs — PANEL-4: the role selector scopes the snapshot.
 *
 * The defect this guards against is subtle: the Host's `snapshot(roleId)` always
 * accepted a role, but the client called `call('snapshot', null)` no matter what
 * the selector showed, so every tool card was pinned to the first role. These
 * tests assert the *argument* the client sends, and that the server really
 * returns different data per role, so neither side can regress alone.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { CATALOG } from '../lib/catalog.js'
import { createSnapshot } from '../lib/snapshot.js'
import { fakeCtx } from './helpers.mjs'

/**
 * Build a context whose role-taking services echo the role they were given.
 *
 * @returns {object} fake context
 */
function scopedCtx() {
  const services = {
    agentSoftwareRoles: {
      panel: () => ({
        roles: [
          { id: 'alice', name: 'Alice', state: 'working' },
          { id: 'bob', name: 'Bob', state: 'idle' },
        ],
        count: 2,
      }),
    },
  }
  for (const row of CATALOG) {
    if (row.method === null) continue
    // `agentSoftwareRoles` already has the `panel()` the snapshot uses to pick
    // the fallback role; redefining it here would erase the role list.
    if (row.service === 'agentSoftwareRoles') continue
    services[row.service] = {
      [row.method]: row.takesRole
        // A role-taking panel() reports which role it was scoped to.
        ? (roleId => ({ ok: true, scopedTo: roleId ?? null }))
        : (() => ({ ok: true, scopedTo: 'global' })),
    }
  }
  return fakeCtx(services)
}

test('snapshot(roleId) scopes the role-taking services and nothing else', async () => {
  const reader = createSnapshot(scopedCtx(), { getConfig: () => ({}) })
  const alice = await reader.snapshot('alice')
  const bob = await reader.snapshot('bob')

  assert.equal(alice.roleId, 'alice')
  assert.equal(bob.roleId, 'bob')

  const roleTaking = CATALOG.filter(row => row.method !== null && row.takesRole).map(row => row.service)
  assert.ok(roleTaking.length > 0, 'the catalogue must have at least one role-taking service')
  for (const service of roleTaking) {
    const a = alice.services.find(row => row.service === service)
    const b = bob.services.find(row => row.service === service)
    assert.equal(a.value.scopedTo, 'alice', `${service} was not scoped to alice`)
    assert.equal(b.value.scopedTo, 'bob', `${service} was not scoped to bob`)
  }

  // A non-role service must not change with the selection. `agentSoftwareRoles`
  // is excluded: its fake returns the real role list, not the sentinel.
  for (const service of CATALOG
    .filter(row => row.method !== null && !row.takesRole && row.service !== 'agentSoftwareRoles')
    .map(row => row.service)) {
    const a = alice.services.find(row => row.service === service)
    assert.equal(a.value.scopedTo, 'global', `${service} should not take a role`)
  }
})

test('a null roleId still resolves to a concrete role, so the payload is never half-scoped', async () => {
  const reader = createSnapshot(scopedCtx(), { getConfig: () => ({}) })
  const fallback = await reader.snapshot(null)
  assert.equal(fallback.roleId, 'alice', 'the Host picks the first role')
  const todo = fallback.services.find(row => row.service === 'agentSoftwareTodo')
  assert.equal(todo.value.scopedTo, 'alice', 'the fallback role is used, not null')
})

test('an unknown roleId is passed through verbatim rather than silently replaced', async () => {
  const reader = createSnapshot(scopedCtx(), { getConfig: () => ({}) })
  const snapshot = await reader.snapshot('ghost')
  assert.equal(snapshot.roleId, 'ghost')
  const todo = snapshot.services.find(row => row.service === 'agentSoftwareTodo')
  assert.equal(todo.value.scopedTo, 'ghost')
})

test('the client sends the selected role with every snapshot call', async () => {
  // Read the source rather than driving React: the component tree needs a real
  // renderer, but the regression is a one-line argument bug, and asserting on
  // the call site catches exactly that.
  const source = await import('node:fs').then(fs => fs.readFileSync(
    new URL('../client.js', import.meta.url), 'utf8',
  ))
  assert.match(source, /call\('snapshot', roleId[,)]/, 'the snapshot call must forward roleId')
  assert.equal(
    /call\('snapshot', null\)/.test(source),
    false,
    'a hard-coded null would pin every card to the first role',
  )
  assert.match(source, /\[call, t, roleId, activityCursor\]/, 'reload must re-run when the role changes')
})
