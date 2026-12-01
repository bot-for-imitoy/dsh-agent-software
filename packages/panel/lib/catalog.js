/**
 * catalog.js — the seventeen namespaces the panel owns, and the service method
 * that produces each one's snapshot.
 *
 * One row per AgentSoftware package plus the panel itself. Rows are the
 * whitelist for `settings.describe`/`mutate`/`update`/`replace`/`reset` and the
 * list `snapshot()` walks. Everything not listed here is left to DSH.
 *
 * @module agent-software-panel/catalog
 */

/**
 * @typedef {object} CatalogEntry
 * @property {string} entryId Loader entry id (profile row id) and settings namespace.
 * @property {string} service Cordis service key provided by the package.
 * @property {string} page Panel page that hosts this namespace's card and form.
 * @property {string|null} method Service method used for the snapshot; `null` for the panel itself.
 * @property {boolean} takesRole Whether the snapshot method expects a role id.
 * @property {string} zh Chinese label.
 * @property {string} en English label.
 * @property {string} packageName npm package name (also the module id).
 */

/** @type {readonly CatalogEntry[]} */
export const CATALOG = Object.freeze([
  Object.freeze({
    entryId: 'agent-software-core', service: 'agentSoftwareStore', page: 'overview',
    method: 'panel', takesRole: false, packageName: 'agent-software-core',
    zh: '公司数据', en: 'Company data',
  }),
  Object.freeze({
    entryId: 'agent-software-clock', service: 'companyClock', page: 'clock',
    method: 'panel', takesRole: false, packageName: 'agent-software-clock',
    zh: '公司时钟', en: 'Company clock',
  }),
  Object.freeze({
    entryId: 'agent-software-roles', service: 'agentSoftwareRoles', page: 'roles',
    method: 'panel', takesRole: false, packageName: 'agent-software-roles',
    zh: '角色与预算', en: 'Roles and budget',
  }),
  Object.freeze({
    entryId: 'agent-software-computers', service: 'computerManager', page: 'computers',
    method: 'panel', takesRole: false, packageName: 'agent-software-computers',
    zh: '电脑后端', en: 'Computers',
  }),
  Object.freeze({
    entryId: 'agent-software-tools-talk', service: 'agentSoftwareTalk', page: 'tools',
    method: 'panel', takesRole: false, packageName: 'agent-software-tools-talk',
    zh: '角色对话', en: 'Role talk',
  }),
  Object.freeze({
    entryId: 'agent-software-tools-client', service: 'agentSoftwareClientInbox', page: 'tools',
    method: 'panel', takesRole: false, packageName: 'agent-software-tools-client',
    zh: '客户频道', en: 'Client channel',
  }),
  Object.freeze({
    entryId: 'agent-software-tools-todo', service: 'agentSoftwareTodo', page: 'tools',
    method: 'panel', takesRole: true, packageName: 'agent-software-tools-todo',
    zh: '待办', en: 'Todos',
  }),
  Object.freeze({
    entryId: 'agent-software-tools-note', service: 'agentSoftwareNote', page: 'tools',
    method: 'panel', takesRole: true, packageName: 'agent-software-tools-note',
    zh: '笔记', en: 'Notes',
  }),
  Object.freeze({
    entryId: 'agent-software-tools-time', service: 'agentSoftwareTime', page: 'tools',
    method: 'panel', takesRole: true, packageName: 'agent-software-tools-time',
    zh: '时间与提醒', en: 'Time and reminders',
  }),
  Object.freeze({
    entryId: 'agent-software-tools-hr', service: 'agentSoftwareHr', page: 'tools',
    method: 'panel', takesRole: false, packageName: 'agent-software-tools-hr',
    zh: '人事', en: 'HR',
  }),
  Object.freeze({
    entryId: 'agent-software-tools-email', service: 'agentSoftwareEmail', page: 'tools',
    method: 'panel', takesRole: false, packageName: 'agent-software-tools-email',
    zh: '邮箱', en: 'Email',
  }),
  Object.freeze({
    entryId: 'agent-software-tools-skill', service: 'agentSoftwareSkill', page: 'tools',
    method: 'panel', takesRole: false, packageName: 'agent-software-tools-skill',
    zh: '技能', en: 'Skills',
  }),
  Object.freeze({
    entryId: 'agent-software-tools-taskview', service: 'agentSoftwareTaskview', page: 'tools',
    method: 'panel', takesRole: false, packageName: 'agent-software-tools-taskview',
    zh: '任务总览', en: 'Task view',
  }),
  Object.freeze({
    entryId: 'agent-software-tools-memory', service: 'agentSoftwareMemory', page: 'tools',
    method: 'panel', takesRole: false, packageName: 'agent-software-tools-memory',
    zh: '长期记忆', en: 'Memory',
  }),
  Object.freeze({
    entryId: 'agent-software-tools-mcp', service: 'agentSoftwareMcp', page: 'tools',
    method: 'panel', takesRole: false, packageName: 'agent-software-tools-mcp',
    zh: 'MCP 接入', en: 'MCP attach',
  }),
  Object.freeze({
    entryId: 'agent-software-app', service: 'agentSoftwareApp', page: 'overview',
    method: 'check', takesRole: false, packageName: 'agent-software-app',
    zh: '组合自检', en: 'Composition check',
  }),
  Object.freeze({
    entryId: 'agent-software-panel', service: 'agentSoftwarePanel', page: 'settings',
    method: null, takesRole: false, packageName: 'agent-software-panel',
    zh: '本面板', en: 'This panel',
  }),
])

/** Settings namespaces this panel may read and write. */
export const WHITELIST = Object.freeze(CATALOG.map(entry => entry.entryId))

/** Snapshot rows only (the panel itself has no `panel()` method). */
export const SNAPSHOT_TARGETS = Object.freeze(CATALOG.filter(entry => entry.method !== null))

/** Service keys the panel probes, in catalogue order. */
export const SERVICE_KEYS = Object.freeze(SNAPSHOT_TARGETS.map(entry => entry.service))

/**
 * Resolve one namespace from the whitelist.
 *
 * @param {string} ns profile entry id
 * @returns {CatalogEntry|undefined} the row
 */
export function entryOf(ns) {
  return CATALOG.find(entry => entry.entryId === ns)
}

/**
 * Resolve one snapshot row from a service key.
 *
 * @param {string} service service key
 * @returns {CatalogEntry|undefined} the row
 */
export function targetOf(service) {
  return SNAPSHOT_TARGETS.find(entry => entry.service === service)
}
