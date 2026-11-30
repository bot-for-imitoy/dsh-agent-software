/**
 * form-model.test.mjs — gate 1 for the panel forms.
 *
 * The frozen fixture holds the eleven real schemas. For each one, every
 * declared top-level field must produce exactly one rendered control, every
 * field must have a label in both languages, and the current value must survive
 * draft → write-op → draft unchanged. Secret fields, regex lists and unknown
 * node kinds get dedicated coverage.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { LABELS } from '../lib/labels.js'
import { fixture } from './helpers.mjs'
import { loadClient } from './helpers.mjs'

const client = await loadClient()
const F = client.__test

/**
 * Resolve the top-level keys of one frozen schema.
 *
 * @param {object} schema schema envelope
 * @returns {string[]} keys
 */
function topKeys(schema) {
  const root = F.resolveNode(schema, schema.uid)
  return Object.keys(root.dict ?? {})
}

test('gate 1: every top-level field of every real schema is rendered exactly once', () => {
  for (const row of fixture().namespaces) {
    const fields = F.fieldsOf(row.schema)
    const tops = [...new Set(fields.map(field => field.top))]
    assert.deepEqual(tops, topKeys(row.schema), `${row.ns}: top-level fields must all be rendered`)
    for (const field of fields) {
      assert.ok(['string', 'multiline', 'number', 'boolean', 'enum', 'stringList', 'raw', 'secret'].includes(field.kind),
        `${row.ns}.${field.path.join('.')}: unexpected kind ${field.kind}`)
    }
  }
})

test('gate 1: every rendered field has zh and en labels', () => {
  for (const row of fixture().namespaces) {
    for (const field of F.fieldsOf(row.schema)) {
      const label = LABELS[row.ns]?.fields?.[field.top]
      assert.ok(label, `${row.ns}.${field.top}: no label row`)
      assert.ok(label.zh, `${row.ns}.${field.top}: no zh label`)
      assert.ok(label.en, `${row.ns}.${field.top}: no en label`)
    }
  }
})

test('initial draft of every real namespace produces no write ops', () => {
  for (const row of fixture().namespaces) {
    const fields = F.fieldsOf(row.schema)
    const view = { ns: row.ns, schema: row.schema, value: row.value, secrets: [] }
    const draft = F.initialDraft(view, fields)
    const built = F.buildOps(fields, draft, draft, () => ({}))
    assert.deepEqual(built.errors, {}, `${row.ns}: baseline must not fail validation`)
    assert.deepEqual(built.ops, [], `${row.ns}: unchanged baseline must not write`)
  }
})

test('every field round-trips its current value through fromDraft', () => {
  for (const row of fixture().namespaces) {
    for (const field of F.fieldsOf(row.schema)) {
      const value = field.path.reduce((node, key) => (node === undefined ? undefined : node[key]), row.value)
      const draft = F.draftFor(field, value)
      const parsed = F.fromDraft(field, draft, {})
      assert.equal(parsed.ok, true, `${row.ns}.${field.path.join('.')}: fromDraft failed`)
      if (parsed.empty === true) {
        assert.ok(value === undefined || value === null || value === '', `${row.ns}.${field.path.join('.')}: unexpected empty`)
      } else {
        assert.deepEqual(parsed.value, value, `${row.ns}.${field.path.join('.')}: round-trip changed the value`)
      }
    }
  }
})

test('representative fields produce the expected set ops', () => {
  const clock = fixture().namespaces.find(row => row.ns === 'agent-software-clock')
  const clockFields = F.fieldsOf(clock.schema)
  const tick = clockFields.find(field => field.key === 'tickMs')
  assert.equal(F.opFor(tick, '2000', {}).op.value, 2000)

  const auto = clockFields.find(field => field.key === 'autoStart')
  assert.equal(F.opFor(auto, false, {}).op.value, false)

  const computers = fixture().namespaces.find(row => row.ns === 'agent-software-computers')
  const priority = F.fieldsOf(computers.schema).find(field => field.key === 'backendPriority')
  assert.deepEqual(F.opFor(priority, ['local', 'docker'], {}).op.value, ['local', 'docker'])

  const talk = fixture().namespaces.find(row => row.ns === 'agent-software-tools-talk')
  const groups = F.fieldsOf(talk.schema).find(field => field.key === 'defaultGroups')
  assert.deepEqual(F.opFor(groups, '{"team":{"members":["a"],"description":""}}', {}).op.value, { team: { members: ['a'], description: '' } })

  const core = fixture().namespaces.find(row => row.ns === 'agent-software-core')
  const language = F.fieldsOf(core.schema).find(field => field.key === 'language')
  assert.equal(F.opFor(language, 'en', {}).op.value, 'en')
  assert.equal(F.fieldKind(core.schema, language.node), 'enum')
})

test('number fields reject blank and non-numeric input instead of writing null', () => {
  const clock = fixture().namespaces.find(row => row.ns === 'agent-software-clock')
  const tick = F.fieldsOf(clock.schema).find(field => field.key === 'tickMs')
  assert.equal(F.fromDraft(tick, '').ok, false)
  assert.equal(F.fromDraft(tick, 'abc').ok, false)
  const built = F.opFor(tick, '', {})
  assert.equal(built.op, null)
  assert.ok(built.error)
})

test('raw JSON fields reject malformed JSON', () => {
  const talk = fixture().namespaces.find(row => row.ns === 'agent-software-tools-talk')
  const groups = F.fieldsOf(talk.schema).find(field => field.key === 'defaultGroups')
  const built = F.opFor(groups, '{oops', {})
  assert.equal(built.op, null)
  assert.match(String(built.error), /JSON/)
})

test('a regex list validates each line', () => {
  const schema = {
    uid: 1,
    refs: {
      1: { type: 'object', meta: {}, dict: { redactPatterns: 2 } },
      2: { type: 'array', meta: { description: '正则列表' }, inner: 3 },
      3: { type: 'string', meta: {} },
    },
  }
  const field = F.fieldsOf(schema)[0]
  assert.equal(field.kind, 'stringList')
  assert.equal(F.isRegexField(field, '正则列表'), true)
  const bad = F.opFor(field, ['ok', 'a('], { regex: true })
  assert.equal(bad.op, null)
  assert.equal(bad.error.regex, true)
  assert.equal(bad.error.line, 2)
  const good = F.opFor(field, ['^sk-', 'token=(\\w+)'], { regex: true })
  assert.deepEqual(good.op.value, ['^sk-', 'token=(\\w+)'])
})

test('unknown schema kinds fall back to a raw editor, never disappear', () => {
  const schema = {
    uid: 1,
    refs: {
      1: { type: 'object', meta: {}, dict: { birthday: 2 } },
      2: { type: 'date', meta: { description: 'a date' } },
    },
  }
  const fields = F.fieldsOf(schema)
  assert.equal(fields.length, 1)
  assert.equal(fields[0].kind, 'raw')
  assert.deepEqual(fields[0].path, ['birthday'])
})

test('secret fields never seed a draft with the stored value', () => {
  const schema = {
    uid: 1,
    refs: {
      1: { type: 'object', meta: {}, dict: { name: 2, password: 3 } },
      2: { type: 'string', meta: { default: 'demo' } },
      3: { type: 'string', meta: { role: 'secret' } },
    },
  }
  const fields = F.fieldsOf(schema)
  const secret = fields.find(field => field.key === 'password')
  assert.equal(secret.kind, 'secret')
  const draft = F.initialDraft({ value: { name: 'demo' }, secrets: [{ path: ['password'], set: true }] }, fields)
  assert.equal(draft[F.pathKey(['password'])], '')
  const built = F.buildOps(fields, draft, draft, () => ({}))
  assert.deepEqual(built.ops, [], 'an untouched secret must not be submitted')
  const typed = { ...draft, [F.pathKey(['password'])]: 'hunter2' }
  const after = F.buildOps(fields, typed, draft, () => ({}))
  assert.deepEqual(after.ops, [{ op: 'set', path: ['password'], value: 'hunter2' }])
})

test('PANEL_ID is the sidebar and main-panel key', async () => {
  assert.equal(client.PANEL_ID, 'agent-software')
  assert.equal(typeof client.apply, 'function')
})
