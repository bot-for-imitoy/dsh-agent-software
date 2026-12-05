/**
 * dev.js — the developer page's Host side.
 *
 * Everything here is gated twice: `devMode` must be on in the panel's own
 * config, and a destructive operation must also carry the confirmation word.
 * The Host never trusts the browser for either check, and every attempt —
 * allowed or refused — becomes one audit record.
 *
 * The operations split into read-only (`raw`, `logTail`) and mutating
 * (`tick.force`, `import.preview`/`import.apply`, `reset`). Mutating operations
 * export a full data backup before they touch the data directory; imports also
 * produce a diff preview first and require a second, confirmed call to apply.
 *
 * @module agent-software-panel/dev
 */
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { readPanelConfig } from './config.js'
import { CATALOG, SERVICE_KEYS } from './catalog.js'
import { dshHome, logTailView } from './logtail.js'
import { isPlainObject, rootNode, unknownKinds } from './schema.js'
import { loadShipped } from './shipped.js'

const protocol = await loadShipped('@deepseek-ai/dsh-typert-protocol')
const { RemoteError } = protocol

/** Word a dangerous action must repeat. */
export const CONFIRM_WORD = 'CONFIRM'

/** Preview lifetime. */
export const PREVIEW_TTL_MS = 10 * 60_000

/** Maximum accepted import payload. */
export const IMPORT_MAX_BYTES = 1_048_576

/** Files a raw JSON import may replace. */
export const IMPORT_TARGETS = Object.freeze([
  Object.freeze({ id: 'company', pattern: /^company\.json$/, shape: 'object' }),
  Object.freeze({ id: 'groups', pattern: /^groups\.json$/, shape: 'object' }),
  Object.freeze({ id: 'todos', pattern: /^roles\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}\/todos\.json$/, shape: 'items' }),
  Object.freeze({ id: 'reminders', pattern: /^roles\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}\/reminders\.json$/, shape: 'items' }),
])

/** Reset targets the Host accepts. */
export const RESET_TARGETS = Object.freeze([
  Object.freeze({ id: 'company', message: '把 company.json 恢复为默认公司状态（备份后删除并重建）。' }),
  Object.freeze({ id: 'groups', message: '删除 groups.json；下次 talk 时按配置重新生成。' }),
  Object.freeze({ id: 'clock-timers', message: '取消时钟当前登记的所有提醒定时器。' }),
  Object.freeze({ id: 'role-todos', message: '清空一个角色的 todos.json。需要 roleId。' }),
  Object.freeze({ id: 'role-reminders', message: '清空一个角色的 reminders.json。需要 roleId。' }),
])

/**
 * Create the developer API.
 *
 * @param {object} ctx Cordis context of the panel plugin
 * @param {{ getConfig: Function, snapshot: Function, describe: Function, audit: object, timeline?: object, env?: NodeJS.ProcessEnv }} deps collaborators
 * @returns {{ dispatch: (op: string, payload?: object) => Promise<object>, contract: () => object }} developer API
 */
export function createDev(ctx, deps) {
  const { getConfig, snapshot, describe, audit, timeline } = deps
  const catalog = deps.catalog
  const catalogRows = () => (typeof catalog?.list === 'function' ? catalog.list() : CATALOG)
  const catalogServices = () => (typeof catalog?.serviceKeys === 'function' ? catalog.serviceKeys() : SERVICE_KEYS)
  const env = deps.env ?? process.env
  /** @type {Map<string, { file: string, json: unknown, diff: object, backup: object|undefined, at: number }>} */
  const previews = new Map()

  /** @returns {boolean} whether developer mode is on */
  function devMode() {
    return readPanelConfig(getConfig()).devMode === true
  }

  /**
   * Refuse the call unless developer mode is on.
   *
   * @param {string} op operation name
   * @returns {void}
   * @throws {RemoteError} `agentSoftware/dev-required`
   */
  function requireDev(op) {
    if (devMode()) return
    audit.record({ action: `dev.${op}`, target: 'dev', outcome: 'refused', detail: { reason: 'dev-mode-off' } })
    throw new RemoteError('agentSoftware/dev-required', '开发者模式未开启：请在面板设置里打开 devMode。', { op })
  }

  /**
   * Refuse the call unless the confirmation word matches.
   *
   * @param {string} op operation name
   * @param {object} payload call payload
   * @returns {void}
   * @throws {RemoteError} `agentSoftware/confirm-required`
   */
  function requireConfirm(op, payload) {
    if (typeof payload?.confirm === 'string' && payload.confirm.trim() === CONFIRM_WORD) return
    audit.record({ action: `dev.${op}`, target: 'dev', outcome: 'refused', detail: { reason: 'confirm-missing' } })
    throw new RemoteError(
      'agentSoftware/confirm-required',
      `这个操作需要确认词。请输入 ${CONFIRM_WORD} 后再提交。`,
      { op, confirmWord: CONFIRM_WORD },
    )
  }

  /** @returns {object} required services */
  function requireStore() {
    const store = ctx.get('agentSoftwareStore')
    if (store === undefined || store === null) {
      throw new RemoteError('agentSoftware/not-available', 'agentSoftwareStore 未加载：数据操作不可用。', {})
    }
    return store
  }

  /** @returns {object} clock service */
  function requireClock() {
    const clock = ctx.get('companyClock')
    if (clock === undefined || clock === null) {
      throw new RemoteError('agentSoftware/not-available', 'companyClock 未加载。', {})
    }
    return clock
  }

  /**
   * Export a full data archive before a destructive write.
   *
   * @param {string} reason archive name fragment
   * @returns {{ path: string, bytes: number, files: number, format: string }|undefined} backup summary
   */
  function backupBefore(reason) {
    const store = requireStore()
    const home = dshHome(env)
    const dir = path.join(home, 'backups', 'agent-software-panel')
    mkdirSync(dir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const destPath = path.join(dir, `${reason}-${stamp}.tar.gz`)
    return store.backup({ destPath, format: 'tar.gz' })
  }

  /**
   * Read-only raw dump: raw panel JSON, environment, contracts and schema kinds
   * the form model does not flatten.
   *
   * @returns {Promise<object>} raw dump
   */
  async function raw() {
    const aggregate = await snapshot()
    const description = describe()
    const kinds = []
    for (const view of description.namespaces) {
      if (view.available !== true || view.schema === undefined) continue
      const json = view.schema
      if (rootNode(json) === undefined) continue
      for (const kind of unknownKinds(json)) kinds.push({ ns: view.ns, ...kind })
    }
    return {
      generatedAt: new Date().toISOString(),
      env: {
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        dshHome: dshHome(env),
        pid: process.pid,
        uptimeSeconds: Math.round(process.uptime()),
      },
      contracts: {
        remote: {
          namespace: 'agentSoftware',
          methods: ['snapshot', 'settings.describe', 'settings.mutate', 'settings.update', 'settings.replace', 'settings.reset', 'action', 'dev'],
        },
        confirmWord: CONFIRM_WORD,
        confirmWordNote: '危险操作必须在 Web 表单里手动输入这个大写单词；Host 侧校验，不依赖前端。',
        catalog: catalogRows().map(row => ({ entryId: row.entryId, service: row.service, page: row.page })),
        services: catalogServices(),
        pages: aggregate.panel.pages,
        imports: IMPORT_TARGETS.map(target => ({ id: target.id, pattern: String(target.pattern) })),
        resets: RESET_TARGETS,
      },
      panel: aggregate.panel,
      services: aggregate.services.map(row => ({
        entryId: row.entryId,
        service: row.service,
        present: row.present,
        ok: row.ok,
        raw: row.ok ? row.value : { error: row.error },
      })),
      settingsAutoPages: autoPages(),
      unknownKinds: kinds,
      timeline: timeline === undefined ? [] : timeline.list(60),
      audit: audit.list(60),
    }
  }

  /**
   * Report which managed namespaces still own a DSH-generated settings page.
   *
   * A namespace appears here only when `ctx.settings.describe()` lists it (its
   * Config declares a volatile field) and its instance policy still allows an
   * automatic page. This is the migration gate's observable: after
   * `configure({ auto: false })`, a listed namespace's `autoGenerate` is false
   * or the namespace is gone.
   *
   * @returns {{ available: boolean, pages: object[], managed: object[] }} report
   */
  function autoPages() {
    const settings = ctx.get('settings')
    if (settings === undefined || settings === null || typeof settings.describe !== 'function') {
      return { available: false, pages: [], managed: catalogRows().map(row => ({ ns: row.entryId, listed: false, autoGenerate: null })) }
    }
    let rows
    try {
      rows = settings.describe({ redactSecrets: true })
    } catch {
      return { available: false, pages: [], managed: catalogRows().map(row => ({ ns: row.entryId, listed: false, autoGenerate: null })) }
    }
    const pages = (Array.isArray(rows) ? rows : rows?.namespaces ?? []).map(row => ({
      ns: row.ns,
      autoGenerate: row.autoGenerate !== false,
      revision: row.revision,
    }))
    return {
      available: true,
      pages,
      managed: catalogRows().map(row => {
        const page = pages.find(entry => entry.ns === row.entryId)
        return { ns: row.entryId, listed: page !== undefined, autoGenerate: page === undefined ? null : page.autoGenerate }
      }),
    }
  }

  /**
   * Build the diff for one import preview.
   *
   * @param {string} file target file
   * @param {unknown} before current value
   * @param {unknown} after candidate value
   * @returns {object} diff summary
   */
  function diffOf(file, before, after) {
    const shape = IMPORT_TARGETS.find(target => target.pattern.test(file))?.shape
    if (shape === 'items') {
      const beforeItems = Array.isArray(before?.items) ? before.items : []
      const afterItems = Array.isArray(after?.items) ? after.items : []
      const ids = items => new Set(items.map(item => String(item?.id ?? '')).filter(id => id !== ''))
      const beforeIds = ids(beforeItems)
      const afterIds = ids(afterItems)
      return {
        kind: 'items',
        beforeCount: beforeItems.length,
        afterCount: afterItems.length,
        addedIds: [...afterIds].filter(id => !beforeIds.has(id)).slice(0, 50),
        removedIds: [...beforeIds].filter(id => !afterIds.has(id)).slice(0, 50),
        beforePreview: JSON.stringify(before ?? null, null, 2).slice(0, 4000),
        afterPreview: JSON.stringify(after ?? null, null, 2).slice(0, 4000),
      }
    }
    const beforeKeys = isPlainObject(before) ? Object.keys(before) : []
    const afterKeys = isPlainObject(after) ? Object.keys(after) : []
    return {
      kind: 'object',
      beforeKeys,
      afterKeys,
      addedKeys: afterKeys.filter(key => !beforeKeys.includes(key)),
      removedKeys: beforeKeys.filter(key => !afterKeys.includes(key)),
      beforePreview: JSON.stringify(before ?? null, null, 2).slice(0, 4000),
      afterPreview: JSON.stringify(after ?? null, null, 2).slice(0, 4000),
    }
  }

  /**
   * Validate an import candidate.
   *
   * @param {object} payload call payload
   * @returns {{ file: string, json: unknown }} candidate
   */
  function importCandidate(payload) {
    const file = payload?.file
    if (typeof file !== 'string' || file === '') {
      throw new RemoteError('agentSoftware/rejected', '必须指定要导入的文件。', {})
    }
    const target = IMPORT_TARGETS.find(row => row.pattern.test(file))
    if (target === undefined) {
      throw new RemoteError('agentSoftware/rejected', `不允许导入这个文件：${file}`, { file })
    }
    let json = payload?.json
    if (typeof json === 'string') {
      if (Buffer.byteLength(json, 'utf8') > IMPORT_MAX_BYTES) {
        throw new RemoteError('agentSoftware/rejected', '导入内容超过 1 MiB 上限。', { file })
      }
      try {
        json = JSON.parse(json)
      } catch (error) {
        throw new RemoteError('agentSoftware/rejected', `导入内容不是合法 JSON：${messageOf(error)}`, { file })
      }
    }
    const text = JSON.stringify(json ?? null)
    if (Buffer.byteLength(text, 'utf8') > IMPORT_MAX_BYTES) {
      throw new RemoteError('agentSoftware/rejected', '导入内容超过 1 MiB 上限。', { file })
    }
    if (!isPlainObject(json)) {
      throw new RemoteError('agentSoftware/rejected', `${file} 的根必须是一个对象。`, { file })
    }
    if (target.shape === 'items' && !Array.isArray(json.items)) {
      throw new RemoteError('agentSoftware/rejected', `${file} 需要 {"items": [...]} 形状。`, { file })
    }
    return { file, json }
  }

  /**
   * Preview one import: validate, back up, and remember the candidate.
   *
   * @param {object} payload call payload
   * @returns {object} preview
   */
  function importPreview(payload) {
    const { file, json } = importCandidate(payload)
    const store = requireStore()
    const before = store.readJson(file, undefined)
    const backup = backupBefore('import')
    const diff = diffOf(file, before, json)
    const previewId = randomUUID()
    previews.set(previewId, { file, json, diff, backup, at: Date.now() })
    for (const [id, preview] of previews) {
      if (Date.now() - preview.at > PREVIEW_TTL_MS) previews.delete(id)
    }
    audit.record({
      action: 'dev.import.preview',
      target: file,
      outcome: 'preview',
      detail: { previewId, backup: backup?.path, bytes: Buffer.byteLength(JSON.stringify(json), 'utf8') },
    })
    timeline?.push('panel', 'dev.import.preview', { id: previewId })
    return {
      previewId,
      file,
      diff,
      backup,
      confirmWord: CONFIRM_WORD,
      expiresAt: new Date(Date.now() + PREVIEW_TTL_MS).toISOString(),
    }
  }

  /**
   * Apply a remembered import preview.
   *
   * @param {object} payload `{ previewId, confirm }`
   * @returns {object} write result
   */
  async function importApply(payload) {
    requireConfirm('import.apply', payload)
    const previewId = payload?.previewId
    const preview = typeof previewId === 'string' ? previews.get(previewId) : undefined
    if (preview === undefined) {
      throw new RemoteError('agentSoftware/preview-missing', '导入预览不存在或已过期，请重新预览。', { previewId: String(previewId) })
    }
    if (Date.now() - preview.at > PREVIEW_TTL_MS) {
      previews.delete(previewId)
      throw new RemoteError('agentSoftware/preview-missing', '导入预览已超过 10 分钟，请重新预览。', { previewId })
    }
    const store = requireStore()
    store.writeJson(preview.file, preview.json)
    previews.delete(previewId)
    audit.record({
      action: 'dev.import.apply',
      target: preview.file,
      outcome: 'ok',
      detail: { previewId, backup: preview.backup?.path, bytes: Buffer.byteLength(JSON.stringify(preview.json), 'utf8') },
    })
    timeline?.push('panel', 'dev.import.apply')
    return { file: preview.file, backup: preview.backup, writtenAt: new Date().toISOString(), snapshot: await snapshot() }
  }

  /**
   * Reset one data target after backing up.
   *
   * @param {object} payload `{ target, roleId?, confirm }`
   * @returns {object} reset result
   */
  async function reset(payload) {
    requireConfirm('reset', payload)
    const target = payload?.target
    if (typeof target !== 'string' || !RESET_TARGETS.some(row => row.id === target)) {
      throw new RemoteError('agentSoftware/rejected', `未知的重置目标：${JSON.stringify(target)}`, { target: String(target) })
    }
    const roleId = payload?.roleId
    if (target.startsWith('role-') && (typeof roleId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(roleId))) {
      throw new RemoteError('agentSoftware/rejected', '这个重置目标需要一个合法的 roleId。', { target })
    }
    const store = requireStore()
    const backup = backupBefore(`reset-${target}`)
    let detail
    switch (target) {
      case 'company': {
        store.remove('company.json')
        store.writeJson('company.json', store.companyState())
        detail = { file: 'company.json', reset: 'defaults' }
        break
      }
      case 'groups': {
        store.remove('groups.json')
        detail = { file: 'groups.json', reset: 'removed' }
        break
      }
      case 'clock-timers': {
        const clock = requireClock()
        const timers = clock.panel?.().timers ?? []
        let cancelled = 0
        for (const timer of timers) {
          try {
            if (clock.cancelTimer?.(timer.id) !== false) cancelled += 1
          } catch {}
        }
        detail = { timers: timers.length, cancelled }
        break
      }
      case 'role-todos':
      case 'role-reminders': {
        const file = `roles/${roleId}/${target === 'role-todos' ? 'todos' : 'reminders'}.json`
        store.remove(file)
        detail = { file, reset: 'removed' }
        break
      }
      default:
        throw new RemoteError('agentSoftware/rejected', `未知的重置目标：${target}`, { target })
    }
    audit.record({ action: 'dev.reset', target, outcome: 'ok', detail: { ...detail, backup: backup?.path } })
    timeline?.push('panel', `dev.reset:${target}`)
    return { target, backup, detail, snapshot: await snapshot() }
  }

  /**
   * Force one clock tick.
   *
   * @param {object} payload `{ confirm }`
   * @returns {object} tick result
   */
  async function tickForce(payload) {
    requireConfirm('tick.force', payload)
    const clock = requireClock()
    if (typeof clock.tick !== 'function') {
      throw new RemoteError('agentSoftware/not-available', 'companyClock 没有 tick()。', {})
    }
    clock.tick()
    const now = typeof clock.now === 'function' ? clock.now() : null
    audit.record({ action: 'dev.tick.force', target: 'companyClock', outcome: 'ok' })
    timeline?.push('panel', 'dev.tick.force')
    return { now, snapshot: await snapshot() }
  }

  /**
   * Dispatch one developer operation.
   *
   * @param {string} op operation name
   * @param {object} [payload] payload
   * @returns {Promise<object>} result
   */
  async function dispatch(op, payload = {}) {
    const name = String(op ?? '')
    requireDev(name)
    try {
      switch (name) {
        // These are awaited, not returned: a returned promise would escape the
        // `catch` below and skip the audit record on failure.
        case 'raw':
          return await raw()
        case 'logTail':
          return { log: logTailView({ env }), audit: audit.list(100) }
        case 'tick.force':
          return await tickForce(payload)
        case 'import.preview':
          return await importPreview(payload)
        case 'import.apply':
          return await importApply(payload)
        case 'reset':
          return await reset(payload)
        default:
          throw new RemoteError('agentSoftware/unknown-action', `未知的开发者操作：${JSON.stringify(name)}`, { op: name })
      }
    } catch (error) {
      if (error?.code !== 'agentSoftware/confirm-required') {
        audit.record({ action: `dev.${name}`, target: 'dev', outcome: 'error', detail: { code: error?.code, message: messageOf(error) } })
      }
      throw error
    }
  }

  /**
   * Static contract facts for the developer page.
   *
   * @returns {object} contract
   */
  function contract() {
    return {
      confirmWord: CONFIRM_WORD,
      imports: IMPORT_TARGETS.map(target => ({ id: target.id, pattern: String(target.pattern) })),
      resets: RESET_TARGETS.map(row => ({ ...row })),
    }
  }

  return { dispatch, contract }
}

/**
 * @param {unknown} error caught value
 * @returns {string} message
 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}
