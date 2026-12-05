/**
 * describe.js — the panel's settings proxy.
 *
 * DSH's `ctx.settings` projects only *volatile* Config fields: an entry whose
 * schema declares no `.volatile()` field never appears in `settings.describe()`
 * and has no generated settings page. The ten AgentSoftware packages keep their
 * whole Config static today, so the proxy reads their live schema and effective
 * values from the running Loader entry (`entry.fiber.runtime.Config`) and writes
 * through `ctx.configEditor`, which restarts the affected plugin — DSH's normal
 * lifecycle for ordinary fields.
 *
 * Volatile namespaces (the panel's own visibility/devMode fields) still go
 * through `ctx.settings`, so the panel and DSH's automatic page share one
 * revision counter and one write path.
 *
 * Every namespace outside {@link WHITELIST} is refused: the panel never becomes
 * a general configuration editor for unrelated plugins.
 *
 * @module agent-software-panel/describe
 */
import { WHITELIST, entryOf } from './catalog.js'
import {
  applyPathOps, cloneJsonShaped, isPlainObject, nodeAtPath, plainConfig, redactSecrets,
} from './schema.js'
import { LABELS } from './labels.js'
import { loadShipped } from './shipped.js'

const protocol = await loadShipped('@deepseek-ai/dsh-typert-protocol')
const { RemoteError } = protocol

/**
 * @param {unknown} error caught value
 * @returns {string} message
 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Attach the namespace's human labels to one view.
 *
 * @param {object} row catalogue row
 * @param {object} view namespace view
 * @returns {object} view with `title` and `labels`
 */
function withLabels(row, view) {
  const meta = LABELS[row.entryId] ?? { zhTitle: row.zh, enTitle: row.en, fields: {} }
  return { ...view, title: { zh: meta.zhTitle, en: meta.enTitle }, labels: meta.fields }
}

/**
 * Refuse a namespace the panel does not own.
 *
 * @param {string} ns profile entry id
 * @returns {object} catalogue row
 * @throws {RemoteError} `agentSoftware/unknown-namespace`
 */
function requireEntry(ns, resolve = entryOf) {
  const row = typeof ns === 'string' ? resolve(ns) : undefined
  if (row === undefined) {
    throw new RemoteError('agentSoftware/unknown-namespace', `面板不管理配置命名空间 ${JSON.stringify(ns)}。`, { ns: String(ns) })
  }
  return row
}

/**
 * Read the settings descriptors an installed DSH exposes, as a map.
 *
 * @param {object|undefined} settings `ctx.settings`
 * @returns {Map<string, object>} descriptors keyed by namespace
 */
function settingsDescriptors(settings) {
  const map = new Map()
  if (settings === undefined || settings === null || typeof settings.describe !== 'function') return map
  let described
  try {
    described = settings.describe({ redactSecrets: true })
  } catch {
    return map
  }
  const rows = Array.isArray(described) ? described : described?.namespaces
  if (!Array.isArray(rows)) return map
  for (const row of rows) {
    if (typeof row?.ns === 'string') map.set(row.ns, row)
  }
  return map
}

/**
 * Create the settings proxy bound to one Host context.
 *
 * @param {object} ctx Cordis context of the panel plugin
 * @returns {object} proxy methods used by the Remote service
 */
export function createSettingsProxy(ctx, options = {}) {
  const catalog = options.catalog
  const whitelist = typeof catalog?.whitelist === 'function' ? catalog.whitelist() : WHITELIST
  const resolveEntry = typeof catalog?.get === 'function' ? ns => catalog.get(ns) : entryOf
  /** @type {Map<string, { raw: string, revision: number }>} */
  const revisions = new Map()

  /**
   * Monotonic revision of one Loader entry's raw configuration.
   *
   * @param {string} ns namespace
   * @param {object} entry Loader entry
   * @param {Record<string, unknown>} [raw] raw section override
   * @returns {number} revision
   */
  function revisionOf(ns, entry, raw) {
    const config = raw ?? (isPlainObject(entry?.options?.config) ? entry.options.config : {})
    const fingerprint = JSON.stringify([
      entry?.fiber?.uid ?? null,
      entry?.fiber?.runtime?.Config?.toJSON?.() ?? null,
      config,
    ])
    const previous = revisions.get(ns)
    const revision = previous === undefined ? 0 : previous.revision + Number(previous.raw !== fingerprint)
    revisions.set(ns, { raw: fingerprint, revision })
    return revision
  }

  /**
   * Locate one live Loader entry by profile row id.
   *
   * @param {object} configEditor `ctx.configEditor`
   * @param {string} ns namespace
   * @returns {object|undefined} entry
   */
  function findEntry(configEditor, ns) {
    if (configEditor === undefined || configEditor === null || typeof configEditor.entries !== 'function') return undefined
    return configEditor.entries().find(entry => entry?.options?.id === ns)
  }

  /**
   * Build one namespace view from the Loader entry (non-volatile path).
   *
   * @param {object} row catalogue row
   * @param {object} entry Loader entry
   * @param {{ inherited?: Record<string, unknown>, override?: Record<string, unknown> }} [layers] layer values
   * @returns {object} namespace view
   */
  function configView(row, entry, layers = {}) {
    const schema = entry?.fiber?.runtime?.Config
    if (schema === undefined || typeof schema.toJSON !== 'function') {
      return {
        ns: row.entryId, page: row.page, available: false, reason: 'no-config', source: 'config', applies: 'restart',
        schema: undefined, value: undefined, base: undefined, user: undefined, secrets: [], revision: 0,
      }
    }
    if (entry.fiber?.state !== 2) {
      return {
        ns: row.entryId, page: row.page, available: false, reason: 'inactive', source: 'config', applies: 'restart',
        schema: schema.toJSON(), value: undefined, base: undefined, user: undefined, secrets: [], revision: revisionOf(row.entryId, entry),
      }
    }
    const schemaJson = schema.toJSON()
    const value = plainConfig(entry.fiber?.effectiveConfig)
    const redacted = redactSecrets(schema, value)
    const baseRaw = layers.inherited ?? {}
    const userRaw = layers.override ?? entry.options.config ?? {}
    return {
      ns: row.entryId,
      page: row.page,
      available: true,
      source: 'config',
      applies: 'restart',
      autoGenerate: false,
      schema: schemaJson,
      value: redacted.value,
      base: redactSecrets(schema, plainConfig(baseRaw)).value,
      user: redactSecrets(schema, plainConfig(userRaw)).value,
      secrets: redacted.secrets,
      revision: revisionOf(row.entryId, entry),
    }
  }

  /**
   * Build one namespace view from a DSH settings descriptor (volatile path).
   *
   * @param {object} row catalogue row
   * @param {object} descriptor settings descriptor
   * @returns {object} namespace view
   */
  function settingsView(row, descriptor) {
    return {
      ns: row.entryId,
      page: row.page,
      available: true,
      source: 'settings',
      applies: 'live',
      autoGenerate: descriptor.autoGenerate !== false,
      schema: descriptor.schema,
      value: descriptor.value,
      base: descriptor.base,
      user: descriptor.user,
      secrets: Array.isArray(descriptor.secrets) ? descriptor.secrets : [],
      revision: typeof descriptor.revision === 'number' ? descriptor.revision : 0,
    }
  }

  /**
   * Read the layer rows `configEditor.configuration()` reports.
   *
   * @param {object} configEditor `ctx.configEditor`
   * @returns {Map<string, { inherited: object, override: object }>} layers by namespace
   */
  function layerMap(configEditor) {
    const map = new Map()
    if (configEditor === undefined || configEditor === null || typeof configEditor.configuration !== 'function') return map
    let rows
    try {
      rows = configEditor.configuration()
    } catch {
      return map
    }
    for (const row of rows ?? []) {
      const id = row?.entry?.options?.id
      if (typeof id === 'string') map.set(id, { inherited: row.inherited ?? {}, override: row.override ?? {} })
    }
    return map
  }

  /**
   * Build one namespace view, preferring the settings descriptor.
   *
   * @param {string} ns namespace
   * @param {{ settings?: Map<string, object>, configEditor?: object }} [sources] pre-read sources
   * @returns {object} namespace view
   */
  function viewOf(ns, sources = {}) {
    const row = requireEntry(ns, resolveEntry)
    const settings = sources.settings ?? settingsDescriptors(ctx.get('settings'))
    const configEditor = sources.configEditor ?? ctx.get('configEditor')
    const descriptor = settings.get(ns)
    if (descriptor !== undefined) return withLabels(row, settingsView(row, descriptor))
    const entry = findEntry(configEditor, ns)
    if (entry === undefined) {
      return withLabels(row, {
        ns, available: false, reason: 'not-loaded', source: 'config', applies: 'restart',
        schema: undefined, value: undefined, base: undefined, user: undefined, secrets: [], revision: 0,
      })
    }
    const layers = layerMap(configEditor).get(ns)
    return withLabels(row, configView(row, entry, layers))
  }

  /**
   * Describe every managed namespace (the panel's `settings.describe`).
   *
   * @returns {{ writable: boolean, hasDocument: boolean, editorAvailable: boolean, settingsAvailable: boolean, namespaces: object[] }} description
   */
  function describe() {
    const configEditor = ctx.get('configEditor')
    const settings = ctx.get('settings')
    const settingsMap = settingsDescriptors(settings)
    const layers = layerMap(configEditor)
    const namespaces = whitelist.map(ns => {
      const row = resolveEntry(ns)
      try {
        const descriptor = settingsMap.get(ns)
        if (descriptor !== undefined) return withLabels(row, settingsView(row, descriptor))
        const entry = findEntry(configEditor, ns)
        if (entry === undefined) {
          return withLabels(row, {
            ns, page: row.page, available: false, reason: 'not-loaded', source: 'config', applies: 'restart',
            schema: undefined, value: undefined, base: undefined, user: undefined, secrets: [], revision: 0,
          })
        }
        return withLabels(row, configView(row, entry, layers.get(ns)))
      } catch (error) {
        return withLabels(row, {
          ns, page: row.page, available: false, reason: 'describe-failed', error: error instanceof Error ? error.message : String(error),
          source: 'config', applies: 'restart', schema: undefined, value: undefined,
          base: undefined, user: undefined, secrets: [], revision: 0,
        })
      }
    })
    return {
      writable: settings?.writable !== false && configEditor !== undefined && configEditor !== null,
      hasDocument: configEditor !== undefined && configEditor !== null,
      editorAvailable: configEditor !== undefined && configEditor !== null,
      settingsAvailable: settings !== undefined && settings !== null,
      namespaces,
    }
  }

  /**
   * Resolve the write route for one namespace.
   *
   * @param {string} ns namespace
   * @returns {{ kind: 'settings', settings: object }|{ kind: 'config', editor: object, entry: object, row: object }} route
   * @throws {RemoteError} `agentSoftware/not-available` when neither path exists
   */
  function routeOf(ns) {
    const row = requireEntry(ns, resolveEntry)
    const settings = ctx.get('settings')
    if (settings !== undefined && settings !== null && typeof settings.describe === 'function') {
      const map = settingsDescriptors(settings)
      if (map.has(ns)) return { kind: 'settings', settings, row }
    }
    const editor = ctx.get('configEditor')
    if (editor === undefined || editor === null) {
      throw new RemoteError('agentSoftware/not-available', '这个 profile 没有 configEditor，配置无法保存。', { ns })
    }
    const entry = findEntry(editor, ns)
    if (entry === undefined) {
      throw new RemoteError('agentSoftware/not-available', `当前 profile 没有加载 ${ns}，无法保存它的配置。`, { ns })
    }
    return { kind: 'config', editor, entry, row }
  }

  /**
   * Validate path edits against the live schema and JSON shape.
   *
   * @param {object} entry Loader entry
   * @param {ReadonlyArray<{ op: string, path: string[], value?: unknown }>} ops edits
   * @returns {void}
   * @throws {RemoteError} `agentSoftware/rejected` for an unknown or non-JSON path
   */
  function validateOps(entry, ops) {
    const schema = entry?.fiber?.runtime?.Config
    if (schema === undefined || typeof schema.toJSON !== 'function') {
      throw new RemoteError('agentSoftware/not-available', '这个插件没有可读的 Config schema。', {})
    }
    if (!Array.isArray(ops) || ops.length === 0) {
      throw new RemoteError('agentSoftware/rejected', '至少需要一个配置编辑操作。', {})
    }
    const json = schema.toJSON()
    for (const op of ops) {
      if (op === null || typeof op !== 'object' || (op.op !== 'set' && op.op !== 'unset')
        || !Array.isArray(op.path) || op.path.some(part => typeof part !== 'string')) {
        throw new RemoteError('agentSoftware/rejected', '配置编辑操作格式无效。', { op })
      }
      const target = nodeAtPath(json, op.path)
      if (!target.ok) {
        throw new RemoteError('agentSoftware/rejected', `配置字段不存在：${op.path.join('.')}`, { path: op.path })
      }
      if (op.op === 'set') {
        try {
          cloneJsonShaped(op.value)
        } catch (error) {
          throw new RemoteError('agentSoftware/rejected', error instanceof Error ? error.message : String(error), { path: op.path })
        }
      }
    }
  }

  /**
   * Reject a stale write.
   *
   * @param {string} ns namespace
   * @param {object} entry Loader entry
   * @param {Record<string, unknown>} current raw section being written
   * @param {number|undefined|null} expected revision the client read
   * @returns {void}
   * @throws {RemoteError} `settings/conflict`
   */
  function assertRevision(ns, entry, current, expected) {
    if (expected === undefined || expected === null) return
    const actual = revisionOf(ns, entry, current)
    if (actual !== expected) {
      throw new RemoteError(
        'settings/conflict',
        '配置已在别处修改：请重新读取后再决定覆盖或放弃。',
        { ns, expected, actual },
      )
    }
  }

  /**
   * Run one configEditor write with revision checking.
   *
   * @param {string} ns namespace
   * @param {(current: Record<string, unknown>, inherited: Record<string, unknown>) => Record<string, unknown>} change edit
   * @param {number|undefined|null} expected revision
   * @returns {Promise<void>} resolves after persistence and reload
   */
  async function writeConfig(ns, change, expected) {
    const route = routeOf(ns)
    if (route.kind === 'settings') {
      throw new RemoteError('agentSoftware/internal', 'volatile namespace must use its settings route', { ns })
    }
    try {
      await route.editor.edit(route.entry, (current, inherited) => {
        const live = findEntry(route.editor, ns) ?? route.entry
        assertRevision(ns, live, current, expected)
        const next = change(current ?? {}, inherited ?? {})
        try {
          cloneJsonShaped(next)
        } catch (error) {
          throw new RemoteError('agentSoftware/rejected', error instanceof Error ? error.message : String(error), { ns })
        }
        return next
      })
    } catch (error) {
      if (error instanceof RemoteError) throw error
      throw new RemoteError('agentSoftware/rejected', `配置未保存（${ns}）：${messageOf(error)}`, { ns })
    }
  }

  /**
   * Validate the top-level members of a complete section.
   *
   * @param {object} entry Loader entry
   * @param {Record<string, unknown>} section candidate
   * @returns {void}
   */
  function validateSection(entry, section) {
    if (!isPlainObject(section)) {
      throw new RemoteError('agentSoftware/rejected', '配置区必须是一个对象。', {})
    }
    const schema = entry?.fiber?.runtime?.Config
    const json = schema?.toJSON?.()
    if (json === undefined) return
    for (const key of Object.keys(section)) {
      if (!nodeAtPath(json, [key]).ok) {
        throw new RemoteError('agentSoftware/rejected', `配置字段不存在：${key}`, { path: [key] })
      }
    }
    try {
      cloneJsonShaped(section)
    } catch (error) {
      throw new RemoteError('agentSoftware/rejected', error instanceof Error ? error.message : String(error), {})
    }
  }

  /**
   * Run one volatile write and normalize its failure to the panel's wire codes.
   *
   * @param {string} ns namespace
   * @param {() => Promise<unknown>} write settings write
   * @returns {Promise<unknown>} write result
   * @throws {RemoteError} `settings/conflict` or `agentSoftware/rejected`
   */
  async function settingsWrite(ns, write) {
    try {
      return await write()
    } catch (error) {
      const material = error !== null && typeof error === 'object' ? error : {}
      if (material.code === 'SETTINGS_CONFLICT') {
        throw new RemoteError('settings/conflict', messageOf(error), {
          ns,
          expected: material.expected,
          actual: material.actual,
        })
      }
      throw new RemoteError('agentSoftware/rejected', messageOf(error), { ns })
    }
  }

  return {
    describe,

    /**
     * Apply path-addressed edits.
     *
     * @param {string} ns namespace
     * @param {ReadonlyArray<{ op: 'set', path: string[], value: unknown }|{ op: 'unset', path: string[] }>} ops edits
     * @param {number|undefined|null} expected revision
     * @returns {Promise<object>} fresh namespace view
     */
    async mutate(ns, ops, expected) {
      requireEntry(ns, resolveEntry)
      const route = routeOf(ns)
      if (route.kind === 'settings') {
        await settingsWrite(ns, () => route.settings.mutate(ns, ops, expected ?? undefined))
        return viewOf(ns)
      }
      validateOps(route.entry, ops)
      await writeConfig(ns, current => applyPathOps(current, ops), expected)
      return viewOf(ns)
    },

    /**
     * Merge top-level fields into the namespace.
     *
     * @param {string} ns namespace
     * @param {Record<string, unknown>} patch fields
     * @param {number|undefined|null} expected revision
     * @returns {Promise<object>} fresh namespace view
     */
    async update(ns, patch, expected) {
      requireEntry(ns, resolveEntry)
      const route = routeOf(ns)
      if (!isPlainObject(patch)) {
        throw new RemoteError('agentSoftware/rejected', 'patch 必须是一个对象。', {})
      }
      if (route.kind === 'settings') {
        await settingsWrite(ns, () => route.settings.update(ns, patch, expected ?? undefined))
        return viewOf(ns)
      }
      validateSection(route.entry, patch)
      await writeConfig(ns, current => ({ ...current, ...patch }), expected)
      return viewOf(ns)
    },

    /**
     * Replace the whole namespace section.
     *
     * @param {string} ns namespace
     * @param {Record<string, unknown>} section complete values
     * @param {number|undefined|null} expected revision
     * @returns {Promise<object>} fresh namespace view
     */
    async replace(ns, section, expected) {
      requireEntry(ns, resolveEntry)
      const route = routeOf(ns)
      if (!isPlainObject(section)) {
        throw new RemoteError('agentSoftware/rejected', '配置区必须是一个对象。', {})
      }
      if (route.kind === 'settings') {
        await settingsWrite(ns, () => route.settings.replace(ns, section, expected ?? undefined))
        return viewOf(ns)
      }
      validateSection(route.entry, section)
      await writeConfig(ns, () => section, expected)
      return viewOf(ns)
    },

    /**
     * Reset the namespace to its inherited/default values.
     *
     * @param {string} ns namespace
     * @param {number|undefined|null} expected revision
     * @returns {Promise<object>} fresh namespace view
     */
    async reset(ns, expected) {
      requireEntry(ns, resolveEntry)
      const route = routeOf(ns)
      if (route.kind === 'settings') {
        await settingsWrite(ns, () => route.settings.replace(ns, {}, expected ?? undefined))
        return viewOf(ns)
      }
      await writeConfig(ns, () => ({}), expected)
      return viewOf(ns)
    },

    /** @returns {object} one namespace view */
    view(ns) {
      return viewOf(ns)
    },
  }
}
