/**
 * p2-cards.test.mjs — PANEL-6: read-only cards for the P2 tool packages.
 *
 * The cards must be pure projections of what `panel()` already returns: no new
 * service calls, no extra Host methods. These tests pin the fields each card
 * reads, so a package changing its `panel()` shape fails here instead of
 * rendering an empty card in the browser.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { CATALOG } from '../lib/catalog.js'

/**
 * Read `client.js` as text, for assertions about the card switch.
 *
 * @returns {Promise<string>} source
 */
async function clientSource() {
  return import('node:fs').then(fs => fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8'))
}

/**
 * Extract one `case '<entryId>':` block from the ServiceCard switch.
 *
 * @param {string} source client source
 * @param {string} entryId entry id
 * @returns {string} block text
 */
function caseBlock(source, entryId) {
  const start = source.indexOf(`case '${entryId}': {`)
  assert.notEqual(start, -1, `${entryId} has no card`)
  // The next `case '` at the same nesting, or the closing of the switch.
  const rest = source.slice(start + 1)
  const next = rest.search(/\n {8}case '/)
  return next === -1 ? rest : rest.slice(0, next)
}

test('batch 1 (email, skill) has a card that reads only panel() fields', async () => {
  const source = await clientSource()
  const email = caseBlock(source, 'agent-software-tools-email')
  for (const field of ['value.counts', 'value.recent']) {
    assert.ok(email.includes(field), `email card should read ${field}`)
  }
  const skill = caseBlock(source, 'agent-software-tools-skill')
  for (const field of ['value.count', 'value.skills', 'value.maxSkills']) {
    assert.ok(skill.includes(field), `skill card should read ${field}`)
  }
})

test('batch 2 (memory, hr, taskview) has a card that reads only panel() fields', async () => {
  const source = await clientSource()
  const memory = caseBlock(source, 'agent-software-tools-memory')
  for (const field of ['value.roles', 'value.total', 'value.exportDir']) {
    assert.ok(memory.includes(field), `memory card should read ${field}`)
  }
  const hr = caseBlock(source, 'agent-software-tools-hr')
  for (const field of ['value.roster', 'value.active']) {
    assert.ok(hr.includes(field), `hr card should read ${field}`)
  }
  const taskview = caseBlock(source, 'agent-software-tools-taskview')
  for (const field of ['value.tools', 'value.maxRows']) {
    assert.ok(taskview.includes(field), `taskview card should read ${field}`)
  }
})

test('the P2 cards add no new Host method calls', async () => {
  // "面板不引入新的 service 调用面" — the only calls allowed are the existing
  // descriptors. A card that needed a new remote method would show up here.
  const source = await clientSource()
  const calls = [...source.matchAll(/call\('([^']+)'/g)].map(match => match[1])
  const allowed = new Set([
    'snapshot', 'note.read', 'settings.describe', 'settings.mutate',
    'settings.update', 'settings.replace', 'settings.reset', 'action', 'dev',
    'client.threads', 'client.thread', 'client.reply', 'client.targets', 'client.state', 'client.send', 'client.end', 'roles.update', 'roles.membership',
  ])
  for (const method of calls) {
    assert.ok(allowed.has(method), `unexpected Host method ${method}`)
  }
})

test('every P2 card package is in the catalogue with a panel() method', () => {
  // A card without a catalogue row would never render; a row without a card
  // would fall back to the generic "default" branch, which is also fine, but
  // the five named here must be first-class.
  for (const entryId of [
    'agent-software-tools-hr', 'agent-software-tools-email', 'agent-software-tools-skill',
    'agent-software-tools-taskview', 'agent-software-tools-memory',
  ]) {
    const row = CATALOG.find(entry => entry.entryId === entryId)
    assert.notEqual(row, undefined, `${entryId} missing from the catalogue`)
    assert.equal(row.method, 'panel', `${entryId} must use panel()`)
    assert.equal(row.takesRole, false, `${entryId} panel() takes no role`)
  }
})

test('batch 1 cards degrade to an empty card, never throw, on a bad payload', async () => {
  // The switch reads nested fields defensively (`value.counts`, arrays). A
  // missing field must render "no data" rather than crash the page.
  const source = await clientSource()
  for (const entryId of [
    'agent-software-tools-email', 'agent-software-tools-skill',
    'agent-software-tools-memory', 'agent-software-tools-hr', 'agent-software-tools-taskview',
  ]) {
    const block = caseBlock(source, entryId)
    assert.match(block, /Array\.isArray\(/, `${entryId} card must guard its arrays`)
    assert.match(block, /asp-empty/, `${entryId} card needs an empty state`)
  }
})
