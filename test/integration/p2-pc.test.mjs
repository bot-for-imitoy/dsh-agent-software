/**
 * p2-pc.test.mjs — P2 computers activation smoke test.
 *
 * Loads the ten P1 packages plus the five P2 computer packages on one real
 * Cordis context (only `tools`, `agents`, and `subagents` are faked), asserts
 * that the four new backends register alongside `local`, and runs one
 * `pc_exec` call end to end through an actually hired role and the `local`
 * fallback. It complements the temporary-profile web check; unit tests for each
 * backend still use fake container/VM runners.
 *
 * @module dsh-agent-software/integration/p2-pc
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..', '..')
const DSH_ROOT = process.env.DSH_INSTALL_ROOT ?? '/usr/lib/node_modules/@deepseek-ai/dsh'

/** P1 packages plus the P2 computer family. */
const PACKAGES = [
  'agent-software-core',
  'agent-software-clock',
  'agent-software-roles',
  'agent-software-computers',
  'agent-software-tools-talk',
  'agent-software-tools-client',
  'agent-software-tools-todo',
  'agent-software-tools-note',
  'agent-software-tools-time',
  'agent-software-app',
  'agent-software-computer-docker',
  'agent-software-computer-podman',
  'agent-software-computer-qemu',
  'agent-software-computer-lxc',
  'agent-software-tools-pc',
]

/**
 * Import Cordis from the DSH installation.
 *
 * @returns {Promise<any>} cordis module
 */
async function loadCordis() {
  const require = createRequire(path.join(DSH_ROOT, 'noop.cjs'))
  const entry = require.resolve('@deepseek-ai/cordis')
  return import(pathToFileURL(entry).href)
}

/**
 * Load every plugin module concurrently.
 *
 * @returns {Promise<any[]>} plugin modules
 */
async function loadPlugins() {
  return Promise.all(PACKAGES.map(name => import(pathToFileURL(path.join(repo, 'packages', name, 'index.js')).href)))
}

/**
 * Host services the family expects.
 *
 * @param {string} dataDir data root
 * @returns {{ services: Record<string, any>, tools: Map<string, any> }} fake host
 */
function makeHost(dataDir) {
  const tools = new Map()
  const calls = []
  const services = {
    agentDefaultModel: {
      currentSelection: () => ({ provider: 'test-provider', model: 'test-model' }),
    },
    tools: {
      register(tool) {
        if (tools.has(tool.name)) throw new Error(`工具重名：${tool.name}`)
        tools.set(tool.name, tool)
        return () => tools.delete(tool.name)
      },
      get(name) {
        return tools.get(name)
      },
      definitions() {
        return [...tools.values()]
      },
    },
    agents: {
      async deliver(target, message) {
        calls.push({ kind: 'agents.deliver', target, message })
        return { ok: true }
      },
    },
    subagents: {
      async startActivation(options) {
        calls.push({ kind: 'subagents.startActivation', options })
        return {
          childId: `fake-child-${calls.length}`,
          agent: { id: `fake-child-${calls.length}` },
          messageId: `fake-message-${calls.length}`,
          result: Promise.resolve({ stopReason: 'completed' }),
          dispose() {},
        }
      },
    },
  }
  return { services, tools, calls, dataDir }
}

/**
 * Wait for Cordis lifecycle work.
 *
 * @param {any} ctx context
 * @returns {Promise<void>} resolves when idle
 */
async function settle(ctx) {
  for (let round = 0; round < 20; round += 1) {
    await new Promise(resolve => setTimeout(resolve, 25))
    const pending = typeof ctx.fiber?.runtime === 'object' && ctx.fiber.runtime?.[Symbol.for('cordis.pending')]
    if (!pending) return
  }
}

/**
 * Activate the whole family on one context.
 *
 * @returns {Promise<any>} fixture
 */
async function activate() {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'agent-software-p2pc-'))
  const host = makeHost(dataDir)
  const cordis = await loadCordis()
  const ctx = new cordis.Context()
  for (const [name, value] of Object.entries(host.services)) ctx.provide(name, value)
  const mods = await loadPlugins()
  const configs = {
    'agent-software-core': { dataDir },
    'agent-software-clock': { autoStart: false, tickMs: 60_000 },
    'agent-software-roles': { subagentProvider: 'spawn', enableRecruitment: true, autoSeedDefaults: false },
  }
  mods.forEach(mod => ctx.plugin(mod, configs[mod.name] ?? {}))
  await settle(ctx)
  return { ctx, host, dataDir, mods }
}

test('P2 computer plugins activate with the P1 family', async t => {
  const { ctx, host, dataDir } = await activate()
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))

  assert.notEqual(ctx.get('computerManager'), undefined)
  assert.notEqual(ctx.get('agentSoftwarePc'), undefined, 'tools-pc should expose its optional provider service')

  const backends = ctx.get('computerManager').backends().map(backend => backend.id).sort()
  assert.deepEqual(backends, ['docker', 'local', 'lxc', 'podman', 'qemu'])

  for (const tool of ['pc_exec', 'pc_status', 'pc_start', 'pc_stop', 'pc_logs', 'pc_destroy']) {
    assert.ok(host.tools.has(tool), `missing tool ${tool}`)
  }
  for (const tool of ['talk', 'todo_add', 'note_write', 'get_time', 'hire_role']) {
    assert.ok(host.tools.has(tool), `missing P1 tool ${tool}`)
  }
})

test('a hired role can run pc_exec through the local backend', async t => {
  const { ctx, host, dataDir } = await activate()
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))

  const hire = await host.tools.get('hire_role').execute(
    { templateId: 'architect', name: 'Ada' },
    { agent: { id: 'human-root' } },
  )
  assert.equal(hire.ok, true, JSON.stringify(hire))
  const session = hire.session.id

  // This environment may now have a working Docker/Podman daemon; force the
  // instance onto local so this test exercises the P1 fallback deterministically.
  await ctx.get('computerManager').provision('ada', { backend: 'local' })

  const status = await host.tools.get('pc_status').execute({}, { agent: { id: session } })
  assert.equal(status.ok, true, JSON.stringify(status))
  assert.equal(status.roleId, 'ada')
  assert.equal(status.backend, 'local')

  const result = await host.tools.get('pc_exec').execute(
    { command: 'printf pc-ok; pwd' },
    { agent: { id: session } },
  )
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.code, 0)
  assert.equal(result.backend, 'local')
  assert.match(result.stdout, /pc-ok/)
  // The role directory is bound at /work inside the bwrap sandbox.
  assert.match(result.stdout, /pc-ok\/work\n/)

  const mapped = await host.tools.get('pc_exec').execute(
    { command: 'echo mapped > mapped.txt' },
    { agent: { id: session } },
  )
  assert.equal(mapped.code, 0, JSON.stringify(mapped))
  assert.equal(existsSync(path.join(dataDir, 'roles', 'ada', 'computer', 'mapped.txt')), true)

  const denied = await host.tools.get('pc_exec').execute({ command: 'sudo ls' }, { agent: { id: session } })
  assert.equal(denied.ok, false)
  assert.equal(denied.code, 'E_PC_DENIED')
})
