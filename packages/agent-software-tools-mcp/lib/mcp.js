/**
 * mcp.js — attaching allowlisted MCP servers to one role.
 *
 * **Threat model, in one line: this package is "run the command the config
 * names" and "call the URL the config names".** Everything it can do, a
 * mistyped or hostile config can do. The package therefore cannot make itself
 * safe by inspecting what a server *might* do — an MCP server is an opaque
 * process; its tools are described by the server itself, and a malicious one
 * will describe itself as harmless. The only defences that hold are structural:
 *
 * 1. an **administrator allowlist** (`Config.servers`) — a role can only attach
 *    servers that are already named there, so a role never introduces one;
 * 2. **argv arrays**, so the operator's intent is visible and no shell is
 *    involved unless the config literally says `["sh","-c",…]`;
 * 3. a **forwarded-environment allowlist** that refuses `DSH_*` and credential
 *    names outright;
 * 4. **bounded calls** (timeout + output cap) so a server cannot hang the Host
 *    or flood the model's context;
 * 5. **write tools off by default**, because a tool named `delete_repo` is
 *    indistinguishable from one named `list_repos` until it runs;
 * 6. an **audit trail**, so what happened is answerable afterwards;
 * 7. **process reaping on unload**, so nothing outlives the plugin.
 *
 * Nothing here is a sandbox. A stdio server runs with the Host account's
 * privileges; the operator's real isolation is the computer backend
 * (`agent-software-computers`) or the container the Host itself runs in.
 *
 * @module agent-software-tools-mcp/mcp
 */
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import {
  DEFAULTS, isForwardableEnvName, messageOf, normalizeConfig, roleAllowed,
} from './config.js'

/** Tool-name prefix the MCP client uses. */
export const TOOL_PREFIX = 'mcp__'

/** Relative path of one role's MCP attachment document. */
export function attachmentsPath(roleId) {
  return `roles/${roleId}/mcp.json`
}

/** Relative path of one role's MCP audit log. */
export function auditPath(roleId) {
  return `roles/${roleId}/mcp-audit.jsonl`
}

/**
 * Build the tool name one server exposes.
 *
 * @param {string} server server name
 * @param {string} tool raw tool name
 * @returns {string} `mcp__<server>__<tool>`
 */
export function toolNameOf(server, tool) {
  return `${TOOL_PREFIX}${server}__${tool}`
}

/**
 * Whether a tool name belongs to the MCP namespace.
 *
 * @param {unknown} name tool name
 * @returns {boolean} whether it is an MCP tool
 */
export function isMcpToolName(name) {
  return typeof name === 'string' && name.startsWith(TOOL_PREFIX)
}

/**
 * Extract the server name from one MCP tool name.
 *
 * @param {unknown} name tool name
 * @returns {string|null} server name, or null when the name is not MCP
 */
export function serverOfToolName(name) {
  if (!isMcpToolName(name)) return null
  const rest = name.slice(TOOL_PREFIX.length)
  const index = rest.indexOf('__')
  return index <= 0 ? null : rest.slice(0, index)
}

/**
 * Read one role's attachment document.
 *
 * @param {any} store `agentSoftwareStore`
 * @param {string} roleId role id
 * @returns {{ ok: true, servers: string[] } | { ok: false, code: string, error: string }} attachments
 */
export function readAttachments(store, roleId) {
  if (store === undefined || store === null || typeof store.readJson !== 'function') {
    return { ok: false, code: 'E_NO_STORE', error: 'agentSoftwareStore 不可用' }
  }
  const rel = attachmentsPath(roleId)
  let raw
  try {
    raw = store.readJson(rel, null)
  } catch (error) {
    return { ok: false, code: 'E_STORE', error: `读取 ${rel} 失败：${messageOf(error)}` }
  }
  if (raw === null || raw === undefined) return { ok: true, servers: [] }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, code: 'E_STORE', error: `${rel} 不是 JSON 对象` }
  }
  const servers = Array.isArray(raw.servers)
    ? raw.servers.filter(item => typeof item === 'string' && item !== '')
    : []
  return { ok: true, servers }
}

/**
 * Write one role's attachment document.
 *
 * @param {any} store `agentSoftwareStore`
 * @param {string} roleId role id
 * @param {string[]} servers server names
 * @returns {{ ok: true } | { ok: false, code: string, error: string }} result
 */
export function writeAttachments(store, roleId, servers) {
  if (store === undefined || store === null || typeof store.writeJson !== 'function') {
    return { ok: false, code: 'E_NO_STORE', error: 'agentSoftwareStore 不可用' }
  }
  const rel = attachmentsPath(roleId)
  try {
    store.writeJson(rel, { roleId, updatedAt: new Date().toISOString(), servers: [...new Set(servers)] })
    return { ok: true }
  } catch (error) {
    return { ok: false, code: 'E_STORE', error: `写入 ${rel} 失败：${messageOf(error)}` }
  }
}

/**
 * Build the child environment for one stdio server.
 *
 * Only names the administrator listed **and** that pass the never-forward
 * filter are copied. `DSH_*` can never appear here: `isForwardableEnvName`
 * refuses it, and this function re-checks so a caller cannot bypass the
 * allowlist by passing a pre-built list.
 *
 * @param {object} entry validated stdio entry
 * @param {Record<string, string>} hostEnv host environment
 * @returns {{ env: Record<string, string>, forwarded: string[], refused: string[] }} environment
 */
export function buildEnv(entry, hostEnv = process.env) {
  const env = {}
  const forwarded = []
  const refused = []
  for (const name of Array.isArray(entry?.envAllowlist) ? entry.envAllowlist : []) {
    if (!isForwardableEnvName(name)) {
      refused.push(name)
      continue
    }
    if (typeof hostEnv?.[name] !== 'string') continue
    env[name] = hostEnv[name]
    forwarded.push(name)
  }
  // A child needs a PATH to find its own runtime; without it a stdio server
  // started with a minimal env cannot exec at all.
  if (env.PATH === undefined && typeof hostEnv?.PATH === 'string') {
    env.PATH = hostEnv.PATH
    forwarded.push('PATH')
  }
  return { env, forwarded, refused }
}

/**
 * Decide whether a tool call may proceed.
 *
 * Write-class tools are refused unless the operator explicitly enabled
 * auto-approval; the caller supplies the confirmation. This is a gate, not a
 * judgement: nothing here inspects the tool's semantics, because a server
 * describes its own tools.
 *
 * @param {{ settings: object, roleId: string, server: string, tool: string, write: boolean, confirm?: unknown }} options decision inputs
 * @returns {{ ok: true } | { ok: false, code: string, error: string }} decision
 */
export function authorizeCall(options) {
  const { settings, roleId, server, tool, write } = options
  if (!roleAllowed(settings, roleId)) {
    return { ok: false, code: 'E_MCP_ROLE', error: `角色 ${roleId} 不在 roleAllowlist 中，不能使用 MCP 工具` }
  }
  if (!settings.servers.has(server)) {
    return { ok: false, code: 'E_MCP_SERVER', error: `server ${server} 不在 allowlist 中` }
  }
  if (write !== true) return { ok: true }
  if (settings.autoApproveWrite !== true) {
    return {
      ok: false,
      code: 'E_MCP_WRITE_APPROVAL',
      error: `server ${server} 的工具 ${tool} 是写操作，默认不自动批准；需要运维开启 autoApproveWrite 并在调用时确认`,
    }
  }
  const expected = `MCP ${server}`
  if (String(options.confirm ?? '').trim() !== expected) {
    return { ok: false, code: 'E_MCP_WRITE_APPROVAL', error: `写操作需要确认：confirm 必须等于 ${JSON.stringify(expected)}` }
  }
  return { ok: true }
}

/**
 * Truncate one string to a UTF-8 byte cap.
 *
 * @param {unknown} value text
 * @param {number} maxBytes cap
 * @returns {{ text: string, truncated: boolean, bytes: number }} trimmed text
 */
export function capText(value, maxBytes) {
  const text = typeof value === 'string' ? value : String(value ?? '')
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes <= maxBytes) return { text, truncated: false, bytes }
  // Cut the *buffer* on a byte boundary, then walk back over continuation bytes
  // (0b10xxxxxx) so the result never ends mid-character. Doing this on the
  // string index instead would cut by characters, not bytes, and a 3-byte CJK
  // character would produce a broken tail.
  const buffer = Buffer.from(text, 'utf8').subarray(0, maxBytes)
  let end = buffer.length
  while (end > 0 && (buffer[end - 1] & 0xc0) === 0x80) end -= 1
  // The byte just before the cut may itself be the start of a truncated
  // multi-byte sequence: drop it too.
  if (end > 0 && (buffer[end - 1] & 0x80) !== 0) end -= 1
  return { text: buffer.subarray(0, end).toString('utf8'), truncated: true, bytes }
}

/**
 * Summarize call arguments for the audit log without storing secrets.
 *
 * @param {unknown} args call arguments
 * @param {number} [maxChars] cap
 * @returns {string} summary
 */
export function summarizeArgs(args, maxChars = 200) {
  let text
  try {
    text = typeof args === 'string' ? args : JSON.stringify(args ?? {})
  } catch {
    text = '[unserializable]'
  }
  if (typeof text !== 'string') text = String(text)
  // Redact obvious secret-bearing keys before they reach a durable log.
  text = text.replace(/("(?:[A-Za-z0-9_]*(?:token|secret|password|passwd|key|credential)[A-Za-z0-9_]*)"\s*:\s*)"[^"]*"/gi, '$1"[redacted]"')
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}…`
}

/**
 * Create the MCP attachment manager for one plugin instance.
 *
 * All the dangerous work is injected (`spawn`, `callTool`) so the tests can
 * drive the security rules without starting a real server — the audit's LXC-1
 * lesson is that a fake which does not behave like the real thing proves
 * nothing, so the seams here are narrow and the rules live above them.
 *
 * @param {object} options options
 * @param {() => any} options.getConfig live plugin config
 * @param {any} options.ctx plugin context
 * @param {(level: string, message: string, error?: unknown) => void} [options.log] logger
 * @param {(entry: object, env: Record<string, string>) => any} [options.spawn] child spawner (tests)
 * @param {(server: string, tool: string, args: object, limits: object) => Promise<any>} [options.callTool] tool caller (tests)
 * @param {() => number} [options.now] clock (tests)
 * @returns {object} manager
 */
export function createMcpManager(options = {}) {
  const ctx = options.ctx
  const log = options.log ?? (() => {})
  const now = options.now ?? Date.now
  const spawnChild = options.spawn
  const callToolImpl = options.callTool

  /** server name -> { child, entry } for every live stdio server we started. */
  const live = new Map()
  /** server name -> disposer returned by `mcpManager.register()`. */
  const registrations = new Map()

  /**
   * Current normalized settings.
   *
   * @returns {ReturnType<typeof normalizeConfig>} settings
   */
  function settingsOf() {
    return normalizeConfig(options.getConfig?.() ?? {})
  }

  /**
   * Append one audit record, best-effort.
   *
   * An audit failure must never fail the call: the call already happened.
   *
   * @param {string} roleId role id
   * @param {object} record record fields
   * @returns {void}
   */
  function audit(roleId, record) {
    try {
      const store = ctx?.get?.('agentSoftwareStore')
      if (store === undefined || store === null || typeof store.appendJsonl !== 'function') return
      store.appendJsonl(auditPath(roleId), { ts: new Date(now()).toISOString(), ...record })
    } catch (error) {
      log('warn', `写入 MCP 审计日志失败：${messageOf(error)}`)
    }
  }

  /**
   * Kill one child process and everything it started.
   *
   * Same reasoning as the computers backend: a stdio server may itself spawn
   * helpers, so killing only the direct child leaves grandchildren behind.
   *
   * @param {any} child child process
   * @returns {void}
   */
  function reap(child) {
    if (child === undefined || child === null) return
    const pid = child.pid
    if (Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(-pid, 'SIGKILL')
        return
      } catch {
        // fall through to the direct kill
      }
    }
    try {
      child.kill?.('SIGKILL')
    } catch {}
  }

  /**
   * Start one stdio server for a role.
   *
   * @param {string} roleId role id
   * @param {string} server server name
   * @param {object} entry validated entry
   * @param {Record<string, string>} hostEnv host environment
   * @returns {{ ok: true, child: any, env: object } | { ok: false, code: string, error: string }} outcome
   */
  function startStdio(roleId, server, entry, hostEnv) {
    const built = buildEnv(entry, hostEnv)
    if (built.refused.length > 0) {
      log('warn', `server ${server}：拒绝转发 ${built.refused.join(', ')}`)
    }
    if (typeof spawnChild !== 'function') {
      return { ok: false, code: 'E_MCP_UNAVAILABLE', error: '没有可用的子进程启动器（spawn 未注入）' }
    }
    try {
      const child = spawnChild(entry, built.env)
      live.set(server, { child, entry, roleId })
      return { ok: true, child, env: built }
    } catch (error) {
      return { ok: false, code: 'E_MCP_SPAWN', error: `启动 server ${server} 失败：${messageOf(error)}` }
    }
  }

  /**
   * Register one allowlisted server with `ctx.mcpManager`.
   *
   * Registration is the *only* way a server's tools become visible, and it is
   * driven from the administrator's `servers` map — never from a role's own
   * document. A role naming a server that is not in `servers` is refused here
   * rather than silently ignored, so the refusal is visible in the result.
   *
   * @param {string} roleId role id
   * @param {string[]} requested server names the role asked for
   * @returns {{ ok: boolean, attached: string[], refused: { server: string, code: string, error: string }[], code?: string, error?: string }} result
   */
  function attach(roleId, requested) {
    const settings = settingsOf()
    const refused = []
    const attached = []
    if (!roleAllowed(settings, roleId)) {
      return {
        ok: false,
        attached: [],
        refused: [],
        code: 'E_MCP_ROLE',
        error: `角色 ${roleId} 不在 roleAllowlist 中`,
      }
    }
    for (const server of Array.isArray(requested) ? requested : []) {
      if (typeof server !== 'string' || server === '') continue
      const entry = settings.servers.get(server)
      if (entry === undefined) {
        // The core allowlist check: a role cannot introduce a server.
        refused.push({ server, code: 'E_MCP_NOT_ALLOWED', error: `server ${server} 不在管理员 allowlist 中` })
        continue
      }
      if (registrations.has(server)) {
        attached.push(server)
        continue
      }
      const manager = ctx?.get?.('mcpManager')
      if (manager === undefined || manager === null || typeof manager.register !== 'function') {
        return {
          ok: false,
          attached,
          refused,
          code: 'E_MCP_UNAVAILABLE',
          error: 'mcpManager 服务不可用（未安装或未启用）',
        }
      }
      let wrapped
      if (entry.transport === 'stdio') {
        // B3: when the role has a computer, hand the host-spawned command a
        // docker/podman/lxc exec prefix so the MCP server runs inside it.
        const computerManager = ctx?.get?.('computerManager')
        if (typeof computerManager?.wrapCommand === 'function') {
          try { wrapped = computerManager.wrapCommand(roleId, entry.argv) } catch { wrapped = undefined }
        }
        if (wrapped === undefined) {
          const started = startStdio(roleId, server, entry, options.hostEnv ?? process.env)
          if (started.ok !== true) {
            refused.push({ server, code: started.code, error: started.error })
            continue
          }
        }
      }
      try {
        const dispose = manager.register(server, entry.transport === 'stdio'
          // `command`/`args` are separate fields: the manager never sees a
          // command line, so it cannot be tempted to shell it out.
          ? { transport: 'stdio', command: wrapped?.command ?? entry.argv[0], args: wrapped?.args ?? entry.argv.slice(1), env: {}, cwd: wrapped === undefined ? entry.cwd : undefined }
          : { transport: 'streamable-http', url: entry.url })
        registrations.set(server, typeof dispose === 'function' ? dispose : () => {})
        attached.push(server)
      } catch (error) {
        refused.push({ server, code: 'E_MCP_REGISTER', error: `注册 server ${server} 失败：${messageOf(error)}` })
        const started = live.get(server)
        if (started !== undefined) {
          reap(started.child)
          live.delete(server)
        }
      }
    }
    return { ok: refused.length === 0, attached, refused }
  }

  /**
   * Detach every server, killing children and disposing registrations.
   *
   * Called on unload and on any reconfiguration: a stale child process holding
   * a config's credentials is exactly what must not survive.
   *
   * @returns {{ reaped: string[] }} what was stopped
   */
  function detachAll() {
    const reaped = []
    for (const [server, dispose] of registrations) {
      try {
        dispose()
      } catch (error) {
        log('warn', `注销 server ${server} 失败：${messageOf(error)}`)
      }
      reaped.push(server)
    }
    registrations.clear()
    for (const [server, state] of live) {
      reap(state.child)
      live.delete(server)
    }
    return { reaped }
  }

  /**
   * Call one tool on one attached server.
   *
   * Every call is bounded: a timeout so a hung server cannot block the role,
   * and an output cap so a chatty one cannot flood the model's context. The
   * truncation is reported, never silent.
   *
   * @param {{ roleId: string, server: string, tool: string, args?: object, write?: boolean, confirm?: unknown }} request call request
   * @returns {Promise<object>} call result
   */
  async function call(request) {
    const settings = settingsOf()
    const { roleId, server, tool } = request
    const started = now()
    const decision = authorizeCall({
      settings, roleId, server, tool, write: request.write === true, confirm: request.confirm,
    })
    if (decision.ok !== true) {
      audit(roleId, {
        roleId, server, tool, args: summarizeArgs(request.args), code: decision.code,
        outcome: 'refused', durationMs: now() - started,
      })
      return decision
    }
    if (!registrations.has(server)) {
      const refused = { ok: false, code: 'E_MCP_NOT_ATTACHED', error: `server ${server} 尚未 attach` }
      audit(roleId, {
        roleId, server, tool, args: summarizeArgs(request.args), code: refused.code,
        outcome: 'refused', durationMs: now() - started,
      })
      return refused
    }
    if (typeof callToolImpl !== 'function') {
      return { ok: false, code: 'E_MCP_UNAVAILABLE', error: '没有可用的工具调用器（callTool 未注入）' }
    }
    let timer
    try {
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          const error = new Error(`server ${server} 的工具 ${tool} 超过 ${settings.callTimeoutMs}ms 未返回`)
          error.code = 'E_MCP_TIMEOUT'
          reject(error)
        }, settings.callTimeoutMs)
        timer.unref?.()
      })
      const result = await Promise.race([
        Promise.resolve(callToolImpl(server, tool, request.args ?? {}, {
          timeoutMs: settings.callTimeoutMs,
          maxBytes: settings.maxOutputBytes,
        })),
        timeout,
      ])
      clearTimeout(timer)
      const capped = capText(typeof result === 'string' ? result : JSON.stringify(result ?? null), settings.maxOutputBytes)
      const durationMs = now() - started
      audit(roleId, {
        roleId, server, tool, args: summarizeArgs(request.args),
        code: 'OK', outcome: 'ok', durationMs,
        ...(capped.truncated ? { truncated: true, bytes: capped.bytes } : {}),
      })
      return {
        ok: true,
        server,
        tool,
        content: capped.text,
        ...(capped.truncated ? { truncated: true, bytes: capped.bytes } : {}),
        durationMs,
      }
    } catch (error) {
      clearTimeout(timer)
      const durationMs = now() - started
      const code = error?.code === 'E_MCP_TIMEOUT' ? 'E_MCP_TIMEOUT' : 'E_MCP_CALL'
      audit(roleId, {
        roleId, server, tool, args: summarizeArgs(request.args),
        code, outcome: 'error', durationMs,
      })
      return { ok: false, code, error: messageOf(error), server, tool, durationMs }
    }
  }

  /**
   * Merge the given servers into the role's persisted attachment document.
   *
   * `attach()` only registers for this process lifetime; the document is what
   * survives a reload, so it must accumulate rather than overwrite. The store
   * is passed in because the manager does not own it.
   *
   * @param {any} store `agentSoftwareStore`
   * @param {string} roleId role id
   * @param {string[]} servers servers to add
   * @returns {{ ok: boolean, error?: string, servers?: string[] }} result
   */
  function persist(store, roleId, servers) {
    const read = readAttachments(store, roleId)
    if (read.ok !== true) return { ok: false, error: read.error }
    const merged = [...new Set([...read.servers, ...(Array.isArray(servers) ? servers : [])])]
    const written = writeAttachments(store, roleId, merged)
    return written.ok === true ? { ok: true, servers: merged } : { ok: false, error: written.error }
  }

  return {
    attach,
    detachAll,
    call,
    persist,
    settingsOf,
    /** server names currently registered. */
    attached() {
      return [...registrations.keys()]
    },
    /** Live child processes, for tests and diagnostics. */
    children() {
      return new Map(live)
    },
  }
}
