/**
 * remote.js — the single SSH runner shared by the QEMU and LXC backends.
 *
 * Before this module each backend grew its own `sshOptions()` and its own
 * reading of ssh's stderr, which is how two audit findings happened:
 *
 * - **QEMU-1**: no `LC_ALL=C`, so under `LANG=zh_CN.UTF-8` the remote `virsh`
 *   answered "错误：无法获得域…" and every English-only regex missed. The
 *   backend then reported a hard `E_QEMU` instead of "domain does not exist".
 * - **LXC-1**: the not-found regex was written against a *fake* runner's text
 *   (`container not found`) and did not match what the real tool says
 *   (`doesn't exist`), so the classic branch never worked on a real host.
 *
 * Two rules follow from those, and this module exists to enforce them:
 *
 * 1. **argv arrays, never a shell string.** The remote side is a plain
 *    executable plus arguments; the only shell is the one the remote tool
 *    starts itself.
 * 2. **`LC_ALL=C` (and `LANG=C`) on every call.** Error classification must
 *    never depend on the operator's locale.
 *
 * The runner also classifies failures into distinct codes, because "ssh failed"
 * is useless to an operator: a refused connection, a rejected key, an unknown
 * host and a non-zero remote exit need different fixes.
 *
 * @module agent-software-computers/remote
 */

/** ssh exit codes that mean "the transport failed", not "the remote command failed". */
export const SSH_EXIT = Object.freeze({
  /** ssh itself could not be run, or the remote command was killed by a signal. */
  GENERIC: 255,
  /** The remote command exited 127 (not found) — still a remote failure. */
  NOT_FOUND: 127,
})

/** Failure classes this runner distinguishes. */
export const REMOTE_CODES = Object.freeze({
  /** ssh binary missing or unspawnable. */
  SPAWN: 'E_SSH_SPAWN',
  /** TCP connection refused / unreachable / timed out before authentication. */
  UNREACHABLE: 'E_SSH_UNREACHABLE',
  /** Host key verification failed, or the host is not in known_hosts. */
  HOST_KEY: 'E_SSH_HOST_KEY',
  /** Public key / password rejected, or no usable credentials. */
  AUTH: 'E_SSH_AUTH',
  /** The connection or command exceeded its time budget. */
  TIMEOUT: 'E_SSH_TIMEOUT',
  /** The transport worked and the remote command exited non-zero. */
  REMOTE: 'E_SSH_REMOTE',
})

/**
 * Patterns for the pre-authentication failures ssh reports on stderr.
 *
 * They are matched against `LC_ALL=C` output, which is why the runner sets it:
 * these strings are English-only by design.
 */
const UNREACHABLE_PATTERNS = Object.freeze([
  /connection refused/i,
  /no route to host/i,
  /network is unreachable/i,
  /connection timed out/i,
  /operation timed out/i,
  /could not resolve hostname/i,
  /name or service not known/i,
  /nodename nor servname provided/i,
  /temporary failure in name resolution/i,
  /connection closed by remote host/i,
  /broken pipe/i,
  /connection reset by peer/i,
])

const HOST_KEY_PATTERNS = Object.freeze([
  /host key verification failed/i,
  /remote host identification has changed/i,
  /no .* host key is known/i,
  /offending .* key in .*known_hosts/i,
])

const AUTH_PATTERNS = Object.freeze([
  /permission denied \(publickey/i,
  /permission denied \(password/i,
  /permission denied \(keyboard-interactive/i,
  /too many authentication failures/i,
  /no supported authentication methods available/i,
  /authentication failed/i,
  /invalid user/i,
])

const TIMEOUT_PATTERNS = Object.freeze([
  /timed out/i,
  /timeout, server not responding/i,
])

/**
 * Test one text against a pattern list.
 *
 * @param {string} text haystack
 * @param {readonly RegExp[]} patterns patterns
 * @returns {boolean} whether any pattern matches
 */
function matchesAny(text, patterns) {
  return patterns.some(pattern => pattern.test(text))
}

/**
 * Resolve the effective ssh target (`user@host`).
 *
 * @param {{ sshHost?: string, sshUser?: string }} config config
 * @returns {string} target, or `''` when no host is configured
 */
export function sshTarget(config) {
  const host = typeof config?.sshHost === 'string' ? config.sshHost.trim() : ''
  const user = typeof config?.sshUser === 'string' ? config.sshUser.trim() : ''
  if (host === '') return ''
  if (host.includes('@') || user === '') return host
  return `${user}@${host}`
}

/**
 * Build the ssh option argv shared by every call.
 *
 * `BatchMode=yes` matters as much as `LC_ALL=C`: without it a missing key turns
 * into an interactive password prompt that hangs until the timeout, and a
 * background plugin cannot answer one.
 *
 * @param {object} config config
 * @param {{ connectTimeoutMs?: number }} [options] overrides
 * @returns {string[]} ssh options
 */
export function sshOptions(config, options = {}) {
  const port = Number.isInteger(config?.sshPort) && config.sshPort > 0 ? config.sshPort : 22
  const connectMs = Number.isFinite(options.connectTimeoutMs) && options.connectTimeoutMs > 0
    ? options.connectTimeoutMs
    : (Number.isFinite(config?.sshConnectTimeoutMs) && config.sshConnectTimeoutMs > 0 ? config.sshConnectTimeoutMs : 10_000)
  // OpenSSH takes ConnectTimeout in whole seconds; round up so a sub-second
  // budget does not become 0 ("no timeout").
  const seconds = Math.max(1, Math.ceil(connectMs / 1000))
  const args = [
    '-p', String(port),
    '-o', 'BatchMode=yes',
    '-o', `ConnectTimeout=${seconds}`,
    // Fail fast instead of retrying a dead host, and never hang on a prompt.
    '-o', 'NumberOfPasswordPrompts=0',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', 'LogLevel=ERROR',
  ]
  const identity = typeof config?.sshIdentityFile === 'string' ? config.sshIdentityFile.trim() : ''
  if (identity !== '') args.push('-i', identity)
  const knownHosts = typeof config?.sshKnownHostsFile === 'string' ? config.sshKnownHostsFile.trim() : ''
  if (knownHosts !== '') args.push('-o', `UserKnownHostsFile=${knownHosts}`)
  // Escape hatch for callers that need one extra `-o` (tests use
  // `IdentitiesOnly=yes` to make a rejected key decisive instead of falling
  // through to the agent). It is an argv array, so nothing is re-parsed.
  const extra = Array.isArray(config?.sshExtraOptions) ? config.sshExtraOptions : []
  for (const value of extra) {
    if (typeof value === 'string' && value.trim() !== '') args.push(value.trim())
  }
  return args
}

/**
 * Environment for one ssh call: `LC_ALL=C` so the remote tool speaks English.
 *
 * @param {Record<string, string>} [base] base environment
 * @returns {Record<string, string>} environment
 */
export function sshEnv(base = process.env) {
  return { ...base, LC_ALL: 'C', LANG: 'C', LANGUAGE: 'C' }
}

/**
 * Build the full argv for one remote command.
 *
 * The remote command is passed as separate argv entries after the target, so
 * ssh joins them with spaces *without* a shell — quoting is the caller's job
 * only when the remote tool itself wants one argument containing spaces.
 *
 * @param {object} config config
 * @param {string[]} remoteArgv remote executable and arguments
 * @param {{ connectTimeoutMs?: number }} [options] overrides
 * @returns {string[]} argv for `runProcess`
 */
export function sshArgv(config, remoteArgv, options = {}) {
  const binary = typeof config?.sshBinary === 'string' && config.sshBinary.trim() !== ''
    ? config.sshBinary.trim()
    : 'ssh'
  const target = sshTarget(config)
  if (target === '') throw new Error('sshTarget 为空：connection=ssh 时必须配置 sshHost')
  const command = Array.isArray(remoteArgv) ? remoteArgv.map(String) : []
  if (command.length === 0) throw new Error('远端命令不能为空')
  return [binary, ...sshOptions(config, options), target, ...localePrefix(), ...command]
}

/**
 * Remote-side locale prefix.
 *
 * Setting `LC_ALL=C` in the *local* environment is not enough: ssh does not
 * forward the environment unless the server's `AcceptEnv` lists the name, so
 * the remote tool still sees the account's locale. Verified on a real host —
 * `ssh host 'echo $LC_ALL'` printed nothing while the local process had
 * `LC_ALL=C`. The prefix runs through `env`, which is in the remote PATH of any
 * host that can run the tools this backend drives.
 *
 * @returns {string[]} prefix argv (`env`, `LC_ALL=C`, `LANG=C`, `LANGUAGE=C`)
 */
export function localePrefix() {
  return ['env', 'LC_ALL=C', 'LANG=C', 'LANGUAGE=C']
}

/**
 * Classify one failed ssh invocation.
 *
 * Order matters. Host-key problems are checked before authentication because
 * ssh reports "Host key verification failed" *and* a permission error in some
 * cases, and the actionable fix is the key, not the credential. Unreachable is
 * checked before auth because "connection refused" never reaches auth.
 *
 * @param {{ code?: number, stdout?: string, stderr?: string, timedOut?: boolean }} result run result
 * @returns {{ code: string, reason: string } | null} classification, or null when the call succeeded
 */
export function classifySshFailure(result) {
  if (result === undefined || result === null) return { code: REMOTE_CODES.SPAWN, reason: '没有执行结果' }
  if (result.timedOut === true) {
    return { code: REMOTE_CODES.TIMEOUT, reason: 'ssh 超时' }
  }
  const code = Number.isFinite(result.code) ? result.code : null
  if (code === 0) return null
  const text = `${result.stderr ?? ''}\n${result.stdout ?? ''}`
  if (matchesAny(text, HOST_KEY_PATTERNS)) return { code: REMOTE_CODES.HOST_KEY, reason: '主机密钥校验失败' }
  if (matchesAny(text, UNREACHABLE_PATTERNS)) return { code: REMOTE_CODES.UNREACHABLE, reason: '主机不可达' }
  if (matchesAny(text, AUTH_PATTERNS)) return { code: REMOTE_CODES.AUTH, reason: '认证失败' }
  if (matchesAny(text, TIMEOUT_PATTERNS)) return { code: REMOTE_CODES.TIMEOUT, reason: '连接超时' }
  // ssh uses 255 for its own errors (including "command not found" under some
  // builds); anything else is the remote command's own exit status.
  if (code === SSH_EXIT.GENERIC) {
    return { code: REMOTE_CODES.REMOTE, reason: 'ssh 传输层错误（未匹配到具体原因）' }
  }
  return { code: REMOTE_CODES.REMOTE, reason: `远端命令退出码 ${code}` }
}

/**
 * Create the runner bound to one process launcher.
 *
 * The launcher is injected so the tests can drive classification without a real
 * ssh, and so the backends keep using their own `runProcess` (which already
 * implements the byte caps and the process-group kill).
 *
 * @param {{ run: (argv: string[], options: object) => Promise<object>, env?: Record<string, string> }} deps dependencies
 * @returns {{ exec: Function, probe: Function }} runner
 */
export function createRemoteRunner(deps) {
  const run = deps?.run
  if (typeof run !== 'function') throw new Error('createRemoteRunner 需要 run() 启动器')
  const baseEnv = deps.env ?? process.env

  /**
   * Run one command on the remote host.
   *
   * @param {object} config config
   * @param {string[]} remoteArgv remote executable and arguments
   * @param {{ timeoutMs?: number, connectTimeoutMs?: number, input?: string, signal?: AbortSignal }} [options] execution options
   * @returns {Promise<{ ok: boolean, code: number|null, stdout: string, stderr: string, timedOut?: boolean, failure?: { code: string, reason: string } }>} result
   */
  async function exec(config, remoteArgv, options = {}) {
    const target = sshTarget(config)
    if (target === '') {
      return {
        ok: false,
        code: null,
        stdout: '',
        stderr: '',
        failure: { code: REMOTE_CODES.UNREACHABLE, reason: '没有配置 sshHost' },
      }
    }
    let argv
    try {
      argv = sshArgv(config, remoteArgv, options)
    } catch (error) {
      return {
        ok: false,
        code: null,
        stdout: '',
        stderr: '',
        failure: { code: REMOTE_CODES.SPAWN, reason: error instanceof Error ? error.message : String(error) },
      }
    }
    let result
    try {
      result = await run(argv, {
        timeoutMs: options.timeoutMs,
        maxBytes: options.maxBytes,
        input: options.input,
        signal: options.signal,
        env: sshEnv(baseEnv),
      })
    } catch (error) {
      return {
        ok: false,
        code: null,
        stdout: '',
        stderr: '',
        failure: {
          code: error?.code === 'E_SPAWN' ? REMOTE_CODES.SPAWN : REMOTE_CODES.REMOTE,
          reason: error instanceof Error ? error.message : String(error),
        },
      }
    }
    const failure = classifySshFailure(result)
    if (failure === null) {
      return { ok: true, code: result.code, stdout: String(result.stdout ?? ''), stderr: String(result.stderr ?? '') }
    }
    return {
      ok: false,
      code: Number.isFinite(result?.code) ? result.code : null,
      stdout: String(result?.stdout ?? ''),
      stderr: String(result?.stderr ?? ''),
      ...(result?.timedOut === true ? { timedOut: true } : {}),
      failure,
    }
  }

  /**
   * Cheap reachability probe: `true` on the remote host.
   *
   * @param {object} config config
   * @param {{ timeoutMs?: number, connectTimeoutMs?: number }} [options] options
   * @returns {Promise<{ available: boolean, detail: string, failure?: { code: string, reason: string } }>} probe
   */
  async function probe(config, options = {}) {
    const result = await exec(config, ['true'], options)
    if (result.ok === true) return { available: true, detail: `ssh ${sshTarget(config)} 可用` }
    return {
      available: false,
      detail: `${result.failure?.reason ?? 'ssh 不可用'}${result.stderr ? `：${result.stderr.trim().split('\n')[0]}` : ''}`,
      failure: result.failure,
    }
  }

  return { exec, probe }
}
