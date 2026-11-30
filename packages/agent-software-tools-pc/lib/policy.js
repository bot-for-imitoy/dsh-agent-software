/**
 * policy.js — the plugin's own command policy.
 *
 * This policy is deliberately **independent of DSH's permission/approval
 * machinery**: it runs inside the tool, before `computerManager.exec()`, and it
 * is the only thing that can stop a role command when the Host is in a
 * permissive mode. It is a guardrail, not a sandbox: the real isolation comes
 * from the computer backend (container/VM) and from not granting the role a
 * Host shell.
 *
 * Three layers are applied to every call:
 *
 * 1. `denylist` (configuration) and the built-in hard-deny set: always refused.
 * 2. `allowlist` (configuration): when non-empty, every simple command in the
 *    command line must match one entry.
 * 3. Danger classification: destructive commands are refused, or require an
 *    explicit `confirm: true` when `dangerPolicy` is `confirm`, or allowed when
 *    it is `allow`.
 *
 * Shell parsing is intentionally conservative: separators are split outside
 * quotes, every pipeline/subshell segment is inspected, and common wrappers
 * (`env`, `command`, `nohup`, `timeout`, `xargs`, `find -exec`) are unwrapped.
 * It is still not a shell parser and cannot prove a command safe; README states
 * that limitation.
 *
 * @module agent-software-tools-pc/policy
 */
import { CODES, fail } from './errors.js'

/** Supported danger policies. */
export const DANGER_POLICIES = Object.freeze(['deny', 'confirm', 'allow'])

/** Commands that are always refused (privilege escalation, host/kernel control). */
export const HARD_DENY = Object.freeze([
  'sudo', 'su', 'doas', 'pkexec',
  'mount', 'umount', 'pivot_root', 'chroot', 'nsenter', 'unshare',
  'insmod', 'rmmod', 'modprobe', 'kexec',
  'fdisk', 'sfdisk', 'parted', 'wipefs',
  'iptables', 'ip6tables', 'nft', 'ufw', 'apparmor_parser', 'setenforce',
  'shutdown', 'reboot', 'poweroff', 'halt', 'init', 'telinit',
  'systemctl', 'service',
  'docker', 'podman', 'nerdctl', 'crictl', 'lxc', 'lxd', 'incus', 'virsh',
  'swapon', 'swapoff', 'sysctl',
])

/** Commands whose name starts with one of these prefixes is hard-denied. */
export const HARD_DENY_PREFIXES = Object.freeze(['mkfs', 'qemu-system-'])

/** Commands that trigger the danger policy. */
export const DANGER_COMMANDS = Object.freeze([
  'dd', 'kill', 'pkill', 'killall', 'shred', 'truncate',
  'eval', 'exec', 'source', '.',
  'sh', 'bash', 'dash', 'zsh', 'ksh', 'fish',
  'find', 'rm', 'chmod', 'chown',
])

/** Shell wrappers that are unwrapped before the command name is classified. */
const WRAPPERS = new Set(['env', 'command', 'builtin', 'nohup', 'time', 'exec'])

/** Wrappers with a duration/priority argument before the real command. */
const TIMED_WRAPPERS = new Set(['timeout', 'nice', 'ionice', 'stdbuf'])

/** Leading shell variable assignments. */
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/

/** Targets that make `rm -rf` / `chmod -R` dangerous. */
const ROOTISH = new Set([
  '/', '/*', '~', '~/', '$HOME', '${HOME}', '..', '../',
  '/etc', '/usr', '/var', '/bin', '/sbin', '/lib', '/lib64', '/boot',
  '/dev', '/proc', '/sys', '/root', '/home', '/opt', '/srv',
])

/** A redirection or dd target on a block device. */
const DEVICE_WRITE = /(?:>>?\s*|of=)(?:\/dev\/(?:sd|hd|vd|nvme|mmcblk|disk|loop|dm-)[A-Za-z0-9/]*)/i

/**
 * Split one command line on unquoted separators.
 *
 * @param {string} command shell command
 * @returns {string[]} segments
 */
export function splitSegments(command) {
  const text = String(command ?? '')
  const segments = []
  let current = ''
  let quote = null
  let escaped = false
  const push = () => {
    if (current.trim() !== '') segments.push(current.trim())
    current = ''
  }
  for (const char of text) {
    if (escaped) {
      current += char
      escaped = false
      continue
    }
    if (char === '\\' && quote !== "'") {
      current += char
      escaped = true
      continue
    }
    if (quote !== null) {
      current += char
      if (char === quote) quote = null
      continue
    }
    if (char === "'" || char === '"') {
      current += char
      quote = char
      continue
    }
    if (char === ';' || char === '|' || char === '&' || char === '\n' || char === '(' || char === ')' || char === '{' || char === '}') {
      push()
      continue
    }
    current += char
  }
  push()
  return segments
}

/**
 * Split one segment into words, removing quotes and backslash escapes.
 *
 * @param {string} segment segment text
 * @returns {string[]} words
 */
export function wordsOf(segment) {
  const words = []
  let current = ''
  let quote = null
  let escaped = false
  let started = false
  const push = () => {
    if (started) words.push(current)
    current = ''
    started = false
  }
  for (const char of String(segment ?? '')) {
    if (escaped) {
      current += char
      escaped = false
      started = true
      continue
    }
    if (char === '\\' && quote !== "'") {
      escaped = true
      started = true
      continue
    }
    if (quote !== null) {
      if (char === quote) quote = null
      else current += char
      started = true
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      started = true
      continue
    }
    if (/\s/.test(char)) {
      push()
      continue
    }
    current += char
    started = true
  }
  push()
  return words
}

/**
 * Command basename (so `/bin/rm` is classified as `rm`).
 *
 * @param {string} word command word
 * @returns {string} basename
 */
function basename(word) {
  const parts = String(word ?? '').split('/')
  return parts[parts.length - 1] || String(word ?? '')
}

/**
 * Find the index of the first real command word, skipping assignments and
 * common wrappers.
 *
 * @param {string[]} words words
 * @returns {number} index, or -1
 */
export function firstCommandIndex(words) {
  let index = 0
  while (index < words.length && ASSIGNMENT.test(words[index])) index += 1
  for (let guard = 0; guard < 6; guard += 1) {
    const word = words[index]
    if (word === undefined) return -1
    if (WRAPPERS.has(word)) {
      index += 1
      while (index < words.length && (ASSIGNMENT.test(words[index]) || words[index].startsWith('-'))) index += 1
      continue
    }
    if (TIMED_WRAPPERS.has(word)) {
      index += 1
      while (index < words.length && words[index].startsWith('-')) index += 1
      if (index < words.length && /^\d/.test(words[index])) index += 1
      continue
    }
    return index
  }
  return index < words.length ? index : -1
}

/**
 * Every command names worth classifying in one segment, including commands
 * reached through `xargs` and `find -exec`.
 *
 * @param {string[]} words words
 * @returns {string[]} command basenames
 */
export function commandNames(words) {
  const names = []
  const first = firstCommandIndex(words)
  if (first !== -1) names.push(basename(words[first]))
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index]
    if (word === 'xargs' || word === '-exec' || word === '-execdir' || word === '-ok') {
      let next = index + 1
      while (next < words.length && words[next].startsWith('-')) next += 1
      if (next < words.length) names.push(basename(words[next]))
    }
    if ((word === '-c' || word === '-lc') && index > 0) {
      const previous = basename(words[index - 1])
      if (['sh', 'bash', 'dash', 'zsh', 'ksh', 'fish'].includes(previous)) names.push(previous)
    }
  }
  return [...new Set(names.filter(Boolean))]
}

/**
 * Whether one word names a root-ish destructive target.
 *
 * @param {string} word word
 * @returns {boolean} root-ish
 */
function rootish(word) {
  const text = String(word ?? '').replace(/^['"]|['"]$/g, '')
  if (ROOTISH.has(text)) return true
  return [...ROOTISH].some(prefix => prefix.length > 1 && prefix !== '..' && text.startsWith(`${prefix}/`))
}

/**
 * Whether a word asks for recursion or force.
 *
 * @param {string} word word
 * @returns {boolean} recursive/force flag
 */
function recursiveOrForce(word) {
  return /^(?:-[A-Za-z]*r[A-Za-z]*|-[A-Za-z]*f[A-Za-z]*|--recursive|--force)$/i.test(String(word))
}

/**
 * Whether a word asks for recursion only.
 *
 * @param {string} word word
 * @returns {boolean} recursive flag
 */
function recursive(word) {
  return /^(?:-[A-Za-z]*R[A-Za-z]*|-[A-Za-z]*r[A-Za-z]*|--recursive)$/.test(String(word))
}

/**
 * Extract commands hidden in `$(...)` and backticks, recursively.
 *
 * They are analyzed as ordinary segments too, so allowlist/denylist and danger
 * rules apply to substitutions instead of only to the outer command.
 *
 * @param {string} segment segment text
 * @param {number} [depth] recursion guard
 * @returns {string[]} dynamic command segments
 */
function dynamicSegmentsOf(segment, depth = 0) {
  if (depth >= 4) return []
  const inner = [...String(segment ?? '').matchAll(/\$\(([\s\S]*?)\)|`([^`]*)`/g)]
    .map(match => match[1] ?? match[2] ?? '')
    .filter(text => text.trim() !== '')
  const result = []
  for (const value of inner) {
    for (const piece of splitSegments(value)) result.push(piece)
    result.push(...dynamicSegmentsOf(value, depth + 1))
  }
  return result
}

/**
 * Static danger reasons for one segment.
 *
 * @param {string} segment segment text
 * @param {string[]} words words
 * @param {string[]} names command names
 * @returns {string[]} reasons
 */
function dangerReasons(segment, words, names) {
  const reasons = []
  const has = name => names.includes(name)

  if (has('rm')) {
    const flags = words.some(word => word === '-rf' || word === '-fr' || (recursiveOrForce(word) && /f/i.test(word)))
    const targets = words.filter(word => !word.startsWith('-') && !ASSIGNMENT.test(word) && word !== 'rm' && basename(word) !== 'rm')
    if (flags && targets.some(rootish)) reasons.push('rm -rf 指向根目录或角色工作目录之外')
  }
  if (has('chmod') || has('chown')) {
    const targets = words.filter(word => !word.startsWith('-') && word !== 'chmod' && word !== 'chown' && basename(word) !== 'chmod' && basename(word) !== 'chown')
    if (words.some(recursive) && targets.some(rootish)) reasons.push(`${has('chmod') ? 'chmod' : 'chown'} -R 指向根目录`)
  }
  if (has('find') && words.includes('-delete')) reasons.push('find -delete')
  if (has('dd')) reasons.push('dd 可能覆盖设备或文件')
  if (has('kill') || has('pkill') || has('killall')) reasons.push('结束进程可能影响电脑本身')
  if (has('shred') || has('truncate')) reasons.push('不可逆地擦除/截断文件')
  if (has('eval') || has('source') || has('.')) reasons.push('动态执行命令')
  if (has('exec')) reasons.push('exec 会替换当前 shell')
  if (['sh', 'bash', 'dash', 'zsh', 'ksh', 'fish'].some(has) && (words.includes('-c') || words.includes('-lc'))) {
    reasons.push('嵌套 shell（-c）会隐藏真实命令')
  }
  if (DEVICE_WRITE.test(segment)) reasons.push('写入块设备')

  return [...new Set(reasons)]
}

/**
 * Whether a pipeline feeds a downloader into a shell.
 *
 * @param {{ words: string[], names: string[] }[]} segments segments
 * @returns {boolean} downloader-to-shell chain
 */
function downloaderToShell(segments) {
  const downloaders = new Set(['curl', 'wget', 'fetch'])
  const shells = new Set(['sh', 'bash', 'dash', 'zsh', 'ksh', 'fish'])
  for (let index = 0; index < segments.length - 1; index += 1) {
    if (!segments[index].names.some(name => downloaders.has(name))) continue
    const later = segments.slice(index + 1)
    if (later.some(segment => segment.names.some(name => shells.has(name)))) return true
  }
  return false
}

/**
 * Normalize one allow/deny entry.
 *
 * @param {unknown} value raw entry
 * @returns {string} normalized entry
 */
function entryOf(value) {
  return String(value ?? '').trim().replace(/\s+/g, ' ')
}

/**
 * Whether one allowlist entry matches a segment.
 *
 * @param {string} segment segment text
 * @param {string} entry allowlist entry
 * @returns {boolean} match
 */
export function matchesAllow(segment, entry) {
  const wanted = entryOf(entry)
  if (wanted === '') return false
  const words = wordsOf(segment)
  const names = commandNames(words)
  if (!wanted.includes(' ')) {
    return names.some(name => name === wanted || basename(name) === wanted)
  }
  const index = firstCommandIndex(words)
  const text = (index === -1 ? words : words.slice(index)).join(' ')
  return text === wanted || text.startsWith(`${wanted} `)
}

/**
 * Whether one denylist entry matches a segment.
 *
 * @param {string} segment segment text
 * @param {string} entry denylist entry
 * @returns {boolean} match
 */
export function matchesDeny(segment, entry) {
  const wanted = entryOf(entry)
  if (wanted === '') return false
  const words = wordsOf(segment)
  const names = commandNames(words)
  if (!wanted.includes(' ')) return names.some(name => name === wanted || basename(name) === wanted)
  const index = firstCommandIndex(words)
  const text = (index === -1 ? words : words.slice(index)).join(' ')
  return text === wanted || text.startsWith(`${wanted} `)
}

/**
 * Analyze one command without deciding on confirmation.
 *
 * @param {unknown} command shell command
 * @param {{ allowlist?: string[], denylist?: string[], maxCommandChars?: number }} [settings] policy settings
 * @returns {{
 *   ok: boolean, code?: string, error?: string,
 *   segments: { text: string, words: string[], names: string[] }[],
 *   commands: string[], hardDeny: string[], danger: string[],
 *   deniedBy: string | null, blockedBy: string[],
 *   allowlist: string[], denylist: string[],
 * }} analysis
 */
export function analyzeCommand(command, settings = {}) {
  const text = typeof command === 'string' ? command : ''
  const maxChars = Number.isFinite(settings.maxCommandChars) && settings.maxCommandChars > 0 ? settings.maxCommandChars : 4_000
  if (text.trim() === '') return { ...fail(CODES.BAD_ARGS, 'command 不能为空'), segments: [], commands: [], hardDeny: [], danger: [], deniedBy: null, blockedBy: [], allowlist: [], denylist: [] }
  if (text.includes('\0')) return { ...fail(CODES.BAD_ARGS, 'command 不能包含 NUL 字节'), segments: [], commands: [], hardDeny: [], danger: [], deniedBy: null, blockedBy: [], allowlist: [], denylist: [] }
  if (text.length > maxChars) return { ...fail(CODES.BAD_ARGS, `command 超过 ${maxChars} 字符上限`), segments: [], commands: [], hardDeny: [], danger: [], deniedBy: null, blockedBy: [], allowlist: [], denylist: [] }

  const baseSegments = splitSegments(text)
  const dynamicSegments = baseSegments.flatMap(segment => dynamicSegmentsOf(segment))
  const seenSegments = new Set()
  const segments = []
  for (const segment of [...baseSegments, ...dynamicSegments]) {
    const normalized = segment.trim()
    if (normalized === '' || seenSegments.has(normalized)) continue
    seenSegments.add(normalized)
    const words = wordsOf(normalized)
    segments.push({ text: normalized, words, names: commandNames(words) })
  }
  const allowlist = Array.isArray(settings.allowlist) ? settings.allowlist.map(entryOf).filter(Boolean) : []
  const denylist = Array.isArray(settings.denylist) ? settings.denylist.map(entryOf).filter(Boolean) : []
  const commands = [...new Set(segments.flatMap(segment => segment.names))]

  const hardDeny = []
  let deniedBy = null
  for (const segment of segments) {
    for (const name of segment.names) {
      if (HARD_DENY.includes(name) || HARD_DENY_PREFIXES.some(prefix => name.startsWith(prefix))) {
        hardDeny.push(name)
        deniedBy ??= `硬禁止命令：${name}`
      }
    }
    for (const entry of denylist) {
      if (matchesDeny(segment.text, entry)) {
        hardDeny.push(entry)
        deniedBy ??= `denylist：${entry}`
      }
    }
  }
  if (/:\s*\(\s*\)\s*\{/.test(text)) {
    hardDeny.push('fork bomb')
    deniedBy ??= '检测到 fork bomb'
  }

  const blockedBy = []
  if (allowlist.length > 0) {
    for (const segment of segments) {
      if (!allowlist.some(entry => matchesAllow(segment.text, entry))) blockedBy.push(segment.text)
    }
  }

  const danger = []
  for (const segment of segments) danger.push(...dangerReasons(segment.text, segment.words, segment.names))
  if (downloaderToShell(segments)) danger.push('下载内容直接管道到 shell')
  for (const name of commands) {
    if (DANGER_COMMANDS.includes(name) && !danger.some(reason => reason.includes(name))) {
      // Commands such as `rm`/`find` are only dangerous with destructive
      // arguments; shell/eval/dd/kill are dangerous by themselves.
      if (!['rm', 'find', 'chmod', 'chown', 'sh', 'bash', 'dash', 'zsh', 'ksh', 'fish'].includes(name)) danger.push(`危险命令：${name}`)
    }
  }

  return {
    ok: true,
    segments,
    commands,
    hardDeny: [...new Set(hardDeny)],
    danger: [...new Set(danger)],
    deniedBy,
    blockedBy,
    allowlist,
    denylist,
  }
}

/**
 * Decide whether a command may run.
 *
 * @param {unknown} command shell command
 * @param {{ dangerPolicy?: string, allowlist?: string[], denylist?: string[], maxCommandChars?: number }} [settings] policy settings
 * @param {{ confirm?: boolean }} [options] the caller's explicit confirmation
 * @returns {{
 *   ok: boolean, decision: 'allow' | 'deny' | 'confirm', code?: string, error?: string,
 *   analysis: any,
 * }} decision
 */
export function decidePolicy(command, settings = {}, options = {}) {
  const analysis = analyzeCommand(command, settings)
  if (analysis.ok !== true) {
    return { ok: false, decision: 'deny', code: analysis.code, error: analysis.error, analysis }
  }
  const policy = DANGER_POLICIES.includes(settings.dangerPolicy) ? settings.dangerPolicy : 'deny'
  if (analysis.hardDeny.length > 0) {
    return {
      ok: false,
      decision: 'deny',
      code: CODES.DENIED,
      error: analysis.deniedBy ?? `命令被拒绝：${analysis.hardDeny.join('、')}`,
      analysis,
    }
  }
  if (analysis.blockedBy.length > 0) {
    return {
      ok: false,
      decision: 'deny',
      code: CODES.NOT_ALLOWED,
      error: `命令不在 allowlist 中：${analysis.blockedBy[0]}`,
      analysis,
    }
  }
  if (analysis.danger.length > 0) {
    if (policy === 'allow') return { ok: true, decision: 'allow', analysis }
    if (policy === 'confirm' && options.confirm === true) return { ok: true, decision: 'allow', analysis }
    if (policy === 'confirm') {
      return {
        ok: false,
        decision: 'confirm',
        code: CODES.APPROVAL_REQUIRED,
        error: `命令需要确认（dangerPolicy=confirm）：${analysis.danger.join('；')}。核对后带 confirm:true 重试。`,
        analysis,
      }
    }
    return {
      ok: false,
      decision: 'deny',
      code: CODES.DANGEROUS,
      error: `命令被拒绝（危险）：${analysis.danger.join('；')}。如确需执行，请调整 dangerPolicy 或 allowlist/denylist。`,
      analysis,
    }
  }
  return { ok: true, decision: 'allow', analysis }
}
