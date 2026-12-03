/**
 * activity.test.mjs — event stream aggregation: categories, dedup, paging.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CATEGORIES, categoryOfTool, countsOf, cursorOf, mergeEntries, pageEvents,
  parseToolArgs, sameMessage, sessionEventsToEntries, storeRecordsToEntries, truncateBody,
} from '../lib/activity.js'

const T = 1796203625447 // a real epoch-ms stamp from the CEO trial log

test('category sets: speech acts, thinking, and everything else', () => {
  assert.equal(categoryOfTool('talk'), 'dialogue')
  assert.equal(categoryOfTool('assign_task'), 'dialogue')
  assert.equal(categoryOfTool('talk_group'), 'dialogue')
  assert.equal(categoryOfTool('remember'), 'thinking')
  assert.equal(categoryOfTool('complete_task'), 'tool')
  assert.equal(categoryOfTool('bash'), 'tool')
  assert.equal(categoryOfTool('note_write'), 'tool')
  assert.deepEqual(CATEGORIES, ['dialogue', 'thinking', 'tool'])
})

test('truncateBody reports the original length', () => {
  assert.deepEqual(truncateBody('hello', 10), { body: 'hello', bodyChars: 5 })
  const cut = truncateBody('x'.repeat(30), 10)
  assert.equal(cut.body, `${'x'.repeat(10)}…`)
  assert.equal(cut.bodyChars, 30)
  assert.deepEqual(truncateBody(null, 10), { body: null, bodyChars: 0 })
})

test('parseToolArgs tolerates junk', () => {
  assert.deepEqual(parseToolArgs('{"to":"CFO","message":"hi"}'), { to: 'CFO', message: 'hi' })
  assert.deepEqual(parseToolArgs('not json'), {})
  assert.deepEqual(parseToolArgs('[1,2]'), {})
})

test('sameMessage needs enough overlap to call two texts equal', () => {
  assert.equal(sameMessage('abc', 'abc'), true)
  assert.equal(sameMessage('short', 'short but longer'), false) // < 40 chars
  const long = '这是一个很长的消息文本，用来验证去重规则里的包含关系是否生效。这里再补充一些字符，确保超过四十个字符的最小重叠阈值。'
  assert.equal(sameMessage(long, `${long}（续）`), true)
})

test('session events map to the three bubble categories', () => {
  const events = [
    { type: 'session', seq: 1, time: T },
    { type: 'user/message', seq: 2, time: T, data: { content: [{ type: 'text', text: '给 COO 拆任务' }] } },
    {
      type: 'assistant/message', seq: 3, time: T + 1000,
      data: { message: { content: [
        { type: 'reasoning', text: '先看任务列表。' },
        { type: 'text', text: '我先盘点任务。' },
        { type: 'tool-call', id: 'call-1', name: 'talk', arguments: '{"to":"COO","message":"请拆解任务"}' },
        { type: 'tool-call', id: 'call-2', name: 'remember', arguments: '{"text":"预算基线已核定"}' },
        { type: 'tool-call', id: 'call-3', name: 'bash', arguments: '{"command":"ls"}' },
      ] } },
    },
    { type: 'tool/result', seq: 4, time: T + 2000, data: { message: { toolCallId: 'call-3', content: [{ type: 'text', text: 'ok files' }], isError: false } } },
    { type: 'tool/result', seq: 5, time: T + 2100, data: { message: { toolCallId: 'call-2', content: [{ type: 'text', text: 'saved' }], isError: true } } },
    { type: 'step/start', seq: 6, time: T },
    { type: 'tool/call', seq: 7, time: T + 3000, data: { callId: 'call-4', name: 'complete_task', arguments: '{"taskId":"task-1","result":"done"}' } },
    { type: 'tool/result', seq: 8, time: T + 3100, data: { message: { toolCallId: 'call-4', content: [{ type: 'text', text: '✓' }], isError: false } } },
  ]
  const entries = sessionEventsToEntries(events, { roleId: 'CEO' })
  const byId = new Map(entries.map(item => [item.id, item]))
  assert.equal(entries.filter(item => item.kind === 'user-message').length, 1)
  const speech = entries.find(item => item.kind === 'speech')
  assert.equal(speech.category, 'dialogue')
  assert.equal(speech.direction, 'out')
  const reasoning = entries.find(item => item.kind === 'reasoning')
  assert.equal(reasoning.category, 'thinking')
  const talk = byId.get('s:call:call-1')
  assert.equal(talk.category, 'dialogue')
  assert.equal(talk.body, '请拆解任务')
  assert.equal(talk.to, 'COO')
  const remember = byId.get('s:call:call-2')
  assert.equal(remember.category, 'thinking')
  assert.equal(remember.body, '预算基线已核定')
  assert.equal(remember.tool.ok, false) // folded error result
  const bash = byId.get('s:call:call-3')
  assert.equal(bash.category, 'tool')
  assert.equal(bash.tool.result, 'ok files')
  assert.equal(bash.tool.ok, true)
  const orphan = byId.get('s:call:call-4')
  assert.equal(orphan.category, 'tool')
  assert.equal(orphan.meta.taskId, 'task-1')
  // Infrastructure events (step/start) never become bubbles.
  assert.equal(entries.some(item => item.at === new Date(T).toISOString() && item.kind === 'tool-call' && item.id.startsWith('s:6')), false)
})

test('store records map to dialogue, thinking and tool fallback', () => {
  const records = {
    inbox: [
      { id: 'msg-1', kind: 'talk', from: 'CFO', to: 'CEO', at: '2026-12-02T09:29:50.436Z', atVirtual: '2026-12-07T10:29:00', body: '预算基线报批', title: '来自 Qian Cai 的消息' },
      { kind: 'task', at: '2026-12-02T09:27:46.158Z', body: 'README 转 HTML', title: '内部工具' },
    ],
    client: [
      { id: 'req-1', kind: 'talk', from: 'client', to: 'CEO', at: '2026-12-02T10:00:00.000Z', message: '请复核' },
      { id: 'req-2', kind: 'talk', from: 'CEO', to: 'client', at: '2026-12-02T10:01:00.000Z', message: '已复核' },
      { id: 'req-3', kind: 'talk', from: 'COO', to: 'HR', at: '2026-12-02T10:02:00.000Z', message: '与本员工无关' },
    ],
    memory: [{ id: 'mem-1', at: '2026-12-02T10:07:47.863Z', text: '平台权限边界', tags: ['平台权限'] }],
    tasks: [{ id: 'task-1', title: '内部工具', status: 'done', createdAt: '2026-12-02T09:27:46.158Z', result: '交付完成' }],
  }
  const entries = storeRecordsToEntries(records, { roleId: 'CEO' })
  const inbox = entries.find(item => item.id === 'store:inbox:msg-1')
  assert.equal(inbox.category, 'dialogue')
  assert.equal(inbox.direction, 'in')
  assert.equal(inbox.from, 'CFO')
  assert.equal(inbox.atVirtual, '2026-12-07 10:29')
  // kind=task with no `from` is a human assignment.
  assert.equal(entries.find(item => item.title === '内部工具' && item.kind === 'inbox').from, 'human')
  // Client channel: only this employee's edges survive.
  assert.equal(entries.filter(item => item.kind === 'client').length, 2)
  const memory = entries.find(item => item.id === 'store:memory:mem-1')
  assert.equal(memory.category, 'thinking')
  const task = entries.find(item => item.id === 'store:task:task-1')
  assert.equal(task.category, 'tool')
  assert.equal(task.tool.result, 'done')
  assert.equal(task.tool.ok, true)
})

test('mergeEntries drops duplicate wake deliveries (store record wins)', () => {
  const session = sessionEventsToEntries([
    { type: 'user/message', seq: 2, time: T, data: { content: [{ type: 'text', text: '【CFO·预算基线报批】盘点结论：公司当前无任何预算台账，请核定。' }] } },
    { type: 'assistant/message', seq: 3, time: T + 5000, data: { message: { content: [{ type: 'text', text: '收到，我来核定。' }] } } },
  ], { roleId: 'CEO' })
  const store = storeRecordsToEntries({
    inbox: [{ id: 'msg-9', kind: 'talk', from: 'CFO', to: 'CEO', at: new Date(T).toISOString(), body: '【CFO·预算基线报批】盘点结论：公司当前无任何预算台账，请核定。' }],
  }, { roleId: 'CEO' })
  const merged = mergeEntries(session, store)
  assert.equal(merged.filter(item => item.kind === 'user-message').length, 0)
  const inbox = merged.find(item => item.kind === 'inbox')
  assert.equal(inbox.from, 'CFO')
  assert.equal(merged.length, 2)
})

test('mergeEntries drops duplicate memory records (session call wins)', () => {
  const session = sessionEventsToEntries([
    { type: 'assistant/message', seq: 3, time: T, data: { message: { content: [
      { type: 'tool-call', id: 'call-1', name: 'remember', arguments: '{"text":"平台权限边界：角色会话调用 hire_role 一律被拒"}' },
    ] } } },
  ], { roleId: 'CEO' })
  const store = storeRecordsToEntries({
    memory: [{ id: 'mem-1', at: new Date(T).toISOString(), text: '平台权限边界：角色会话调用 hire_role 一律被拒' }],
  }, { roleId: 'CEO' })
  const merged = mergeEntries(session, store)
  assert.equal(merged.length, 1)
  assert.equal(merged[0].kind, 'tool-call')
  assert.equal(merged[0].category, 'thinking')
})

test('mergeEntries folds task records into matching assign/complete calls', () => {
  const session = sessionEventsToEntries([
    { type: 'tool/call', seq: 2, time: T, data: { callId: 'c1', name: 'complete_task', arguments: '{"taskId":"task-1","result":"交付完成"}' } },
  ], { roleId: 'CEO' })
  const store = storeRecordsToEntries({
    tasks: [{ id: 'task-1', title: '内部工具', status: 'done', createdAt: '2026-12-02T09:27:46.158Z', result: '交付完成', artifacts: ['client/tools/readme.html'] }],
  }, { roleId: 'CEO' })
  const merged = mergeEntries(session, store)
  assert.equal(merged.length, 1)
  assert.equal(merged[0].kind, 'tool-call')
  assert.equal(merged[0].meta.task.status, 'done')
  assert.deepEqual(merged[0].meta.task.artifacts, ['client/tools/readme.html'])
})

test('mergeEntries keeps task records that no call covers', () => {
  const store = storeRecordsToEntries({
    tasks: [{ id: 'task-9', title: '无会话记录的任务', status: 'stale', createdAt: '2026-12-02T09:27:46.158Z' }],
  }, { roleId: 'CEO' })
  const merged = mergeEntries([], store)
  assert.equal(merged.length, 1)
  assert.equal(merged[0].kind, 'task')
})

test('merged stream sorts newest first and counts by category', () => {
  const merged = mergeEntries(
    [{ id: 'a', at: '2026-12-02T09:00:00.000Z', category: 'dialogue', kind: 'speech' }],
    [
      { id: 'b', at: '2026-12-02T10:00:00.000Z', category: 'thinking', kind: 'memory' },
      { id: 'c', at: '2026-12-02T09:00:00.000Z', category: 'tool', kind: 'task' },
    ],
  )
  assert.deepEqual(merged.map(item => item.id), ['b', 'c', 'a'])
  assert.deepEqual(countsOf(merged), { dialogue: 1, thinking: 1, tool: 1, total: 3 })
})

test('pageEvents pages newest first with a stable cursor', () => {
  const events = []
  for (let index = 0; index < 5; index += 1) {
    events.push({ id: `e${index}`, at: new Date(T + index * 1000).toISOString(), category: 'tool', kind: 'task' })
  }
  events.reverse() // newest first, e4 … e0
  const first = pageEvents(events, null, 2)
  assert.deepEqual(first.page.map(item => item.id), ['e4', 'e3'])
  assert.equal(first.nextCursor, cursorOf(first.page[1]))
  const second = pageEvents(events, first.nextCursor, 2)
  assert.deepEqual(second.page.map(item => item.id), ['e2', 'e1'])
  const third = pageEvents(events, second.nextCursor, 2)
  assert.deepEqual(third.page.map(item => item.id), ['e0'])
  assert.equal(third.nextCursor, null)
  const beyond = pageEvents(events, cursorOf(events[events.length - 1]), 2)
  assert.deepEqual(beyond.page, [])
  assert.equal(beyond.nextCursor, null)
})
