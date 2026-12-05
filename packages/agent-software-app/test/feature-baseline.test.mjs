/**
 * feature-baseline.test.mjs — R1–R5 behaviour pinned before refactoring.
 *
 * These are not architecture guards: they are the contract the self-registration
 * rounds must preserve. If a refactor changes any of these, stop and report.
 */
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createHarness } from '../../agent-software-roles/test/helpers.mjs'
import { readConfig } from '../../agent-software-roles/lib/config.js'
import { TOOL_NAMES } from '../../agent-software-tools-hr/lib/tools.js'
import { REMOTE_METHODS } from '../../panel/lib/remote.js'

const packageDir = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(packageDir, '..', '..', '..')
const templateDir = path.join(repo, 'packages', 'agent-software-core', 'data', 'templates')

/**
 * Load the shipped 55 role templates.
 *
 * @returns {object[]} templates
 */
function realTemplates() {
  return readdirSync(templateDir)
    .filter(name => name.endsWith('.json'))
    .map(name => JSON.parse(readFileSync(path.join(templateDir, name), 'utf8')))
}

test('R1 baseline: management minus CFO is admitted; CFO is disabled/out', () => {
  const h = createHarness({ templates: realTemplates() })
  try {
    h.service.registerDefaultRoles()
    const roster = h.service.roster({ includeOut: true })
    assert.equal(roster.counts.admitted, 5)
    const cfo = roster.employees.find(entry => entry.templateId === 'CFO')
    assert.equal(cfo.membership, 'out')
    assert.equal(cfo.disabled, true)
    assert.deepEqual(
      roster.employees.filter(entry => entry.membership === 'in').map(entry => entry.templateId).sort(),
      ['CEO', 'COO', 'CTO', 'HR', 'business_analyst'],
    )
  } finally {
    h.cleanup()
  }
})

test('R2 baseline: admission service and HR tools stay present', () => {
  const h = createHarness({ templates: realTemplates() })
  try {
    assert.equal(typeof h.service.admit, 'function')
    assert.equal(typeof h.service.remove, 'function')
    assert.equal(typeof h.service.deactivate, 'function')
    assert.equal(typeof h.service.updateProfile, 'function')
    assert.equal(typeof h.service.bootstrapSessions, 'function')
    for (const name of ['admit_employee', 'remove_employee', 'list_all_employees']) {
      assert.ok(TOOL_NAMES.includes(name), `${name} missing from HR tools`)
    }
  } finally {
    h.cleanup()
  }
})

test('R3/R4 baseline: customer and dev-role remote methods stay exported', () => {
  for (const method of ['client.threads', 'client.thread', 'client.reply', 'roles.update', 'roles.membership']) {
    assert.ok(REMOTE_METHODS.includes(method), `${method} missing from Remote namespace`)
  }
})

test('R1 config baseline: fixed roster, CFO disabled, recruitment off', () => {
  const config = readConfig({})
  assert.equal(config.fixedRoster, true)
  assert.equal(config.enableRecruitment, false)
  assert.deepEqual(config.disabledTemplates, ['CFO'])
  assert.equal(config.managementGroup, 'Leadership Group')
})
