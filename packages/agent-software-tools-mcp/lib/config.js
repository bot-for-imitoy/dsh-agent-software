/**
 * config.js — validation for the MCP attach allowlist.
 *
 * **This module is the security boundary's first half.** The package's whole
 * job is "spawn the command the config names" and "call the URL the config
 * names", so a malformed or hostile config is a remote-code-execution and
 * data-exfiltration primitive. Everything here assumes the config may be
 * wrong or hostile:
 *
 * - a server entry must be named in `servers` before any role can attach it,
 *   and the name is a strict identifier (it becomes part of a tool name);
 * - stdio entries carry `argv` as an **array** — never a string to be split or
 *   handed to a shell, so `["sh","-c","…"]` is the only way to reach a shell
 *   and that is visible in the config;
 * - `envAllowlist` names host variables to forward. It is an allowlist, never
 *   a passthrough: an unset or empty list forwards nothing. `DSH_*` and known
 *   credential names are refused even when listed, because forwarding the
 *   Host's own session credentials into a third-party process is never what an
 *   operator means;
 * - http entries must be `http(s)` and must not carry embedded credentials.
 *
 * Validation is intentionally strict and fails closed: an entry that cannot be
 * understood is dropped, not coerced.
 *
 * @module agent-software-tools-mcp/config
 */

/** Server names become part of `mcp__<server>__<tool>`, so keep them tame. */
const SERVER_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/

/** Role ids mirror the roles package. */
const ROLE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

/** Transports this package understands. */
export const TRANSPORTS = Object.freeze(['stdio', 'http'])

/**
 * Environment names that are never forwarded, whatever the allowlist says.
 *
 * `DSH_*` carries the Host's own session plumbing (and often its credentials);
 * the rest are the usual suspects. Refusing them here means an operator who
 * pastes `DSH_API_KEY` into `envAllowlist` gets a warning instead of a leak.
 */
export const NEVER_FORWARD_PATTERNS = Object.freeze([
  /^DSH_/i,
  /_KEY$/i,
  /_TOKEN$/i,
  /_SECRET$/i,
  /_PASSWORD$/i,
  /_PASSWD$/i,
  /^AWS_/i,
  /^AZURE_/i,
  /^GOOGLE_/i,
  /^GITHUB_/i,
  /^OPENAI_/i,
  /^ANTHROPIC_/i,
  /^SSH_AUTH_SOCK$/i,
  /^SSH_/i,
  /^GNUPG/i,
  /^KUBECONFIG$/i,
  /^DOCKER_/i,
  /^NPM_TOKEN$/i,
])

/**
 * Smallest accepted `maxOutputBytes`.
 *
 * A cap below 1 KiB cannot hold a normal error message, so it would look like a
 * limit while behaving like a bug. Tests that need a tiny cap call `capText()`
 * directly instead of lowering this.
 */
export const MIN_MAX_OUTPUT_BYTES = 1_024

/** Defaults for the limits; all of them are about not being drowned or hung. */
export const DEFAULTS = Object.freeze({
  callTimeoutMs: 30_000,
  maxOutputBytes: 65_536,
  maxServers: 20,
  maxArgvEntries: 64,
  maxArgChars: 4_096,
})

/**
 * Build one failure.
 *
 * @param {string} code stable code
 * @param {string} error human readable reason
 * @returns {{ ok: false, code: string, error: string }} failure
 */
export function fail(code, error) {
  return { ok: false, code, error }
}

/**
 * Message of an unknown thrown value.
 *
 * @param {unknown} error caught value
 * @returns {string} message
 */
export function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Whether one environment name may ever be forwarded.
 *
 * @param {string} name variable name
 * @returns {boolean} allowed
 */
export function isForwardableEnvName(name) {
  if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return false
  return !NEVER_FORWARD_PATTERNS.some(pattern => pattern.test(name))
}

/**
 * Normalize a positive integer within bounds.
 *
 * @param {unknown} value candidate
 * @param {number} fallback default
 * @param {number} min lower bound
 * @param {number} max upper bound
 * @returns {number} integer
 */
function intIn(value, fallback, min, max) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.max(min, Math.min(Math.trunc(number), max))
}

/**
 * Read a string field, trimmed.
 *
 * @param {unknown} value candidate
 * @param {string} fallback default
 * @returns {string} text
 */
function text(value, fallback = '') {
  return typeof value === 'string' ? value.trim() : fallback
}

/**
 * Validate one stdio entry.
 *
 * @param {string} name server name
 * @param {any} raw entry
 * @param {Record<string, any>} settings plugin settings
 * @returns {{ ok: true, entry: object, warnings: string[] } | { ok: false, code: string, error: string }} result
 */
function stdioEntry(name, raw, settings) {
  const warnings = []
  const argv = Array.isArray(raw?.argv) ? raw.argv : []
  if (argv.length === 0) return fail('E_MCP_CONFIG', `server ${name} 的 stdio 需要非空 argv 数组`)
  if (argv.length > settings.maxArgvEntries) {
    return fail('E_MCP_CONFIG', `server ${name} 的 argv 超过 ${settings.maxArgvEntries} 项`)
  }
  const command = []
  for (const item of argv) {
    if (typeof item !== 'string') {
      return fail('E_MCP_CONFIG', `server ${name} 的 argv 必须是字符串数组（收到 ${typeof item}）`)
    }
    if (item.length > settings.maxArgChars) {
      return fail('E_MCP_CONFIG', `server ${name} 的 argv 单项超过 ${settings.maxArgChars} 字符`)
    }
    command.push(item)
  }
  if (command[0].trim() === '') return fail('E_MCP_CONFIG', `server ${name} 的 argv[0] 不能为空`)

  const allowRaw = Array.isArray(raw?.envAllowlist) ? raw.envAllowlist : []
  const envAllowlist = []
  for (const item of allowRaw) {
    const envName = text(item)
    if (envName === '') continue
    if (!isForwardableEnvName(envName)) {
      // Refused, but the operator is told: silently dropping a name they asked
      // for would hide a credential leak *and* a typo.
      warnings.push(`server ${name}：拒绝转发环境变量 ${JSON.stringify(envName)}（DSH_* 与凭据类变量永不转发）`)
      continue
    }
    envAllowlist.push(envName)
  }
  return {
    ok: true,
    warnings,
    entry: {
      name,
      transport: 'stdio',
      // The array is preserved verbatim: no splitting, no quoting, no shell.
      argv: command,
      envAllowlist,
      cwd: text(raw?.cwd),
      description: text(raw?.description),
    },
  }
}

/** Hostnames that always mean "this machine". */
const LOOPBACK_NAMES = new Set(['localhost', 'localhost.localdomain', 'ip6-localhost', 'ip6-loopback'])

/**
 * Classify one already-parsed hostname for the plaintext-HTTP decision.
 *
 * **`new URL()` has already normalized the hostname**, which is the whole point:
 * a string prefix test would accept `http://127.0.0.1.evil.com` as loopback.
 * The classifier works on the parsed host, not on the URL text, and it rejects
 * anything it cannot prove is private.
 *
 * - IPv4 literals are parsed into four octets; anything that is not exactly
 *   four decimal octets is **not** private (`127.0.0.1.evil.com` is a DNS name,
 *   not an address, and falls through to public).
 * - IPv6 literals arrive bracketed from `URL` (`[::1]`), so the brackets are
 *   stripped before the loopback check.
 * - A hostname that merely *starts* with a private range (`10.0.0.1.evil.com`)
 *   is a public name and is treated as public.
 *
 * @param {string} hostname `URL#hostname` (IPv6 keeps its brackets)
 * @returns {'loopback' | 'private' | 'public'} scope
 */
export function hostScope(hostname) {
  const raw = typeof hostname === 'string' ? hostname.trim().toLowerCase() : ''
  if (raw === '') return 'public'
  // URL keeps IPv6 in brackets: `[::1]`, `[fe80::1]`.
  if (raw.startsWith('[') && raw.endsWith(']')) {
    const inner = raw.slice(1, -1)
    if (inner === '::1' || inner === '0:0:0:0:0:0:0:1') return 'loopback'
    // Unique-local (fc00::/7) and link-local (fe80::/10) are private ranges.
    if (/^f[cd][0-9a-f]{2}:/.test(inner)) return 'private'
    if (/^fe[89ab][0-9a-f]:/.test(inner)) return 'private'
    return 'public'
  }
  if (LOOPBACK_NAMES.has(raw)) return 'loopback'
  // Only a bare dotted-quad is an address. `127.0.0.1.evil.com` has five labels
  // and fails this test, which is exactly the bypass to avoid.
  const octets = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(raw)
  if (octets !== null) {
    const parts = octets.slice(1).map(Number)
    if (parts.some(part => part > 255)) return 'public'
    const [a, b] = parts
    if (a === 127) return 'loopback'
    if (a === 10) return 'private'
    if (a === 172 && b >= 16 && b <= 31) return 'private'
    if (a === 192 && b === 168) return 'private'
    // 169.254/16 is link-local; it is not public either, but it is also not a
    // place an MCP server normally lives, so it stays "public" to fail closed.
    return 'public'
  }
  return 'public'
}

/**
 * Validate one http entry.
 *
 * Plaintext HTTP is graded rather than banned: `https` is always fine,
 * `http` to loopback/RFC1918 is allowed with a warning (self-hosted MCP is
 * common), and `http` to a public address is **refused** unless the operator
 * sets `allowInsecureHttp`. Sending tool arguments — which routinely carry
 * paths, identifiers and business content — in the clear to a public endpoint
 * is a different risk from talking to a service on the same host.
 *
 * @param {string} name server name
 * @param {any} raw entry
 * @param {Record<string, any>} settings plugin settings
 * @returns {{ ok: true, entry: object, warnings: string[] } | { ok: false, code: string, error: string }} result
 */
function httpEntry(name, raw, settings) {
  const warnings = []
  const url = text(raw?.url)
  if (url === '') return fail('E_MCP_CONFIG', `server ${name} 的 http 需要非空 url`)
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    return fail('E_MCP_CONFIG', `server ${name} 的 url 无法解析：${JSON.stringify(url)}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return fail('E_MCP_CONFIG', `server ${name} 的 url 必须是 http(s)：${JSON.stringify(url)}`)
  }
  if (parsed.username !== '' || parsed.password !== '') {
    // Credentials in a URL end up in logs, error messages and the audit trail.
    return fail('E_MCP_CONFIG', `server ${name} 的 url 不能内嵌凭据`)
  }
  const scope = hostScope(parsed.hostname)
  if (parsed.protocol === 'http:') {
    if (scope === 'public' && settings.allowInsecureHttp !== true) {
      return fail(
        'E_MCP_INSECURE_HTTP',
        `server ${name} 的 url 是明文 http 且目标是公网地址（${parsed.hostname}）：参数会以明文传输。`
        + '请改用 https，或由运维显式设置 allowInsecureHttp: true 承担该风险。',
      )
    }
    warnings.push(scope === 'public'
      ? `server ${name}：⚠ 明文 http 到公网地址 ${parsed.hostname}（allowInsecureHttp 已开启，参数明文传输）`
      : `server ${name}：明文 http 到内网地址 ${parsed.hostname}（仅建议用于自建/本机服务）`)
  }
  return {
    ok: true,
    warnings,
    entry: {
      name,
      transport: 'http',
      url,
      scope,
      description: text(raw?.description),
    },
  }
}

/**
 * Normalize the plugin configuration.
 *
 * Unknown or invalid entries are **dropped with a warning** rather than
 * defaulted, so a broken `servers` block leaves the package inert instead of
 * half-configured.
 *
 * @param {any} [raw] raw plugin config
 * @returns {{ servers: Map<string, object>, roleAllowlist: string[], callTimeoutMs: number, maxOutputBytes: number, maxServers: number, maxArgvEntries: number, maxArgChars: number, autoApproveWrite: boolean, warnings: string[] }} settings
 */
export function normalizeConfig(raw = {}) {
  const setting = value => (value !== null && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value)
  const source = setting(raw) ?? {}
  const warnings = []
  const settings = {
    callTimeoutMs: intIn(source.callTimeoutMs, DEFAULTS.callTimeoutMs, 1_000, 600_000),
    maxOutputBytes: intIn(source.maxOutputBytes, DEFAULTS.maxOutputBytes, MIN_MAX_OUTPUT_BYTES, 4 * 1024 * 1024),
    maxServers: intIn(source.maxServers, DEFAULTS.maxServers, 1, 200),
    maxArgvEntries: intIn(source.maxArgvEntries, DEFAULTS.maxArgvEntries, 1, 1_024),
    maxArgChars: intIn(source.maxArgChars, DEFAULTS.maxArgChars, 1, 65_536),
    autoApproveWrite: source.autoApproveWrite === true,
    allowInsecureHttp: source.allowInsecureHttp === true,
  }

  const servers = new Map()
  const rawServers = source.servers
  const pairs = rawServers instanceof Map
    ? [...rawServers.entries()]
    : (rawServers !== null && typeof rawServers === 'object' && !Array.isArray(rawServers) ? Object.entries(rawServers) : [])
  if (pairs.length > settings.maxServers) {
    warnings.push(`servers 数量 ${pairs.length} 超过上限 ${settings.maxServers}：只取前 ${settings.maxServers} 个`)
  }
  for (const [name, entry] of pairs.slice(0, settings.maxServers)) {
    if (!SERVER_NAME.test(String(name))) {
      warnings.push(`server 名称非法（必须 [a-z0-9_-]{1,32}）：${JSON.stringify(name)}`)
      continue
    }
    const transport = text(entry?.transport, 'stdio')
    if (!TRANSPORTS.includes(transport)) {
      warnings.push(`server ${name} 的 transport 非法：${JSON.stringify(entry?.transport)}`)
      continue
    }
    const result = transport === 'stdio'
      ? stdioEntry(String(name), entry, settings)
      : httpEntry(String(name), entry, settings)
    if (result.ok !== true) {
      warnings.push(result.error)
      continue
    }
    warnings.push(...result.warnings)
    servers.set(String(name), result.entry)
  }

  const roleAllowlist = []
  for (const item of Array.isArray(source.roleAllowlist) ? source.roleAllowlist : []) {
    const id = text(item)
    if (id === '') continue
    if (!ROLE_ID.test(id)) {
      warnings.push(`roleAllowlist 中的角色 id 非法：${JSON.stringify(id)}`)
      continue
    }
    roleAllowlist.push(id)
  }

  return { ...settings, servers, roleAllowlist, warnings }
}

/**
 * Whether one role may use MCP tools at all.
 *
 * An empty allowlist means "nobody": this package must never be on by default
 * for every role, because every use is a spawn or a network call.
 *
 * @param {ReturnType<typeof normalizeConfig>} settings settings
 * @param {string} roleId role id
 * @returns {boolean} allowed
 */
export function roleAllowed(settings, roleId) {
  if (typeof roleId !== 'string' || roleId === '') return false
  return settings.roleAllowlist.includes(roleId)
}

/**
 * Read the upstream group→MCP-tool-group mapping (`mcp_group_rules.json`).
 *
 * Upstream assigns MCP tool groups to role groups. This port only **reads and
 * reports** the file for now: wiring it into tool permissions is deliberately
 * out of scope (it would change which tools a role may call, which needs its own
 * audit). The panel marks it `wired: false`.
 *
 * @param {{ readJson?: Function } | undefined} store `agentSoftwareStore`
 * @returns {{ ok: boolean, wired: false, file: string, servers: string[], groups: { name: string, match: string[] }[] }} rules
 */
export function readGroupRules(store) {
  const file = 'mcp_group_rules.json'
  const empty = { ok: false, wired: false, file, servers: [], groups: [] }
  if (store === undefined || store === null || typeof store.readJson !== 'function') return empty
  let doc
  try {
    doc = store.readJson(file, null)
  } catch {
    return empty
  }
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) return empty
  const servers = Array.isArray(doc.servers) ? doc.servers.filter(item => typeof item === 'string') : []
  const groups = Array.isArray(doc.groups)
    ? doc.groups
      .filter(item => item !== null && typeof item === 'object' && typeof item.name === 'string')
      .map(item => ({ name: item.name, match: Array.isArray(item.match) ? item.match.filter(m => typeof m === 'string') : [] }))
    : []
  return { ok: true, wired: false, file, servers, groups }
}
