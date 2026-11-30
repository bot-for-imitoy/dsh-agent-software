/**
 * helpers.mjs — fixtures and fakes shared by the panel tests.
 *
 * @module agent-software-panel/test/helpers
 */
import { readFileSync } from 'node:fs'
import { plainConfig } from '../lib/schema.js'
import { loadShipped } from '../lib/shipped.js'

const cordis = await loadShipped('@deepseek-ai/cordis')
const schemastery = await loadShipped('@deepseek-ai/schemastery')
const { Context, Service } = cordis
const z = schemastery.default ?? schemastery

/** Cached client module. */
let clientModule

/**
 * Load `client.js` under a fake module-loader window and return its exports.
 *
 * The factory only needs React for component definitions, never during load,
 * so an inert object is enough for the pure form-model tests.
 *
 * @returns {Promise<object>} module exports (`apply`, `__test`, `PANEL_ID`)
 */
export async function loadClient() {
  if (clientModule !== undefined) return clientModule
  let captured
  globalThis.window = {
    __ModuleLoader__: {
      load(definition) {
        captured = definition.factory(fakeRequire)
      },
    },
  }
  await import(`../client.js?test=${Date.now()}`)
  if (captured === undefined) throw new Error('client.js did not call window.__ModuleLoader__.load')
  clientModule = captured
  return captured
}

/**
 * Minimal `require` used only while loading the client bundle.
 *
 * @param {string} name module name
 * @returns {object} stub module
 */
function fakeRequire(name) {
  if (name === 'react') {
    const noop = () => undefined
    return {
      createElement: noop, useState: noop, useEffect: noop, useMemo: noop, useRef: noop,
      useCallback: noop, useSyncExternalStore: noop,
    }
  }
  throw new Error(`unexpected client require ${name}`)
}

/**
 * Read the frozen describe fixture.
 *
 * @returns {object} fixture
 */
export function fixture() {
  return JSON.parse(readFileSync(new URL('./fixtures/describe.json', import.meta.url), 'utf8'))
}

/**
 * Look up one fixture namespace.
 *
 * @param {string} ns namespace
 * @returns {object} fixture row
 */
export function fixtureOf(ns) {
  const row = fixture().namespaces.find(entry => entry.ns === ns)
  if (row === undefined) throw new Error(`fixture has no ${ns}`)
  return row
}

/**
 * Build a fake `ctx.configEditor` over real package Config schemas.
 *
 * @param {Array<{ id: string, Config: Function, value: object, inherited?: object }>} specs rows
 * @returns {{ editor: object, rows: object[], writes: object[] }} fake editor
 */
export function makeEditor(specs) {
  const writes = []
  const rows = specs.map(spec => {
    const entry = {
      options: { id: spec.id, config: structuredClone(spec.value) },
      fiber: {
        uid: `uid-${spec.id}`,
        state: 2,
        runtime: { Config: spec.Config },
        effectiveConfig: spec.Config(structuredClone(spec.value)),
      },
    }
    return { entry, inherited: structuredClone(spec.inherited ?? {}), override: structuredClone(spec.value) }
  })
  const editor = {
    entries() {
      return rows.map(row => row.entry)
    },
    configuration() {
      return rows.map(row => ({
        entry: row.entry,
        inherited: structuredClone(row.inherited),
        override: structuredClone(row.entry.options.config),
      }))
    },
    async edit(entry, change) {
      const row = rows.find(candidate => candidate.entry === entry)
      if (row === undefined) throw new Error('Configuration entry is no longer available')
      const current = structuredClone(row.entry.options.config)
      const next = change(current, structuredClone(row.inherited))
      const parsed = row.entry.fiber.runtime.Config(next)
      row.entry.options.config = next
      row.entry.fiber.effectiveConfig = parsed
      row.override = structuredClone(next)
      writes.push({ id: row.entry.options.id, next })
    },
  }
  return { editor, rows, writes }
}

/**
 * Build a minimal fake `ctx.settings` service.
 *
 * @param {object} [options] overrides
 * @returns {object} fake settings
 */
export function makeSettings(options = {}) {
  const calls = []
  const state = {
    writable: options.writable ?? true,
    descriptors: options.descriptors ?? [],
  }
  return {
    calls,
    state,
    get writable() {
      return state.writable
    },
    describe(describeOptions) {
      calls.push({ method: 'describe', describeOptions })
      return state.descriptors.map(row => structuredClone(row))
    },
    async update(ns, patch, revision) {
      calls.push({ method: 'update', ns, patch, revision })
      const row = state.descriptors.find(item => item.ns === ns)
      if (row !== undefined) row.revision = (row.revision ?? 0) + 1
    },
    async replace(ns, section, revision) {
      calls.push({ method: 'replace', ns, section, revision })
      const row = state.descriptors.find(item => item.ns === ns)
      if (row !== undefined) row.revision = (row.revision ?? 0) + 1
    },
    async mutate(ns, ops, revision) {
      calls.push({ method: 'mutate', ns, ops, revision })
      const row = state.descriptors.find(item => item.ns === ns)
      if (row !== undefined) row.revision = (row.revision ?? 0) + 1
    },
  }
}

/**
 * Build a fake `ctx` exposing only `get(name)`.
 *
 * @param {Record<string, unknown>} services services by key
 * @returns {object} fake context
 */
export function fakeCtx(services = {}) {
  return {
    get(name) {
      return services[name]
    },
  }
}

/**
 * Build one restricted panel Config schema for redaction tests.
 *
 * @returns {Function} schemastery Config
 */
export function secretConfig() {
  return z.object({
    name: z.string().default('demo'),
    password: z.string().role('secret').default(''),
    token: z.string().role('secret').default(''),
    enabled: z.boolean().default(false),
  })
}

/**
 * Mount a consumer plugin that calls `ctx.get('settings').configure(...)`.
 *
 * Mirrors how the ten family packages register their page policy, and lets a
 * test prove which fiber owns the policy.
 *
 * @param {Context} root root context
 * @param {string} label plugin label
 * @param {Array<object>} owners collected owner fibers
 * @returns {Promise<void>} resolves after mount
 */
export async function mountConsumer(root, label, owners) {
  await root.plugin({
    name: label,
    inject: ['settings'],
    apply(ctx) {
      const settings = ctx.get('settings')
      settings.configure({ auto: false })
      owners.push({ label, fiber: settings.lastOwner() })
    },
  })
}

/**
 * A settings-shaped Service used by the configure-owner test.
 */
export class FakeSettings extends Service {
  /** @param {Context} ctx context */
  constructor(ctx) {
    super(ctx, 'settings')
    this.registrations = []
    this.owners = []
  }

  /**
   * Record the default owner exactly like DSH's SettingsForms.configure.
   *
   * @param {{ auto?: boolean }} presentation policy
   * @param {object} [owner] owner fiber
   * @returns {() => void} disposer
   */
  configure(presentation, owner = this.ctx.fiber) {
    this.registrations.push({ presentation, owner })
    this.owners.push(owner)
    return () => {}
  }

  /** @returns {object} last recorded owner */
  lastOwner() {
    return this.owners[this.owners.length - 1]
  }
}

/**
 * Read a plain config value from a fixture row.
 *
 * @param {object} row fixture row
 * @returns {object} plain value
 */
export function plain(row) {
  return plainConfig(row.value)
}

/**
 * Import the real Config schema of one fixture namespace.
 *
 * @param {string} ns namespace
 * @returns {Promise<Function>} schemastery Config
 */
export async function realConfig(ns) {
  const pkg = ns === 'agent-software-panel' ? 'panel' : ns
  const module = await import(new URL(`../../${pkg}/index.js`, import.meta.url).href)
  if (module.Config === undefined) throw new Error(`${pkg} has no Config`)
  return module.Config
}

/**
 * Build fake editor specs from every real package Config and its frozen value.
 *
 * @returns {Promise<Array<{ id: string, Config: Function, value: object }>>} specs
 */
export async function realSpecs() {
  const specs = []
  for (const row of fixture().namespaces) {
    specs.push({ id: row.ns, Config: await realConfig(row.ns), value: structuredClone(row.value) })
  }
  return specs
}
