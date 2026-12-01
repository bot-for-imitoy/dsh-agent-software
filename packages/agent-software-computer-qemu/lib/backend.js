/**
 * backend.js — QEMU/libvirt backend for `computerManager`.
 *
 * One role owns one libvirt domain named `<domainPrefix><roleId>`, plus one
 * qcow2 disk (an overlay of `image`, or a clone of the libvirt volume
 * `baseVolume`). Commands run through the QEMU guest agent (`guest-exec`), so
 * the guest image must ship `qemu-guest-agent`.
 *
 * Connections:
 *
 * - `local`    `virsh` on the DSH host.
 * - `libvirt`  `virsh -c <libvirtUri>` (which may itself be `qemu+ssh://…`).
 * - `ssh`      every command runs on `sshHost` (`virsh`, `qemu-img`, files).
 *
 * For `libvirt` without `sshHost`, filesystem work (base image/overlay/console
 * log) is unavailable; use `baseVolume`/`pool` so the disk is created by
 * libvirt, and expect `E_QEMU_REMOTE_FILE` for console logs. The error text
 * says exactly which setting is missing.
 *
 * @module agent-software-computer-qemu/backend
 */
import {
  existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { CODES, QemuError, commandFailure, messageOf } from './errors.js'
import { readConfig, setting } from './config.js'
import { runProcess, runProcessSync, trimBytes } from './process.js'
import {
  sshArgv, sshEnv, sshOptions as sharedSshOptions, sshTarget as sharedSshTarget,
} from '../../agent-software-computers/lib/remote.js'

/** State file inside the Host role computer directory. */
export const STATE_FILE = 'qemu.json'

/** Default log tail. */
export const DEFAULT_LOG_TAIL = 200

/** Maximum log tail. */
export const MAX_LOG_TAIL = 10_000

/** Guest file transfer chunk. */
const CHUNK = 64 * 1024

/**
 * Validate a role id.
 *
 * @param {unknown} roleId candidate
 * @returns {string} role id
 * @throws {QemuError} `E_BAD_ARGS`
 */
export function requireRoleId(roleId) {
  const id = typeof roleId === 'string' ? roleId.trim() : ''
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id) || id.includes('..')) {
    throw new QemuError(CODES.BAD_ARGS, `roleId 非法：${JSON.stringify(roleId)}`)
  }
  return id
}

/**
 * Domain name for one role.
 *
 * @param {{ domainPrefix: string }} config config
 * @param {string} roleId role id
 * @returns {string} domain name
 */
export function domainName(config, roleId) {
  return `${config.domainPrefix}${requireRoleId(roleId)}`
}

/**
 * Resolve a guest path under the configured workdir.
 *
 * @param {string} workdir guest workdir
 * @param {unknown} remotePath caller path
 * @returns {string} absolute guest path
 * @throws {QemuError} `E_PATH`
 */
export function guestPath(workdir, remotePath) {
  const text = typeof remotePath === 'string' ? remotePath.trim() : ''
  if (text === '' || text.includes('\0')) throw new QemuError(CODES.PATH, `路径不能为空：${JSON.stringify(remotePath)}`)
  const resolved = path.posix.normalize(text.startsWith('/') ? text : path.posix.join(workdir, text))
  const base = path.posix.normalize(workdir).replace(/\/+$/, '')
  if (resolved !== base && !resolved.startsWith(`${base}/`)) {
    throw new QemuError(CODES.PATH, `路径越界（必须位于 ${workdir} 内）：${JSON.stringify(text)}`)
  }
  return resolved
}

/**
 * Escape one XML text/attribute value.
 *
 * @param {string} value value
 * @returns {string} escaped value
 */
export function xmlEscape(value) {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;')
}

/**
 * SSH target (`user@host` unless the host already carries a user).
 *
 * @param {{ sshHost: string, sshUser: string }} config config
 * @returns {string} target
 */
export function sshTarget(config) {
  return sharedSshTarget(config)
}

/**
 * Build the SSH option list.
 *
 * @param {{ sshPort: number, sshIdentityFile: string, probeTimeoutMs: number }} config config
 * @returns {string[]} options
 */
function sshOptions(config) {
  // Delegated to the shared runner (P3-2): it also pins `LC_ALL=C`, which is
  // what makes `virsh` answer in English regardless of the operator's locale
  // (QEMU-1).
  return sharedSshOptions({ ...config, sshConnectTimeoutMs: config.probeTimeoutMs })
}

/**
 * Build the domain XML.
 *
 * @param {any} config config
 * @param {string} domain domain name
 * @param {string} diskPath disk path on the virtualization host
 * @param {string} consoleLog console log path
 * @returns {string} XML
 */
export function domainXml(config, domain, diskPath, consoleLog) {
  const devices = [
    [
      "    <disk type='file' device='disk'>",
      "      <driver name='qemu' type='qcow2'/>",
      `      <source file='${xmlEscape(diskPath)}'/>`,
      "      <target dev='vda' bus='virtio'/>",
      '    </disk>',
    ].join('\n'),
    [
      "    <serial type='file'>",
      `      <source path='${xmlEscape(consoleLog)}'/>`,
      "      <target port='0'/>",
      '    </serial>',
      "    <console type='pty'>",
      "      <target type='serial' port='0'/>",
      '    </console>',
    ].join('\n'),
  ]
  if (config.network !== 'none') {
    devices.push([
      "    <interface type='network'>",
      `      <source network='${xmlEscape(config.network)}'/>`,
      "      <model type='virtio'/>",
      '    </interface>',
    ].join('\n'))
  }
  if (config.guestAgent) {
    devices.push([
      "    <channel type='unix'>",
      "      <target type='virtio' name='org.qemu.guest_agent.0'/>",
      '    </channel>',
    ].join('\n'))
  }
  return [
    `<domain type='${xmlEscape(config.domainType)}'>`,
    `  <name>${xmlEscape(domain)}</name>`,
    `  <memory unit='MiB'>${xmlEscape(config.memory)}</memory>`,
    `  <vcpu>${xmlEscape(String(config.cpus))}</vcpu>`,
    '  <os>',
    "    <type arch='x86_64'>hvm</type>",
    "    <boot dev='hd'/>",
    '  </os>',
    '  <features>',
    '    <acpi/>',
    '    <apic/>',
    '  </features>',
    '  <devices>',
    ...devices,
    '  </devices>',
    '</domain>',
    '',
  ].join('\n')
}

/**
 * Keep the last N lines of a log.
 *
 * @param {string} text log text
 * @param {number} tail line count
 * @returns {string} tail
 */
export function tailLines(text, tail) {
  const lines = String(text ?? '').split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines.slice(Math.max(0, lines.length - tail)).join('\n') + (lines.length > 0 ? '\n' : '')
}

/**
 * Create the QEMU backend.
 *
 * @param {object} options backend options
 * @param {() => any} options.getConfig live configuration
 * @param {{ info?: Function, warn?: Function, error?: Function }} [options.logger] logger
 * @param {typeof runProcess} [options.run] async runner (tests)
 * @param {typeof runProcessSync} [options.runSync] sync runner (tests)
 * @param {(ms: number) => Promise<void>} [options.sleep] sleeper (tests)
 * @param {() => number} [options.now] clock (tests/state timestamps)
 * @returns {object} backend
 */
export function createQemuBackend(options) {
  const getConfig = options.getConfig
  const logger = options.logger ?? console
  const run = options.run ?? runProcess
  const runSync = options.runSync ?? runProcessSync
  const sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)))
  const now = options.now ?? Date.now
  let probeCache = { key: '', at: 0, value: undefined }

  /**
   * Current settings.
   *
   * @returns {any} config
   */
  function config() {
    return readConfig(getConfig())
  }

  /**
   * Run one argv command.
   *
   * @param {any} cfg config
   * @param {string[]} argv command
   * @param {object} [runOptions] options
   * @returns {Promise<any>} result
   */
  async function command(cfg, argv, runOptions = {}) {
    try {
      return await run(argv, {
        timeoutMs: runOptions.timeoutMs ?? cfg.execTimeoutMs,
        maxBytes: runOptions.maxBytes ?? cfg.maxOutputBytes,
        input: runOptions.input,
        signal: runOptions.signal,
        // QEMU-1: `virsh` localizes its messages. Without this the operator's
        // `LANG=zh_CN.UTF-8` turned "domain does not exist" into
        // "错误：无法获得域…", which no English regex matched, so a missing
        // domain was reported as a hard failure. Set for every call, local or
        // remote: a local `virsh` is just as localized as a remote one.
        env: { ...(runOptions.env ?? process.env), LC_ALL: 'C', LANG: 'C', LANGUAGE: 'C' },
      })
    } catch (error) {
      throw new QemuError(CODES.SPAWN, `无法执行 ${argv[0]}：${messageOf(error)}`, { cause: error })
    }
  }

  /**
   * `virsh` argv for the configured connection.
   *
   * @param {any} cfg config
   * @param {string[]} args subcommand and arguments
   * @returns {string[]} argv
   */
  function virshArgv(cfg, args) {
    if (cfg.connection === 'ssh') return [cfg.sshBinary, ...sshOptions(cfg), sshTarget(cfg), cfg.virshPath, ...args]
    if (cfg.connection === 'libvirt') return [cfg.binary, '-c', cfg.libvirtUri, ...args]
    return [cfg.binary, ...args]
  }

  /**
   * File/utility argv (mkdir, tail, rm, test) for the host that owns the disk.
   *
   * @param {any} cfg config
   * @param {string[]} args command and arguments
   * @returns {string[]} argv
   * @throws {QemuError} `E_QEMU_REMOTE_FILE` when libvirt-only is configured
   */
  function fileArgv(cfg, args) {
    if (cfg.connection === 'ssh') return [cfg.sshBinary, ...sshOptions(cfg), sshTarget(cfg), ...args]
    if (cfg.connection === 'libvirt') {
      if (cfg.sshHost === '') {
        throw new QemuError(
          CODES.REMOTE_FILE,
          'libvirt 远程连接没有 sshHost：无法在虚拟化主机上创建/读取磁盘与日志。请配置 sshHost，或改用 baseVolume+pool。',
        )
      }
      return [cfg.sshBinary, ...sshOptions(cfg), sshTarget(cfg), ...args]
    }
    return args
  }

  /**
   * `qemu-img` argv.
   *
   * @param {any} cfg config
   * @param {string[]} args args
   * @returns {string[]} argv
   */
  function qemuImgArgv(cfg, args) {
    if (cfg.connection === 'ssh') return [cfg.sshBinary, ...sshOptions(cfg), sshTarget(cfg), cfg.qemuImgPath, ...args]
    if (cfg.connection === 'libvirt') return fileArgv(cfg, [cfg.qemuImgPath, ...args])
    return [cfg.qemuImg, ...args]
  }

  /**
   * Run one virsh command.
   *
   * @param {any} cfg config
   * @param {string[]} args args
   * @param {object} [runOptions] options
   * @returns {Promise<any>} result
   */
  function virsh(cfg, args, runOptions = {}) {
    return command(cfg, virshArgv(cfg, args), runOptions)
  }

  /**
   * Run one host utility.
   *
   * @param {any} cfg config
   * @param {string[]} args args
   * @param {object} [runOptions] options
   * @returns {Promise<any>} result
   */
  function host(cfg, args, runOptions = {}) {
    return command(cfg, fileArgv(cfg, args), runOptions)
  }

  /**
   * Refuse every operation when the backend is explicitly disabled.
   *
   * `available()` already reports `false`, so auto-selection skips QEMU; this
   * guard also protects an explicit manager/provision call.
   *
   * @param {any} cfg config
   * @returns {void}
   * @throws {QemuError} `E_QEMU` when disabled
   */
  function assertEnabled(cfg) {
    if (cfg.enabled === true) return
    throw new QemuError(CODES.QEMU, 'QEMU 后端未启用（enabled=false）；请在配置中启用后再使用。')
  }

  /**
   * Synchronous availability probe.
   *
   * @returns {{ available: boolean, detail: string }} availability
   */
  function available() {
    let cfg
    try {
      cfg = config()
    } catch (error) {
      return { available: false, detail: `配置无效：${messageOf(error)}` }
    }
    if (cfg.enabled !== true) return { available: false, detail: 'QEMU 后端未启用（enabled=false）' }
    const key = JSON.stringify([cfg.binary, cfg.connection, cfg.libvirtUri, cfg.sshBinary, cfg.sshHost, cfg.sshUser, cfg.sshPort, cfg.virshPath])
    if (probeCache.value !== undefined && probeCache.key === key && now() - probeCache.at < cfg.probeCacheMs) return probeCache.value

    let argv
    if (cfg.connection === 'ssh') argv = [cfg.sshBinary, ...sshOptions(cfg), sshTarget(cfg), cfg.virshPath, 'version']
    else argv = [cfg.binary, ...(cfg.connection === 'libvirt' ? ['-c', cfg.libvirtUri] : []), 'version']
    const result = runSync(argv, { timeoutMs: cfg.probeTimeoutMs })
    let value
    if (result.error !== undefined && result.error !== null) {
      const code = result.error.code
      value = {
        available: false,
        detail: code === 'ENOENT'
          ? `找不到 ${argv[0]} 可执行文件（请安装 libvirt/openssh，或检查 binary/sshBinary）`
          : `${argv[0]} 探测失败：${messageOf(result.error)}`,
      }
    } else if (result.code !== 0) {
      value = { available: false, detail: `libvirt 连接不可用：${commandFailure(result)}` }
    } else {
      const text = result.stdout.trim()
      const version = /libvirt\s+([0-9][0-9.]*)/i.exec(text)?.[1] ?? text.split(/\s+/)[0] ?? 'unknown'
      const where = cfg.connection === 'ssh' ? `ssh ${sshTarget(cfg)}` : cfg.connection === 'libvirt' ? cfg.libvirtUri : '本机'
      let detail = `QEMU/libvirt ${version}（${where}）`
      if (cfg.connection === 'libvirt' && cfg.sshHost === '' && cfg.image !== '') {
        detail += '；未配置 sshHost，image 模式无法创建磁盘（请用 baseVolume+pool 或配置 sshHost）'
      }
      value = { available: true, detail }
    }
    probeCache = { key, at: now(), value }
    return value
  }

  /**
   * State file path.
   *
   * @param {{ dir: string }} ctx manager context
   * @returns {string} path
   */
  function statePath(ctx) {
    if (typeof ctx?.dir !== 'string' || ctx.dir === '') throw new QemuError(CODES.BAD_ARGS, 'QEMU 后端缺少角色目录（agentSoftwareStore 不可用）')
    return path.join(ctx.dir, STATE_FILE)
  }

  /**
   * Read state.
   *
   * @param {{ dir: string }} ctx manager context
   * @returns {any | null} state
   */
  function readState(ctx) {
    try {
      const parsed = JSON.parse(readFileSync(statePath(ctx), 'utf8'))
      return parsed !== null && typeof parsed === 'object' ? parsed : null
    } catch {
      return null
    }
  }

  /**
   * Write state atomically.
   *
   * @param {{ dir: string }} ctx manager context
   * @param {any} value state
   * @returns {void}
   */
  function writeState(ctx, value) {
    const file = statePath(ctx)
    mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.tmp-${process.pid}-${now()}`
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
    renameSync(tmp, file)
  }

  /**
   * Remove state.
   *
   * @param {{ dir: string }} ctx manager context
   * @returns {void}
   */
  function removeState(ctx) {
    try {
      rmSync(statePath(ctx), { force: true })
    } catch {}
  }

  /**
   * Whether a failed `virsh` call means "that domain does not exist".
   *
   * QEMU-1: the English patterns are the primary signal, and `LC_ALL=C` makes
   * them reliable. The Chinese patterns are a second line of defence for the
   * paths the environment cannot reach — `virsh -c qemu+ssh://…` runs on the
   * remote host through libvirt, which may have its own locale settings, and a
   * pre-built `virsh` wrapper can reset the environment. Without them a missing
   * domain is reported as a hard error, which is what made the backend
   * unusable under a Chinese locale.
   *
   * @param {{ stdout?: string, stderr?: string }} result command result
   * @returns {boolean} whether the domain is reported missing
   */
  function looksMissingDomain(result) {
    const text = `${result?.stderr ?? ''}\n${result?.stdout ?? ''}`
    return /failed to get domain|domain not found|no domain with matching name|not found/i.test(text)
      // 中文 virsh 文案（zh_CN）：「错误：无法获得域」「找不到域」「没有匹配的域」。
      || /无法获得域|找不到域|没有匹配的域|域.*不存在|未找到域/i.test(text)
  }

  /**
   * Domain state, or null when the domain does not exist.
   *
   * @param {any} cfg config
   * @param {string} domain domain
   * @returns {Promise<string | null>} state
   */
  async function domainState(cfg, domain) {
    const result = await virsh(cfg, ['domstate', domain], { timeoutMs: Math.min(cfg.execTimeoutMs, 20_000) })
    if (result.code === 0) return result.stdout.trim().split('\n')[0].trim().toLowerCase()
    if (looksMissingDomain(result)) return null
    throw new QemuError(CODES.QEMU, `virsh domstate ${domain} 失败：${commandFailure(result)}`)
  }

  /**
   * Start one existing domain.
   *
   * @param {any} cfg config
   * @param {string} domain domain
   * @returns {Promise<boolean>} changed
   */
  async function startDomain(cfg, domain) {
    const result = await virsh(cfg, ['start', domain], { timeoutMs: Math.min(cfg.execTimeoutMs, 60_000) })
    if (result.code === 0) return true
    // English is primary (LC_ALL=C); Chinese is the fallback for the libvirt
    // paths that set their own locale (see `looksMissingDomain`).
    if (/already (active|running)/i.test(`${result.stderr}\n${result.stdout}`)
      || /已.*(运行|激活|启动)/.test(`${result.stderr}\n${result.stdout}`)) return false
    throw new QemuError(CODES.QEMU, `virsh start ${domain} 失败：${commandFailure(result)}`)
  }

  /**
   * Parse one `qemu-agent-command` response.
   *
   * @param {any} result command result
   * @param {string} what operation name
   * @returns {any} response payload
   */
  function agentPayload(result, what) {
    if (result.code !== 0) {
      throw new QemuError(CODES.AGENT, `${what} 失败（guest agent 不可用？）：${commandFailure(result)}`)
    }
    let parsed
    try {
      parsed = JSON.parse(result.stdout.trim())
    } catch (error) {
      throw new QemuError(CODES.AGENT, `${what} 返回了非 JSON：${result.stdout.trim().slice(0, 300)}`, { cause: error })
    }
    if (parsed?.error !== undefined) {
      throw new QemuError(CODES.AGENT, `${what} 失败：${parsed.error?.desc ?? JSON.stringify(parsed.error)}`)
    }
    return parsed?.return
  }

  /**
   * Run one guest-agent command.
   *
   * @param {any} cfg config
   * @param {string} domain domain
   * @param {any} payload QGA payload
   * @param {{ timeoutMs?: number }} [runOptions] options
   * @returns {Promise<any>} response
   */
  async function agentCommand(cfg, domain, payload, runOptions = {}) {
    const result = await virsh(cfg, ['qemu-agent-command', domain, JSON.stringify(payload)], {
      timeoutMs: runOptions.timeoutMs ?? Math.min(cfg.execTimeoutMs, 15_000),
    })
    return agentPayload(result, `guest agent ${payload?.execute ?? '命令'}`)
  }

  /**
   * Ping the guest agent.
   *
   * @param {any} cfg config
   * @param {string} domain domain
   * @returns {Promise<boolean>} ready
   */
  async function agentPing(cfg, domain) {
    try {
      await agentCommand(cfg, domain, { execute: 'guest-ping' }, { timeoutMs: Math.min(cfg.execTimeoutMs, 10_000) })
      return true
    } catch {
      return false
    }
  }

  /**
   * Wait for the guest agent after boot.
   *
   * @param {any} cfg config
   * @param {string} domain domain
   * @returns {Promise<boolean>} ready
   */
  async function waitAgent(cfg, domain) {
    const deadline = Date.now() + cfg.bootTimeoutMs
    while (Date.now() <= deadline) {
      if (await agentPing(cfg, domain)) return true
      if (Date.now() + 250 > deadline) break
      await sleep(250)
    }
    return false
  }

  /**
   * Execute one command in the guest. The caller owns the timeout.
   *
   * @param {any} cfg config
   * @param {string} domain domain
   * @param {string} command shell command
   * @param {{ timeoutMs: number, maxBytes: number }} limits limits
   * @returns {Promise<{ code: number, stdout: string, stderr: string, timedOut?: boolean, truncated?: boolean }>} result
   */
  async function guestExec(cfg, domain, command, limits) {
    const started = await agentCommand(cfg, domain, {
      execute: 'guest-exec',
      arguments: { path: '/bin/sh', arg: ['-c', command], 'capture-output': true },
    }, { timeoutMs: Math.min(cfg.execTimeoutMs, 15_000) })
    const pid = Number(started?.pid)
    if (!Number.isFinite(pid)) throw new QemuError(CODES.AGENT, `guest-exec 没有返回 pid：${JSON.stringify(started)}`)

    const deadline = Date.now() + limits.timeoutMs
    let status
    while (true) {
      status = await agentCommand(cfg, domain, {
        execute: 'guest-exec-status',
        arguments: { pid },
      }, { timeoutMs: Math.min(cfg.execTimeoutMs, 15_000) })
      if (status?.exited === true) break
      if (Date.now() > deadline) {
        return {
          code: 124,
          stdout: '',
          stderr: `[timeout after ${limits.timeoutMs}ms; guest pid ${pid} may still be running]`,
          timedOut: true,
        }
      }
      await sleep(50)
    }

    const decode = value => {
      if (typeof value !== 'string' || value === '') return { text: '', truncated: false }
      try {
        return trimBytes(Buffer.from(value, 'base64').toString('utf8'), limits.maxBytes)
      } catch {
        return { text: '', truncated: false }
      }
    }
    const stdout = decode(status?.['out-data'])
    const stderr = decode(status?.['err-data'])
    return {
      code: Number.isFinite(Number(status?.exitcode)) ? Number(status.exitcode) : 1,
      stdout: stdout.text,
      stderr: stderr.text,
      ...(stdout.truncated || stderr.truncated ? { truncated: true } : {}),
    }
  }

  /**
   * Ensure the guest workdir exists.
   *
   * @param {any} cfg config
   * @param {string} domain domain
   * @returns {Promise<void>} resolves when the mkdir attempt finished
   */
  async function ensureWorkdir(cfg, domain) {
    try {
      await guestExec(cfg, domain, `mkdir -p ${cfg.workdir}`, { timeoutMs: 10_000, maxBytes: 16_384 })
    } catch (error) {
      logger.warn?.(`[agent-software-computer-qemu] 无法在 ${domain} 创建 workdir ${cfg.workdir}：${messageOf(error)}`)
    }
  }

  /**
   * Create the role disk.
   *
   * @param {any} cfg config
   * @param {string} roleId role id
   * @returns {Promise<{ diskPath: string, volumeName?: string }>} disk
   */
  async function createDisk(cfg, roleId) {
    if (cfg.baseVolume !== '') {
      const volumeName = `${roleId}.qcow2`
      const cloned = await virsh(cfg, ['vol-clone', cfg.baseVolume, volumeName, '--pool', cfg.pool], {
        timeoutMs: Math.min(cfg.execTimeoutMs, 300_000),
      })
      if (cloned.code !== 0) throw new QemuError(CODES.IMAGE, `virsh vol-clone ${cfg.baseVolume} 失败：${commandFailure(cloned)}`)
      const located = await virsh(cfg, ['vol-path', volumeName, '--pool', cfg.pool], { timeoutMs: Math.min(cfg.execTimeoutMs, 30_000) })
      if (located.code !== 0 || located.stdout.trim() === '') {
        throw new QemuError(CODES.IMAGE, `无法取到卷 ${volumeName} 的路径：${commandFailure(located)}`)
      }
      return { diskPath: located.stdout.trim(), volumeName }
    }
    if (cfg.image === '') {
      throw new QemuError(CODES.IMAGE, '未配置 image 或 baseVolume：QEMU 后端无法创建磁盘。请设置镜像路径，或配置 baseVolume+pool。')
    }

    const diskPath = `${cfg.dataDir}/${roleId}.qcow2`
    const consolePath = `${cfg.dataDir}/${roleId}.console.log`
    if (cfg.connection === 'local') {
      try {
        mkdirSync(cfg.dataDir, { recursive: true })
      } catch (error) {
        throw new QemuError(CODES.IMAGE, `无法创建数据目录 ${cfg.dataDir}：${messageOf(error)}`, { cause: error })
      }
      if (!existsSync(cfg.image) || !statSync(cfg.image).isFile()) {
        throw new QemuError(CODES.IMAGE, `基础镜像不存在或不是文件：${cfg.image}`)
      }
      if (existsSync(diskPath)) throw new QemuError(CODES.IMAGE, `角色磁盘已存在：${diskPath}（先 destroy 或保留它）`)
      if (!existsSync(consolePath)) {
        try {
          writeFileSync(consolePath, '', 'utf8')
        } catch {}
      }
    } else {
      const prepared = await host(cfg, ['mkdir', '-p', cfg.dataDir], { timeoutMs: Math.min(cfg.execTimeoutMs, 30_000) })
      if (prepared.code !== 0) throw new QemuError(CODES.IMAGE, `无法在远程创建 ${cfg.dataDir}：${commandFailure(prepared)}`)
      const base = await host(cfg, ['test', '-f', cfg.image], { timeoutMs: Math.min(cfg.execTimeoutMs, 30_000) })
      if (base.code !== 0) throw new QemuError(CODES.IMAGE, `远程基础镜像不存在：${cfg.image}`)
      const exists = await host(cfg, ['test', '-e', diskPath], { timeoutMs: Math.min(cfg.execTimeoutMs, 30_000) })
      if (exists.code === 0) throw new QemuError(CODES.IMAGE, `角色磁盘已存在：${diskPath}（先 destroy 或保留它）`)
    }

    const created = await command(cfg, qemuImgArgv(cfg, ['create', '-f', 'qcow2', '-F', 'qcow2', '-b', cfg.image, diskPath, cfg.disk]), {
      timeoutMs: Math.min(cfg.execTimeoutMs, 300_000),
    })
    if (created.code !== 0) throw new QemuError(CODES.IMAGE, `qemu-img create 失败：${commandFailure(created)}`)
    return { diskPath }
  }

  /**
   * Provision (define + start) the role domain.
   *
   * @param {{ roleId: string, dir: string }} ctx manager context
   * @returns {Promise<{ detail: string, running: boolean, changed: boolean }>} result
   */
  async function provision(ctx) {
    const cfg = config()
    assertEnabled(cfg)
    const roleId = requireRoleId(ctx?.roleId)
    const previous = readState(ctx)
    const domain = typeof previous?.domain === 'string' && previous.domain !== '' ? previous.domain : domainName(cfg, roleId)

    let state = await domainState(cfg, domain)
    let changed = false
    if (state !== null) {
      if (state === 'paused') {
        const resumed = await virsh(cfg, ['resume', domain], { timeoutMs: Math.min(cfg.execTimeoutMs, 30_000) })
        if (resumed.code !== 0) throw new QemuError(CODES.QEMU, `virsh resume ${domain} 失败：${commandFailure(resumed)}`)
        changed = true
        state = 'running'
      } else if (state !== 'running') {
        changed = await startDomain(cfg, domain) || changed
        state = 'running'
      }
      if (cfg.guestAgent) await ensureWorkdir(cfg, domain)
      return { detail: `QEMU 域 ${domain}（${state}，复用已有实例）`, running: state === 'running', changed }
    }

    const disk = await createDisk(cfg, roleId)
    const consoleLog = `${cfg.dataDir}/${roleId}.console.log`
    const xml = domainXml(cfg, domain, disk.diskPath, consoleLog)
    const defined = await virsh(cfg, ['define', '/dev/stdin'], {
      input: xml,
      timeoutMs: Math.min(cfg.execTimeoutMs, 60_000),
    })
    if (defined.code !== 0) throw new QemuError(CODES.QEMU, `virsh define ${domain} 失败：${commandFailure(defined)}`)
    changed = true

    await startDomain(cfg, domain)
    let agentReady = false
    if (cfg.guestAgent) {
      agentReady = await waitAgent(cfg, domain)
      if (agentReady) await ensureWorkdir(cfg, domain)
    }

    mkdirSync(ctx.dir, { recursive: true })
    writeState(ctx, {
      backend: 'qemu',
      roleId,
      domain,
      diskPath: disk.diskPath,
      ...(disk.volumeName === undefined ? {} : { volumeName: disk.volumeName, pool: cfg.pool }),
      image: cfg.image,
      baseVolume: cfg.baseVolume,
      consoleLog,
      connection: cfg.connection,
      provisionedAt: previous?.provisionedAt ?? new Date(now()).toISOString(),
      updatedAt: new Date(now()).toISOString(),
    })
    logger.info?.(`[agent-software-computer-qemu] ${roleId} 就绪：${domain}（${disk.diskPath}）`)
    return {
      detail: `QEMU 域 ${domain}（running，磁盘 ${disk.diskPath}${agentReady ? '，guest agent 就绪' : '，guest agent 未就绪'}）`,
      running: true,
      changed,
    }
  }

  return {
    id: 'qemu',

    available,

    async provision(ctx) {
      return await provision(ctx)
    },

    async start(ctx) {
      return await provision(ctx)
    },

    async stop(ctx) {
      const cfg = config()
      assertEnabled(cfg)
      const previous = readState(ctx)
      const domain = typeof previous?.domain === 'string' && previous.domain !== '' ? previous.domain : domainName(cfg, requireRoleId(ctx?.roleId))
      const state = await domainState(cfg, domain)
      if (state === null) return { detail: `QEMU 域 ${domain} 不存在`, running: false, changed: false }
      if (state !== 'running' && state !== 'paused') return { detail: `QEMU 域 ${domain} 已处于 ${state}`, running: false, changed: false }

      const shutdown = await virsh(cfg, ['shutdown', domain], { timeoutMs: Math.min(cfg.execTimeoutMs, 30_000) })
      if (shutdown.code !== 0) throw new QemuError(CODES.QEMU, `virsh shutdown ${domain} 失败：${commandFailure(shutdown)}`)

      const deadline = Date.now() + cfg.stopTimeoutMs
      let current = await domainState(cfg, domain)
      while (current === 'running' && Date.now() < deadline) {
        await sleep(250)
        current = await domainState(cfg, domain)
      }
      if (current === 'running') {
        const destroyed = await virsh(cfg, ['destroy', domain], { timeoutMs: Math.min(cfg.execTimeoutMs, 30_000) })
        if (destroyed.code !== 0) throw new QemuError(CODES.QEMU, `virsh destroy ${domain} 失败：${commandFailure(destroyed)}`)
        return { detail: `QEMU 域 ${domain} 未在 ${cfg.stopTimeoutMs}ms 内关机，已强制断电`, running: false, changed: true }
      }
      return { detail: `QEMU 域 ${domain} 已停止（${current ?? 'shut off'}）`, running: false, changed: true }
    },

    /**
     * Report the domain's real state.
     *
     * **Read-only by contract** (P3-2): reconciled against libvirt, never
     * written back to `state.json` — a probe that persisted its own observation
     * would erase the very disagreement it is meant to expose. See the LXC
     * backend's `status()` for the longer rationale.
     *
     * @param {{ roleId: string, dir: string }} ctx backend context
     * @returns {Promise<{ ready: boolean, detail: string, stale?: boolean, recorded?: boolean }>} status
     */
    async status(ctx) {
      const cfg = config()
      assertEnabled(cfg)
      const previous = readState(ctx)
      const recorded = previous !== null && typeof previous === 'object'
      const domain = typeof previous?.domain === 'string' && previous.domain !== ''
        ? previous.domain
        : domainName(cfg, requireRoleId(ctx?.roleId))
      const state = await domainState(cfg, domain)
      if (state === null) {
        return {
          ready: false,
          detail: `QEMU 域 ${domain} 不存在（provision 后可用）`,
          ...(recorded ? { stale: true } : {}),
        }
      }
      return {
        ready: state === 'running',
        detail: `QEMU 域 ${domain}（${state}${cfg.guestAgent ? '，guest agent 需在 guest 内安装 qemu-guest-agent' : '，guest agent 已关闭'}）`,
        ...(recorded ? {} : { stale: true, recorded: false }),
      }
    },

    async exec(ctx, command, limits = {}) {
      const cfg = config()
      assertEnabled(cfg)
      const roleId = requireRoleId(ctx?.roleId)
      const text = typeof command === 'string' ? command : ''
      if (text.trim() === '') throw new QemuError(CODES.BAD_ARGS, 'command 不能为空')
      if (!cfg.guestAgent) throw new QemuError(CODES.AGENT, 'QEMU 后端 guestAgent=false：没有可用的命令执行通道')

      const previous = readState(ctx)
      const domain = typeof previous?.domain === 'string' && previous.domain !== '' ? previous.domain : domainName(cfg, roleId)
      let state = await domainState(cfg, domain)
      if (state === null) {
        await provision(ctx)
      } else if (state !== 'running') {
        if (!cfg.autoStart) throw new QemuError(CODES.NOT_READY, `QEMU 域 ${domain} 未运行（${state}）；先 start`)
        if (state === 'paused') {
          const resumed = await virsh(cfg, ['resume', domain], { timeoutMs: Math.min(cfg.execTimeoutMs, 30_000) })
          if (resumed.code !== 0) throw new QemuError(CODES.QEMU, `virsh resume ${domain} 失败：${commandFailure(resumed)}`)
        } else {
          await startDomain(cfg, domain)
        }
        if (!(await waitAgent(cfg, domain))) {
          throw new QemuError(CODES.NOT_READY, `QEMU 域 ${domain} 已启动，但 guest agent 未就绪（需要 qemu-guest-agent）`)
        }
      }

      return await guestExec(cfg, domain, `cd ${cfg.workdir} && ${text}`, {
        timeoutMs: Number.isFinite(limits?.timeoutMs) && limits.timeoutMs > 0 ? limits.timeoutMs : cfg.execTimeoutMs,
        maxBytes: Number.isFinite(limits?.maxBytes) && limits.maxBytes > 0 ? limits.maxBytes : cfg.maxOutputBytes,
      })
    },

    async logs(ctx, options = {}) {
      const cfg = config()
      assertEnabled(cfg)
      const previous = readState(ctx)
      const roleId = requireRoleId(ctx?.roleId)
      const domain = typeof previous?.domain === 'string' && previous.domain !== '' ? previous.domain : domainName(cfg, roleId)
      const consoleLog = typeof previous?.consoleLog === 'string' && previous.consoleLog !== '' ? previous.consoleLog : `${cfg.dataDir}/${roleId}.console.log`
      const requested = Number(options?.tail)
      const tail = Number.isFinite(requested) ? Math.max(1, Math.min(MAX_LOG_TAIL, Math.trunc(requested))) : DEFAULT_LOG_TAIL
      const state = await domainState(cfg, domain)
      const detail = `QEMU 域 ${domain}（${state ?? '不存在'}，console ${consoleLog}）`

      let logs = ''
      if (cfg.connection === 'local') {
        try {
          logs = readFileSync(consoleLog, 'utf8')
        } catch (error) {
          return { logs: '', detail: `${detail}；没有 console 日志（${messageOf(error)}）` }
        }
      } else {
        const result = await host(cfg, ['tail', '-n', String(tail), consoleLog], { timeoutMs: Math.min(cfg.execTimeoutMs, 30_000) })
        if (result.code !== 0) {
          if (/no such file|cannot open/i.test(`${result.stderr}\n${result.stdout}`)) return { logs: '', detail: `${detail}；没有 console 日志` }
          throw new QemuError(CODES.QEMU, `读取 ${consoleLog} 失败：${commandFailure(result)}`)
        }
        logs = result.stdout
      }
      const trimmed = trimBytes(tailLines(logs, tail), cfg.maxOutputBytes)
      return { logs: trimmed.text, truncated: trimmed.truncated, detail }
    },

    async destroy(ctx) {
      const cfg = config()
      assertEnabled(cfg)
      const previous = readState(ctx)
      const roleId = requireRoleId(ctx?.roleId)
      const domain = typeof previous?.domain === 'string' && previous.domain !== '' ? previous.domain : domainName(cfg, roleId)
      const state = await domainState(cfg, domain)
      if (state !== null) {
        if (state === 'running' || state === 'paused') {
          const destroyed = await virsh(cfg, ['destroy', domain], { timeoutMs: Math.min(cfg.execTimeoutMs, 30_000) })
          const destroyText = `${destroyed.stderr}\n${destroyed.stdout}`
          if (destroyed.code !== 0
            && !/not (running|active)/i.test(destroyText)
            && !/未.*(运行|激活)|不在运行|已停止/.test(destroyText)) {
            throw new QemuError(CODES.QEMU, `virsh destroy ${domain} 失败：${commandFailure(destroyed)}`)
          }
        }
        const withNvram = await virsh(cfg, ['undefine', domain, '--nvram'], { timeoutMs: Math.min(cfg.execTimeoutMs, 60_000) })
        if (withNvram.code !== 0) {
          const plain = await virsh(cfg, ['undefine', domain], { timeoutMs: Math.min(cfg.execTimeoutMs, 60_000) })
          if (plain.code !== 0) throw new QemuError(CODES.QEMU, `virsh undefine ${domain} 失败：${commandFailure(plain)}`)
        }
      }

      if (!cfg.keepDisk) {
        if (previous?.volumeName !== undefined && previous?.pool !== undefined) {
          const removed = await virsh(cfg, ['vol-delete', previous.volumeName, '--pool', previous.pool], { timeoutMs: Math.min(cfg.execTimeoutMs, 60_000) })
          if (removed.code !== 0) logger.warn?.(`[agent-software-computer-qemu] 删除卷 ${previous.volumeName} 失败：${commandFailure(removed)}`)
        } else {
          const diskPath = typeof previous?.diskPath === 'string' && previous.diskPath !== '' ? previous.diskPath : `${cfg.dataDir}/${roleId}.qcow2`
          if (cfg.connection === 'local') {
            rmSync(diskPath, { force: true })
          } else {
            try {
              await host(cfg, ['rm', '-f', diskPath], { timeoutMs: Math.min(cfg.execTimeoutMs, 30_000) })
            } catch (error) {
              logger.warn?.(`[agent-software-computer-qemu] 删除磁盘 ${diskPath} 失败：${messageOf(error)}`)
            }
          }
        }
      }
      removeState(ctx)
      logger.info?.(`[agent-software-computer-qemu] 已删除 ${roleId} 的域 ${domain}`)
    },

    async copyIn(ctx, hostPath, remotePath) {
      const cfg = config()
      assertEnabled(cfg)
      const roleId = requireRoleId(ctx?.roleId)
      if (!cfg.guestAgent) throw new QemuError(CODES.AGENT, 'guestAgent=false：没有文件复制通道')
      const source = typeof hostPath === 'string' ? hostPath : ''
      if (source.trim() === '' || !path.isAbsolute(source)) throw new QemuError(CODES.BAD_ARGS, `hostPath 必须是绝对路径：${JSON.stringify(hostPath)}`)
      let data
      try {
        data = readFileSync(source)
      } catch (error) {
        throw new QemuError(CODES.BAD_ARGS, `源文件不可读：${source}`, { cause: error })
      }
      const destination = guestPath(cfg.workdir, remotePath)
      const previous = readState(ctx)
      const domain = typeof previous?.domain === 'string' && previous.domain !== '' ? previous.domain : domainName(cfg, roleId)
      const parent = path.posix.dirname(destination)
      await guestExec(cfg, domain, `mkdir -p ${parent}`, { timeoutMs: 15_000, maxBytes: 16_384 })
      const opened = await agentCommand(cfg, domain, {
        execute: 'guest-file-open',
        arguments: { path: destination, mode: 'w' },
      })
      const handle = Number(opened?.handle)
      if (!Number.isFinite(handle)) throw new QemuError(CODES.AGENT, `guest-file-open 没有返回 handle：${JSON.stringify(opened)}`)
      try {
        for (let offset = 0; offset < data.length; offset += CHUNK) {
          const chunk = data.subarray(offset, offset + CHUNK)
          await agentCommand(cfg, domain, {
            execute: 'guest-file-write',
            arguments: { handle, 'buf-b64': chunk.toString('base64') },
          })
        }
      } finally {
        await agentCommand(cfg, domain, { execute: 'guest-file-close', arguments: { handle } }).catch(() => {})
      }
    },

    async copyOut(ctx, remotePath, hostPath) {
      const cfg = config()
      assertEnabled(cfg)
      const roleId = requireRoleId(ctx?.roleId)
      if (!cfg.guestAgent) throw new QemuError(CODES.AGENT, 'guestAgent=false：没有文件复制通道')
      const source = guestPath(cfg.workdir, remotePath)
      const destination = typeof hostPath === 'string' ? hostPath : ''
      if (destination.trim() === '' || !path.isAbsolute(destination)) throw new QemuError(CODES.BAD_ARGS, `hostPath 必须是绝对路径：${JSON.stringify(hostPath)}`)
      const previous = readState(ctx)
      const domain = typeof previous?.domain === 'string' && previous.domain !== '' ? previous.domain : domainName(cfg, roleId)
      const opened = await agentCommand(cfg, domain, {
        execute: 'guest-file-open',
        arguments: { path: source, mode: 'r' },
      })
      const handle = Number(opened?.handle)
      if (!Number.isFinite(handle)) throw new QemuError(CODES.AGENT, `guest-file-open 没有返回 handle：${JSON.stringify(opened)}`)
      const chunks = []
      try {
        while (true) {
          const read = await agentCommand(cfg, domain, {
            execute: 'guest-file-read',
            arguments: { handle, count: CHUNK },
          })
          const buffer = Buffer.from(String(read?.['buf-b64'] ?? ''), 'base64')
          if (buffer.length > 0) chunks.push(buffer)
          if (read?.eof === true) break
        }
      } finally {
        await agentCommand(cfg, domain, { execute: 'guest-file-close', arguments: { handle } }).catch(() => {})
      }
      mkdirSync(path.dirname(destination), { recursive: true })
      writeFileSync(destination, Buffer.concat(chunks))
    },

    panel(ctx) {
      const cfg = config()
      return {
        ...(readState(ctx) ?? { backend: 'qemu', domain: domainName(cfg, requireRoleId(ctx?.roleId)) }),
        config: { connection: cfg.connection, image: cfg.image, baseVolume: cfg.baseVolume, memory: cfg.memory, cpus: cfg.cpus, disk: cfg.disk, network: cfg.network },
      }
    },
  }
}

export { setting }
