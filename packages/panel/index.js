/**
 * agent-software-panel — the unified 虚拟公司 panel for the AgentSoftware
 * plugin family.
 *
 * Host half:
 *  - `agentSoftwarePanel` Cordis service, exported to the browser as the
 *    `agentSoftware` Remote namespace (source-mode Typert markers);
 *  - `snapshot()` aggregates every family service's `panel()` read;
 *  - `settings.*` is a whitelisted proxy over DSH's settings/config editor for
 *    the eleven managed namespaces;
 *  - `action()` runs safe operations (refresh/health/export/clock pause+resume);
 *  - `dev()` runs developer-mode operations behind `devMode` + a confirmation
 *    word + audit records.
 *
 * Client half: `client.js` registers one sidebar entry and the `main` panel
 * with overview/clock/roles/computers/tools/settings/developer pages.
 *
 * @module agent-software-panel
 */
import { loadShipped } from './lib/shipped.js'
import { Config, readPanelConfig } from './lib/config.js'
import { createAudit } from './lib/audit.js'
import { createSettingsProxy } from './lib/describe.js'
import { createSnapshot } from './lib/snapshot.js'
import { createCustomer } from './lib/customer.js'
import { createTimeline } from './lib/timeline.js'
import { createPanelRegistry } from './lib/registry.js'
import { createActions } from './lib/actions.js'
import { createDev, CONFIRM_WORD } from './lib/dev.js'
import { SERVICE_KEY, markRemoteMethods } from './lib/remote.js'

const cordis = await loadShipped('@deepseek-ai/cordis')
const protocol = await loadShipped('@deepseek-ai/dsh-typert-protocol')
const { Service } = cordis
const { RemoteError, bindTypertRemote } = protocol

/** Cordis diagnostic name (must match the package name). */
export const name = 'agent-software-panel'

/** Required services: every family service is optional; the panel degrades. */
export const inject = []

export { Config, CONFIRM_WORD }

/**
 * The panel's Host service.
 *
 * Methods listed in `lib/remote.js` are exported to the browser. Parameter
 * names matter: the Gateway's source-mode fallback reads them from the method
 * source, so keep them plain identifiers matching the client descriptors.
 */
/** Seed descriptor exported for reconciliation tests; the registry already seeds it. */
export const PANEL_ENTRY = Object.freeze({
  "entryId": "agent-software-panel",
  "service": "agentSoftwarePanel",
  "page": "settings",
  "method": null,
  "takesRole": false,
  "packageName": "agent-software-panel",
  "zh": "本面板",
  "en": "This panel"
})

export class AgentSoftwarePanel extends Service {
  /**
   * @param {import('@deepseek-ai/cordis').Context} ctx plugin context
   * @param {{ getConfig: () => object }} options live configuration reader
   */
  constructor(ctx, options) {
    super(ctx, SERVICE_KEY)
    this.typertRemote = bindTypertRemote(this, SERVICE_KEY, { namespace: 'agentSoftware' })
    this.timeline = createTimeline()
    this.registry = createPanelRegistry()
    this.audit = createAudit({ getStore: () => ctx.get('agentSoftwareStore') })
    this.settingsProxy = createSettingsProxy(ctx, { catalog: this.registry })
    this.reader = createSnapshot(ctx, { getConfig: options.getConfig, timeline: this.timeline, catalog: this.registry })
    this.customer = createCustomer({ ctx })
    this.actions = createActions(ctx, {
      snapshot: () => this.reader.snapshot(null),
      describe: () => this.settingsProxy.describe(),
      audit: this.audit,
      timeline: this.timeline,
      getConfig: options.getConfig,
    })
    this.developer = createDev(ctx, {
      getConfig: options.getConfig,
      catalog: this.registry,
      snapshot: () => this.reader.snapshot(null),
      describe: () => this.settingsProxy.describe(),
      audit: this.audit,
      timeline: this.timeline,
    })
    // The clock may appear after the panel; bind whenever it exists and drop the
    // subscription when it goes away, so the panel never holds a dead listener.
    ctx.inject(['companyClock'], clockCtx => this.timeline.bind(clockCtx.companyClock))
  }

  /**
   * Aggregate snapshot of the whole company.
   *
   * @param {string|null} roleId role scope for todo/note/time panels; null picks the first role
   * @param {{ activityLimit?: number, activityCursor?: string }} [paging] activity page (PANEL-7)
   * @returns {Promise<object>} snapshot
   */
  /**
   * Register one panel entry for this context only (R4 self-registration).
   *
   * @param {object} entry descriptor
   * @returns {{ ok: true, added: boolean, changed: boolean, entryId: string }} outcome
   */
  registerEntry(entry) {
    return this.registry.register(entry)
  }

  /** @returns {object[]} effective panel entries (seed + registered) */
  listEntries() {
    return this.registry.list()
  }

  snapshot(roleId, paging) {
    return this.reader.snapshot(
      typeof roleId === 'string' && roleId !== '' ? roleId : null,
      paging !== null && typeof paging === 'object' ? paging : {},
    )
  }

  /**
   * Read one note's full body on demand (expanded in the note browser).
   *
   * @param {string} roleId role id
   * @param {string} name note file name
   * @returns {object} `{ ok, note }` or `{ ok: false, error }`
   */
  'note.read'(roleId, name) {
    return this.reader.readNote(roleId, name)
  }

  /**
   * One human window: employee threads that called the client.
   *
   * @returns {object} threads
   */
  'client.threads'() {
    return this.customer.threads()
  }

  /** Client-initiated targets (admitted only). */
  'client.targets'() {
    return this.customer.targets()
  }

  /** Live-talk lock state + targets. */
  'client.state'() {
    return this.customer.state()
  }

  /**
   * Send a client-initiated talk/email.
   *
   * @param {string} roleId employee id
   * @param {string} mode talk/email
   * @param {string} text message
   * @returns {Promise<object>} result
   */
  'client.send'(roleId, mode, text) {
    return this.customer.send({ roleId, mode, text })
  }

  /** End the current client live talk. */
  'client.end'() {
    return this.customer.end()
  }

  /**
   * Messages in one employee thread.
   *
   * @param {string} roleId employee id
   * @returns {object} thread
   */
  'client.thread'(roleId) {
    return this.customer.thread(roleId)
  }

  /**
   * Reply to one client request from the human window.
   *
   * @param {string} requestId client request id
   * @param {string} text reply body
   * @returns {Promise<object>} result
   */
  'client.reply'(requestId, text) {
    return this.customer.reply({ requestId, text })
  }

  /**
   * Dev-mode role profile edit (allowlisted fields).
   *
   * @param {string} roleId role id
   * @param {object} patch fields
   * @returns {object} updated role
   */
  'roles.update'(roleId, patch) {
    const roles = this.ctx.get('agentSoftwareRoles')
    if (roles === undefined || typeof roles.updateProfile !== 'function') {
      throw new RemoteError('agentSoftware/not-available', 'agentSoftwareRoles 不可用，无法编辑角色。')
    }
    try {
      return { ok: true, role: roles.updateProfile(roleId, patch, { by: 'dev' }) }
    } catch (error) {
      return { ok: false, error: { code: error?.code ?? 'E_ROLE', message: error instanceof Error ? error.message : String(error) } }
    }
  }

  /**
   * Dev-mode admission edit.
   *
   * @param {string} roleId role id
   * @param {string} membership in/out
   * @param {string} reason audit reason
   * @returns {Promise<object>} updated role
   */
  async 'roles.membership'(roleId, membership, reason) {
    const roles = this.ctx.get('agentSoftwareRoles')
    if (roles === undefined || typeof roles.setMembership !== 'function') {
      throw new RemoteError('agentSoftware/not-available', 'agentSoftwareRoles 不可用，无法编辑准入。')
    }
    try {
      const role = membership === 'out'
        ? await roles.remove(roleId, { by: 'dev', reason })
        : roles.setMembership(roleId, 'in', { by: 'dev', via: 'dev', reason })
      return { ok: true, role }
    } catch (error) {
      return { ok: false, error: { code: error?.code ?? 'E_ROLE', message: error instanceof Error ? error.message : String(error) } }
    }
  }

  /** @returns {object} whitelisted settings description */
  'settings.describe'() {
    return this.settingsProxy.describe()
  }

  /**
   * @param {string} ns namespace
   * @param {Array<object>} ops path edits
   * @param {number|null} revision expected revision
   * @returns {Promise<object>} fresh namespace view
   */
  'settings.mutate'(ns, ops, revision) {
    return this.settingsProxy.mutate(ns, ops, revision)
  }

  /**
   * @param {string} ns namespace
   * @param {object} patch fields
   * @param {number|null} revision expected revision
   * @returns {Promise<object>} fresh namespace view
   */
  'settings.update'(ns, patch, revision) {
    return this.settingsProxy.update(ns, patch, revision)
  }

  /**
   * @param {string} ns namespace
   * @param {object} section complete values
   * @param {number|null} revision expected revision
   * @returns {Promise<object>} fresh namespace view
   */
  'settings.replace'(ns, section, revision) {
    return this.settingsProxy.replace(ns, section, revision)
  }

  /**
   * @param {string} ns namespace
   * @param {number|null} revision expected revision
   * @returns {Promise<object>} fresh namespace view
   */
  'settings.reset'(ns, revision) {
    return this.settingsProxy.reset(ns, revision)
  }

  /**
   * Run one safe action.
   *
   * @param {string} action action name
   * @param {object} payload payload
   * @returns {Promise<object>} result
   */
  action(action, payload) {
    return this.actions.dispatch(action, payload ?? {})
  }

  /**
   * Run one developer operation.
   *
   * @param {string} op operation name
   * @param {object} payload payload
   * @returns {Promise<object>} result
   */
  dev(op, payload) {
    return this.developer.dispatch(op, payload ?? {})
  }
}

markRemoteMethods(AgentSoftwarePanel.prototype)

/**
 * Main plugin entry.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx plugin context
 * @param {Record<string, unknown>} config live plugin configuration
 * @returns {void}
 * @throws {Error} when another panel instance already provides the service
 */
export function apply(ctx, config) {
  if (ctx.get(SERVICE_KEY) !== undefined) {
    throw new Error('agentSoftwarePanel 已被另一个插件注册；请只启用一个 agent-software-panel。')
  }
  new AgentSoftwarePanel(ctx, { getConfig: () => readPanelConfig(config) })
  try {
    ctx.logger?.info?.(
      `[agent-software-panel] ready; namespace=agentSoftware, devMode=${readPanelConfig(config).devMode}, hidden=${JSON.stringify(readPanelConfig(config).hiddenPanels)}`,
    )
  } catch {}
}

/** Re-exported so tests and callers can name the refusal code. */
export { RemoteError }
