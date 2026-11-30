/**
 * config.js — normalize the Podman backend's live settings.
 *
 * Every Config field is `.volatile()`: DSH can edit the namespace without
 * remounting the plugin, so `readConfig()` is called on each operation and
 * unwraps schemastery's live reference values.
 *
 * @module agent-software-computer-podman/config
 */
import { CODES, PodmanError } from './errors.js'

/** Defaults also used by `cordis.patch.yml`. */
export const DEFAULTS = Object.freeze({
  binary: 'podman',
  host: '',
  image: 'docker.io/library/debian:bookworm-slim',
  pullPolicy: 'missing',
  memory: '1g',
  cpus: 2,
  disk: '',
  network: 'podman',
  user: '',
  workdir: '/work',
  mountRoleDir: true,
  autoStart: true,
  init: false,
  namePrefix: 'agent-software-podman-',
  stopTimeoutSec: 5,
  execTimeoutMs: 30_000,
  pullTimeoutMs: 300_000,
  maxOutputBytes: 65_536,
  probeTimeoutMs: 3_000,
  probeCacheMs: 15_000,
})

/** Accepted pull policies. */
export const PULL_POLICIES = Object.freeze(['missing', 'always', 'never'])

/**
 * Unwrap one schemastery volatile reference.
 *
 * @param {unknown} value raw setting
 * @returns {unknown} plain value
 */
export function setting(value) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') return value.get()
  return value
}

/**
 * Read one string setting.
 *
 * @param {unknown} value raw value
 * @param {string} fallback default
 * @returns {string} trimmed string
 */
function text(value, fallback) {
  const plain = setting(value)
  return typeof plain === 'string' ? plain.trim() : fallback
}

/**
 * Read one finite number in a range.
 *
 * @param {unknown} value raw value
 * @param {number} fallback default
 * @param {number} min lower bound
 * @param {number} max upper bound
 * @param {string} name field name for errors
 * @returns {number} number
 */
function number(value, fallback, min, max, name) {
  const plain = setting(value)
  const result = plain === undefined || plain === null || plain === '' ? fallback : Number(plain)
  if (!Number.isFinite(result) || result < min || result > max) {
    throw new PodmanError(CODES.BAD_ARGS, `${name} 必须是 ${min}..${max} 之间的数字，收到 ${JSON.stringify(plain)}`)
  }
  return result
}

/**
 * Read one boolean setting.
 *
 * @param {unknown} value raw value
 * @param {boolean} fallback default
 * @returns {boolean} boolean
 */
function boolean(value, fallback) {
  const plain = setting(value)
  return typeof plain === 'boolean' ? plain : fallback
}

/** Podman memory/disk size syntax accepted by `--memory` / `--storage-opt`. */
const SIZE = /^\d+(?:\.\d+)?(?:[bkmgBKMG])?$/

/** Container/VM-safe name prefix. */
const PREFIX = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/

/** Absolute container work directory without shell metacharacters. */
const WORKDIR = /^\/[A-Za-z0-9/_.-]*$/

/**
 * Normalize the plugin configuration.
 *
 * @param {Record<string, unknown>} [config] live plugin configuration
 * @returns {typeof DEFAULTS & { memory: string, disk: string }} normalized settings
 * @throws {PodmanError} `E_BAD_ARGS` for invalid values
 */
export function readConfig(config = {}) {
  const source = config !== null && typeof config === 'object' ? config : {}
  const image = text(source.image, DEFAULTS.image)
  if (image === '' || /\s/.test(image)) {
    throw new PodmanError(CODES.BAD_ARGS, `image 必须是非空且不含空白的镜像名，收到 ${JSON.stringify(image)}`)
  }
  const pullPolicy = text(source.pullPolicy, DEFAULTS.pullPolicy)
  if (!PULL_POLICIES.includes(pullPolicy)) {
    throw new PodmanError(CODES.BAD_ARGS, `pullPolicy 必须是 ${PULL_POLICIES.join('/')}，收到 ${JSON.stringify(pullPolicy)}`)
  }
  const memory = text(source.memory, DEFAULTS.memory)
  if (!SIZE.test(memory)) {
    throw new PodmanError(CODES.BAD_ARGS, `memory 必须形如 512m / 1g，收到 ${JSON.stringify(memory)}`)
  }
  const disk = text(source.disk, DEFAULTS.disk)
  if (disk !== '' && !SIZE.test(disk)) {
    throw new PodmanError(CODES.BAD_ARGS, `disk 必须形如 10g（留空表示不限制），收到 ${JSON.stringify(disk)}`)
  }
  const network = text(source.network, DEFAULTS.network)
  if (network === '' || /\s/.test(network)) {
    throw new PodmanError(CODES.BAD_ARGS, `network 必须是非空且不含空白的网络名，收到 ${JSON.stringify(network)}`)
  }
  const namePrefix = text(source.namePrefix, DEFAULTS.namePrefix)
  if (!PREFIX.test(namePrefix)) {
    throw new PodmanError(CODES.BAD_ARGS, `namePrefix 必须匹配 ${PREFIX}，收到 ${JSON.stringify(namePrefix)}`)
  }
  const workdir = text(source.workdir, DEFAULTS.workdir)
  if (!WORKDIR.test(workdir)) {
    throw new PodmanError(CODES.BAD_ARGS, `workdir 必须是以 / 开头的简单路径，收到 ${JSON.stringify(workdir)}`)
  }
  const user = text(source.user, DEFAULTS.user)
  if (user !== '' && /\s/.test(user)) {
    throw new PodmanError(CODES.BAD_ARGS, `user 不能含空白，收到 ${JSON.stringify(user)}`)
  }
  const host = text(source.host, DEFAULTS.host)
  if (host !== '' && /\s/.test(host)) {
    throw new PodmanError(CODES.BAD_ARGS, `host 不能含空白，收到 ${JSON.stringify(host)}`)
  }

  return {
    binary: text(source.binary, DEFAULTS.binary) || DEFAULTS.binary,
    host,
    image,
    pullPolicy,
    memory,
    disk,
    cpus: number(source.cpus, DEFAULTS.cpus, 0.1, 128, 'cpus'),
    network,
    user,
    workdir,
    mountRoleDir: boolean(source.mountRoleDir, DEFAULTS.mountRoleDir),
    autoStart: boolean(source.autoStart, DEFAULTS.autoStart),
    init: boolean(source.init, DEFAULTS.init),
    namePrefix,
    stopTimeoutSec: Math.trunc(number(source.stopTimeoutSec, DEFAULTS.stopTimeoutSec, 1, 600, 'stopTimeoutSec')),
    execTimeoutMs: Math.trunc(number(source.execTimeoutMs, DEFAULTS.execTimeoutMs, 1_000, 600_000, 'execTimeoutMs')),
    pullTimeoutMs: Math.trunc(number(source.pullTimeoutMs, DEFAULTS.pullTimeoutMs, 1_000, 3_600_000, 'pullTimeoutMs')),
    maxOutputBytes: Math.trunc(number(source.maxOutputBytes, DEFAULTS.maxOutputBytes, 1_024, 10_485_760, 'maxOutputBytes')),
    probeTimeoutMs: Math.trunc(number(source.probeTimeoutMs, DEFAULTS.probeTimeoutMs, 100, 60_000, 'probeTimeoutMs')),
    probeCacheMs: Math.trunc(number(source.probeCacheMs, DEFAULTS.probeCacheMs, 0, 600_000, 'probeCacheMs')),
  }
}
