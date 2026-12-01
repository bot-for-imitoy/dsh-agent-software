#!/usr/bin/env node
/**
 * run-company.mjs — drive one AgentSoftware trial run end to end.
 *
 * It chains what a first real run needs, so nobody has to remember the order:
 *
 *   1. preflight  — `dsh`, the company profile, the model credential, the data dir;
 *   2. reset      — archive the previous company data (only with `--reset`);
 *   3. sprint     — one `dsh --profile <profile> headless "<prompt>"` turn in which
 *                   the human main session sets the virtual clock, hires roles,
 *                   assigns work, waits for deliverables and closes the day;
 *   4. accept     — run `scripts/verify-snake.mjs` on the delivered page;
 *   5. report     — clock/company/roster snapshot + verification result, saved
 *                   under `<home>/logs/company-runs/<stamp>/`.
 *
 * The company "runs" as one headless turn: role sessions are children of that
 * turn's session, so the process must stay alive while they work. `wake()` is
 * fire-and-forget by design, so the orchestrator polls the delivered files with
 * `bash` instead of blocking on the roles.
 *
 * Usage:
 *   node scripts/run-company.mjs                         # full trial against ~/.dsh-as-home
 *   node scripts/run-company.mjs --reset                 # archive old data first
 *   node scripts/run-company.mjs --dry-run               # print the prompt, run nothing
 *   node scripts/run-company.mjs --resume <session-id> --prompt-file fix.md
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/**
 * Parse `--key value` / `--flag` arguments.
 *
 * @param {string[]} argv process arguments
 * @returns {Record<string, string | boolean>} parsed arguments
 */
function parseArgs(argv) {
  const args = {}
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (!token.startsWith('--')) continue
    const key = token.slice(2)
    const next = argv[index + 1]
    if (next !== undefined && !next.startsWith('--')) {
      args[key] = next
      index += 1
    } else {
      args[key] = true
    }
  }
  return args
}

const args = parseArgs(process.argv.slice(2))
const home = path.resolve(String(args.home ?? path.join(homedir(), '.dsh-as-home')))
const profile = String(args.profile ?? 'asrun')
const dataDir = path.resolve(String(args.data ?? path.join(home, 'agent-software')))
const clientDir = path.resolve(String(args.client ?? path.join(dataDir, 'client')))
const verifyTarget = path.resolve(String(args['verify-target'] ?? path.join(clientDir, 'snake')))
const timeoutMin = Number(args.timeout ?? 40)
const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const logsDir = path.join(home, 'logs', 'company-runs', stamp)
const companyDate = String(args.date ?? '2026-12-01')

/** Collect the checks the script itself performs. */
const preflight = []

/**
 * Record one preflight fact.
 *
 * @param {string} name what was checked
 * @param {boolean} ok result
 * @param {string} [detail] evidence
 * @returns {boolean} ok
 */
function fact(name, ok, detail = '') {
  preflight.push({ name, ok, detail })
  return ok
}

/**
 * Run one child process to completion.
 *
 * @param {string} command executable
 * @param {string[]} argv arguments
 * @param {{ cwd?: string, env?: Record<string, string>, timeoutMs?: number }} [options] spawn options
 * @returns {Promise<{ code: number | null, stdout: string, stderr: string, timedOut: boolean }>} result
 */
function exec(command, argv, options = {}) {
  return new Promise(resolve => {
    const child = spawn(command, argv, {
      cwd: options.cwd ?? process.cwd(),
      env: { ...process.env, ...(options.env ?? {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGTERM')
    }, options.timeoutMs ?? 120_000)
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('close', code => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr, timedOut })
    })
    child.on('error', error => {
      clearTimeout(timer)
      resolve({ code: -1, stdout, stderr: `${stderr}\n${error.message}`, timedOut })
    })
  })
}

/**
 * Read the model credential from the company home's credential store, so the
 * headless app can resolve `apiKeyEnv` (the web GUI writes this file too).
 *
 * @returns {string | undefined} API key
 */
function readCredential() {
  if (process.env.NEW_API_API_KEY !== undefined && process.env.NEW_API_API_KEY !== '') return process.env.NEW_API_API_KEY
  const envFile = path.join(home, '.env-asrun')
  if (!existsSync(envFile)) return undefined
  const match = /NEW_API_API_KEY\s*=\s*['"]?([^'"\n]+)['"]?/.exec(readFileSync(envFile, 'utf8'))
  return match === null ? undefined : match[1].trim()
}

/**
 * Archive the current company data root (never deletes it).
 *
 * @returns {string} archive path
 */
function archiveDataDir() {
  if (!existsSync(dataDir)) {
    mkdirSync(dataDir, { recursive: true })
    return '(none)'
  }
  const archived = `${dataDir}-archive-${stamp}`
  renameSync(dataDir, archived)
  mkdirSync(dataDir, { recursive: true })
  return archived
}

/**
 * The sprint prompt handed to the human main session of the company.
 *
 * Deliberately explicit: the orchestrator must set virtual time, hire from the
 * shipped templates, hand out the exact acceptance contract, poll for delivery
 * (wake() does not block), and close the day with the clock tool.
 *
 * @returns {string} prompt text
 */
function sprintPrompt() {
  const snakeDir = path.join(clientDir, 'snake')
  const verifier = path.join(REPO, 'scripts', 'verify-snake.mjs')
  return `你是 AgentSoftware 公司的"人类客户主会话"（不是公司角色）。今天是第 1 个虚拟工作日（${companyDate} 08:00 上班，18:00 下班），只做一件事：带公司交付一个网页版贪吃蛇。全天可用工具：set_clock / hire_role / list_roster / assign_task / bash / read / write。计划 40 分钟真实时间内完成。

【硬约束】
- 客户区（你的工作目录）：${clientDir}
- 交付目录：${snakeDir}（必须由"前端开发"角色写出 index.html）
- 验收脚本：${verifier}
- 所有角色一律用真实模板 + hire_role，不要自造角色。
- 不要调用 talk / todo / note / email（人类主会话没有角色身份，会返回 E_NO_ROLE）；派活只用 assign_task。
- 每一个"等角色交付"的等待，都用一条 bash 轮询完成（不要连续多次 sleep 调用），例如：
  for i in $(seq 1 60); do [ -s "${snakeDir}/index.html" ] && break; sleep 10; done; ls -l "${snakeDir}" || true

【步骤】
1) 设定虚拟时间：set_clock action=set at=${companyDate}T08:00:00+08:00。把返回的 date/dayIndex 记下来。
2) 招聘 3 个角色（hire_role）：
   a. templateId=business_analyst，name=产品经理
   b. templateId=frontend_dev_1，name=前端开发
   c. templateId=qa_engineer，name=测试
   招完调用 list_roster 确认 3 人都在（记录 roleId）。
3) 给"产品经理"派活（assign_task，title=贪吃蛇需求与验收标准，body 里写：把需求写到 ${snakeDir}/REQUIREMENTS.md，包含玩法、UI、验收清单，控制在 40 行内），然后用 bash 轮询等 REQUIREMENTS.md 出现（最多 8 分钟）。等不到就再 assign 一次催办（body 加"现在就写，只写文件，不要讨论"）。
4) 给"前端开发"派活（assign_task），body 必须原样包含下面的【交付契约】，并额外说明：产物路径 ${snakeDir}/index.html；先读 ${snakeDir}/REQUIREMENTS.md；写完自己跑 node ${verifier} ${snakeDir} 直到 PASS；不要讨论方案，直接写文件。然后 bash 轮询等 index.html 出现（最多 15 分钟）。
5) 亲自跑一次验收：node ${verifier} ${snakeDir}，把输出记下来。若 FAIL：把失败项原文交给"前端开发"（assign_task，title=修复验收失败项），再轮询等文件更新（看 mtime 变化，最多 10 分钟），然后重跑验收。最多修 2 轮。
6) 给"测试"派活（assign_task，title=独立验收贪吃蛇，body：路径 ${snakeDir}，先自己读 index.html，再运行 node ${verifier} ${snakeDir}，把结论写到 ${snakeDir}/QA-REPORT.md，格式：结论 PASS/FAIL + 逐项检查 + 发现的问题；允许直接改小 bug 但不许改验收脚本）。用 bash 轮询等 QA-REPORT.md（最多 8 分钟）。
7) 收尾：再跑一次 node ${verifier} ${snakeDir} 确认 PASS；把交付说明写到 ${snakeDir}/DELIVERY.md（谁做了什么、验收结论、如何打开 index.html）；然后 set_clock action=skipToShiftEnd 结束第 1 天（这会触发日终总结；如果返回 dayIndex 变了，说明自动跳天已发生，如实记录）。

【交付契约（必须原样写进给"前端开发"的 assign_task body）】
- 单个文件 index.html（内联 CSS/JS），双击即可玩；禁止外链 script/css、禁止网络请求、禁止 npm 依赖。
- <canvas id="game" width="400" height="400">，20×20 格、每格 20px；深色背景。
- 分数：<span id="score">0</span>，吃到食物 +1。
- 重新开始：<button id="restart">重新开始</button>（点击后分数归零、蛇复原、未结束）。
- 方向键控制（同时支持 WASD）；不能 180° 反向自杀（反向输入忽略）；空格或 P 暂停/继续；页面要有"暂停""游戏结束"文案。
- 撞墙或撞到自己 → 游戏结束，页面显示"游戏结束"。
- 必须暴露无头测试挂点 window.__snakeTest = { state(), step(), placeFood(x, y) }：
  state() 返回 { score, over, paused, direction: 'left'|'right'|'up'|'down', snake: [{x,y}, ...], food: {x,y}, cols, rows }；
  step() 推进一帧逻辑（不依赖真实计时器/requestAnimationFrame）；placeFood(x,y) 把食物放到指定格子。
- 自测命令（必须自己跑到 PASS）：node ${verifier} ${snakeDir}

【汇报格式】最后用一段话报告：每个人交付了什么（文件路径）、验收脚本最终输出、第 1 天是否在 18:00 结束、有没有异常。不要贴大段代码。`
}

/**
 * Find the newest session id created under the company home.
 *
 * @returns {string | null} session id
 */
function newestSessionId() {
  const root = path.join(home, 'sessions')
  let best = null
  const walk = (dir, depth) => {
    if (depth > 3) return
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (!entry.isDirectory()) continue
      if (entry.name.startsWith('session-')) {
        let mtime = 0
        try { mtime = statSync(full).mtimeMs } catch {}
        if (best === null || mtime > best.mtime) best = { id: entry.name, mtime }
      } else {
        walk(full, depth + 1)
      }
    }
  }
  walk(root, 0)
  return best?.id ?? null
}

/**
 * Collect a compact but honest company snapshot.
 *
 * @returns {object} snapshot
 */
function snapshot() {
  const read = (rel, fallback = null) => {
    try { return JSON.parse(readFileSync(path.join(dataDir, rel), 'utf8')) } catch { return fallback }
  }
  const listDir = rel => { try { return readdirSync(path.join(dataDir, rel)) } catch { return [] } }
  const roster = listDir('roles').map(roleId => {
    const state = read(`roles/${roleId}/state.json`, {}) ?? {}
    const profile = read(`roles/${roleId}/profile.json`, {}) ?? {}
    const tasks = read(`roles/${roleId}/tasks.json`, []) ?? []
    return {
      roleId,
      name: profile.name ?? null,
      templateId: profile.templateId ?? null,
      state: state.state ?? null,
      sessionId: state.sessionId ?? null,
      wakeCount: state.wakeCount ?? null,
      tasks: Array.isArray(tasks) ? tasks.map(task => ({ title: task.title, status: task.status })) : [],
    }
  })
  const delivered = listDir('client/snake')
  return {
    company: read('company.json', null),
    clock: read('clock.json', null),
    roster,
    delivered,
    journals: listDir('journals'),
    events: listDir('events'),
  }
}

/**
 * Main.
 *
 * @returns {Promise<void>} resolves when the run finishes
 */
async function main() {
  // --- 1. preflight -------------------------------------------------------
  const dshBin = String(args.dsh ?? 'dsh')
  const probe = await exec(dshBin, ['--version']).catch(() => ({ code: -1, stdout: '', stderr: 'not found' }))
  fact(`dsh 可执行（${dshBin} --version）`, probe.code === 0, (probe.stdout || probe.stderr).trim().slice(0, 80))
  const profileDir = path.join(home, 'profiles', profile)
  const profileOk = fact(`profile 存在（${profileDir}）`, existsSync(profileDir))
  if (profileOk) {
    const manifest = JSON.parse(readFileSync(path.join(profileDir, 'package.json'), 'utf8'))
    const bundles = manifest?.dsh?.profile?.bundles ?? []
    fact('profile 含 headless + agent-software 全套', bundles.includes('@deepseek-ai/dsh-headless') &&
      ['agent-software-core', 'agent-software-clock', 'agent-software-roles'].every(name => bundles.includes(name)),
    bundles.join(', ').slice(0, 120))
  }
  const apiKey = readCredential()
  fact('模型凭据可用（NEW_API_API_KEY）', apiKey !== undefined || Boolean(process.env.NEW_API_API_KEY),
    apiKey !== undefined ? `来自 ${path.join(home, '.env-asrun')} 或当前环境` : '没有找到 NEW_API_API_KEY')
  fact(`公司数据目录可写（${dataDir}）`, existsSync(dataDir) || args.reset === true || args['dry-run'] === true)
  fact(`验收脚本存在（${path.join(REPO, 'scripts', 'verify-snake.mjs')}）`, existsSync(path.join(REPO, 'scripts', 'verify-snake.mjs')))

  if (preflight.some(item => item.ok === false)) {
    console.error('✗ 预检失败：')
    for (const item of preflight) console.error(`  ${item.ok ? '✓' : '✗'} ${item.name}${item.detail ? `  — ${item.detail}` : ''}`)
    process.exit(2)
  }

  // --- 2. reset / logs ----------------------------------------------------
  mkdirSync(logsDir, { recursive: true })
  let archived = '(kept)'
  if (args.reset === true) archived = archiveDataDir()
  mkdirSync(clientDir, { recursive: true })
  mkdirSync(path.dirname(verifyTarget), { recursive: true })

  const basePrompt = args['prompt-file'] === undefined
    ? sprintPrompt()
    : readFileSync(path.resolve(String(args['prompt-file'])), 'utf8')
  // `--new-episode` keeps the company but starts a clean project board: the
  // previous tasks are archived (not deleted) by the roles plugin, and the board
  // only shows the new episode. `--reset` archives the whole data root instead.
  const prompt = args['new-episode'] === true
    ? `【开局】先调用 start_episode（reason="run-company --new-episode"）开新项目并记录返回的 episode id 与 label，再执行下面的任务。\n\n${basePrompt}`
    : basePrompt
  const promptPath = path.join(logsDir, 'prompt.md')
  writeFileSync(promptPath, prompt)

  console.log('AgentSoftware 试运行编排')
  for (const item of preflight) console.log(`  ${item.ok ? '✓' : '✗'} ${item.name}${item.detail ? `  — ${item.detail}` : ''}`)
  console.log(`  日志目录  ${logsDir}`)
  console.log(`  旧数据    ${archived === '(kept)' ? '保留' : `已归档到 ${archived}`}`)
  console.log(`  客户区    ${clientDir}`)

  if (args['dry-run'] === true) {
    console.log('\n--- prompt ---\n')
    console.log(prompt)
    return
  }

  // --- 3. sprint (one headless turn) --------------------------------------
  const startClock = snapshot().clock
  const before = snapshot().clock
  console.log(`\n→ 启动公司（${profile}），虚拟时间 ${startClock?.date ?? '?'} ${startClock?.time ?? '?'}，最长 ${timeoutMin} 分钟…`)
  const runArgs = ['--profile', profile, 'headless', '--permission-mode', String(args['permission-mode'] ?? 'workspace-write')]
  if (args.resume !== undefined) runArgs.push('--session-id', String(args.resume))
  runArgs.push(prompt)
  const episodeBefore = (() => {
    try { return JSON.parse(readFileSync(path.join(dataDir, 'episode.json'), 'utf8')) } catch { return null }
  })()
  const run = await exec(dshBin, runArgs, {
    cwd: clientDir,
    env: { DSH_HOME: home, ...(apiKey === undefined ? {} : { NEW_API_API_KEY: apiKey }) },
    timeoutMs: timeoutMin * 60_000,
  })
  writeFileSync(path.join(logsDir, 'run.log'), `${run.stdout}\n--- stderr ---\n${run.stderr}\n`)
  const episodeAfter = (() => {
    try { return JSON.parse(readFileSync(path.join(dataDir, 'episode.json'), 'utf8')) } catch { return null }
  })()
  console.log(`  episode   ${episodeBefore?.id ?? '(none)'} → ${episodeAfter?.id ?? '(none)'}`)
  const finalText = run.stdout.trim().split('\n').filter(line => !line.startsWith('dsh: reasoning:')).join('\n')
  console.log(`  退出码 ${run.code}${run.timedOut === true ? '（超时被终止）' : ''}`)
  const sessionId = newestSessionId()
  if (sessionId !== null) console.log(`  会话      ${sessionId}（继续：--resume ${sessionId}）`)
  if (finalText !== '') console.log(`\n--- 主会话最终汇报 ---\n${finalText.slice(-4000)}\n`)

  // --- 4. accept ----------------------------------------------------------
  const verify = await exec(process.execPath, [path.join(REPO, 'scripts', 'verify-snake.mjs'), verifyTarget, '--json'])
  let verifyJson = null
  try { verifyJson = JSON.parse(verify.stdout) } catch { verifyJson = null }
  if (verifyJson === null) console.log(`⚠ 验收脚本没有输出 JSON（退出码 ${verify.code}）\n${verify.stderr.slice(0, 800)}`)
  else {
    console.log(`\n--- 无头验收（${verifyJson.file}）---`)
    for (const item of verifyJson.checks) console.log(`  ${item.ok ? '✓' : '✗'} ${item.name}${item.detail ? `  — ${item.detail}` : ''}`)
    console.log(`  ${verifyJson.ok ? 'PASS' : 'FAIL'} ${verifyJson.passed}/${verifyJson.total}`)
  }

  // --- 5. report ----------------------------------------------------------
  const snap = snapshot()
  const sameDay = snap.clock?.dayIndex !== undefined && before?.dayIndex === snap.clock.dayIndex
  const summary = {
    ok: verifyJson?.ok === true && run.code === 0,
    startedAt: stamp,
    home, profile, clientDir, verifyTarget,
    archived,
    clockBefore: before,
    clockAfter: snap.clock,
    sameVirtualDay: sameDay,
    company: snap.company,
    roster: snap.roster,
    delivered: snap.delivered,
    journals: snap.journals,
    events: snap.events,
    headlessExit: { code: run.code, timedOut: run.timedOut === true },
    verify: verifyJson,
  }
  const summaryPath = path.join(logsDir, 'summary.json')
  writeFileSync(summaryPath, JSON.stringify(summary, null, 2))
  writeFileSync(path.join(dataDir, 'last-run.json'), JSON.stringify({ ...summary, prompt: undefined }, null, 2))

  console.log('\n--- 公司快照 ---')
  console.log(`  公司      ${snap.company?.name ?? '?'}`)
  console.log(`  时钟      ${snap.clock?.date ?? '?'} ${snap.clock?.time ?? '?'}（dayIndex ${snap.clock?.dayIndex ?? '?'}，phase ${snap.clock?.phase ?? '?'}）`)
  console.log(`  同一虚拟日 ${sameDay ? `是（第 ${snap.clock?.dayIndex} 天）` : `否（${before?.dayIndex} → ${snap.clock?.dayIndex}）`}`)
  for (const role of snap.roster) {
    console.log(`  角色      ${role.roleId}  ${role.name ?? ''}  [${role.state ?? '?'}]  任务 ${role.tasks.length}：${role.tasks.map(task => `${task.title}(${task.status})`).join('; ') || '无'}`)
  }
  console.log(`  交付物    ${snap.delivered.join(', ') || '（无）'} @ ${path.relative(dataDir, verifyTarget)}`)
  console.log(`  日志/摘要 ${logsDir}`)
  console.log(`\n结果：${summary.ok ? 'PASS' : 'FAIL'}（验收 ${verifyJson?.passed ?? 0}/${verifyJson?.total ?? 0}，headless 退出码 ${run.code}）`)
  process.exit(summary.ok ? 0 : 1)
}

main().catch(error => {
  console.error(`✗ 编排失败：${error?.stack ?? error}`)
  process.exit(2)
})
