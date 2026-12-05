/**
 * architecture-guards.test.mjs — R0 boundary locks for the plugin family.
 *
 * Every guard is deliberately bidirectional: the R0 commit message records a
 * manual red run (break the rule, see this file fail) followed by a green run.
 *
 * Rules:
 * 1. production cross-package imports are exact whitelist only;
 * 2. production JS files stay under explicit line budgets, with the DSH
 *    single-file client platform exception called out;
 * 3. static tool/panel registries have unique keys and label coverage;
 * 4. all panel pages referenced by the catalogue are registered.
 */
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { TOOL_PROVIDERS } from '../../agent-software-roles/lib/toolset.js'
import { TOOL_PROVIDER as talkProvider } from '../../agent-software-tools-talk/index.js'
import { TOOL_PROVIDER as clientProvider } from '../../agent-software-tools-client/index.js'
import { TOOL_PROVIDER as todoProvider } from '../../agent-software-tools-todo/index.js'
import { TOOL_PROVIDER as noteProvider } from '../../agent-software-tools-note/index.js'
import { TOOL_PROVIDER as timeProvider } from '../../agent-software-tools-time/index.js'
import { TOOL_PROVIDER as hrProvider } from '../../agent-software-tools-hr/index.js'
import { TOOL_PROVIDER as emailProvider } from '../../agent-software-tools-email/index.js'
import { TOOL_PROVIDER as skillProvider } from '../../agent-software-tools-skill/index.js'
import { TOOL_PROVIDER as taskviewProvider } from '../../agent-software-tools-taskview/index.js'
import { TOOL_PROVIDER as memoryProvider } from '../../agent-software-tools-memory/index.js'
import { TOOL_PROVIDER as mcpProvider } from '../../agent-software-tools-mcp/index.js'
import { PANEL_ENTRY as agent_software_coreEntry } from '../../agent-software-core/index.js'
import { PANEL_ENTRY as agent_software_clockEntry } from '../../agent-software-clock/index.js'
import { PANEL_ENTRY as agent_software_rolesEntry } from '../../agent-software-roles/index.js'
import { PANEL_ENTRY as agent_software_computersEntry } from '../../agent-software-computers/index.js'
import { PANEL_ENTRY as agent_software_tools_talkEntry } from '../../agent-software-tools-talk/index.js'
import { PANEL_ENTRY as agent_software_tools_clientEntry } from '../../agent-software-tools-client/index.js'
import { PANEL_ENTRY as agent_software_tools_todoEntry } from '../../agent-software-tools-todo/index.js'
import { PANEL_ENTRY as agent_software_tools_noteEntry } from '../../agent-software-tools-note/index.js'
import { PANEL_ENTRY as agent_software_tools_timeEntry } from '../../agent-software-tools-time/index.js'
import { PANEL_ENTRY as agent_software_tools_hrEntry } from '../../agent-software-tools-hr/index.js'
import { PANEL_ENTRY as agent_software_tools_emailEntry } from '../../agent-software-tools-email/index.js'
import { PANEL_ENTRY as agent_software_tools_skillEntry } from '../../agent-software-tools-skill/index.js'
import { PANEL_ENTRY as agent_software_tools_taskviewEntry } from '../../agent-software-tools-taskview/index.js'
import { PANEL_ENTRY as agent_software_tools_memoryEntry } from '../../agent-software-tools-memory/index.js'
import { PANEL_ENTRY as agent_software_tools_mcpEntry } from '../../agent-software-tools-mcp/index.js'
import { PANEL_ENTRY as agent_software_appEntry } from '../../agent-software-app/index.js'
import { PANEL_ENTRY as panelEntry } from '../../panel/index.js'
import { CATALOG, WHITELIST } from '../../panel/lib/catalog.js'
import { LABELS } from '../../panel/lib/labels.js'
import { PAGE_IDS } from '../../panel/lib/config.js'

const packageDir = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(packageDir, '..', '..', '..')
const packagesDir = path.join(repo, 'packages')

/** Production JS files under packages/*, excluding tests/vendor/node_modules. */
function productionFiles() {
  const files = []
  for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const root = path.join(packagesDir, entry.name)
    const stack = [root]
    while (stack.length > 0) {
      const current = stack.pop()
      for (const child of readdirSync(current, { withFileTypes: true })) {
        if (child.name === 'test' || child.name === 'vendor' || child.name === 'node_modules') continue
        const full = path.join(current, child.name)
        if (child.isDirectory()) stack.push(full)
        else if (child.isFile() && child.name.endsWith('.js')) files.push(full)
      }
    }
  }
  return files
}

/**
 * Package name owning an absolute path.
 *
 * @param {string} absolute absolute path
 * @returns {string|undefined} package directory name
 */
function packageOf(absolute) {
  const rel = path.relative(packagesDir, absolute)
  if (rel.startsWith('..') || path.isAbsolute(rel)) return undefined
  return rel.split(path.sep)[0]
}

/**
 * Extract literal relative import specifiers.
 *
 * @param {string} text file text
 * @returns {string[]} specifiers
 */
function relativeImports(text) {
  const found = []
  const pattern = /\b(?:from|import\s*\(|import)\s*['"]([^'"]+)['"]/g
  for (const match of text.matchAll(pattern)) {
    if (match[1].startsWith('.')) found.push(match[1])
  }
  return found
}

test('production cross-package imports match the exact whitelist', () => {
  const edges = new Set()
  for (const file of productionFiles()) {
    const source = packageOf(file)
    if (source === undefined) continue
    const text = readFileSync(file, 'utf8')
    for (const specifier of relativeImports(text)) {
      const target = path.resolve(path.dirname(file), specifier)
      const targetPackage = packageOf(target)
      if (targetPackage === undefined || targetPackage === source) continue
      edges.add(`${source} -> ${targetPackage}`)
    }
  }
  // The only allowed production dependency is the shared remote helper used by
  // the two SSH-capable computer backends. Everything else must go through
  // Cordis service lookup, not a sibling import.
  assert.deepEqual([...edges].sort(), [
    'agent-software-computer-lxc -> agent-software-computers',
    'agent-software-computer-qemu -> agent-software-computers',
  ])
})

test('production files stay under line budgets (client.js platform exception noted)', () => {
  const exceptions = new Map([
    ['packages/panel/client.js', {
      max: 3_600,
      reason: 'DSH client loader requires one self-contained client.js; no relative imports/build step',
    }],
    ['packages/agent-software-roles/lib/roles.js', {
      max: 2_600,
      reason: 'documented future increment: split membership/sessions/tasks/recruitment modules',
    }],
  ])
  const defaultMax = 1_500
  const violations = []
  for (const file of productionFiles()) {
    const rel = path.relative(repo, file)
    const lines = readFileSync(file, 'utf8').split('\n').length
    const exception = exceptions.get(rel)
    const max = exception?.max ?? defaultMax
    if (lines > max) {
      violations.push(`${rel}: ${lines} > ${max}${exception ? ` (${exception.reason})` : ''}`)
    }
  }
  assert.deepEqual(violations, [])
})

test('static tool providers and panel entries are unique and fully labelled', () => {
  const plugins = new Set()
  const services = new Set()
  const tools = new Set()
  for (const provider of TOOL_PROVIDERS) {
    assert.ok(provider.plugin, 'provider plugin id is required')
    assert.ok(provider.service, `provider service is required for ${provider.plugin}`)
    assert.ok(Array.isArray(provider.tools) && provider.tools.length > 0, `tools are required for ${provider.plugin}`)
    assert.equal(plugins.has(provider.plugin), false, `duplicate plugin ${provider.plugin}`)
    assert.equal(services.has(provider.service), false, `duplicate service ${provider.service}`)
    plugins.add(provider.plugin)
    services.add(provider.service)
    for (const tool of provider.tools) {
      assert.equal(tools.has(tool), false, `duplicate tool ${tool}`)
      tools.add(tool)
    }
  }

  const entryIds = new Set()
  for (const entry of CATALOG) {
    assert.equal(entryIds.has(entry.entryId), false, `duplicate entryId ${entry.entryId}`)
    entryIds.add(entry.entryId)
    assert.ok(PAGE_IDS.includes(entry.page), `unknown page ${entry.page} for ${entry.entryId}`)
    assert.ok(WHITELIST.includes(entry.entryId), `entry ${entry.entryId} missing from WHITELIST`)
    const label = LABELS[entry.entryId]
    assert.ok(label, `entry ${entry.entryId} has no label row`)
    assert.ok((label.zhTitle ?? '').trim() !== '', `entry ${entry.entryId} has no zhTitle`)
    assert.ok((label.enTitle ?? '').trim() !== '', `entry ${entry.entryId} has no enTitle`)
  }
  assert.deepEqual(Object.keys(LABELS).sort(), [...entryIds].sort(), 'label rows and catalogue entries diverged')
})

test('package TOOL_PROVIDER descriptors reconcile with the seed', () => {
  const selfRegistered = [
    talkProvider, clientProvider, todoProvider, noteProvider, timeProvider, hrProvider,
    emailProvider, skillProvider, taskviewProvider, memoryProvider, mcpProvider,
  ]
  const expected = new Map(TOOL_PROVIDERS.filter(provider => provider.plugin !== 'agent-software-roles').map(provider => [provider.plugin, provider]))
  assert.equal(selfRegistered.length, expected.size)
  for (const descriptor of selfRegistered) {
    const seed = expected.get(descriptor.plugin)
    assert.ok(seed, `unexpected self-registered plugin ${descriptor.plugin}`)
    assert.deepEqual(JSON.parse(JSON.stringify(descriptor)), JSON.parse(JSON.stringify(seed)), `descriptor drift for ${descriptor.plugin}`)
  }
})

test('package PANEL_ENTRY descriptors reconcile with the panel seed', () => {
  const selfRegistered = [
    agent_software_coreEntry, agent_software_clockEntry, agent_software_rolesEntry,
    agent_software_computersEntry, agent_software_tools_talkEntry, agent_software_tools_clientEntry,
    agent_software_tools_todoEntry, agent_software_tools_noteEntry, agent_software_tools_timeEntry,
    agent_software_tools_hrEntry, agent_software_tools_emailEntry, agent_software_tools_skillEntry,
    agent_software_tools_taskviewEntry, agent_software_tools_memoryEntry, agent_software_tools_mcpEntry,
    agent_software_appEntry, panelEntry,
  ]
  const expected = new Map(CATALOG.map(entry => [entry.entryId, entry]))
  assert.equal(selfRegistered.length, expected.size)
  for (const descriptor of selfRegistered) {
    const seed = expected.get(descriptor.entryId)
    assert.ok(seed, `unexpected self-registered entry ${descriptor.entryId}`)
    assert.deepEqual(JSON.parse(JSON.stringify(descriptor)), JSON.parse(JSON.stringify(seed)), `descriptor drift for ${descriptor.entryId}`)
  }
})
