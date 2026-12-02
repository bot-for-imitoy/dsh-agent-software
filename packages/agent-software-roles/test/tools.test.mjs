/**
 * tools.test.mjs — the P1 bootstrap tools `hire_role` and `list_templates`.
 *
 * The handlers are called through their real `defineTool` definitions, so the
 * parameter schema, execute wiring, and result shape are exercised without a
 * DSH host.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createStore } from '../../agent-software-core/lib/store.js'
import { loadTemplates } from '../../agent-software-core/lib/templates.js'
import { readConfig } from '../lib/config.js'
import { createRolesService } from '../lib/roles.js'
import { listTemplates, registerRoleTools } from '../lib/tools.js'
import { createHarness, fakeContext } from './helpers.mjs'

const coreDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'agent-software-core')

test('hire_role creates the first role from the human session', async () => {
  const h = createHarness()
  try {
    const tool = h.tool('hire_role')
    assert.ok(tool, 'hire_role was not registered')
    const result = await tool.execute({ templateId: 'architect', name: 'Ada' }, { agent: h.parent })
    assert.equal(result.ok, true)
    assert.equal(result.roleId, 'ada')
    assert.equal(result.name, 'Ada')
    assert.deepEqual(result.template, {
      id: 'architect',
      title: 'System Architect',
      titleZh: '系统架构师',
    })
    assert.equal(result.state, 'idle')
    assert.match(result.session.id, /^session-child-\d+$/)
    assert.equal(h.service.resolveCaller(result.session.id), 'ada', 'the new session must resolve to the new role')
    assert.equal(h.service.list().length, 1)
    assert.equal(h.store.readJson('roles/ada/profile.json').hiringSessionId, 'session-parent')
  } finally {
    h.cleanup()
  }
})

test('hire_role rejects unknown templates and invalid model routes', async () => {
  const h = createHarness()
  try {
    const tool = h.tool('hire_role')
    const unknown = await tool.execute({ templateId: 'no-such-template' }, { agent: h.parent })
    assert.equal(unknown.ok, false)
    assert.equal(unknown.code, 'E_UNKNOWN_TEMPLATE')
    assert.match(unknown.error, /list_templates/)

    await assert.rejects(
      () => tool.execute({}, { agent: h.parent }),
      error => error.code === 'INVALID_ARGS' && /templateId/.test(error.message),
    )

    const route = await tool.execute({ templateId: 'tester', model: 'some-model' }, { agent: h.parent })
    assert.equal(route.ok, false)
    assert.equal(route.code, 'E_CONFIG')

    assert.equal(h.service.list().length, 0, 'a rejected hire must not leave a role behind')
    assert.equal(h.activations.length, 0)
  } finally {
    h.cleanup()
  }
})

test('a role session cannot hire another role', async () => {
  const h = createHarness()
  try {
    const role = await h.service.hire('architect', { name: 'Ada' })
    const before = h.activations.length
    const result = await h.tool('hire_role').execute(
      { templateId: 'tester', name: 'Eve' },
      { agent: { id: role.sessionId } },
    )
    assert.equal(result.ok, false)
    assert.equal(result.code, 'E_ROLE_CALLER')
    assert.match(result.error, /Ada|ada/)
    assert.equal(h.activations.length, before, 'the refused call must not start a session')
    assert.equal(h.service.list().length, 1)
  } finally {
    h.cleanup()
  }
})

test('hire_role reports E_HIRE_TIMEOUT and rolls the role back to _failed', async () => {
  const h = createHarness({ config: { hireTimeoutMs: 1000 } })
  try {
    h.ctx.provided.get('subagents').startActivation = () => new Promise(() => {})
    const result = await h.tool('hire_role').execute({ templateId: 'tester', name: 'slowpoke' }, { agent: h.parent })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'E_HIRE_TIMEOUT')
    assert.equal(result.roleId, 'slowpoke')
    assert.equal(h.service.get('slowpoke'), undefined, 'no offline zombie on the roster')
    assert.equal(h.store.list('roles/_failed').length, 1)
  } finally {
    h.cleanup()
  }
})

test('list_templates trims every template to the four selection fields', async () => {
  const h = createHarness()
  try {
    const result = await h.tool('list_templates').execute({}, { agent: h.parent })
    assert.equal(result.ok, true)
    assert.equal(result.count, 2)
    for (const template of result.templates) {
      assert.deepEqual(Object.keys(template).sort(), ['group', 'id', 'isDefault', 'title', 'titleZh'])
      assert.equal('responsibilities' in template, false)
      assert.equal('skills' in template, false)
      assert.equal('systemPromptExtra' in template, false)
    }
  } finally {
    h.cleanup()
  }
})

test('list_templates returns the full 55-entry library without template bodies', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'as-roles-templates-'))
  try {
    const templates = loadTemplates(path.join(coreDir, 'data', 'templates'), { expectedCount: 55 })
    const store = createStore({ root, templates, language: 'zh-CN' })
    store.ensureLayout()
    const ctx = fakeContext({ services: { agentSoftwareStore: store } })
    const service = createRolesService({ ctx, settings: readConfig({}), store, logger: ctx.logger })

    const result = listTemplates({}, { store, service })
    assert.equal(result.ok, true)
    assert.equal(result.count, 55)
    assert.equal(new Set(result.templates.map(template => template.id)).size, 55)
    const sample = result.templates.find(template => template.id === 'architect')
    assert.deepEqual(sample, {
      id: 'architect',
      title: 'System Architect',
      titleZh: '系统架构师',
      group: 'Architecture & Release Group',
      isDefault: false,
    })
    assert.equal(JSON.stringify(result).includes('responsibilities'), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('registerRoleTools degrades to a warning when tools is absent', () => {
  const h = createHarness()
  try {
    const ctx = fakeContext({ services: { agentSoftwareStore: h.store } })
    const service = createRolesService({ ctx, settings: h.settings, store: h.store, logger: ctx.logger })
    const outcome = registerRoleTools({ ctx, service, store: h.store, logger: ctx.logger })
    assert.deepEqual(outcome.registered, [])
    assert.equal(outcome.reason, 'no-tools-service')
    const warning = ctx.logs.find(entry => entry.level === 'warn')
    assert.ok(warning, 'a warning must be logged')
    assert.match(warning.message, /tools 服务不可用/)
    assert.deepEqual(service.list(), [], 'the service must still be usable')
  } finally {
    h.cleanup()
  }
})
