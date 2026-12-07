/**
 * manager.js — the `computerManager` service: a backend registry, per-role
 * instance records in `computers.json`, and the SPEC-P1 §2.4 method surface.
 *
 * `local` is registered up front and is always the last-resort backend. A
 * configured backend that is unavailable (or whose `provision()` throws) is
 * reported as a warning and replaced by `local`, so a role always has a
 * working computer as long as the data store exists.
 *
 * Backends are plain objects registered through `register({ id, ... })`:
 *
 * ```js
 * computerManager.register({
 *   id: 'docker',
 *   available: () => true,                    // boolean | () => boolean | { available, detail }
 *   detail: 'docker 26',
 *   async provision({ roleId, dir }) { return { detail: 'container abc' } },
 *   async exec({ roleId, dir }, command, { timeoutMs, maxBytes }) { ... },
 *   async status({ roleId, dir }) { return { ready: true, detail: '' } },
 *   async destroy({ roleId, dir }) {},
 *   async copyIn({ roleId, dir }, hostPath, remotePath) {},
 *   async copyOut({ roleId, dir }, remotePath, hostPath) {},
 * })
 * ```
 *
 * @module agent-software-computers/manager
 */
import { chmodSync, mkdirSync } from 'node:fs'
import { CODES, ComputerError, messageOf } from './errors.js'
import { createLocalBackend } from './local.js'

/** Instance record file, relative to the data root. */
export const INSTANCES_FILE = 'computers.json'

/** Role ids are also directory names, so they stay inside a strict alphabet. */
const ROLE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

/** Backend ids appear in configuration and status output. */
const BACKEND_ID = /^[a-z0-9][a-z0-9-]{0,31}$/

/**
 * Validate a role id used as a directory name.
 *
 * @param {unknown} roleId candidate
 * @returns {string} the role id
 * @throws {ComputerError} `E_BAD_ROLE_ID`
 */
export function requireRoleId(roleId) {
  const id = typeof roleId === 'string' ? roleId.trim() : ''
  if (id === '' || !ROLE_ID.test(id) || id === '.' || id === '..' || id.includes('..')) {
    throw new ComputerError(CODES.BAD_ROLE_ID, `roleId 非法（会当成目录名）：${JSON.stringify(roleId)}`)
  }
  return id
}

/**
 * Normalize a backend spec into the internal shape, filling optional methods.
 *
 * @param {any} spec registration spec
 * @returns {any} backend
 */
function normalizeBackend(spec) {
  const unsupported = name => async () => {
    throw new ComputerError(CODES.UNSUPPORTED, `后端 ${spec.id} 不支持 ${name}`)
  }
  return {
    id: spec.id,
    available: spec.available ?? true,
    detail: typeof spec.detail === 'string' ? spec.detail : '',
    provision: typeof spec.provision === 'function' ? spec.provision : async () => ({ detail: spec.detail ?? '' }),
    exec: spec.exec,
    // A backend without `status()` must not answer "ready: true" — that would
    // turn a missing capability into a false health claim, which is exactly the
    // PANEL-5 failure mode. `liveStateOf` reports these as `recorded` instead.
    status: typeof spec.status === 'function' ? spec.status : undefined,
    destroy: typeof spec.destroy === 'function' ? spec.destroy : async () => {},
    ...(typeof spec.start === 'function' ? { start: spec.start } : {}),
    ...(typeof spec.stop === 'function' ? { stop: spec.stop } : {}),
    ...(typeof spec.logs === 'function' ? { logs: spec.logs } : {}),
    copyIn: typeof spec.copyIn === 'function' ? spec.copyIn : unsupported('copyIn'),
    copyOut: typeof spec.copyOut === 'function' ? spec.copyOut : unsupported('copyOut'),
    ...(typeof spec.wrapCommand === 'function' ? { wrapCommand: spec.wrapCommand } : {}),
  }
}

/**
 * Normalize one exec result to the SPEC shape.
 *
 * @param {any} result backend result
 * @returns {{ code: number, stdout: string, stderr: string } & Record<string, any>} result
 */
export function normalizeExec(result) {
  const raw = Number(result?.code)
  return {
    code: Number.isFinite(raw) ? Math.trunc(raw) : 1,
    stdout: typeof result?.stdout === 'string' ? result.stdout : String(result?.stdout ?? ''),
    stderr: typeof result?.stderr === 'string' ? result.stderr : String(result?.stderr ?? ''),
    ...(result?.timedOut === true ? { timedOut: true } : {}),
    ...(result?.truncated === true ? { truncated: true } : {}),
    ...(result?.fallback === true ? { fallback: true } : {}),
    ...(result?.unsandboxed === true ? { unsandboxed: true } : {}),
  }
}

/**
 * Keep a positive finite number, otherwise `undefined`.
 *
 * @param {unknown} value candidate
 * @returns {number | undefined} positive number
 */
function positive(value) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : undefined
}

/**
 * Normalize one backend lifecycle result.
 *
 * @param {any} result backend result
 * @param {{ detail?: string }} fallback fallback detail
 * @returns {{ detail: string, running?: boolean, changed?: boolean } & Record<string, any>} lifecycle result
 */
export function normalizeLifecycle(result, fallback = {}) {
  return {
    detail: typeof result?.detail === 'string' ? result.detail : String(fallback.detail ?? ''),
    ...(typeof result?.running === 'boolean' ? { running: result.running } : {}),
    ...(typeof result?.changed === 'boolean' ? { changed: result.changed } : {}),
  }
}

/**
 * Normalize one backend log result.
 *
 * @param {any} result backend result
 * @returns {{ logs: string, truncated?: boolean, detail?: string }} logs
 */
export function normalizeLogs(result) {
  return {
    logs: typeof result?.logs === 'string' ? result.logs : String(result?.logs ?? ''),
    ...(result?.truncated === true ? { truncated: true } : {}),
    ...(typeof result?.detail === 'string' ? { detail: result.detail } : {}),
  }
}

/**
 * Create the manager.
 *
 * @param {object} options manager options
 * @param {() => any} options.getStore resolves `agentSoftwareStore`
 * @param {() => any} options.getSettings resolves the live plugin config
 * @param {{ info: Function, warn: Function, error: Function }} [options.logger] logger
 * @param {typeof import('node:child_process').spawn} [options.spawn] spawner for the local backend (tests)
 * @returns {object} `computerManager`
 */
export function createComputerManager(options) {
  const getStore = options.getStore
  const getSettings = options.getSettings
  const getRoles = options.getRoles
  const getIdentity = options.getIdentity
  const logger = options.logger ?? console

  const settings = () => getSettings() ?? {}
  const local = createLocalBackend({ logger, spawn: options.spawn, getSettings })
  /** @type {Map<string, any>} */
  const registry = new Map()
  registry.set('local', local)

  /**
   * Requirement: a store with a `path()` helper.
   *
   * @returns {any} store
   * @throws {ComputerError} `E_NO_STORE`
   */
  /**
   * Refuse computer work for an out-of-group role when the roles service is
   * available. Destroy/stop stay allowed so R2 cleanup can always run.
   *
   * @param {string} roleId role id
   * @returns {void}
   */
  function requireAdmitted(roleId) {
    const roles = typeof getRoles === 'function' ? getRoles() : undefined
    if (roles === undefined || roles === null || typeof roles.isAdmitted !== 'function') return
    if (roles.isAdmitted(roleId) !== true) {
      throw new ComputerError('E_NOT_ADMITTED', `角色 ${roleId} 未进组（或已禁用），不能使用电脑。`)
    }
  }

  /**
   * Ensure the company drive directories and return this role's drive mount.
   *
   * @param {string} roleId role id
   * @param {any} store store
   * @param {string} backend backend id
   * @returns {{ hostPath: string, guestPath: string, username: string } | undefined} drive
   */
  function driveFor(roleId, store, backend) {
    if (!['docker', 'podman', 'lxc'].includes(backend)) return undefined
    const identity = typeof getIdentity === 'function' ? getIdentity() : undefined
    let row
    try { row = identity?.ensure?.(roleId) } catch { row = undefined }
    if (row?.ok !== true) return undefined
    const root = store.path('drive')
    const username = String(row.identity.username ?? roleId)
    try {
      mkdirSync(root, { recursive: true })
      mkdirSync(store.path('drive', 'Public'), { recursive: true })
      mkdirSync(store.path('drive', username), { recursive: true })
      try { chmodSync(store.path('drive', 'Public'), 0o777) } catch {}
      try { chmodSync(store.path('drive', username), 0o755) } catch {}
    } catch (error) {
      logger.warn?.(`[agent-software-computers] 创建云盘目录失败：${messageOf(error)}`, error)
    }
    return { hostPath: root, guestPath: '/mnt/drive', username }
  }

  function storeOrThrow() {
    const store = getStore()
    if (store === undefined || store === null || typeof store.path !== 'function') {
      throw new ComputerError(CODES.NO_STORE, 'agentSoftwareStore 不可用：无法定位角色电脑目录')
    }
    return store
  }

  /**
   * Read the instance table.
   *
   * @param {any} store store
   * @returns {Record<string, any>} instances
   */
  function readInstances(store) {
    let doc
    try {
      doc = store.readJson(INSTANCES_FILE, { instances: {} })
    } catch (error) {
      throw new ComputerError(CODES.STORE, `${INSTANCES_FILE} 读取失败：${messageOf(error)}`, { cause: error })
    }
    const instances = doc?.instances
    return instances !== null && typeof instances === 'object' && !Array.isArray(instances) ? instances : {}
  }

  /**
   * Write one instance record (or delete it with `null`).
   *
   * @param {any} store store
   * @param {string} roleId role id
   * @param {any | null} record instance record
   * @returns {void}
   */
  function writeInstance(store, roleId, record) {
    const instances = readInstances(store)
    if (record === null) delete instances[roleId]
    else instances[roleId] = record
    try {
      store.writeJson(INSTANCES_FILE, { instances })
    } catch (error) {
      throw new ComputerError(CODES.STORE, `${INSTANCES_FILE} 写入失败：${messageOf(error)}`, { cause: error })
    }
  }

  /**
   * Describe one backend's availability. Availability must be synchronous so
   * `backends()` can stay a plain array; a Promise is treated as available and
   * logged once by the caller.
   *
   * @param {any} backend backend
   * @returns {{ id: string, available: boolean, detail: string, async: boolean }} description
   */
  function describe(backend) {
    if (backend.id === 'local') {
      const store = getStore?.()
      if (store === undefined || store === null || typeof store.path !== 'function') {
        return { id: 'local', available: false, detail: 'agentSoftwareStore 不可用：local 没有数据根目录', async: false }
      }
    }
    let value
    try {
      value = typeof backend.available === 'function' ? backend.available() : backend.available
    } catch (error) {
      return { id: backend.id, available: false, detail: messageOf(error), async: false }
    }
    if (value !== null && typeof value?.then === 'function') {
      return { id: backend.id, available: true, detail: '异步可用性检查（按可用处理）', async: true }
    }
    if (value === false) return { id: backend.id, available: false, detail: backend.detail || '不可用', async: false }
    if (value !== null && typeof value === 'object') {
      return { id: backend.id, available: value.available !== false, detail: String(value.detail ?? backend.detail ?? ''), async: false }
    }
    return { id: backend.id, available: true, detail: backend.detail || '', async: false }
  }

  /**
   * Ordered backend ids: configured priority first, then the rest, local last.
   *
   * @returns {string[]} ids
   */
  function orderedIds() {
    const configured = Array.isArray(settings().backendPriority) ? settings().backendPriority : []
    const ids = []
    for (const id of configured) {
      if (typeof id === 'string' && registry.has(id) && !ids.includes(id)) ids.push(id)
    }
    for (const id of [...registry.keys()].sort()) {
      if (!ids.includes(id)) ids.push(id)
    }
    const localIndex = ids.indexOf('local')
    if (localIndex !== -1) {
      ids.splice(localIndex, 1)
      ids.push('local')
    }
    return ids
  }

  /**
   * Choose a backend for provisioning.
   *
   * @param {unknown} requested requested backend id
   * @returns {{ backend: any, detail: string, fallback: boolean, warning?: string }} choice
   */
  function choose(requested) {
    const wanted = typeof requested === 'string' && requested.trim() !== '' ? requested.trim() : undefined
    if (wanted !== undefined) {
      const backend = registry.get(wanted)
      if (backend === undefined) {
        throw new ComputerError(CODES.NO_BACKEND, `后端 "${wanted}" 未注册`, { details: { available: [...registry.keys()] } })
      }
      const description = describe(backend)
      if (description.available) return { backend, detail: description.detail, fallback: false }
      if (settings().allowFallback === false) {
        throw new ComputerError(CODES.BACKEND_UNAVAILABLE, `后端 "${wanted}" 不可用：${description.detail}`)
      }
      const localDescription = describe(local)
      if (!localDescription.available) {
        throw new ComputerError(CODES.BACKEND_UNAVAILABLE, `后端 "${wanted}" 不可用，且 local 兜底也不可用：${localDescription.detail}`)
      }
      return {
        backend: local,
        detail: localDescription.detail,
        fallback: true,
        warning: `后端 "${wanted}" 不可用（${description.detail}），已降级到 local`,
      }
    }

    // COMP-6: `defaultBackend` decides when the caller names no backend. The
    // container backends are the mainline and `local` is the escape hatch, so
    // the default is `docker` rather than whatever happens to be first in
    // `backendPriority`. An empty `defaultBackend` keeps the old ordering.
    const preferred = typeof settings().defaultBackend === 'string' ? settings().defaultBackend.trim() : ''
    if (preferred !== '') {
      const backend = registry.get(preferred)
      if (backend !== undefined) {
        const description = describe(backend)
        if (description.available) return { backend, detail: description.detail, fallback: false }
        if (settings().allowFallback === false) {
          throw new ComputerError(CODES.BACKEND_UNAVAILABLE, `默认后端 "${preferred}" 不可用：${description.detail}`)
        }
        const localDescription = describe(local)
        if (localDescription.available) {
          return {
            backend: local,
            detail: localDescription.detail,
            fallback: true,
            warning: `默认后端 "${preferred}" 不可用（${description.detail}），已降级到 local`,
          }
        }
        throw new ComputerError(CODES.BACKEND_UNAVAILABLE, `默认后端 "${preferred}" 不可用（${description.detail}），且 local 兜底也不可用：${localDescription.detail}`)
      }
      // Not registered: fall through to the priority list rather than failing,
      // because a profile that does not install docker is a normal setup and
      // `local` is still a valid (if degraded) answer under allowFallback.
      logger.warn?.(`[agent-software-computers] 默认后端 "${preferred}" 未注册，按 backendPriority 选择`)
    }

    for (const id of orderedIds()) {
      const backend = registry.get(id)
      if (backend === undefined) continue
      const description = describe(backend)
      if (description.available) return { backend, detail: description.detail, fallback: false }
    }
    throw new ComputerError(CODES.BACKEND_UNAVAILABLE, '没有可用后端（local 也不可用：数据目录缺失）')
  }

  /**
   * Return the existing instance or provision the default backend.
   *
   * @param {any} store store
   * @param {string} roleId role id
   * @returns {Promise<{ backend: string, detail: string }>} instance
   */
  async function instanceOf(store, roleId) {
    const instance = readInstances(store)[roleId]
    if (instance !== undefined) return instance
    return await service.provision(roleId)
  }

  /** How long one instance's live probe may take before it is reported stale. */
  const LIVE_PROBE_TIMEOUT_MS = 2_000

  /**
   * Ask one backend what it thinks of an instance right now.
   *
   * Read-only by construction: it calls `status()` and never `provision()`, so
   * a probe cannot resurrect an instance or rewrite `computers.json` (the
   * PANEL-5 trap — optimistically writing back would create the very staleness
   * it is meant to remove).
   *
   * @param {any} backend backend
   * @param {object} ctx backend context
   * @param {string} backendId backend id, for the degraded answer
   * @returns {Promise<{ state: 'live'|'recorded'|'stale', ready?: boolean, detail?: string, code?: string }>} live state
   */
  async function liveStateOf(backend, ctx, backendId) {
    if (backend === undefined || typeof backend.status !== 'function') {
      return { state: 'recorded', code: 'E_NO_STATUS', detail: `后端 ${backendId} 没有 status()` }
    }
    let timer
    const timeout = new Promise(resolve => {
      timer = setTimeout(() => resolve({ state: 'recorded', code: 'E_TIMEOUT', detail: `后端 ${backendId} 的 status() 超时（${LIVE_PROBE_TIMEOUT_MS}ms）` }), LIVE_PROBE_TIMEOUT_MS)
      timer.unref?.()
    })
    try {
      const probe = Promise.resolve(backend.status(ctx)).then(
        result => ({
          state: 'live',
          ready: result?.ready === true,
          detail: String(result?.detail ?? ''),
          ...(result?.unsandboxed === true ? { unsandboxed: true } : {}),
        }),
        error => ({
          state: 'stale',
          code: error?.code ?? CODES.BACKEND_UNAVAILABLE,
          detail: messageOf(error),
        }),
      )
      return await Promise.race([probe, timeout])
    } finally {
      clearTimeout(timer)
    }
  }

  const service = {
    /**
     * Registered backends with availability, priority order first.
     *
     * @returns {{ id: string, available: boolean, detail: string }[]} backends
     */
    backends() {
      return orderedIds().map(id => {
        const description = describe(registry.get(id))
        if (description.async) logger.warn?.(`[agent-software-computers] 后端 ${id} 的可用性检查返回 Promise；backends() 按可用处理`)
        return { id: description.id, available: description.available, detail: description.detail }
      })
    },

    /**
     * Register one backend plugin. `local` is reserved and cannot be replaced.
     *
     * @param {any} spec backend spec; `id` and `exec` are required
     * @returns {() => void} disposer that removes this exact registration
     * @throws {ComputerError} `E_BAD_ARGS`, `E_BACKEND_EXISTS`
     */
    register(spec) {
      const id = typeof spec?.id === 'string' ? spec.id.trim() : ''
      if (!BACKEND_ID.test(id)) {
        throw new ComputerError(CODES.BAD_ARGS, `后端 id 必须是 [a-z0-9-]{1,32}：${JSON.stringify(spec?.id)}`)
      }
      if (typeof spec.exec !== 'function') {
        throw new ComputerError(CODES.BAD_ARGS, `后端 "${id}" 必须实现 exec()`)
      }
      if (registry.has(id)) {
        throw new ComputerError(CODES.BACKEND_EXISTS, `后端 "${id}" 已存在（local 不可覆盖）`)
      }
      const backend = normalizeBackend({ ...spec, id })
      registry.set(id, backend)
      logger.info?.(`[agent-software-computers] 注册后端 ${id}`)
      return () => {
        if (registry.get(id) === backend) {
          registry.delete(id)
          logger.info?.(`[agent-software-computers] 注销后端 ${id}`)
        }
      }
    },

    /**
     * Create (or reuse) the role's computer.
     *
     * @param {string} roleId role id
     * @param {{ backend?: string }} [options] preferred backend
     * @returns {Promise<{ backend: string, detail: string } & Record<string, any>>} provision result
     */
    async provision(roleId, options = {}) {
      const store = storeOrThrow()
      const id = requireRoleId(roleId)
      requireAdmitted(id)
      const picked = choose(options?.backend)
      const dir = store.path('roles', id, 'computer')
      const ctx = { roleId: id, dir, store, drive: driveFor(id, store, picked.backend.id) }

      let detail
      let unsandboxed = false
      try {
        const result = await picked.backend.provision(ctx)
        detail = String(result?.detail ?? picked.detail ?? '')
        unsandboxed = result?.unsandboxed === true
      } catch (error) {
        if (picked.backend.id !== 'local' && settings().allowFallback !== false) {
          logger.warn?.(`[agent-software-computers] 后端 ${picked.backend.id} 启动失败，降级到 local：${messageOf(error)}`)
          const fallback = await local.provision(ctx)
          const fallbackDetail = String(fallback?.detail ?? '')
          const fallbackUnsandboxed = fallback?.unsandboxed === true
          writeInstance(store, id, {
            backend: 'local',
            detail: fallbackDetail,
            provisionedAt: new Date().toISOString(),
            ...(fallbackUnsandboxed ? { unsandboxed: true } : {}),
          })
          return {
            backend: 'local',
            detail: fallbackDetail,
            fallback: true,
            ...(fallbackUnsandboxed ? { unsandboxed: true } : {}),
            warning: `后端 ${picked.backend.id} 启动失败（${messageOf(error)}），已降级到 local`,
          }
        }
        throw error instanceof ComputerError
          ? error
          : new ComputerError(CODES.BACKEND_UNAVAILABLE, `后端 ${picked.backend.id} 启动失败：${messageOf(error)}`, { cause: error })
      }

      writeInstance(store, id, {
        backend: picked.backend.id,
        detail,
        provisionedAt: new Date().toISOString(),
        ...(unsandboxed ? { unsandboxed: true } : {}),
      })
      logger.info?.(`[agent-software-computers] ${id} 就绪：${picked.backend.id}${picked.fallback ? '（降级）' : ''}`)
      return {
        backend: picked.backend.id,
        detail,
        ...(picked.fallback ? { fallback: true, warning: picked.warning } : {}),
        ...(unsandboxed ? { unsandboxed: true } : {}),
      }
    },

    /**
     * Prefix one host-spawned argv so it executes inside the role's computer.
     *
     * This is the B3 enabler: an MCP manager that spawns a command on the Host
     * can be handed `docker exec -i … <server>` / `lxc exec … <server>` and the
     * server runs inside the container while stdio still flows over the Host
     * process. Returns undefined when no backend/instance supports it.
     *
     * @param {string} roleId role id
     * @param {string[]} argv command and args
     * @returns {{ command: string, args: string[] } | undefined} wrapped argv
     */
    wrapCommand(roleId, argv) {
      const id = requireRoleId(roleId)
      requireAdmitted(id)
      const store = storeOrThrow()
      const instance = readInstances(store)[id]
      if (instance === undefined) return undefined
      const backend = registry.get(instance.backend)
      if (backend === undefined || typeof backend.wrapCommand !== 'function') return undefined
      const ctx = { roleId: id, dir: store.path('roles', id, 'computer'), store }
      const wrapped = backend.wrapCommand(ctx, Array.isArray(argv) ? argv.map(String) : [])
      if (wrapped === null || wrapped === undefined) return undefined
      if (typeof wrapped.command !== 'string' || !Array.isArray(wrapped.args)) return undefined
      return { command: wrapped.command, args: wrapped.args.map(String) }
    },

    /**
     * Run one command in the role's computer.
     *
     * @param {string} roleId role id
     * @param {string} command shell command
     * @param {{ timeoutMs?: number, maxBytes?: number }} [options] per-call limits
     * @returns {Promise<{ code: number, stdout: string, stderr: string } & Record<string, any>>} execution result
     */
    async exec(roleId, command, options = {}) {
      const store = storeOrThrow()
      const id = requireRoleId(roleId)
      requireAdmitted(id)
      const text = typeof command === 'string' ? command : ''
      if (text.trim() === '') throw new ComputerError(CODES.BAD_ARGS, 'command 不能为空')
      const maxCommandChars = Number(settings().maxCommandChars ?? 4_000)
      if (text.length > maxCommandChars) {
        throw new ComputerError(CODES.BAD_ARGS, `command 超过 ${maxCommandChars} 字符上限`)
      }

      let instance
      try {
        instance = readInstances(store)[id]
      } catch (error) {
        throw error instanceof ComputerError ? error : new ComputerError(CODES.STORE, messageOf(error))
      }
      if (instance === undefined) {
        const provisioned = await service.provision(id)
        instance = { backend: provisioned.backend, detail: provisioned.detail }
      }

      const backend = registry.get(instance.backend) ?? local
      const ctx = { roleId: id, dir: store.path('roles', id, 'computer'), store }
      const limits = {
        timeoutMs: positive(options?.timeoutMs) ?? Number(settings().localTimeoutMs ?? 30_000),
        maxBytes: positive(options?.maxBytes) ?? Number(settings().maxOutputBytes ?? 65_536),
      }

      try {
        return { ...normalizeExec(await backend.exec(ctx, text, limits)), backend: backend.id }
      } catch (error) {
        if (backend.id !== 'local' && settings().allowFallback !== false) {
          logger.warn?.(`[agent-software-computers] 后端 ${backend.id} 执行失败，降级到 local：${messageOf(error)}`)
          try {
            await service.provision(id, { backend: 'local' })
          } catch {}
          const result = normalizeExec(await local.exec(ctx, text, limits))
          return { ...result, backend: 'local', fallback: true }
        }
        throw error instanceof ComputerError
          ? error
          : new ComputerError(CODES.BACKEND_UNAVAILABLE, `后端 ${backend.id} 执行失败：${messageOf(error)}`, { cause: error })
      }
    },

    /**
     * Instance status; an unprovisioned role reports `ready:false`.
     *
     * @param {string} roleId role id
     * @returns {Promise<{ backend: string, ready: boolean, detail: string }>} status
     */
    async status(roleId) {
      const store = storeOrThrow()
      const id = requireRoleId(roleId)
      const instance = readInstances(store)[id]
      if (instance === undefined) {
        let backend = 'local'
        try {
          backend = choose(undefined).backend.id
        } catch {}
        return { backend, ready: false, detail: '未创建（provision 后可用）' }
      }
      const backend = registry.get(instance.backend) ?? local
      const ctx = { roleId: id, dir: store.path('roles', id, 'computer'), store }
      try {
        const result = await backend.status(ctx)
        return {
          backend: instance.backend,
          ready: result?.ready === true,
          detail: String(result?.detail ?? instance.detail ?? ''),
          ...(result?.unsandboxed === true || instance.unsandboxed === true ? { unsandboxed: true } : {}),
        }
      } catch (error) {
        return { backend: instance.backend, ready: false, detail: messageOf(error) }
      }
    },

    /**
     * Drop the instance record. `local` deliberately keeps the role's files.
     *
     * The record is dropped **only after** the backend confirms the instance is
     * gone (COMP-1). A `finally` used to delete it even when `destroy` threw,
     * which orphaned a live container behind a record that no longer existed —
     * the next `provision` then built a second one and the first leaked
     * silently. A failed destroy now propagates and the record stays, so
     * `status` still shows the instance and a retry can finish the job.
     *
     * @param {string} roleId role id
     * @returns {Promise<void>} resolves when the record is gone
     * @throws {ComputerError} when the backend refuses to destroy
     */
    async destroy(roleId) {
      const store = storeOrThrow()
      const id = requireRoleId(roleId)
      const instance = readInstances(store)[id]
      if (instance === undefined) return
      const backend = registry.get(instance.backend) ?? local
      const ctx = { roleId: id, dir: store.path('roles', id, 'computer'), store }
      await backend.destroy(ctx)
      writeInstance(store, id, null)
    },

    /**
     * Copy a Host file into the role's computer.
     *
     * @param {string} roleId role id
     * @param {string} hostPath absolute Host path
     * @param {string} remotePath path inside the computer
     * @returns {Promise<void>} resolves after the copy
     */
    async copyIn(roleId, hostPath, remotePath) {
      const store = storeOrThrow()
      const id = requireRoleId(roleId)
      const instance = await instanceOf(store, id)
      const backend = registry.get(instance.backend) ?? local
      const ctx = { roleId: id, dir: store.path('roles', id, 'computer'), store }
      await backend.copyIn(ctx, hostPath, remotePath)
    },

    /**
     * Copy a file out of the role's computer.
     *
     * @param {string} roleId role id
     * @param {string} remotePath path inside the computer
     * @param {string} hostPath absolute Host path
     * @returns {Promise<void>} resolves after the copy
     */
    async copyOut(roleId, remotePath, hostPath) {
      const store = storeOrThrow()
      const id = requireRoleId(roleId)
      const instance = await instanceOf(store, id)
      const backend = registry.get(instance.backend) ?? local
      const ctx = { roleId: id, dir: store.path('roles', id, 'computer'), store }
      await backend.copyOut(ctx, remotePath, hostPath)
    },

    /**
     * Start (or provision) the role's computer. Contributed by P2 backends;
     * `local` has no separate start step, so provisioning it is the start.
     *
     * @param {string} roleId role id
     * @returns {Promise<{ backend: string, detail: string, running?: boolean, changed?: boolean } & Record<string, any>>} start result
     */
    async start(roleId) {
      const store = storeOrThrow()
      const id = requireRoleId(roleId)
      let instance = readInstances(store)[id]
      if (instance === undefined) {
        const provisioned = await service.provision(id)
        return { backend: provisioned.backend, detail: provisioned.detail, running: true, changed: true, provisioned: true, ...(provisioned.fallback ? { fallback: true, warning: provisioned.warning } : {}) }
      }

      const backend = registry.get(instance.backend) ?? local
      const ctx = { roleId: id, dir: store.path('roles', id, 'computer'), store }
      let result
      try {
        result = typeof backend.start === 'function' ? await backend.start(ctx) : await backend.provision(ctx)
      } catch (error) {
        throw error instanceof ComputerError
          ? error
          : new ComputerError(CODES.BACKEND_UNAVAILABLE, `后端 ${backend.id} 启动失败：${messageOf(error)}`, { cause: error })
      }
      const normalized = normalizeLifecycle(result, { detail: instance.detail })
      const detail = normalized.detail || String(instance.detail ?? '')
      writeInstance(store, id, { ...instance, backend: backend.id, detail })
      return { backend: backend.id, ...normalized, detail }
    },

    /**
     * Stop the role's computer without deleting it. Backends without a stop
     * step report `E_UNSUPPORTED`; `local` has nothing to stop.
     *
     * @param {string} roleId role id
     * @returns {Promise<{ backend: string, stopped: boolean, detail: string }>} stop result
     */
    async stop(roleId) {
      const store = storeOrThrow()
      const id = requireRoleId(roleId)
      const instance = readInstances(store)[id]
      if (instance === undefined) return { backend: 'local', stopped: false, detail: '未创建（没有需要停止的电脑）' }
      const backend = registry.get(instance.backend) ?? local
      if (typeof backend.stop !== 'function') {
        throw new ComputerError(CODES.UNSUPPORTED, `后端 ${backend.id} 不支持 stop（local 没有需要停止的进程）`)
      }
      const ctx = { roleId: id, dir: store.path('roles', id, 'computer'), store }
      const normalized = normalizeLifecycle(await backend.stop(ctx), { detail: instance.detail })
      writeInstance(store, id, { ...instance, detail: normalized.detail || String(instance.detail ?? '') })
      return { backend: backend.id, stopped: true, detail: normalized.detail }
    },

    /**
     * Read recent logs from the role's computer. Backends without logs report
     * `E_UNSUPPORTED`, and an unprovisioned role reports `E_NOT_PROVISIONED`.
     *
     * @param {string} roleId role id
     * @param {{ tail?: number }} [options] how many trailing lines
     * @returns {Promise<{ backend: string, logs: string, truncated?: boolean, detail?: string }>} logs
     */
    async logs(roleId, options = {}) {
      const store = storeOrThrow()
      const id = requireRoleId(roleId)
      const instance = readInstances(store)[id]
      if (instance === undefined) {
        throw new ComputerError(CODES.NOT_PROVISIONED, `角色 ${id} 还没有电脑实例；先 provision/start`)
      }
      const backend = registry.get(instance.backend) ?? local
      if (typeof backend.logs !== 'function') {
        throw new ComputerError(CODES.UNSUPPORTED, `后端 ${backend.id} 不支持 logs`)
      }
      const ctx = { roleId: id, dir: store.path('roles', id, 'computer'), store }
      return { backend: backend.id, ...normalizeLogs(await backend.logs(ctx, options)) }
    },

    /**
     * Panel snapshot: backend availability plus every instance record.
     *
     * PANEL-5: each instance also carries a `live` block describing what the
     * backend reports *right now*, next to the record's own claim. The audit's
     * 3912 case was a Docker container that had exited while the panel still
     * said "provisioned", because the panel derived state from backend
     * availability rather than from the instance. This block is **read-only**:
     * `status()` never writes `computers.json`, and neither does this.
     *
     * A backend that answers slowly must not stall the panel, so `live` is
     * resolved with a short timeout and reported as `recorded` on timeout.
     *
     * @returns {Promise<{ ok: boolean, backends: object[], priority: string[], instances: object[], warning?: string }>} snapshot
     */
    async panel() {
      const priority = Array.isArray(settings().backendPriority) ? [...settings().backendPriority] : []
      const base = { backends: service.backends(), priority }
      const store = getStore?.()
      if (store === undefined || store === null || typeof store.readJson !== 'function') {
        return { ok: false, code: CODES.NO_STORE, error: 'agentSoftwareStore 不可用', ...base, instances: [] }
      }
      let records
      try {
        records = Object.entries(readInstances(store))
      } catch (error) {
        return { ok: false, code: CODES.STORE, error: messageOf(error), ...base, instances: [] }
      }
      const instances = await Promise.all(records.map(async ([roleId, record]) => {
        const backendId = String(record?.backend ?? '')
        const backend = registry.get(backendId) ?? local
        const ctx = { roleId, dir: store.path('roles', roleId, 'computer'), store }
        return {
          roleId,
          backend: backendId,
          detail: String(record?.detail ?? ''),
          provisionedAt: record?.provisionedAt ?? null,
          live: await liveStateOf(backend, ctx, backendId),
        }
      }))
      let identities = []
      try { identities = getIdentity?.()?.list?.() ?? [] } catch { identities = [] }
      return { ok: true, ...base, identities, instances }
    },
  }

  return service
}
