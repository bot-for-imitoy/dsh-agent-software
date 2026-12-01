/**
 * render.test.mjs — render the panel's browser bundle in Node with a DOM-free
 * React stub, and assert what a user would actually see.
 *
 * The first trial only proved "the Host serves HTML". This test loads the real
 * `client.js` through its module loader, renders the company/roster
 * components with a snapshot fixture, and walks the returned element tree. It
 * is the cheap version of "open the panel and look": no browser, no screenshot,
 * and it can assert things a screenshot cannot (`stale` and `done` must not
 * share a class or a label).
 */
import assert from 'node:assert/strict'
import test from 'node:test'

/**
 * A minimal React good enough to render function components.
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
async function loadClient() {
  let captured
  globalThis.window = {
    __ModuleLoader__: { load(definition) { captured = definition.factory(name => (name === 'react' ? fakeReact() : undefined)) } },
  }
  await import(`../client.js?render=${Date.now()}`)
  if (captured === undefined) throw new Error('client.js did not call window.__ModuleLoader__.load')
  return captured
}

const client = await loadClient()
const pages = client.__test.pages
const TEXT = client.__test.TEXT

/**
 * Render one node tree into plain text + tag/class inventory.
 *
 * @param {unknown} node React element, string, or array
 * @param {object[]} [acc] accumulator
 * @returns {{ text: string[], tags: { tag: string, className: string, attrs: Record<string, unknown> }[] }} render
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
  acc.tags.push({
    tag: String(type),
    className: typeof props?.className === 'string' ? props.className : '',
    attrs,
  })
  render(children, acc)
  return acc
}

/** Build a snapshot fixture shaped like the Host's company view. */
function snapshotFixture() {
  return {
    counts: {},
    company: {
      name: 'AgentSoftware',
      day: 2,
      dayDate: '2026-12-02',
      ageDays: 1,
      episode: { id: 'ep-1', projectDay: 2, dayIndex: 7, label: '项目第 2 天（dayIndex=7）' },
      tasks: {
        counts: { in_progress: 1, done: 1, stale: 1, failed: 0, total: 3 },
        delivered: 1,
        staleAfterHours: 2,
        rows: [
          { id: 'task-1', roleId: 'frontend_dev_1', roleName: '前端开发', title: '实现贪吃蛇', status: 'done', completedVirtual: '2026-12-01T08:14:00', staleAt: null, startedVirtual: '2026-12-01T08:03:00' },
          { id: 'task-2', roleId: 'qa_engineer', roleName: '测试', title: '独立验收', status: 'stale', completedVirtual: null, staleAt: '2026-12-01T10:20:00', startedVirtual: '2026-12-01T08:10:00' },
          { id: 'task-3', roleId: 'business_analyst', roleName: '产品经理', title: '写需求', status: 'in_progress', completedVirtual: null, staleAt: null, startedVirtual: '2026-12-01T08:00:00' },
        ],
      },
      employees: [
        { id: 'business_analyst', name: '产品经理', title: '业务分析师', state: 'idle', retired: false, templateId: 'business_analyst', currentTask: { title: '写需求' }, notes: { loaded: true, count: 0, recent: [] }, todos: { loaded: true, open: 0, items: [] }, journal: { loaded: true, entries: [] }, computer: null, model: { provider: 'new-api', model: 'mimo-v2.6-pro' }, lastActivity: null },
        { id: 'frontend_dev_1', name: '前端开发', title: '前端工程师', state: 'working', retired: false, templateId: 'frontend_dev_1', currentTask: { title: '实现贪吃蛇' }, notes: { loaded: true, count: 1, recent: [] }, todos: { loaded: true, open: 2, items: [] }, journal: { loaded: true, entries: [] }, computer: null, model: { provider: 'new-api', model: 'mimo-v2.6-pro' }, lastActivity: null },
        { id: 'qa_engineer', name: '测试', title: '质量工程师', state: 'idle', retired: false, templateId: 'qa_engineer', currentTask: null, notes: { loaded: true, count: 0, recent: [] }, todos: { loaded: true, open: 0, items: [] }, journal: { loaded: true, entries: [] }, computer: null, model: { provider: 'new-api', model: 'mimo-v2.6-pro' }, lastActivity: null },
      ],
      computers: { loaded: true, backends: [], instances: [], priority: [] },
      notes: { loaded: true, total: 1, byRole: [] },
      activity: [],
      errors: [],
    },
  }
}

test('the client bundle exposes the company/tasks/roster pages for rendering', () => {
  for (const name of ['CompanyTasksCard', 'TaskStatus', 'EmployeeRoster', 'OverviewPage', 'RolesPage']) {
    assert.equal(typeof pages[name], 'function', `${name} must be exported for render tests`)
  }
  assert.equal(typeof TEXT.zh.tasks, 'string')
  assert.equal(typeof TEXT.en.tasks, 'string')
})

test('the panel renders the company name, the virtual day, the roster and the tasks', () => {
  const snapshot = snapshotFixture()
  const company = snapshot.company
  const zh = TEXT.zh

  const tasksView = render({ type: pages.CompanyTasksCard, props: { company, t: zh }, children: [] })
  const taskText = tasksView.text.join(' | ')
  assert.match(taskText, /AgentSoftware/, 'company name must be on screen')
  assert.match(taskText, /项目第 2 天（dayIndex=7）/, 'both timelines are shown together, never as one number')
  assert.match(taskText, /实现贪吃蛇/, 'task titles must render')
  assert.match(taskText, /已完成/, 'done label')
  assert.match(taskText, /超时未收口/, 'stale label')
  assert.match(taskText, /已交付 1/, 'only done counts as delivered')
  assert.match(taskText, /超时未收口 1/)

  const classes = tasksView.tags.map(tag => tag.className).join(' ')
  assert.match(classes, /asp-status-done/)
  assert.match(classes, /asp-status-stale/)
  assert.match(classes, /asp-row-stale/, 'a stale row is visually marked')

  const roster = render({ type: pages.EmployeeRoster, props: { company, t: zh }, children: [] })
  const rosterText = roster.text.join(' | ')
  for (const name of ['产品经理', '前端开发', '测试']) {
    assert.match(rosterText, new RegExp(name), `${name} must be in the roster`)
  }
  assert.match(rosterText, /frontend_dev_1/, 'role ids stay visible')
})

test('done and stale are distinguishable: different class, different label, stale excluded from delivered', () => {
  const zh = TEXT.zh
  const done = render({ type: pages.TaskStatus, props: { status: 'done', t: zh }, children: [] })
  const stale = render({ type: pages.TaskStatus, props: { status: 'stale', t: zh }, children: [] })
  const open = render({ type: pages.TaskStatus, props: { status: 'in_progress', t: zh }, children: [] })
  const doneClass = done.tags[0].className
  const staleClass = stale.tags[0].className
  assert.notEqual(doneClass, staleClass)
  assert.match(doneClass, /asp-status-done/)
  assert.match(staleClass, /asp-status-stale/)
  assert.notEqual(done.text.join(''), stale.text.join(''))
  assert.equal(open.text.join(''), zh.tasksOpen)

  const en = render({ type: pages.CompanyTasksCard, props: { company: snapshotFixture().company, t: TEXT.en }, children: [] })
  const enText = en.text.join(' | ')
  assert.match(enText, /Delivered 1/)
  assert.match(enText, /Timed out/)
})

test('an unknown clock renders a placeholder instead of day 0', () => {
  const company = { ...snapshotFixture().company, day: null, episode: null }
  const view = render({ type: pages.CompanyTasksCard, props: { company, t: TEXT.zh }, children: [] })
  const text = view.text.join(' | ')
  assert.doesNotMatch(text, /第 0 天/)
  assert.doesNotMatch(text, /第 null 天/)
  assert.match(text, /AgentSoftware/)
})
