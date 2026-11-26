/**
 * app.test.mjs — the composition self-check and its failure paths.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { apply, COMPANIONS, inject, name } from '../index.js'
import { readConfig } from '../lib/config.js'
import { selfCheck } from '../lib/companions.js'

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/**
 * Fake context with services and a tool registry.
 *
 * @param {{ services?: Record<string, unknown>, tools?: string[] }} [options] initial state
 * @returns {object} fake context
 */
function fakeContext(options = {}) {
  const provided = new Map(Object.entries(options.services ?? {}))
  const registered = new Set(options.tools ?? [])
  const logs = []
  const ctx = {
    provided,
    logs,
    logger: {
      info: message => logs.push({ level: 'info', message }),
      warn: (message, error) => logs.push({ level: 'warn', message, error }),
      error: (message, error) => logs.push({ level: 'error', message, error }),
    },
    get(serviceName) {
      if (serviceName === 'tools') return { get: toolName => (registered.has(toolName) ? { name: toolName } : undefined) }
      return provided.get(serviceName)
    },
    provide(serviceName, value) {
      if (provided.has(serviceName)) throw new Error(`service "${serviceName}" has been registered at <test>`)
      provided.set(serviceName, value)
      return () => provided.delete(serviceName)
    },
  }
  return ctx
}

const REQUIRED_SERVICES = {
  agentSoftwareStore: { root: '/tmp' },
  companyClock: { now: () => ({}) },
  agentSoftwareRoles: { list: () => [] },
}
const OPTIONAL_SERVICES = {
  agentSoftwareTalk: {},
  agentSoftwareClient: {},
  agentSoftwareTodo: {},
  agentSoftwareNote: {},
  agentSoftwareTime: {},
  computerManager: {},
}
const ALL_TOOLS = COMPANIONS.flatMap(companion => companion.tools ?? [])

test('plugin identity and no required services', () => {
  assert.equal(name, 'agent-software-app')
  assert.deepEqual(inject, [])
})

test('a complete composition reports ok and logs one info line', () => {
  const ctx = fakeContext({ services: { ...REQUIRED_SERVICES, ...OPTIONAL_SERVICES }, tools: ALL_TOOLS })
  const report = selfCheck(ctx)
  assert.equal(report.ok, true)
  assert.equal(report.missing.length, 0)
  assert.equal(report.installed.length, COMPANIONS.length)
  assert.match(report.summary, /核心组合齐全/)

  apply(ctx, {})
  assert.equal(ctx.provided.has('agentSoftwareApp'), true)
  assert.equal(ctx.logs.filter(entry => entry.level === 'info').length, 1)
  const service = ctx.provided.get('agentSoftwareApp')
  assert.equal(service.check().ok, true)
  assert.match(service.summary(), /齐全/)
  assert.equal(service.companions.length, COMPANIONS.length)
})

test('missing required and optional packages are named with their impact', () => {
  const ctx = fakeContext({ services: { agentSoftwareStore: {} }, tools: ['talk'] })
  const report = selfCheck(ctx)
  assert.equal(report.ok, false)
  const missing = report.missing.map(item => item.package)
  assert.ok(missing.includes('agent-software-clock'))
  assert.ok(missing.includes('agent-software-roles'))
  assert.ok(missing.includes('agent-software-tools-note'))
  assert.ok(missing.includes('agent-software-computers'))

  const required = report.missing.find(item => item.package === 'agent-software-roles')
  assert.equal(required.required, true)
  assert.match(required.impact, /E_NO_ROLE/)
  assert.match(required.reason, /agentSoftwareRoles/)

  // One of the talk tools is registered but not all three, so the package is missing.
  const talk = report.missing.find(item => item.package === 'agent-software-tools-talk')
  assert.ok(talk)
  assert.equal(talk.required, false)
})

test('tool presence alone counts as an installed tool package', () => {
  const ctx = fakeContext({
    services: { agentSoftwareStore: {}, companyClock: {}, agentSoftwareRoles: {}, computerManager: {} },
    tools: ['talk', 'talk_group', 'list_roles', 'todo_add', 'todo_list', 'todo_update', 'todo_delete'],
  })
  const report = selfCheck(ctx)
  const installed = report.installed.map(item => item.package)
  assert.ok(installed.includes('agent-software-tools-talk'))
  assert.ok(installed.includes('agent-software-tools-todo'))
  assert.equal(installed.includes('agent-software-tools-note'), false)
  assert.match(report.installed.find(item => item.package === 'agent-software-tools-talk').reason, /tools/)
})

test('apply warns in normal mode and throws in strict mode', () => {
  const loose = fakeContext({ services: { agentSoftwareStore: {} } })
  apply(loose, {})
  const warnings = loose.logs.filter(entry => entry.level === 'warn')
  assert.equal(warnings.length, 1)
  assert.match(warnings[0].message, /核心组合不完整/)
  assert.match(warnings[0].message, /agent-software-roles/)

  const strict = fakeContext({ services: { agentSoftwareStore: {} } })
  assert.throws(() => apply(strict, { strict: true }), error => {
    assert.equal(error.code, 'E_COMPANIONS')
    assert.match(error.message, /核心组合缺少必需包/)
    return true
  })
  assert.equal(strict.provided.has('agentSoftwareApp'), false)
})

test('strict mode accepts a complete composition', () => {
  const ctx = fakeContext({ services: { ...REQUIRED_SERVICES, ...OPTIONAL_SERVICES }, tools: ALL_TOOLS })
  apply(ctx, { strict: true, language: 'en' })
  assert.equal(ctx.provided.has('agentSoftwareApp'), true)
  assert.match(ctx.logs.find(entry => entry.level === 'info').message, /complete/)
})

test('invalid configuration and duplicate services fail clearly', () => {
  assert.throws(() => readConfig({ language: 'fr' }), error => error.code === 'E_CONFIG')
  assert.equal(readConfig({ strict: true }).strict, true)

  const ctx = fakeContext({ services: { ...REQUIRED_SERVICES, agentSoftwareApp: { fake: true } } })
  assert.throws(() => apply(ctx, {}), error => {
    assert.equal(error.code, 'E_SERVICE_EXISTS')
    assert.match(error.message, /已被另一个插件注册/)
    return true
  })
})

test('the manifest declares exactly the composition list', () => {
  const manifest = JSON.parse(readFileSync(path.join(packageDir, 'package.json'), 'utf8'))
  const expected = COMPANIONS.map(companion => companion.package).sort()
  assert.deepEqual(Object.keys(manifest.peerDependencies).sort(), expected)
  assert.deepEqual(Object.keys(manifest.peerDependenciesMeta).sort(), expected)
  assert.deepEqual([...manifest.dsh.agentSoftware.companions].sort(), expected)
  for (const packageName of expected) {
    assert.equal(manifest.peerDependenciesMeta[packageName].optional, true)
  }
  assert.equal(manifest.dependencies, undefined)
  for (const file of ['index.js', 'lib', 'cordis.patch.yml', 'locale/*.json', 'README.md']) {
    assert.ok(manifest.files.includes(file), `files is missing ${file}`)
  }
})
