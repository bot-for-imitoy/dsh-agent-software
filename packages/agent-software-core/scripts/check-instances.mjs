#!/usr/bin/env node
/**
 * check-instances.mjs — verify that N DSH profiles really are isolated.
 *
 * "Multi-instance" for this project means **profile-level**: several `dsh web`
 * processes, each with its own `DSH_HOME`, its own listening port, and its own
 * company data directory. That works today with no code change — but only if
 * all three are actually distinct, and two of the three fail silently:
 *
 * - **`dataDir` does not follow `DSH_HOME`.** The core config resolves it from
 *   `os.homedir()` (`agent-software-core/lib/config.js`), so two profiles that
 *   set only `DSH_HOME` share `~/.dsh/agent-software` — two companies writing
 *   one `company.json`. This is the single most likely "configured but not
 *   isolated" mistake, and it is invisible until the data crosses.
 * - **A port can be taken by something else.** Two instances configured for the
 *   same port do not both start; the second fails or silently binds elsewhere
 *   depending on the launcher.
 *
 * This script reads each instance's declaration and reports, per pair, whether
 * the three axes are actually disjoint. It exits non-zero when they are not, so
 * it can gate a deployment.
 *
 * Usage:
 *
 *   node packages/agent-software-core/scripts/check-instances.mjs instances.json
 *   node packages/agent-software-core/scripts/check-instances.mjs --json < instances.json
 *
 * Input shape (a JSON array):
 *
 *   [
 *     { "name": "prod", "dshHome": "/srv/dsh-prod", "port": 3912, "dataDir": "/srv/dsh-prod/company" },
 *     { "name": "dev",  "dshHome": "/srv/dsh-dev",  "port": 3913, "dataDir": "/srv/dsh-dev/company" }
 *   ]
 *
 * `dataDir` is resolved the same way the plugin does: empty/absent means
 * `<home>/.dsh/agent-software`, where `<home>` is the *process* home — which is
 * why an empty `dataDir` under two different `DSH_HOME`s still collides.
 *
 * @module agent-software-core/scripts/check-instances
 */
import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '..', '..', '..')

/** Default company data directory, relative to the process home. */
export const DEFAULT_DATA_DIR = path.join('.dsh', 'agent-software')

/**
 * Resolve one instance's data directory the way the plugin does.
 *
 * The plugin resolves against `os.homedir()` of **the process that runs it**,
 * not against `DSH_HOME`. `dshHome` is accepted here only so the report can
 * show the value the operator configured; it does not influence the result,
 * which is exactly the trap this script exists to expose.
 *
 * @param {{ dataDir?: string, home?: string }} instance instance declaration
 * @param {string} processHome home the plugin would use
 * @returns {{ dataDir: string, source: 'configured' | 'default' }} resolution
 */
export function resolveDataDir(instance, processHome = os.homedir()) {
  const configured = typeof instance?.dataDir === 'string' ? instance.dataDir.trim() : ''
  if (configured === '') {
    return { dataDir: path.resolve(processHome, DEFAULT_DATA_DIR), source: 'default' }
  }
  if (configured === '~') return { dataDir: path.resolve(processHome), source: 'configured' }
  if (configured.startsWith('~/')) return { dataDir: path.resolve(processHome, configured.slice(2)), source: 'configured' }
  return { dataDir: path.resolve(processHome, configured), source: 'configured' }
}

/**
 * Normalize one instance declaration.
 *
 * @param {any} raw raw entry
 * @param {number} index position, for naming an unnamed entry
 * @param {string} processHome home the plugin would use
 * @returns {object} normalized instance
 */
export function normalizeInstance(raw, index, processHome = os.homedir()) {
  const name = typeof raw?.name === 'string' && raw.name.trim() !== '' ? raw.name.trim() : `instance-${index + 1}`
  const dshHome = typeof raw?.dshHome === 'string' && raw.dshHome.trim() !== ''
    ? path.resolve(raw.dshHome.trim())
    : ''
  const port = Number.isInteger(raw?.port) ? raw.port : Number(raw?.port)
  const { dataDir, source } = resolveDataDir(raw, processHome)
  return {
    name,
    dshHome,
    port: Number.isFinite(port) ? port : null,
    dataDir,
    dataDirSource: source,
    rawDataDir: typeof raw?.dataDir === 'string' ? raw.dataDir.trim() : '',
  }
}

/**
 * Compare every pair of instances across the three isolation axes.
 *
 * @param {object[]} instances normalized instances
 * @returns {{ ok: boolean, problems: object[], pairs: object[] }} report
 */
export function checkIsolation(instances) {
  const problems = []
  const pairs = []
  const list = Array.isArray(instances) ? instances : []

  // A single instance cannot collide with itself, but it can still be
  // misconfigured in a way that matters later (no explicit dataDir).
  for (const instance of list) {
    if (instance.dataDirSource === 'default') {
      problems.push({
        kind: 'dataDir-default',
        severity: 'warn',
        instance: instance.name,
        detail: `dataDir 未配置，落到默认 ${instance.dataDir}。默认值来自进程的 home，不跟 DSH_HOME 走，`
          + '所以两个 profile 会共用同一个公司数据目录。多实例部署请显式配置 dataDir。',
      })
    }
    if (instance.port === null) {
      problems.push({
        kind: 'port-missing',
        severity: 'error',
        instance: instance.name,
        detail: 'port 缺失或不是数字：无法证明监听端口隔离。',
      })
    }
  }

  for (let left = 0; left < list.length; left += 1) {
    for (let right = left + 1; right < list.length; right += 1) {
      const a = list[left]
      const b = list[right]
      const pair = { a: a.name, b: b.name, collisions: [] }

      if (a.dshHome !== '' && b.dshHome !== '' && a.dshHome === b.dshHome) {
        pair.collisions.push('dshHome')
        problems.push({
          kind: 'dsh-home-collision',
          severity: 'error',
          instances: [a.name, b.name],
          detail: `两个实例共用 DSH_HOME ${a.dshHome}：profile 目录、会话与配置会互相覆盖。`,
        })
      }
      if (a.port !== null && b.port !== null && a.port === b.port) {
        pair.collisions.push('port')
        problems.push({
          kind: 'port-collision',
          severity: 'error',
          instances: [a.name, b.name],
          detail: `两个实例都监听端口 ${a.port}：只能有一个起来。`,
        })
      }
      if (a.dataDir === b.dataDir) {
        pair.collisions.push('dataDir')
        problems.push({
          kind: 'data-dir-collision',
          severity: 'error',
          instances: [a.name, b.name],
          detail: `两个实例共用公司数据目录 ${a.dataDir}：company.json、角色、期刊、电脑记录会互相覆盖。`
            + (a.dataDirSource === 'default' || b.dataDirSource === 'default'
              ? '（其中至少一个是默认值——这正是 dataDir 不跟 DSH_HOME 走的后果）'
              : ''),
        })
      }
      // A dataDir nested inside another instance's DSH_HOME is not a collision
      // but it is worth flagging: wiping one profile takes the other's data.
      if (a.dshHome !== '' && b.dshHome !== '' && a.dataDir !== b.dataDir) {
        const nested = (outer, inner) => inner.startsWith(`${outer}${path.sep}`)
        if (nested(b.dshHome, a.dataDir)) {
          problems.push({
            kind: 'data-dir-nested',
            severity: 'warn',
            instances: [a.name, b.name],
            detail: `${a.name} 的 dataDir（${a.dataDir}）位于 ${b.name} 的 DSH_HOME 内：清理 ${b.name} 会连带删掉 ${a.name} 的数据。`,
          })
        }
        if (nested(a.dshHome, b.dataDir)) {
          problems.push({
            kind: 'data-dir-nested',
            severity: 'warn',
            instances: [b.name, a.name],
            detail: `${b.name} 的 dataDir（${b.dataDir}）位于 ${a.name} 的 DSH_HOME 内：清理 ${a.name} 会连带删掉 ${b.name} 的数据。`,
          })
        }
      }
      pairs.push(pair)
    }
  }

  const ok = problems.every(problem => problem.severity !== 'error')
  return { ok, problems, pairs }
}

/**
 * Parse the input document.
 *
 * @param {string} text JSON text
 * @returns {{ ok: true, instances: any[] } | { ok: false, error: string }} parse result
 */
export function parseInstances(text) {
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    return { ok: false, error: `不是合法 JSON：${error?.message ?? error}` }
  }
  // Accept both a bare array and `{ instances: [...] }` so the same file can
  // grow other fields later.
  const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.instances) ? parsed.instances : null)
  if (list === null) return { ok: false, error: '输入必须是数组，或 { "instances": [...] }' }
  return { ok: true, instances: list }
}

/**
 * Render one report for humans.
 *
 * @param {object[]} instances normalized instances
 * @param {ReturnType<typeof checkIsolation>} report report
 * @returns {string} text
 */
export function renderReport(instances, report) {
  const lines = []
  lines.push(`实例数：${instances.length}`)
  for (const instance of instances) {
    lines.push(`  - ${instance.name}`
      + `  dshHome=${instance.dshHome || '(未声明)'}`
      + `  port=${instance.port ?? '(缺失)'}`
      + `  dataDir=${instance.dataDir}${instance.dataDirSource === 'default' ? '（默认值）' : ''}`)
  }
  if (report.problems.length === 0) {
    lines.push('')
    lines.push('✓ 三条隔离轴（DSH_HOME / 端口 / 数据目录）两两不重叠。')
    return lines.join('\n')
  }
  lines.push('')
  for (const problem of report.problems) {
    const who = problem.instance ?? (problem.instances ?? []).join(' ↔ ')
    lines.push(`${problem.severity === 'error' ? '✗' : '⚠'} [${problem.kind}] ${who}：${problem.detail}`)
  }
  lines.push('')
  lines.push(report.ok ? '△ 没有致命冲突，但上面有需要处理的警告。' : '✗ 存在致命冲突：这不是多实例，是同一实例配了两遍。')
  return lines.join('\n')
}

/**
 * Read the input path or stdin.
 *
 * @param {string[]} argv process arguments
 * @returns {Promise<string>} text
 */
async function readInput(argv) {
  const json = argv.includes('--json')
  const file = argv.find(argument => !argument.startsWith('--'))
  if (file !== undefined) return readFileSync(file, 'utf8')
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim() === '' && !json) {
    throw new Error('没有输入：传入一个 JSON 文件路径，或把 JSON 从 stdin 管道进来')
  }
  return text
}

/* c8 ignore start -- CLI entry */
const isMain = process.argv[1] !== undefined
  && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))

if (isMain) {
  const argv = process.argv.slice(2)
  try {
    const text = await readInput(argv)
    const parsed = parseInstances(text)
    if (parsed.ok !== true) {
      console.error(`✗ ${parsed.error}`)
      process.exit(2)
    }
    const processHome = os.homedir()
    const instances = parsed.instances.map((raw, index) => normalizeInstance(raw, index, processHome))
    const report = checkIsolation(instances)
    if (argv.includes('--json')) {
      console.log(JSON.stringify({ ok: report.ok, processHome, instances, problems: report.problems, pairs: report.pairs }, null, 2))
    } else {
      console.log(renderReport(instances, report))
    }
    process.exit(report.ok ? 0 : 1)
  } catch (error) {
    console.error(`✗ ${error instanceof Error ? error.message : String(error)}`)
    process.exit(2)
  }
}
/* c8 ignore stop */

void repo
