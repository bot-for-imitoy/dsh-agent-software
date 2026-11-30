/**
 * config.js — normalize the LXC/LXD backend's live settings.
 *
 * Two drivers are supported:
 *
 * - `classic` — the `lxc-*` tools (`lxc-create`, `lxc-start`, `lxc-info`,
 *   `lxc-attach`, `lxc-stop`, `lxc-destroy`).
 * - `lxd` — the `lxc` CLI of LXD/Incus (`lxc launch/exec/stop/delete/info`).
 *
 * `driver: 'auto'` probes `lxc list` first (LXD) and then `lxc-create`
 * (classic). Remote classic mode uses SSH for every command; remote LXD uses a
 * configured LXD `remote` (or the CLI's default remote).
 *
 * @module agent-software-computer-lxc/config
 */
import { CODES, LxcError } from './errors.js'

/** Defaults mirrored by `cordis.patch.yml`. */
export const DEFAULTS = Object.freeze({
  driver: 'auto',
  binary: 'lxc',
  connection: 'local',
  sshBinary: 'ssh',
  sshHost: '',
  sshUser: '',
  sshPort: 22,
  sshIdentityFile: '',
  remote: '',
  image: 'images:debian/bookworm',
  distro: 'debian',
  release: 'bookworm',
  arch: 'amd64',
  template: 'download',
  backingStore: '',
  disk: '10G',
  memory: '1G',
  cpus: 2,
  profile: '',
  namePrefix: 'agent-software-lxc-',
  workdir: '/root',
  lxcRoot: '/var/lib/lxc',
  logDir: '/var/log/lxc',
  autoStart: true,
  sudo: false,
  applyLimits: true,
  startTimeoutMs: 60_000,
  stopTimeoutSec: 10,
  execTimeoutMs: 30_000,
  maxOutputBytes: 65_536,
  probeTimeoutMs: 4_000,
  probeCacheMs: 15_000,
})

/** Accepted drivers. */
export const DRIVERS = Object.freeze(['auto', 'classic', 'lxd'])

/**
 * Unwrap one schemastery volatile reference.
 *
 * @param {unknown} value raw value
 * @returns {unknown} plain value
 */
export function setting(value) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') return value.get()
  return value
}

/**
 * Read one trimmed string.
 *
 * @param {unknown} value raw value
 * @param {string} fallback default
 * @returns {string} string
 */
function text(value, fallback) {
  const plain = setting(value)
  return typeof plain === 'string' ? plain.trim() : fallback
}

/**
 * Read one number in a range.
 *
 * @param {unknown} value raw value
 * @param {number} fallback default
 * @param {number} min lower bound
 * @param {number} max upper bound
 * @param {string} name field name
 * @returns {number} number
 */
function number(value, fallback, min, max, name) {
  const plain = setting(value)
  const result = plain === undefined || plain === null || plain === '' ? fallback : Number(plain)
  if (!Number.isFinite(result) || result < min || result > max) {
    throw new LxcError(CODES.BAD_ARGS, `${name} 必须是 ${min}..${max} 之间的数字，收到 ${JSON.stringify(plain)}`)
  }
  return result
}

/**
 * Read one boolean.
 *
 * @param {unknown} value raw value
 * @param {boolean} fallback default
 * @returns {boolean} boolean
 */
function boolean(value, fallback) {
  const plain = setting(value)
  return typeof plain === 'boolean' ? plain : fallback
}

/** Simple absolute host path. */
const ABS_PATH = /^\/[A-Za-z0-9/_.-]+$/

/** Simple absolute guest path. */
const GUEST_PATH = /^\/[A-Za-z0-9/_.-]*$/

/** Name/profile fragment. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/

/** LXD/classic size string: 512M, 1G, 512MiB, 1GiB, 1GB, plain bytes. */
const SIZE = /^\d+(?:\.\d+)?\s*(?:B|KiB|MiB|GiB|TiB|KB|MB|GB|TB|K|M|G|T)?$/i

/**
 * Validate one path field.
 *
 * @param {string} value value
 * @param {string} name field name
 * @param {RegExp} pattern pattern
 * @param {boolean} allowEmpty allow empty
 * @returns {string} value
 */
function pathField(value, name, pattern, allowEmpty = false) {
  if (value === '' && allowEmpty) return ''
  if (!pattern.test(value)) throw new LxcError(CODES.BAD_ARGS, `${name} 必须是简单路径，收到 ${JSON.stringify(value)}`)
  return value
}

/**
 * Parse one size string into bytes plus its unit metadata.
 *
 * Units without `B` (`512M`, `1G`) and IEC units (`512MiB`, `1GiB`) are
 * binary; SI units (`1GB`, `512MB`) are decimal. A bare number is MiB, matching
 * the backend's historical behavior.
 *
 * @param {unknown} value size
 * @returns {{ amount: string, unit: string, bytes: number, binary: boolean }} parsed size
 * @throws {LxcError} `E_BAD_ARGS` for an unparseable size
 */
export function parseSize(value) {
  const text = String(value ?? '').trim()
  const match = /^(\d+(?:\.\d+)?)\s*(B|KiB|MiB|GiB|TiB|KB|MB|GB|TB|K|M|G|T)?$/i.exec(text)
  if (match === null) throw new LxcError(CODES.BAD_ARGS, `无法解析大小：${JSON.stringify(value)}`)
  const amount = match[1]
  const unit = (match[2] ?? '').toUpperCase()
  const binary = unit === '' || unit === 'B' || unit.length === 1 || unit.endsWith('IB')
  const exponent = unit.startsWith('K') ? 1 : unit.startsWith('M') ? 2 : unit.startsWith('G') ? 3 : unit.startsWith('T') ? 4 : 0
  const base = binary ? 1024 : 1000
  const bytes = unit === 'B' ? Number(amount) : unit === '' ? Number(amount) * 1024 ** 2 : Number(amount) * base ** exponent
  return { amount, unit, bytes: Math.trunc(bytes), binary }
}

/**
 * Normalize one memory value for LXD, which rejects `1G`/`512M`.
 *
 * `512M`/`1G` become `512MiB`/`1GiB`; IEC values stay canonical; SI values
 * (`1GB`) stay SI because LXD accepts them and rewriting them would change
 * their meaning.
 *
 * @param {unknown} value memory setting
 * @returns {string} LXD-compatible memory value
 * @throws {LxcError} `E_BAD_ARGS` for an unparseable size
 */
export function lxdMemoryOf(value) {
  const { amount, unit } = parseSize(value)
  if (unit === '') return `${amount}MiB`
  if (unit === 'B') return `${amount}B`
  if (unit.length === 1) return `${amount}${unit}iB`
  const canonical = { KIB: 'KiB', MIB: 'MiB', GIB: 'GiB', TIB: 'TiB', KB: 'KB', MB: 'MB', GB: 'GB', TB: 'TB' }
  return `${amount}${canonical[unit] ?? unit}`
}

/**
 * Normalize settings.
 *
 * @param {Record<string, unknown>} [config] live configuration
 * @returns {typeof DEFAULTS} settings
 */
export function readConfig(config = {}) {
  const source = config !== null && typeof config === 'object' ? config : {}
  const driver = text(source.driver, DEFAULTS.driver)
  if (!DRIVERS.includes(driver)) throw new LxcError(CODES.BAD_ARGS, `driver 必须是 ${DRIVERS.join('/')}，收到 ${JSON.stringify(driver)}`)
  const connection = text(source.connection, DEFAULTS.connection)
  if (!['local', 'ssh'].includes(connection)) throw new LxcError(CODES.BAD_ARGS, `connection 必须是 local/ssh，收到 ${JSON.stringify(connection)}`)
  const sshHost = text(source.sshHost, DEFAULTS.sshHost)
  if (sshHost !== '' && /\s/.test(sshHost)) throw new LxcError(CODES.BAD_ARGS, 'sshHost 不能含空白')
  if (connection === 'ssh' && sshHost === '') throw new LxcError(CODES.BAD_ARGS, 'connection=ssh 时必须配置 sshHost')

  const memory = text(source.memory, DEFAULTS.memory)
  if (!SIZE.test(memory)) throw new LxcError(CODES.BAD_ARGS, `memory 必须形如 1G / 512M / 512MiB，收到 ${JSON.stringify(memory)}`)
  const disk = text(source.disk, DEFAULTS.disk)
  if (!SIZE.test(disk)) throw new LxcError(CODES.BAD_ARGS, `disk 必须形如 10G，收到 ${JSON.stringify(disk)}`)
  const namePrefix = text(source.namePrefix, DEFAULTS.namePrefix)
  if (!NAME.test(namePrefix)) throw new LxcError(CODES.BAD_ARGS, `namePrefix 非法：${JSON.stringify(namePrefix)}`)
  const remote = text(source.remote, DEFAULTS.remote)
  if (remote !== '' && !NAME.test(remote)) throw new LxcError(CODES.BAD_ARGS, `remote 非法：${JSON.stringify(remote)}`)
  const profile = text(source.profile, DEFAULTS.profile)
  if (profile !== '' && !NAME.test(profile)) throw new LxcError(CODES.BAD_ARGS, `profile 非法：${JSON.stringify(profile)}`)
  const backingStore = text(source.backingStore, DEFAULTS.backingStore)
  if (backingStore !== '' && !NAME.test(backingStore)) throw new LxcError(CODES.BAD_ARGS, `backingStore 非法：${JSON.stringify(backingStore)}`)
  for (const [field, value] of [['distro', text(source.distro, DEFAULTS.distro)], ['release', text(source.release, DEFAULTS.release)], ['arch', text(source.arch, DEFAULTS.arch)], ['template', text(source.template, DEFAULTS.template)]]) {
    if (!NAME.test(value)) throw new LxcError(CODES.BAD_ARGS, `${field} 非法：${JSON.stringify(value)}`)
  }
  const image = text(source.image, DEFAULTS.image)
  if (image === '' || /\s/.test(image)) throw new LxcError(CODES.BAD_ARGS, `image 非法：${JSON.stringify(image)}`)
  const sshUser = text(source.sshUser, DEFAULTS.sshUser)
  if (sshUser !== '' && !NAME.test(sshUser)) throw new LxcError(CODES.BAD_ARGS, `sshUser 非法：${JSON.stringify(sshUser)}`)

  return {
    driver,
    binary: text(source.binary, DEFAULTS.binary) || DEFAULTS.binary,
    connection,
    sshBinary: text(source.sshBinary, DEFAULTS.sshBinary) || DEFAULTS.sshBinary,
    sshHost,
    sshUser,
    sshPort: Math.trunc(number(source.sshPort, DEFAULTS.sshPort, 1, 65_535, 'sshPort')),
    sshIdentityFile: pathField(text(source.sshIdentityFile, DEFAULTS.sshIdentityFile), 'sshIdentityFile', ABS_PATH, true),
    remote,
    image,
    distro: text(source.distro, DEFAULTS.distro),
    release: text(source.release, DEFAULTS.release),
    arch: text(source.arch, DEFAULTS.arch),
    template: text(source.template, DEFAULTS.template),
    backingStore,
    disk,
    memory,
    cpus: Math.trunc(number(source.cpus, DEFAULTS.cpus, 1, 128, 'cpus')),
    profile,
    namePrefix,
    workdir: pathField(text(source.workdir, DEFAULTS.workdir), 'workdir', GUEST_PATH),
    lxcRoot: pathField(text(source.lxcRoot, DEFAULTS.lxcRoot), 'lxcRoot', ABS_PATH),
    logDir: pathField(text(source.logDir, DEFAULTS.logDir), 'logDir', ABS_PATH),
    autoStart: boolean(source.autoStart, DEFAULTS.autoStart),
    sudo: boolean(source.sudo, DEFAULTS.sudo),
    applyLimits: boolean(source.applyLimits, DEFAULTS.applyLimits),
    startTimeoutMs: Math.trunc(number(source.startTimeoutMs, DEFAULTS.startTimeoutMs, 1_000, 1_800_000, 'startTimeoutMs')),
    stopTimeoutSec: Math.trunc(number(source.stopTimeoutSec, DEFAULTS.stopTimeoutSec, 1, 600, 'stopTimeoutSec')),
    execTimeoutMs: Math.trunc(number(source.execTimeoutMs, DEFAULTS.execTimeoutMs, 1_000, 3_600_000, 'execTimeoutMs')),
    maxOutputBytes: Math.trunc(number(source.maxOutputBytes, DEFAULTS.maxOutputBytes, 1_024, 10_485_760, 'maxOutputBytes')),
    probeTimeoutMs: Math.trunc(number(source.probeTimeoutMs, DEFAULTS.probeTimeoutMs, 100, 60_000, 'probeTimeoutMs')),
    probeCacheMs: Math.trunc(number(source.probeCacheMs, DEFAULTS.probeCacheMs, 0, 600_000, 'probeCacheMs')),
  }
}
