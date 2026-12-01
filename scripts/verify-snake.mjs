#!/usr/bin/env node
/**
 * verify-snake.mjs — verify a single-file web Snake game **headlessly**.
 *
 * Why this exists: a company's tester role (and the human reviewer) must be able
 * to answer "is the deliverable actually playable?" without a browser, without
 * screenshots, and without trusting the developer's claim. This script:
 *
 *   1. checks the required DOM contract (canvas, `#score`, `#restart`, key
 *      handling, game-over/pause text);
 *   2. compiles every inline `<script>` with `vm.Script` (syntax check);
 *   3. executes the page in a stub DOM (no jsdom, no network) with a recording
 *      2d context, then drives the game through the required test hook
 *      `window.__snakeTest = { state(), step(), placeFood(x, y) }`:
 *        - eating food increments the score and grows the snake;
 *        - a direction key changes the heading and the snake moves that way;
 *        - a 180° key is ignored (no self-kill);
 *        - pause freezes the snake; restart resets score/snake;
 *        - walking into a wall ends the game.
 *
 * Exit code 0 only when every check passes. Usage:
 *
 *   node scripts/verify-snake.mjs <dir-or-index.html> [--json] [--quiet]
 *
 * The DOM contract is also what `scripts/run-company.mjs` tells the roles to
 * build, so "passes this script" and "the acceptance criteria" are the same
 * thing.
 */
import { readFileSync, existsSync, statSync } from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'

/** One check result. */
const checks = []

/**
 * Record one check.
 *
 * @param {string} name what was checked
 * @param {boolean} ok result
 * @param {string} [detail] evidence / failure reason
 * @returns {boolean} ok
 */
function check(name, ok, detail = '') {
  checks.push({ name, ok, detail })
  return ok
}

/**
 * Resolve the delivered HTML file.
 *
 * @param {string} target directory or file
 * @returns {string} absolute path to index.html
 */
function resolveHtml(target) {
  const full = path.resolve(target)
  if (!existsSync(full)) throw new Error(`路径不存在：${full}`)
  if (statSync(full).isDirectory()) {
    const html = path.join(full, 'index.html')
    if (!existsSync(html)) throw new Error(`目录里没有 index.html：${full}`)
    return html
  }
  return full
}

/**
 * Extract inline scripts, keeping their order; `<script src>` is reported but
 * not fetched (a single-file deliverable must not depend on one).
 *
 * @param {string} html page source
 * @returns {{ inline: string[], external: string[] }} scripts
 */
function extractScripts(html) {
  const inline = []
  const external = []
  const pattern = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi
  for (const match of html.matchAll(pattern)) {
    const attrs = match[1] ?? ''
    const src = /\bsrc\s*=\s*["']([^"']+)["']/i.exec(attrs)
    if (src !== null) external.push(src[1])
    else if (match[2].trim() !== '') inline.push(match[2])
  }
  return { inline, external }
}

/**
 * Parse the static HTML enough to build stub elements with the right tag names.
 *
 * @param {string} html page source
 * @returns {Map<string, { tag: string, attrs: Record<string, string> }>} id → element seed
 */
function parseElements(html) {
  const found = new Map()
  const tagPattern = /<([a-zA-Z][\w-]*)((?:\s+[^<>]*?)?)\/?>/g
  for (const match of html.matchAll(tagPattern)) {
    const tag = match[1].toLowerCase()
    const attrs = {}
    for (const attr of (match[2] ?? '').matchAll(/([a-zA-Z_:][\w:.-]*)\s*=\s*"([^"]*)"/g)) attrs[attr[1].toLowerCase()] = attr[2]
    if (attrs.id !== undefined && !found.has(attrs.id)) found.set(attrs.id, { tag, attrs })
  }
  return found
}

/** A settable no-op 2d context that records draw calls. */
function createContext2d() {
  const calls = []
  const noop = name => (...args) => { calls.push({ name, args }); return undefined }
  return {
    calls,
    canvas: null,
    save: noop('save'), restore: noop('restore'),
    beginPath: noop('beginPath'), closePath: noop('closePath'),
    moveTo: noop('moveTo'), lineTo: noop('lineTo'), quadraticCurveTo: noop('quadraticCurveTo'),
    bezierCurveTo: noop('bezierCurveTo'), arc: noop('arc'), ellipse: noop('ellipse'),
    rect: noop('rect'), roundRect: noop('roundRect'), clip: noop('clip'),
    fill: noop('fill'), stroke: noop('stroke'),
    fillRect: noop('fillRect'), strokeRect: noop('strokeRect'), clearRect: noop('clearRect'),
    fillText: noop('fillText'), strokeText: noop('strokeText'),
    translate: noop('translate'), rotate: noop('rotate'), scale: noop('scale'),
    setTransform: noop('setTransform'), resetTransform: noop('resetTransform'),
    drawImage: noop('drawImage'), putImageData: noop('putImageData'),
    createLinearGradient: () => ({ addColorStop() {} }),
    createRadialGradient: () => ({ addColorStop() {} }),
    createPattern: () => ({}),
    measureText: text => ({ width: String(text ?? '').length * 6 }),
    getImageData: () => ({ data: [], width: 0, height: 0 }),
    fillStyle: '#000', strokeStyle: '#000', lineWidth: 1, font: '10px sans-serif',
    textAlign: 'start', textBaseline: 'alphabetic', globalAlpha: 1, shadowBlur: 0,
    shadowColor: '#000', lineJoin: 'miter', lineCap: 'butt',
  }
}

/**
 * Build the stub DOM + window.
 *
 * @param {Map<string, { tag: string, attrs: Record<string, string> }>} seeds parsed ids
 * @returns {{ window: any, document: any, fire: (type: string, event: object) => void, elementById: (id: string) => any }} dom
 */
function createDom(seeds) {
  const elements = new Map()
  const listeners = { window: new Map(), document: new Map() }
  const rafQueue = []

  const addListener = bucket => (type, handler) => {
    if (typeof handler !== 'function') return
    if (!bucket.has(type)) bucket.set(type, new Set())
    bucket.get(type).add(handler)
  }
  const removeListener = bucket => (type, handler) => { bucket.get(type)?.delete(handler) }

  const createElement = (tag, seed = {}) => {
    const elListeners = new Map()
    const el = {
      tagName: String(tag).toUpperCase(),
      nodeName: String(tag).toUpperCase(),
      id: seed.attrs?.id ?? '',
      className: seed.attrs?.class ?? '',
      textContent: '',
      innerText: '',
      innerHTML: '',
      value: '',
      checked: false,
      hidden: false,
      disabled: false,
      style: {},
      dataset: {},
      children: [],
      parentNode: null,
      width: Number(seed.attrs?.width ?? 400),
      height: Number(seed.attrs?.height ?? 400),
      classList: {
        add() {}, remove() {}, toggle() {}, contains: () => false, replace() {},
      },
      setAttribute(name, value) { this[name] = value },
      getAttribute(name) { return this[name] ?? null },
      removeAttribute(name) { delete this[name] },
      hasAttribute(name) { return this[name] !== undefined },
      appendChild(child) { this.children.push(child); child.parentNode = this; return child },
      removeChild(child) { this.children = this.children.filter(item => item !== child); return child },
      insertBefore(child) { return this.appendChild(child) },
      addEventListener: (type, handler) => {
        if (typeof handler !== 'function') return
        if (!elListeners.has(type)) elListeners.set(type, new Set())
        elListeners.get(type).add(handler)
      },
      removeEventListener: (type, handler) => { elListeners.get(type)?.delete(handler) },
      dispatchEvent: event => {
        for (const handler of [...(elListeners.get(event?.type ?? '') ?? [])]) handler(event)
        return true
      },
      focus() {}, blur() {}, click() {},
      getBoundingClientRect: () => ({ x: 0, y: 0, top: 0, left: 0, right: 400, bottom: 400, width: 400, height: 400 }),
      querySelector: () => null,
      querySelectorAll: () => [],
      getContext: () => null,
      offsetWidth: 400, offsetHeight: 400, clientWidth: 400, clientHeight: 400,
    }
    el.addEventListener = addListener(elListeners)
    el.removeEventListener = removeListener(elListeners)
    if (String(tag).toLowerCase() === 'canvas') {
      const ctx = createContext2d()
      ctx.canvas = el
      el.getContext = () => ctx
      el.toDataURL = () => 'data:image/png;base64,'
    }
    return el
  }

  const elementById = id => {
    if (!elements.has(id)) {
      const seed = seeds.get(id) ?? { tag: 'div', attrs: {} }
      elements.set(id, createElement(seed.tag, seed))
    }
    return elements.get(id)
  }
  // Materialize every element that the static HTML declares with an id.
  for (const [id, seed] of seeds) {
    const el = createElement(seed.tag, seed)
    el.id = id
    elements.set(id, el)
  }

  const document = {
    getElementById: elementById,
    querySelector: selector => {
      if (typeof selector === 'string' && selector.startsWith('#')) return elementById(selector.slice(1))
      return null
    },
    querySelectorAll: () => [],
    getElementsByTagName: () => [],
    createElement: tag => createElement(tag),
    createTextNode: text => ({ textContent: text }),
    body: createElement('body'),
    documentElement: createElement('html'),
    head: createElement('head'),
    addEventListener: addListener(listeners.document),
    removeEventListener: removeListener(listeners.document),
    hidden: false,
    visibilityState: 'visible',
    readyState: 'complete',
    fonts: { ready: Promise.resolve(), add() {} },
    execCommand: () => true,
  }

  const window = {
    document,
    listeners: listeners.window,
    addEventListener: addListener(listeners.window),
    removeEventListener: removeListener(listeners.window),
    requestAnimationFrame: callback => { rafQueue.push(callback); return rafQueue.length },
    cancelAnimationFrame: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
    localStorage: { getItem: () => null, setItem() {}, removeItem() {}, clear() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {}, clear() {} },
    matchMedia: () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }),
    devicePixelRatio: 1,
    innerWidth: 800,
    innerHeight: 600,
    performance: { now: () => Date.now() },
    alert: () => {},
    confirm: () => true,
    prompt: () => null,
    rafQueue,
  }
  window.window = window
  window.self = window
  window.globalThis = window

  /**
   * Fire a DOM event on document + window (and body), like a real browser would.
   *
   * @param {string} type event type
   * @param {object} event event object
   * @returns {void}
   */
  const fire = (type, event) => {
    for (const bucket of [listeners.document, listeners.window]) {
      for (const handler of bucket.get(type) ?? []) {
        try {
          handler(event)
        } catch (error) {
          throw new Error(`事件 ${type} 的监听器抛出异常：${error?.message ?? error}`)
        }
      }
    }
  }

  return { window, document, fire, elementById }
}

/**
 * Find the restart control in the page source.
 *
 * @param {string} html page source
 * @returns {{ id?: string, text: string } | undefined} restart control
 */
function findRestartControl(html) {
  for (const match of html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/gi)) {
    const attrs = match[1] ?? ''
    const text = match[2].replace(/<[^>]+>/g, ' ').trim()
    const id = /\bid\s*=\s*"([^"]+)"/i.exec(attrs)?.[1]
    if (/\brestart\b|\breset\b|重新开始|重开|重玩|再来一局/i.test(`${id ?? ''} ${text}`)) return { id, text }
  }
  return undefined
}

/**
 * Create a fake keyboard event.
 *
 * @param {string} key `KeyboardEvent.key` value
 * @returns {object} event
 */
function keyEvent(key) {
  const keyCode = { ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, ' ': 32, p: 80, P: 80 }[key] ?? 0
  const event = {
    key, code: key, keyCode, which: keyCode, type: 'keydown',
    repeat: false, defaultPrevented: false,
    preventDefault() { event.defaultPrevented = true },
    stopPropagation() {},
  }
  return event
}

/**
 * Read the game state through the required hook, with a clear error if missing.
 *
 * @param {any} api `window.__snakeTest`
 * @returns {object} state
 */
function stateOf(api) {
  const state = api.state()
  if (state === null || typeof state !== 'object') throw new Error('__snakeTest.state() 没有返回对象')
  return state
}

/** Run the whole verification. */
function run(target) {
  const htmlPath = resolveHtml(target)
  const html = readFileSync(htmlPath, 'utf8')
  check('交付物是单个 index.html', true, htmlPath)

  // --- 1. DOM contract -----------------------------------------------------
  const seeds = parseElements(html)
  const hasCanvas = [...seeds.values()].some(seed => seed.tag === 'canvas') || /<canvas\b/i.test(html)
  check('有 <canvas> 画布', hasCanvas)
  check('有分数元素 #score', seeds.has('score'), seeds.has('score') ? '' : '缺少 id="score" 的元素')
  const restart = findRestartControl(html)
  check('有重新开始控件（button，text/id 含 重新开始/restart）', restart !== undefined,
    restart ? `${restart.id ?? '(no id)'} "${restart.text}"` : '没有找到重新开始按钮')
  const keyHandling = /addEventListener\(\s*['"]keydown['"]/.test(html) || /onkeydown\s*=/i.test(html)
  check('注册了键盘事件（keydown）', keyHandling)
  const mentionsPause = /暂停|pause/i.test(html)
  const mentionsOver = /结束|游戏结束|game\s*over/i.test(html)
  check('页面包含暂停与结束判定文案', mentionsPause && mentionsOver,
    `暂停=${mentionsPause} 结束=${mentionsOver}`)

  // --- 2. syntax -----------------------------------------------------------
  const scripts = extractScripts(html)
  check('没有外链 <script src>', scripts.external.length === 0, scripts.external.join(', '))
  check('有内联脚本', scripts.inline.length > 0)
  let compiled = 0
  for (const [index, code] of scripts.inline.entries()) {
    try {
      new vm.Script(code, { filename: `${path.basename(htmlPath)}#inline-${index + 1}` })
      compiled += 1
    } catch (error) {
      check(`内联脚本 #${index + 1} 语法正确`, false, error.message)
    }
  }
  check('全部内联脚本语法正确', compiled === scripts.inline.length, `${compiled}/${scripts.inline.length}`)

  // --- 3. execute in the stub DOM -----------------------------------------
  const dom = createDom(seeds)
  const sandbox = {
    window: dom.window,
    document: dom.document,
    console,
    setTimeout: dom.window.setTimeout,
    clearTimeout: dom.window.clearTimeout,
    setInterval: dom.window.setInterval,
    clearInterval: dom.window.clearInterval,
    requestAnimationFrame: dom.window.requestAnimationFrame,
    cancelAnimationFrame: dom.window.cancelAnimationFrame,
    localStorage: dom.window.localStorage,
    performance: dom.window.performance,
    navigator: { userAgent: 'verify-snake', language: 'zh-CN' },
    alert: dom.window.alert,
    Math,
    Date,
    JSON,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Promise,
  }
  sandbox.globalThis = sandbox
  sandbox.self = dom.window
  const context = vm.createContext(sandbox)

  let bootError
  for (const [index, code] of scripts.inline.entries()) {
    try {
      new vm.Script(code, { filename: `inline-${index + 1}` }).runInContext(context)
    } catch (error) {
      bootError = error
      break
    }
  }
  check('页面脚本在 DOM 桩里能执行（无运行时异常）', bootError === undefined, bootError?.message ?? '')

  const api = dom.window.__snakeTest
  const apiOk = check('暴露测试挂点 window.__snakeTest = { state, step, placeFood }',
    api !== undefined && typeof api.state === 'function' && typeof api.step === 'function' && typeof api.placeFood === 'function')
  if (!apiOk || bootError !== undefined) return finish(htmlPath)

  // --- 4. play the game ----------------------------------------------------
  const press = key => dom.fire('keydown', keyEvent(key))

  let s0
  try {
    s0 = stateOf(api)
  } catch (error) {
    check('__snakeTest.state() 可用', false, error.message)
    return finish(htmlPath)
  }
  check('__snakeTest.state() 返回完整状态',
    Array.isArray(s0.snake) && s0.snake.length >= 2 && s0.food !== null && typeof s0.food === 'object' &&
    typeof s0.score === 'number' && typeof s0.over === 'boolean' && typeof s0.direction === 'string',
    JSON.stringify(s0).slice(0, 200))

  // 4a. eating grows the snake and scores.
  const head = s0.snake[0]
  const delta = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] }[s0.direction] ?? [1, 0]
  const eatTarget = { x: head.x + delta[0], y: head.y + delta[1] }
  let eatOk = false
  try {
    api.placeFood(eatTarget.x, eatTarget.y)
    api.step()
    const after = stateOf(api)
    eatOk = after.score === s0.score + 1 && after.snake.length === s0.snake.length + 1 &&
      after.snake[0].x === eatTarget.x && after.snake[0].y === eatTarget.y
    check('吃到食物：分数 +1 且蛇身变长', eatOk,
      `score ${s0.score}→${after.score}, len ${s0.snake.length}→${after.snake.length}`)
  } catch (error) {
    check('吃到食物：分数 +1 且蛇身变长', false, error.message)
  }

  // 4b. a direction key changes the heading and the snake follows it.
  const turn = s0.direction === 'down' || s0.direction === 'up' ? 'ArrowLeft' : 'ArrowDown'
  const turnDir = turn === 'ArrowLeft' ? 'left' : 'down'
  let turnOk = false
  try {
    press(turn)
    const beforeTurn = stateOf(api)
    api.step()
    const afterTurn = stateOf(api)
    const headBefore = beforeTurn.snake[0]
    const headAfter = afterTurn.snake[0]
    const [dx, dy] = turnDir === 'left' ? [-1, 0] : [0, 1]
    turnOk = afterTurn.direction === turnDir && headAfter.x === headBefore.x + dx && headAfter.y === headBefore.y + dy
    check('方向键改变朝向并驱动蛇移动', turnOk,
      `${turn} → direction=${afterTurn.direction}, head (${headBefore.x},${headBefore.y})→(${headAfter.x},${headAfter.y})`)
  } catch (error) {
    check('方向键改变朝向并驱动蛇移动', false, error.message)
  }

  // 4c. a 180° key is ignored: no reverse, no self-kill.
  try {
    const beforeReverse = stateOf(api)
    const opposite = { left: 'ArrowRight', right: 'ArrowLeft', up: 'ArrowDown', down: 'ArrowUp' }[beforeReverse.direction]
    press(opposite)
    api.step()
    const afterReverse = stateOf(api)
    const sameDir = afterReverse.direction === beforeReverse.direction
    const alive = afterReverse.over === false
    const noShrink = afterReverse.snake.length >= beforeReverse.snake.length
    check('反向键被忽略（不自杀）', sameDir && alive && noShrink,
      `direction ${beforeReverse.direction}→${afterReverse.direction}, over=${afterReverse.over}`)
  } catch (error) {
    check('反向键被忽略（不自杀）', false, error.message)
  }

  // 4d. pause freezes the snake, resume releases it.
  try {
    press('p')
    const paused = stateOf(api)
    const headPaused = paused.snake[0]
    api.step()
    const stillPaused = stateOf(api)
    const frozen = paused.paused === true && stillPaused.snake[0].x === headPaused.x && stillPaused.snake[0].y === headPaused.y
    press('p')
    const resumed = stateOf(api)
    check('暂停冻结、再按继续', frozen && resumed.paused === false,
      `paused=${paused.paused}, 冻结=${stillPaused.snake[0].x === headPaused.x && stillPaused.snake[0].y === headPaused.y}, resumed=${resumed.paused}`)
  } catch (error) {
    check('暂停冻结、再按继续', false, error.message)
  }

  // 4e. restart resets score and snake.
  try {
    const restartEl = restart?.id !== undefined ? dom.elementById(restart.id) : dom.elementById('restart')
    const clicked = restartEl !== undefined
    const event = { type: 'click', target: restartEl, preventDefault() {}, stopPropagation() {} }
    restartEl?.dispatchEvent?.(event)
    dom.fire('click', event)
    const after = stateOf(api)
    check('重新开始：分数归零、蛇恢复初始长度、未结束',
      clicked && after.score === 0 && after.over === false && after.snake.length === s0.snake.length,
      `score=${after.score}, len=${after.snake.length}, over=${after.over}`)
  } catch (error) {
    check('重新开始：分数归零、蛇恢复初始长度、未结束', false, error.message)
  }

  // 4f. walking into a wall ends the game.
  try {
    let state = stateOf(api)
    const pressFor = next => {
      if (next.direction !== 'right') press('ArrowRight')
    }
    pressFor(state)
    let steps = 0
    let finale = null
    while (steps < 200) {
      api.step()
      steps += 1
      finale = stateOf(api)
      if (finale.over === true) break
    }
    const scoreText = String(dom.elementById('score').textContent ?? '')
    check('撞墙判定游戏结束', finale?.over === true, `走了 ${steps} 步后 over=${finale?.over}`)
    check('结束状态写回分数元素', scoreText.trim() !== '', `#score="${scoreText}"`)
  } catch (error) {
    check('撞墙判定游戏结束', false, error.message)
  }

  return finish(htmlPath)
}

/**
 * Print the report and return the process exit code.
 *
 * @param {string} htmlPath verified file
 * @returns {number} exit code
 */
function finish(htmlPath) {
  const failed = checks.filter(item => !item.ok)
  const payload = {
    ok: failed.length === 0,
    file: htmlPath,
    passed: checks.length - failed.length,
    total: checks.length,
    checks,
  }
  if (process.argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
    return payload.ok ? 0 : 1
  }
  if (!process.argv.includes('--quiet')) {
    console.log(`贪吃蛇无头验收：${htmlPath}`)
    for (const item of checks) console.log(`  ${item.ok ? '✓' : '✗'} ${item.name}${item.detail === '' ? '' : `  — ${item.detail}`}`)
  }
  console.log(`${failed.length === 0 ? 'PASS' : 'FAIL'} ${checks.length - failed.length}/${checks.length}`)
  return failed.length === 0 ? 0 : 1
}

let target = ''
for (const arg of process.argv.slice(2)) {
  if (!arg.startsWith('--')) { target = arg; break }
}
if (target === '') {
  console.error('用法：node scripts/verify-snake.mjs <目录或 index.html> [--json] [--quiet]')
  process.exit(2)
}
try {
  process.exit(run(target))
} catch (error) {
  console.error(`✗ 验收无法进行：${error?.message ?? error}`)
  process.exit(2)
}
