/**
 * clock-status.test.mjs — the panel must never make a paused company look
 * broken: the clock card and the overview render the automation state as
 * "waiting for tasks", "paused", "running" or "stopped" (both languages).
 *
 * This is the cheap version of "open http://127.0.0.1:3912 and look": the real
 * `client.js` components are rendered through the DOM-free React stub and the
 * result tree is walked for the exact text and markers a user would see.
 */
import assert from 'node:assert/strict'
import test from 'node:test'

/**
 * A minimal React good enough to render function components (same stub as
 * render.test.mjs; the shared helpers' stub is inert on purpose).
 *
 * @returns {object} React stub
 */
function fakeReact() {
  return {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat(Infinity) }
    },
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {},
    useMemo: factory => factory(),
    useRef: value => ({ current: value }),
    useCallback: fn => fn,
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  }
}

/** Load the client bundle with the render-capable React stub. */
async function loadRenderClient() {
  let captured
  globalThis.window = {
    __ModuleLoader__: { load(definition) { captured = definition.factory(name => (name === 'react' ? fakeReact() : undefined)) } },
  }
  await import(`../client.js?render=${Date.now()}`)
  if (captured === undefined) throw new Error('client.js did not call window.__ModuleLoader__.load')
  return captured
}

const client = await loadRenderClient()
const { ClockStatus, OverviewPage } = client.__test.pages
const { clockStatusOf, TEXT } = client.__test

/**
 * Render one node tree into plain text + tag inventory (same walker contract as
 * render.test.mjs).
 *
 * @param {unknown} node React element, string, or array
 * @param {object[]} [acc] accumulator
 * @returns {{ text: string, tags: object[] }} render
 */
function render(node, acc = { text: [], tags: [] }) {
  if (node === null || node === undefined || node === false || node === true) return acc
  if (Array.isArray(node)) {
    for (const item of node) render(item, acc)
    return acc
  }
  if (typeof node === 'string' || typeof node === 'number') {
    acc.text.push(String(node))
    return acc
  }
  const { type, props, children } = node
  const attrs = { ...props }
  delete attrs.children
  if (typeof type === 'function') {
    render(type({ ...props, children }), acc)
    return acc
  }
  acc.tags.push({ tag: String(type), className: typeof props?.className === 'string' ? props.className : '', attrs })
  render(children, acc)
  return acc
}

/** One clock snapshot in one state. */
function clockValue(overrides = {}) {
  return {
    running: true,
    paused: false,
    pauseReason: null,
    waitingForTasks: false,
    now: { date: '2026-01-06', time: '08:00', phase: 'working' },
    ...overrides,
  }
}

test('the clock card renders "waiting for tasks" for the automation pause (zh)', () => {
  const out = render({ type: ClockStatus, props: { value: clockValue({ paused: true, pauseReason: 'waiting-for-tasks', waitingForTasks: true, now: { phase: 'off' } }), lang: 'zh' }, children: [] })
  const text = out.text.join(' ')
  assert.match(text, /等待任务/, 'the automation pause must say 等待任务')
  assert.match(text, /新任务或客户消息到达后自动恢复/, 'the hint must explain what unblocks the company')
  const marker = out.tags.find(tag => tag.attrs?.['data-clock-status'])
  assert.equal(marker.attrs['data-clock-status'], 'waiting')
})

test('the clock card renders "waiting for tasks" for the automation pause (en)', () => {
  const out = render({ type: ClockStatus, props: { value: clockValue({ paused: true, pauseReason: 'waiting-for-tasks', waitingForTasks: true, now: { phase: 'off' } }), lang: 'en' }, children: [] })
  const text = out.text.join(' ')
  assert.match(text, /Waiting for tasks/)
  assert.match(text, /new work arrives/)
})

test('the clock card renders a manual pause as paused, not waiting', () => {
  const out = render({ type: ClockStatus, props: { value: clockValue({ paused: true, pauseReason: 'manual', now: { phase: 'off' } }), lang: 'zh' }, children: [] })
  const text = out.text.join(' ')
  assert.match(text, /已暂停/)
  assert.doesNotMatch(text, /等待任务/, 'a manual pause must not claim it is waiting for tasks')
  assert.equal(out.tags.find(tag => tag.attrs?.['data-clock-status']).attrs['data-clock-status'], 'paused')
})

test('the clock card renders a running company as running (zh + en)', () => {
  const zh = render({ type: ClockStatus, props: { value: clockValue(), lang: 'zh' }, children: [] })
  assert.match(zh.text.join(' '), /运行中/)
  assert.equal(zh.tags.find(tag => tag.attrs?.['data-clock-status']).attrs['data-clock-status'], 'running')
  const en = render({ type: ClockStatus, props: { value: clockValue(), lang: 'en' }, children: [] })
  assert.match(en.text.join(' '), /Running/)
})

test('the clock card renders a stopped clock as stopped', () => {
  const out = render({ type: ClockStatus, props: { value: clockValue({ running: false, now: { phase: 'off' } }), lang: 'zh' }, children: [] })
  assert.match(out.text.join(' '), /已停止/)
  assert.equal(out.tags.find(tag => tag.attrs?.['data-clock-status']).attrs['data-clock-status'], 'stopped')
})

test('clockStatusOf maps every clock state to a clear status', () => {
  assert.equal(clockStatusOf({ running: true, paused: true, pauseReason: 'waiting-for-tasks' }).key, 'waiting')
  assert.equal(clockStatusOf({ running: true, paused: true, waitingForTasks: true }).key, 'waiting')
  assert.equal(clockStatusOf({ running: true, paused: true, pauseReason: 'manual' }).key, 'paused')
  assert.equal(clockStatusOf({ running: true, paused: false }).key, 'running')
  assert.equal(clockStatusOf({ running: false, paused: false }).key, 'stopped')
  // Back-compat: the reason alone is enough even without the flag.
  assert.equal(clockStatusOf({ running: true, paused: true, pauseReason: 'waiting-for-tasks' }).tone, 'warn')
})

test('the overview page surfaces the company state, so a paused company is never silent', () => {
  const snapshot = {
    counts: {},
    company: {
      name: 'AgentSoftware',
      day: 2,
      episode: { id: 'ep-1', projectDay: 2, dayIndex: 7, label: '项目第 2 天（dayIndex=7）' },
      tasks: { counts: { in_progress: 0, done: 0, stale: 0, failed: 0, total: 0 }, delivered: 0, rows: [] },
      employees: [],
      computers: { loaded: true, backends: [], instances: [] },
      notes: { loaded: true, total: 0, byRole: [] },
      activity: [],
      errors: [],
    },
    services: [{
      service: 'companyClock',
      entryId: 'agent-software-clock',
      present: true,
      ok: true,
      zh: '公司时钟',
      en: 'Company clock',
      value: clockValue({ paused: true, pauseReason: 'waiting-for-tasks', waitingForTasks: true, now: { phase: 'off' } }),
    }],
  }
  const out = render({
    type: OverviewPage,
    props: {
      snapshot,
      description: {},
      t: TEXT.zh,
      lang: 'zh',
      call: () => Promise.resolve({}),
      onSaved: () => {},
      onConflict: () => {},
      onAction: () => {},
      onRefresh: () => {},
      onHide: () => {},
      onLoadMore: () => {},
    },
    children: [],
  })
  const text = out.text.join(' ')
  assert.match(text, /等待任务/, 'the overview must show the waiting state at a glance')
})

test('fix 3: the panel explains a fast-forward run with 正在快进（无任务）', () => {
  const value = clockValue({
    paused: true,
    pauseReason: 'waiting-for-tasks',
    waitingForTasks: true,
    now: { phase: 'off' },
    autoSkip: { streak: 3, streakFrom: '2026-12-04' },
    autoPause: { enabled: true },
  })
  const zh = render({ type: ClockStatus, props: { value, lang: 'zh' }, children: [] })
  const zhText = zh.text.join(' ')
  assert.match(zhText, /正在快进（无任务）/, 'the fast-forward indicator must be on screen')
  assert.match(zhText, /已连续跳过 3 个空闲日/, 'the skipped-day count must be on screen')
  assert.match(zhText, /先生成当日日终总结/, 'the summary-first behaviour must be explained')
  // The three-state rendering stays intact next to the new indicator.
  assert.match(zhText, /等待任务/)
  assert.equal(zh.tags.find(tag => tag.attrs?.['data-clock-status']).attrs['data-clock-status'], 'waiting')
  assert.ok(zh.tags.some(tag => tag.attrs?.['data-clock-fastforward'] === '1'), 'the chip must be machine-findable')

  const en = render({ type: ClockStatus, props: { value, lang: 'en' }, children: [] })
  const enText = en.text.join(' ')
  assert.match(enText, /Fast-forwarding \(no tasks\)/)
  assert.match(enText, /Skipped 3 idle day/)
})

test('fix 3: no fast-forward chip outside a run', () => {
  const out = render({ type: ClockStatus, props: { value: clockValue(), lang: 'zh' }, children: [] })
  assert.doesNotMatch(out.text.join(' '), /正在快进/)
  assert.equal(out.tags.some(tag => tag.attrs?.['data-clock-fastforward'] === '1'), false)
})

test('fix 4: the panel narrates resume-then-waiting with visible reasons', () => {
  const value = clockValue({
    paused: true,
    pauseReason: 'waiting-for-tasks',
    waitingForTasks: true,
    now: { phase: 'off' },
    autoSkip: { streak: 1, streakFrom: '2026-12-04' },
    autoPause: {
      enabled: true,
      previousTransition: {
        atVirtual: '2026-12-05T08:00:00',
        from: 'waiting-for-tasks',
        to: 'running',
        reason: 'work-arrival',
        source: 'client',
      },
      lastTransition: {
        atVirtual: '2026-12-06T08:00:00',
        from: 'running',
        to: 'waiting-for-tasks',
        reason: 'day-start-empty-queue',
      },
    },
  })
  const out = render({ type: ClockStatus, props: { value, lang: 'zh' }, children: [] })
  const text = out.text.join(' ')
  // The whole story reads as designed behaviour, not as a bug.
  assert.match(text, /2026-12-05 08:00 等待任务 → 运行中（新任务\/客户消息到达）/)
  assert.match(text, /2026-12-06 08:00 运行中 → 等待任务（上班时任务队列没有待办任务）/)
  const markers = out.tags.filter(tag => tag.attrs?.['data-clock-transition'])
  assert.deepEqual(markers.map(tag => tag.attrs['data-clock-transition']), ['work-arrival', 'day-start-empty-queue'])

  const en = render({ type: ClockStatus, props: { value, lang: 'en' }, children: [] })
  assert.match(en.text.join(' '), /Waiting for tasks → Running（new work arrived）/)
})
