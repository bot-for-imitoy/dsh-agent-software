/**
 * handlers.test.mjs — identity, policy wiring, exec results, lifecycle, logs,
 * destroy confirmation, auditing and every dependency-missing path.
 *
 *   node --test test/*.test.mjs
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { CODES } from '../lib/errors.js'
import { createFakeStore, createHarness, createManager } from './helpers.mjs'

/** A caller that maps to role-a. */
const ROLE = { agent: { id: 'role-session' } }

describe('identity and dependencies', () => {
  it('refuses a caller without a role and a missing roles service', async () => {
    const unmapped = createHarness({ manager: createManager() })
    const denied = await unmapped.handlers.pcExec({ command: 'ls' }, { agent: { id: 'human-root' } })
    assert.equal(denied.ok, false)
    assert.equal(denied.code, CODES.NO_ROLE)

    const missing = createHarness({ manager: createManager(), roles: {} })
    const noService = await missing.handlers.pcStatus({}, ROLE)
    assert.equal(noService.code, CODES.NO_ROLE)
  })

  it('returns E_NO_COMPUTER when computerManager is absent', async () => {
    const { handlers } = createHarness({ manager: undefined })
    for (const [name, args] of [['pcExec', { command: 'ls' }], ['pcStatus', {}], ['pcStart', {}], ['pcStop', {}], ['pcLogs', {}], ['pcDestroy', { confirm: 'DELETE' }]]) {
      const result = await handlers[name](args, ROLE)
      assert.equal(result.ok, false, name)
      assert.equal(result.code, CODES.NO_COMPUTER, name)
    }
  })

  it('returns E_NO_BACKEND when no backend is available', async () => {
    const manager = createManager({ backends: () => [{ id: 'docker', available: false, detail: 'dockerd down' }] })
    const { handlers } = createHarness({ manager })
    const result = await handlers.pcExec({ command: 'ls' }, ROLE)
    assert.equal(result.code, CODES.NO_BACKEND)
    assert.match(result.error, /dockerd down/)
  })

  it('treats a throwing backends() as no backends', async () => {
    const manager = createManager({ backends: () => { throw new Error('broken registry') } })
    const { handlers, logs } = createHarness({ manager })
    const result = await handlers.pcExec({ command: 'ls' }, ROLE)
    assert.equal(result.code, CODES.NO_BACKEND)
    assert.equal(logs.some(entry => entry.level === 'warn'), true)
  })
})

describe('pc_exec', () => {
  it('runs an allowed command and writes an audit record', async () => {
    const store = createFakeStore()
    const manager = createManager()
    const { handlers } = createHarness({ manager, store })
    const result = await handlers.pcExec({ command: 'printf ok', timeoutMs: 1234 }, ROLE)
    assert.equal(result.ok, true)
    assert.equal(result.roleId, 'role-a')
    assert.equal(result.backend, 'docker')
    assert.equal(result.code, 0)
    assert.equal(result.stdout, 'ok\n')
    assert.equal(result.durationMs, 0)
    assert.deepEqual(manager.calls[0].limits, { timeoutMs: 1234, maxBytes: 65_536 })
    assert.equal(store.records.length, 1)
    assert.equal(store.records[0].rel, 'roles/role-a/pc-audit.jsonl')
    assert.equal(store.records[0].record.command, 'printf ok')
    assert.equal(store.records[0].record.decision, 'allow')
  })

  it('refuses dangerous commands before touching the manager and audits the refusal', async () => {
    const store = createFakeStore()
    const manager = createManager()
    const { handlers } = createHarness({ manager, store })
    const result = await handlers.pcExec({ command: 'rm -rf /' }, ROLE)
    assert.equal(result.ok, false)
    assert.equal(result.code, CODES.DANGEROUS)
    assert.equal(manager.calls.length, 0)
    assert.equal(store.records[0].record.decision, 'deny')
    assert.equal(store.records[0].record.code, CODES.DANGEROUS)
  })

  it('refuses hard-denied commands and allowlist misses', async () => {
    const manager = createManager()
    const { handlers } = createHarness({ manager })
    assert.equal((await handlers.pcExec({ command: 'sudo ls' }, ROLE)).code, CODES.DENIED)

    const allow = createHarness({ manager, config: { allowlist: ['git'] } })
    const blocked = await allow.handlers.pcExec({ command: 'npm test' }, ROLE)
    assert.equal(blocked.code, CODES.NOT_ALLOWED)
  })

  it('supports dangerPolicy=confirm through the confirm argument', async () => {
    const manager = createManager()
    const { handlers } = createHarness({ manager, config: { dangerPolicy: 'confirm' } })
    const required = await handlers.pcExec({ command: 'dd if=/dev/zero of=/tmp/x' }, ROLE)
    assert.equal(required.code, CODES.APPROVAL_REQUIRED)
    assert.equal(manager.calls.length, 0)

    const confirmed = await handlers.pcExec({ command: 'dd if=/dev/zero of=/tmp/x', confirm: true }, ROLE)
    assert.equal(confirmed.ok, true)
    assert.equal(manager.calls.length, 1)
  })

  it('keeps a non-zero exit code as a successful tool call', async () => {
    const manager = createManager({ async exec() { return { code: 3, stdout: '', stderr: 'oops', backend: 'docker' } } })
    const { handlers } = createHarness({ manager })
    const result = await handlers.pcExec({ command: 'false' }, ROLE)
    assert.equal(result.ok, true)
    assert.equal(result.code, 3)
    assert.equal(result.stderr, 'oops')
  })

  it('propagates timeout and truncation flags', async () => {
    const manager = createManager({
      async exec() { return { code: 124, stdout: 'x'.repeat(100), stderr: '', timedOut: true, truncated: true, backend: 'docker' } },
    })
    const { handlers } = createHarness({ manager, config: { maxOutputBytes: 10 } })
    const result = await handlers.pcExec({ command: 'sleep 9' }, ROLE)
    assert.equal(result.code, 124)
    assert.equal(result.timedOut, true)
    assert.equal(result.truncated, true)
    assert.equal(result.stdout.length, 10)
  })

  it('clamps timeouts and falls back to the default', async () => {
    const manager = createManager()
    const { handlers } = createHarness({ manager, config: { defaultTimeoutMs: 1_000, maxTimeoutMs: 5_000 } })
    await handlers.pcExec({ command: 'true', timeoutMs: 999_999 }, ROLE)
    assert.equal(manager.calls[0].limits.timeoutMs, 5_000)
    await handlers.pcExec({ command: 'true' }, ROLE)
    assert.equal(manager.calls[1].limits.timeoutMs, 1_000)
  })

  it('maps manager failures to their codes and reports local fallback', async () => {
    const broken = createManager({ async exec() { throw Object.assign(new Error('no store'), { code: CODES.NO_STORE }) } })
    const failed = createHarness({ manager: broken })
    assert.equal((await failed.handlers.pcExec({ command: 'ls' }, ROLE)).code, CODES.NO_STORE)

    const fallback = createManager({ async exec() { return { code: 0, stdout: '', stderr: '', backend: 'local', fallback: true } } })
    const result = await createHarness({ manager: fallback }).handlers.pcExec({ command: 'ls' }, ROLE)
    assert.equal(result.fallback, true)
    assert.match(result.warning, /local/)
  })
})

describe('pc_status / pc_start / pc_stop', () => {
  it('reports status, backends and policy', async () => {
    const { handlers } = createHarness({ manager: createManager() })
    const result = await handlers.pcStatus({}, ROLE)
    assert.equal(result.ok, true)
    assert.equal(result.ready, true)
    assert.equal(result.backend, 'docker')
    assert.equal(result.backends.length, 1)
    assert.equal(result.policy.dangerPolicy, 'deny')
    assert.deepEqual(result.policy.allowlist, [])
  })

  it('starts and reports fallback metadata', async () => {
    const manager = createManager({ async start() { return { backend: 'local', running: true, changed: true, detail: 'local', fallback: true, warning: 'docker down' } } })
    const { handlers } = createHarness({ manager })
    const result = await handlers.pcStart({}, ROLE)
    assert.equal(result.ok, true)
    assert.equal(result.backend, 'local')
    assert.equal(result.fallback, true)
    assert.equal(result.warning, 'docker down')
  })

  it('maps a local stop E_UNSUPPORTED and a missing instance', async () => {
    const local = createManager({ async stop() { throw Object.assign(new Error('local 没有进程'), { code: CODES.UNSUPPORTED }) } })
    const unsupported = await createHarness({ manager: local }).handlers.pcStop({}, ROLE)
    assert.equal(unsupported.code, CODES.UNSUPPORTED)

    const missing = createManager({ async stop() { throw Object.assign(new Error('no instance'), { code: CODES.NOT_PROVISIONED }) } })
    assert.equal((await createHarness({ manager: missing }).handlers.pcStop({}, ROLE)).code, CODES.NOT_PROVISIONED)
  })
})

describe('pc_logs / pc_destroy / audit', () => {
  it('reads logs, clamps the tail and truncates output', async () => {
    const manager = createManager()
    manager.logs = async (roleId, options) => {
      manager.calls.push({ method: 'logs', roleId, options })
      return { backend: 'docker', logs: 'abcdefghij' }
    }
    const { handlers } = createHarness({ manager, config: { maxOutputBytes: 4 } })
    const result = await handlers.pcLogs({ tail: 999_999 }, ROLE)
    assert.equal(result.ok, true)
    assert.equal(result.logs, 'abcd')
    assert.equal(result.truncated, true)
    assert.equal(manager.calls[0].options.tail, 10_000)
  })

  it('requires the exact destroy confirmation and honors allowDestroy', async () => {
    const manager = createManager()
    const allowed = createHarness({ manager })
    assert.equal((await allowed.handlers.pcDestroy({ confirm: 'delete' }, ROLE)).code, CODES.DESTROY_CONFIRM)
    assert.equal((await allowed.handlers.pcDestroy({ confirm: 'DELETE' }, ROLE)).ok, true)

    const disabled = createHarness({ manager, config: { allowDestroy: false } })
    assert.equal((await disabled.handlers.pcDestroy({ confirm: 'DELETE' }, ROLE)).code, CODES.DENIED)
  })

  it('skips auditing when audit=false', async () => {
    const store = createFakeStore()
    const { handlers } = createHarness({ manager: createManager(), store, config: { audit: false } })
    await handlers.pcExec({ command: 'ls' }, ROLE)
    assert.equal(store.records.length, 0)
  })

  it('does not let an audit failure break the command', async () => {
    const store = createFakeStore()
    store.appendJsonl = () => { throw new Error('disk full') }
    const { handlers, logs } = createHarness({ manager: createManager(), store })
    const result = await handlers.pcExec({ command: 'ls' }, ROLE)
    assert.equal(result.ok, true)
    assert.equal(logs.some(entry => entry.level === 'warn'), true)
  })
})
