/**
 * assign-task.test.mjs — `assign_task`, the human-session dispatch tool.
 *
 * Before this tool, the only model-facing way to give work to a role was
 * `talk`/`todo_add`, both of which require a role identity (`E_NO_ROLE`): a
 * freshly hired company could not be told what to build from the session that
 * hired it. `assign_task` wraps `roles.assign()` and stays "human first, roles
 * can delegate to a peer but never to themselves".
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { assignTask, resolveRoleRef } from '../lib/tools.js'
import { createHarness } from './helpers.mjs'

test('a human session can assign the first task to a fresh role', async () => {
  const h = createHarness()
  try {
    const ada = await h.service.hire('architect', { name: 'Ada' })
    const tool = h.tool('assign_task')
    assert.ok(tool, 'assign_task was not registered')

    const result = await tool.execute(
      { roleId: 'ada', title: '写一个网页版贪吃蛇', body: '单文件 index.html，键盘控制，有分数/暂停/重开/结束判定。' },
      { agent: h.parent },
    )
    assert.equal(result.ok, true)
    assert.equal(result.roleId, 'ada')
    assert.equal(result.name, 'Ada')
    assert.equal(result.assignedBy, 'human')
    assert.match(result.task.id, /^task-/)
    assert.equal(result.task.title, '写一个网页版贪吃蛇')
    assert.equal(result.task.status, 'in_progress')

    const tasks = h.store.readJson('roles/ada/tasks.json')
    assert.equal(tasks.length, 1)
    assert.equal(tasks[0].body, '单文件 index.html，键盘控制，有分数/暂停/重开/结束判定。')

    const wakes = h.store.readJsonl('roles/ada/wakes.jsonl', {})
    assert.ok(wakes.length >= 1, 'assign_task must wake the role')
    const inbox = h.store.readJsonl('roles/ada/inbox.jsonl', {})
    assert.equal(inbox.length, 1)
    assert.equal(inbox[0].title, '写一个网页版贪吃蛇')
    assert.equal(h.service.get('ada').state, 'working')
    assert.ok(h.activations.length >= 1, 'the role session must have been started by the wake')
    assert.equal(ada.id, 'ada')
  } finally {
    h.cleanup()
  }
})

test('assign_task resolves a role by name and refuses ambiguity', async () => {
  const h = createHarness()
  try {
    await h.service.hire('architect', { name: 'Ada' })
    await h.service.hire('tester', { name: 'Eve' })

    const byName = await h.tool('assign_task').execute(
      { roleId: 'Eve', title: '跑一遍验收' },
      { agent: h.parent },
    )
    assert.equal(byName.ok, true)
    assert.equal(byName.roleId, 'eve')

    const roles = h.service.list()
    assert.deepEqual(roles.map(role => role.id).sort(), ['ada', 'eve'])
    assert.equal(resolveRoleRef(h.service, 'nobody').code, 'E_ROLE_NOT_FOUND')
    assert.equal(resolveRoleRef(h.service, '').code, 'E_BAD_ARGS')
  } finally {
    h.cleanup()
  }
})

test('assign_task rejects empty titles and unknown roles without creating a task', async () => {
  const h = createHarness()
  try {
    await h.service.hire('architect', { name: 'Ada' })

    const empty = await h.tool('assign_task').execute({ roleId: 'ada', title: '   ' }, { agent: h.parent })
    assert.equal(empty.ok, false)
    assert.equal(empty.code, 'E_BAD_ARGS')

    const missing = await h.tool('assign_task').execute({ roleId: 'ghost', title: 'x' }, { agent: h.parent })
    assert.equal(missing.ok, false)
    assert.equal(missing.code, 'E_ROLE_NOT_FOUND')

    assert.deepEqual(h.store.readJson('roles/ada/tasks.json', []), [])
  } finally {
    h.cleanup()
  }
})

test('a role can delegate to a peer but cannot assign to itself', async () => {
  const h = createHarness()
  try {
    const ada = await h.service.hire('architect', { name: 'Ada' })
    await h.service.hire('tester', { name: 'Eve' })

    const self = await h.tool('assign_task').execute(
      { roleId: 'ada', title: '自己干' },
      { agent: { id: ada.sessionId } },
    )
    assert.equal(self.ok, false)
    assert.equal(self.code, 'E_SELF_ASSIGN')

    const peer = await h.tool('assign_task').execute(
      { roleId: 'eve', title: '做一次回归测试' },
      { agent: { id: ada.sessionId } },
    )
    assert.equal(peer.ok, true)
    assert.equal(peer.roleId, 'eve')
    assert.equal(peer.assignedBy, 'ada')
    assert.equal(h.store.readJson('roles/eve/tasks.json').length, 1)
  } finally {
    h.cleanup()
  }
})

test('assign_task surfaces a failed wake instead of claiming success', async () => {
  const h = createHarness()
  try {
    const ada = await h.service.hire('architect', { name: 'Ada' })
    h.service.suspend('ada')
    const result = await h.tool('assign_task').execute({ roleId: 'ada', title: '写代码' }, { agent: h.parent })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'E_ROLE_RESTING')
    assert.equal(result.roleId, 'ada')
    const tasks = h.store.readJson('roles/ada/tasks.json')
    assert.equal(tasks.length, 1, 'the task record stays for audit, marked failed')
    assert.equal(tasks[0].status, 'failed')
    assert.equal(ada.id, 'ada')
  } finally {
    h.cleanup()
  }
})

test('assignTask reports E_ROLE_NOT_FOUND when called without the service', async () => {
  const result = await assignTask({ roleId: 'x', title: 'y' }, {}, { service: {} })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'E_ROLE_NOT_FOUND')
})

test('complete_task closes a role task and refuses another role’s task', async () => {
  const h = createHarness()
  try {
    const ada = await h.service.hire('architect', { name: 'Ada' })
    const eve = await h.service.hire('tester', { name: 'Eve' })
    const task = await h.service.assign('ada', { title: '写设计文档' })

    const ok = await h.tool('complete_task').execute(
      { taskId: task.id, result: '写完了', artifacts: ['docs/design.md'] },
      { agent: { id: ada.sessionId } },
    )
    assert.equal(ok.ok, true)
    assert.equal(ok.status, 'done')
    assert.deepEqual(ok.artifacts, ['docs/design.md'])
    assert.equal(h.store.readJson('roles/ada/tasks.json')[0].status, 'done')
    assert.equal(eve.id, 'eve')

    const task2 = await h.service.assign('ada', { title: '第二件' })
    const foreign = await h.tool('complete_task').execute({ taskId: task2.id }, { agent: { id: eve.sessionId } })
    assert.equal(foreign.ok, false)
    assert.equal(foreign.code, 'E_TASK_NOT_FOUND')

    const empty = await h.tool('complete_task').execute({}, { agent: h.parent }).then(
      () => assert.fail('expected the schema to reject an empty taskId'),
      error => error,
    )
    assert.equal(empty.code, 'INVALID_ARGS')
  } finally {
    h.cleanup()
  }
})

test('the human session can close any task', async () => {
  const h = createHarness()
  try {
    const ada = await h.service.hire('architect', { name: 'Ada' })
    const task = await h.service.assign('ada', { title: '验收前的收口' })
    const result = await h.tool('complete_task').execute({ taskId: task.id, result: '人工确认' }, { agent: h.parent })
    assert.equal(result.ok, true)
    assert.equal(result.status, 'done')
    assert.equal(h.store.readJson('roles/ada/tasks.json')[0].completedBy, 'human')
    assert.equal(ada.id, 'ada')
  } finally {
    h.cleanup()
  }
})


test('assign_task appends the required complete_task call to the wake message', async () => {
  const h = createHarness()
  try {
    const role = await h.service.hire('architect', { name: 'Ada' })
    const agent = h.live.get(role.sessionId)
    const task = await h.service.assign(role.id, { title: '写文档', body: '写一份 README。' })
    const message = agent.calls[0].content[0].text
    assert.match(message, /写一份 README/)
    assert.match(message, /\[收口要求\]/)
    assert.match(message, /complete_task/)
    assert.match(message, new RegExp(task.id), 'the hint must name the actual task id')
    assert.match(message, /stale/, 'the hint must say what happens without it')
  } finally {
    h.cleanup()
  }
})

test('autoCompletionHint = false sends the body untouched', async () => {
  const h = createHarness({ config: { autoCompletionHint: false } })
  try {
    const role = await h.service.hire('architect', { name: 'Ada' })
    const agent = h.live.get(role.sessionId)
    await h.service.assign(role.id, { title: '写文档', body: '写一份 README。' })
    const message = agent.calls[0].content[0].text
    assert.match(message, /写一份 README/)
    assert.doesNotMatch(message, /\[收口要求\]/, 'no automatic completion hint when disabled')
    assert.doesNotMatch(message, /taskId="/, 'the disabled hint must not name a task id')
  } finally {
    h.cleanup()
  }
})

test('reply_to_role delivers to the inbox without waking by default', async () => {
  const h = createHarness()
  try {
    const role = await h.service.hire('architect', { name: 'Ada' })
    const agent = h.live.get(role.sessionId)
    agent.status = 'running'
    const before = h.store.readJson('roles/ada/state.json')

    const result = await h.tool('reply_to_role').execute(
      { roleId: 'ada', text: '同意变更，按 v1.0 执行。' },
      { agent: h.parent },
    )
    assert.equal(result.ok, true)
    assert.equal(result.kind, 'reply')
    assert.equal(result.woken, false)
    const inbox = h.store.readJsonl('roles/ada/inbox.jsonl')
    assert.equal(inbox.length, 1)
    assert.equal(inbox[0].kind, 'reply')
    assert.equal(inbox[0].from, 'human')
    assert.equal(inbox[0].message, '同意变更，按 v1.0 执行。')
    // No delivery at all: neither steer nor followup, and the state is untouched.
    assert.equal(agent.steers.length, 0)
    assert.equal(agent.calls.length, 0)
    assert.equal(h.store.readJson('roles/ada/state.json').state, before.state)
  } finally {
    h.cleanup()
  }
})

test('reply_to_role with wake=true steers a running role', async () => {
  const h = createHarness()
  try {
    const role = await h.service.hire('architect', { name: 'Ada' })
    const agent = h.live.get(role.sessionId)
    agent.status = 'running'
    const result = await h.tool('reply_to_role').execute(
      { roleId: 'ada', text: '评审通过，可以合并。', wake: true },
      { agent: h.parent },
    )
    assert.equal(result.ok, true)
    assert.equal(result.woken, true)
    assert.equal(agent.steers.length, 1)
    assert.match(agent.steers[0].content[0].text, /评审通过/)
    const inbox = h.store.readJsonl('roles/ada/inbox.jsonl')
    assert.equal(inbox.at(-1).kind, 'reply', 'a woken reply is still a reply record')
    assert.equal(h.store.readJson('roles/ada/state.json').state, 'working')
  } finally {
    h.cleanup()
  }
})

test('a role session cannot use reply_to_role, and an empty body is refused', async () => {
  const h = createHarness()
  try {
    const ada = await h.service.hire('architect', { name: 'Ada' })
    await h.service.hire('tester', { name: 'Eve' })
    const asRole = await h.tool('reply_to_role').execute(
      { roleId: 'eve', text: '我是角色，不该用这个通道' },
      { agent: { id: ada.sessionId } },
    )
    assert.equal(asRole.ok, false)
    assert.equal(asRole.code, 'E_ROLE_CALLER')
    const empty = await h.tool('reply_to_role').execute({ roleId: 'ada', text: '   ' }, { agent: h.parent })
    assert.equal(empty.ok, false)
    assert.equal(empty.code, 'E_BAD_ARGS')
    assert.equal(h.store.readJsonl('roles/ada/inbox.jsonl').length, 0)
  } finally {
    h.cleanup()
  }
})

test('completing the last open task returns the role to idle with idleSince', async () => {
  const h = createHarness()
  try {
    const role = await h.service.hire('architect', { name: 'Ada' })
    const first = await h.service.assign('ada', { title: '第一件' })
    const second = await h.service.assign('ada', { title: '第二件' })
    assert.equal(h.service.get('ada').state, 'working')

    h.service.completeTask('ada', first.id, { result: 'done 1' })
    assert.equal(h.service.get('ada').state, 'working', 'one open task is still open')

    h.service.completeTask('ada', second.id, { result: 'done 2' })
    const after = h.service.get('ada')
    assert.equal(after.state, 'idle', 'no open task → idle')
    assert.equal(typeof after.idleSince, 'string')
    const panel = h.service.panel()
    assert.equal(panel.roles.find(row => row.id === 'ada').state, 'idle')
    assert.equal(typeof panel.roles.find(row => row.id === 'ada').idleSince, 'string')
    assert.equal(role.id, 'ada')
  } finally {
    h.cleanup()
  }
})

test('reply_to_role with repliedTo writes client/replies.jsonl and marks the request read', async () => {
  const h = createHarness()
  try {
    // Minimal client plugin double that behaves like agent-software-tools-client.
    const inboxRecords = [{ id: 'client-1', askReply: true, status: 'awaiting-reply', read: false }]
    const replies = []
    h.ctx.provided.set('agentSoftwareClient', {
      reply({ requestId, message, atVirtual }) {
        const reply = { id: 'reply-1', requestId, repliedTo: requestId, message, atVirtual, at: new Date().toISOString() }
        replies.push(reply)
        const record = inboxRecords.find(item => item.id === requestId)
        if (record) record.read = true
        return { ok: true, reply }
      },
      panel() {
        return { ok: true, total: inboxRecords.length, unread: inboxRecords.filter(r => !r.read).length, awaitingReply: inboxRecords.filter(r => r.askReply && !r.read).length }
      },
    })
    const role = await h.service.hire('tester', { name: 'Eve' })
    const result = await h.tool('reply_to_role').execute(
      { roleId: 'eve', text: '同意变更，按 v1.0 执行。', repliedTo: 'client-1' },
      { agent: h.parent },
    )
    assert.equal(result.ok, true)
    assert.equal(result.kind, 'reply')
    assert.equal(result.woken, false)
    assert.equal(replies.length, 1)
    assert.equal(replies[0].repliedTo, 'client-1')
    assert.equal(result.clientReply.repliedTo, 'client-1')
    assert.equal(inboxRecords[0].read, true, 'the client request is marked answered')
    assert.equal(h.ctx.provided.get('agentSoftwareClient').panel().awaitingReply, 0)
    assert.equal(typeof result.atVirtual, 'string')
    assert.equal(role.id, 'eve')
  } finally {
    h.cleanup()
  }
})

test('hire_role asks the HR service when the caller is an allowed recruiter', async () => {
  const h = createHarness()
  try {
    await h.service.hire('tester', { name: 'Eve' })
    // Register a fake HR service the way tools-hr does, and allow the tester template.
    h.ctx.provided.set('agentSoftwareHr', {
      canRecruit: roleId => roleId === 'eve',
    })
    const eve = h.service.get('eve')
    const result = await h.tool('hire_role').execute(
      { templateId: 'architect', name: 'Newbie' },
      { agent: { id: eve.sessionId } },
    )
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.name, 'Newbie')
    assert.equal(h.service.list().length, 2, "Eve + the new hire")
  } finally {
    h.cleanup()
  }
})

test('hire_role still refuses a role the HR service does not allow', async () => {
  const h = createHarness()
  try {
    await h.service.hire('tester', { name: 'Eve' })
    h.ctx.provided.set('agentSoftwareHr', { canRecruit: () => false })
    const eve = h.service.get('eve')
    const result = await h.tool('hire_role').execute({ templateId: 'architect' }, { agent: { id: eve.sessionId } })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'E_ROLE_CALLER')
    assert.equal(h.service.list().length, 1)
  } finally {
    h.cleanup()
  }
})
