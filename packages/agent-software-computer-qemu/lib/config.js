/**
 * config.js — normalize the QEMU/libvirt backend's live settings.
 *
 * Remote access has two shapes:
 *
 * - `connection: 'ssh'`  every `virsh`/`qemu-img` command runs on the remote
 *   host through SSH (also works for remote files and console logs).
 * - `connection: 'libvirt'` uses `virsh -c <libvirtUri>`; filesystem work
 *   (base image, overlay disk, console log) additionally needs `sshHost`, or a
 *   libvirt volume (`baseVolume` + `pool`) that avoids qemu-img entirely.
 *
 * @module agent-software-computer-qemu/config
 */
import { CODES, QemuError } from './errors.js'

/** Defaults mirrored by `cordis.patch.yml`. */
export const DEFAULTS = Object.freeze({
  enabled: true,
  binary: 'virsh',
  qemuImg: 'qemu-img',
  connection: 'local',
  libvirtUri: 'qemu:///system',
  sshBinary: 'ssh',
  sshHost: '',
  sshUser: '',
  sshPort: 22,
  sshIdentityFile: '',
  virshPath: 'virsh',
  qemuImgPath: 'qemu-img',
  image: '',
  baseVolume: '',
  pool: '',
  dataDir: '/var/lib/libvirt/images/agent-software',
  disk: '20G',
  memory: '2048',
  cpus: 2,
  network: 'default',
  domainPrefix: 'agent-software-qemu-',
  domainType: 'kvm',
  workdir: '/root',
  autoStart: true,
  guestAgent: true,
  keepDisk: false,
  stopTimeoutMs: 30_000,
  bootTimeoutMs: 90_000,
  execTimeoutMs: 30_000,
  maxOutputBytes: 65_536,
  probeTimeoutMs: 4_000,
  probeCacheMs: 15_000,
})

/** Accepted connection modes. */
export const CONNECTIONS = Object.freeze(['local', 'libvirt', 'ssh'])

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
    throw new QemuError(CODES.BAD_ARGS, `${name} 必须是 ${min}..${max} 之间的数字，收到 ${JSON.stringify(plain)}`)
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

/** Simple absolute host path without shell-splitting characters. */
const ABS_PATH = /^\/[A-Za-z0-9/_.-]+$/

/** Simple absolute guest path. */
const GUEST_PATH = /^\/[A-Za-z0-9/_.-]*$/

/** Domain/volume-safe name fragment. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/

/** MiB value. */
const MIB = /^\d+$/

/** qemu-img/libvirt size. */
const DISK = /^\d+[KMGT]$/i

/**
 * Normalize one string path.
 *
 * @param {string} value value
 * @param {string} name field name
 * @param {RegExp} pattern accepted pattern
 * @param {boolean} allowEmpty whether empty is accepted
 * @returns {string} validated value
 */
function pathField(value, name, pattern, allowEmpty = false) {
  if (value === '' && allowEmpty) return ''
  if (!pattern.test(value)) {
    throw new QemuError(CODES.BAD_ARGS, `${name} 必须是简单路径（不含空白/特殊字符），收到 ${JSON.stringify(value)}`)
  }
  return value
}

/**
 * Normalize settings.
 *
 * @param {Record<string, unknown>} [config] live configuration
 * @returns {typeof DEFAULTS} settings
 */
export function readConfig(config = {}) {
  const source = config !== null && typeof config === 'object' ? config : {}
  const connection = text(source.connection, DEFAULTS.connection)
  if (!CONNECTIONS.includes(connection)) {
    throw new QemuError(CODES.BAD_ARGS, `connection 必须是 ${CONNECTIONS.join('/')}，收到 ${JSON.stringify(connection)}`)
  }
  const sshHost = text(source.sshHost, DEFAULTS.sshHost)
  if (sshHost !== '' && /\s/.test(sshHost)) throw new QemuError(CODES.BAD_ARGS, 'sshHost 不能含空白')
  if (connection === 'ssh' && sshHost === '') throw new QemuError(CODES.BAD_ARGS, 'connection=ssh 时必须配置 sshHost')
  const sshUser = text(source.sshUser, DEFAULTS.sshUser)
  if (sshUser !== '' && !NAME.test(sshUser)) throw new QemuError(CODES.BAD_ARGS, `sshUser 非法：${JSON.stringify(sshUser)}`)
  const libvirtUri = text(source.libvirtUri, DEFAULTS.libvirtUri)
  if (libvirtUri === '' || /\s/.test(libvirtUri)) throw new QemuError(CODES.BAD_ARGS, `libvirtUri 非法：${JSON.stringify(libvirtUri)}`)

  const image = pathField(text(source.image, DEFAULTS.image), 'image', ABS_PATH, true)
  const baseVolume = text(source.baseVolume, DEFAULTS.baseVolume)
  if (baseVolume !== '' && !NAME.test(baseVolume)) throw new QemuError(CODES.BAD_ARGS, `baseVolume 非法：${JSON.stringify(baseVolume)}`)
  const pool = text(source.pool, DEFAULTS.pool)
  if (pool !== '' && !NAME.test(pool)) throw new QemuError(CODES.BAD_ARGS, `pool 非法：${JSON.stringify(pool)}`)
  if (baseVolume !== '' && pool === '') throw new QemuError(CODES.BAD_ARGS, '配置 baseVolume 时必须同时配置 pool')

  const memory = text(source.memory, DEFAULTS.memory)
  if (!MIB.test(memory)) throw new QemuError(CODES.BAD_ARGS, `memory 必须是 MiB 整数，收到 ${JSON.stringify(memory)}`)
  const disk = text(source.disk, DEFAULTS.disk)
  if (!DISK.test(disk)) throw new QemuError(CODES.BAD_ARGS, `disk 必须形如 20G，收到 ${JSON.stringify(disk)}`)
  const network = text(source.network, DEFAULTS.network)
  if (network === '' || /\s/.test(network)) throw new QemuError(CODES.BAD_ARGS, `network 非法：${JSON.stringify(network)}`)
  const domainType = text(source.domainType, DEFAULTS.domainType)
  if (!['kvm', 'qemu'].includes(domainType)) throw new QemuError(CODES.BAD_ARGS, `domainType 必须是 kvm/qemu，收到 ${JSON.stringify(domainType)}`)
  const domainPrefix = text(source.domainPrefix, DEFAULTS.domainPrefix)
  if (!NAME.test(domainPrefix)) throw new QemuError(CODES.BAD_ARGS, `domainPrefix 非法：${JSON.stringify(domainPrefix)}`)
  const workdir = pathField(text(source.workdir, DEFAULTS.workdir), 'workdir', GUEST_PATH)

  return {
    enabled: boolean(source.enabled, DEFAULTS.enabled),
    binary: text(source.binary, DEFAULTS.binary) || DEFAULTS.binary,
    qemuImg: text(source.qemuImg, DEFAULTS.qemuImg) || DEFAULTS.qemuImg,
    connection,
    libvirtUri,
    sshBinary: text(source.sshBinary, DEFAULTS.sshBinary) || DEFAULTS.sshBinary,
    sshHost,
    sshUser,
    sshPort: Math.trunc(number(source.sshPort, DEFAULTS.sshPort, 1, 65_535, 'sshPort')),
    sshIdentityFile: pathField(text(source.sshIdentityFile, DEFAULTS.sshIdentityFile), 'sshIdentityFile', ABS_PATH, true),
    virshPath: text(source.virshPath, DEFAULTS.virshPath) || DEFAULTS.virshPath,
    qemuImgPath: text(source.qemuImgPath, DEFAULTS.qemuImgPath) || DEFAULTS.qemuImgPath,
    image,
    baseVolume,
    pool,
    dataDir: pathField(text(source.dataDir, DEFAULTS.dataDir), 'dataDir', ABS_PATH),
    disk,
    memory,
    cpus: Math.trunc(number(source.cpus, DEFAULTS.cpus, 1, 128, 'cpus')),
    network,
    domainPrefix,
    domainType,
    workdir,
    autoStart: boolean(source.autoStart, DEFAULTS.autoStart),
    guestAgent: boolean(source.guestAgent, DEFAULTS.guestAgent),
    keepDisk: boolean(source.keepDisk, DEFAULTS.keepDisk),
    stopTimeoutMs: Math.trunc(number(source.stopTimeoutMs, DEFAULTS.stopTimeoutMs, 1_000, 600_000, 'stopTimeoutMs')),
    bootTimeoutMs: Math.trunc(number(source.bootTimeoutMs, DEFAULTS.bootTimeoutMs, 100, 1_800_000, 'bootTimeoutMs')),
    execTimeoutMs: Math.trunc(number(source.execTimeoutMs, DEFAULTS.execTimeoutMs, 1_000, 3_600_000, 'execTimeoutMs')),
    maxOutputBytes: Math.trunc(number(source.maxOutputBytes, DEFAULTS.maxOutputBytes, 1_024, 10_485_760, 'maxOutputBytes')),
    probeTimeoutMs: Math.trunc(number(source.probeTimeoutMs, DEFAULTS.probeTimeoutMs, 100, 60_000, 'probeTimeoutMs')),
    probeCacheMs: Math.trunc(number(source.probeCacheMs, DEFAULTS.probeCacheMs, 0, 600_000, 'probeCacheMs')),
  }
}
