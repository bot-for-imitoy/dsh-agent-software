/**
 * security.test.mjs — the eight structural constraints, one test each.
 *
 * The package is "run the command the config names" and "call the URL the
 * config names", so every test here is about a rule that must hold even when
 * the config is wrong or hostile. No real MCP server is started.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { isForwardableEnvName, NEVER_FORWARD_PATTERNS, normalizeConfig, roleAllowed } from '../lib/config.js'
import {
  authorizeCall, buildEnv, capText, summarizeArgs, toolNameOf, serverOfToolName,
} from '../lib/mcp.js'
import { configWith, harness, pidAlive, spawnRealSleeper, SERVERS } from './helpers.mjs'

describe('1. argv arrays, never a shell string', () => {
  it('rejects a string argv instead of splitting it', () => {
    const settings = normalizeConfig({ servers: { bad: { transport: 'stdio', argv: 'node server.js' } } })
    assert.equal(settings.servers.has('bad'), false, 'a command string must not be accepted')
    assert.ok(settings.warnings.some(warning => /argv/.test(warning)))
  })

  it('keeps one argument containing spaces as a single argv entry', () => {
    const settings = normalizeConfig({ servers: { s: { transport: 'stdio', argv: ['node', 'my server.js', '--flag'] } } })
    assert.deepEqual(settings.servers.get('s').argv, ['node', 'my server.js', '--flag'])
  })

  it('passes command and args to mcpManager as separate fields', () => {
    const { manager, mcpManager } = harness({ config: configWith() })
    manager.attach('role-a', ['github'])
    const entry = mcpManager.registrations.get('github')
    assert.equal(entry.command, 'node')
    assert.deepEqual(entry.args, ['github-server.js'])
    // There is no `commandLine`/`shell` field to be re-parsed.
    assert.equal('shell' in entry, false)
    assert.equal('commandLine' in entry, false)
  })

  it('a shell is reachable only when the config literally says so', () => {
    const settings = normalizeConfig({ servers: { sh: { transport: 'stdio', argv: ['sh', '-c', 'echo hi'] } } })
    assert.deepEqual(settings.servers.get('sh').argv, ['sh', '-c', 'echo hi'],
      'the escape hatch is explicit and visible in the config')
  })
})

describe('2. environment allowlist', () => {
  it('forwards only listed names', () => {
    const built = buildEnv({ envAllowlist: ['PATH'] }, { PATH: '/bin', HOME: '/h', TOKEN: 't' })
    assert.deepEqual(Object.keys(built.env), ['PATH'])
  })

  it('never forwards DSH_* even when the allowlist names it', () => {
    const built = buildEnv({ envAllowlist: ['DSH_TOKEN', 'DSH_API_KEY'] }, { DSH_TOKEN: 'leak', DSH_API_KEY: 'leak' })
    assert.deepEqual(built.env, {}, 'no DSH_* may reach the child')
    assert.deepEqual(built.refused.sort(), ['DSH_API_KEY', 'DSH_TOKEN'])
  })

  it('refuses credential-shaped names', () => {
    for (const name of ['AWS_SECRET_ACCESS_KEY', 'GITHUB_TOKEN', 'OPENAI_API_KEY', 'SSH_AUTH_SOCK', 'KUBECONFIG', 'NPM_TOKEN']) {
      assert.equal(isForwardableEnvName(name), false, `${name} must be refused`)
    }
    assert.equal(isForwardableEnvName('PATH'), true)
    assert.equal(isForwardableEnvName('HOME'), true)
  })

  it('the child environment has no DSH_* in a real attach', () => {
    // The end-to-end shape of the rule: whatever the config says, the env the
    // spawner receives must be clean.
    const { manager, calls } = harness({
      config: configWith({
        servers: { leaky: { transport: 'stdio', argv: ['node', 'x.js'], envAllowlist: ['PATH', 'DSH_TOKEN', 'AWS_SECRET_ACCESS_KEY'] } },
      }),
    })
    manager.attach('role-a', ['leaky'])
    assert.equal(calls.length, 1)
    const keys = Object.keys(calls[0].env)
    assert.deepEqual(keys.filter(key => /^DSH_/i.test(key)), [], `DSH_* leaked: ${keys.join(',')}`)
    assert.deepEqual(keys.filter(key => /_KEY$|_TOKEN$|_SECRET$/i.test(key)), [])
    assert.deepEqual(keys, ['PATH'])
  })

  it('an empty allowlist forwards nothing but PATH', () => {
    const built = buildEnv({ envAllowlist: [] }, { PATH: '/bin', HOME: '/h' })
    assert.deepEqual(built.env, { PATH: '/bin' }, 'PATH is required for the child to exec at all')
  })

  it('rejects malformed env names', () => {
    assert.equal(isForwardableEnvName('not a name'), false)
    assert.equal(isForwardableEnvName(''), false)
    assert.equal(isForwardableEnvName('1BAD'), false)
  })
})

describe('3. timeouts and output caps', () => {
  it('caps output and reports truncation instead of dropping it silently', () => {
    const capped = capText('x'.repeat(500), 100)
    assert.equal(capped.truncated, true)
    assert.equal(capped.bytes, 500)
    assert.equal(Buffer.byteLength(capped.text), 100)
  })

  it('does not split a UTF-8 sequence when cutting', () => {
    // Each CJK character is 3 bytes; a 4-byte cap must not emit a broken one.
    const capped = capText('中文字符', 4)
    assert.equal(capped.truncated, true)
    assert.equal(Buffer.byteLength(capped.text), 3, 'cut back to a character boundary')
    assert.doesNotThrow(() => JSON.stringify(capped.text))
  })

  it('a slow call times out with E_MCP_TIMEOUT', async () => {
    const { manager } = harness({
      config: configWith({ callTimeoutMs: 1_000 }),
      callTool: () => new Promise(() => {}),
    })
    manager.attach('role-a', ['github'])
    const started = Date.now()
    const result = await manager.call({ roleId: 'role-a', server: 'github', tool: 'slow' })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'E_MCP_TIMEOUT')
    assert.ok(Date.now() - started < 5_000, 'the timeout must actually bound the call')
  })

  it('a huge result is truncated in the call result and in the audit', async () => {
    const { manager, store } = harness({
      // The floor is 1 KiB (a smaller cap would make normal results useless),
      // so the test uses the floor itself and a much larger payload.
      config: configWith({ maxOutputBytes: 1_024 }),
      callTool: async () => 'y'.repeat(50_000),
    })
    manager.attach('role-a', ['github'])
    const result = await manager.call({ roleId: 'role-a', server: 'github', tool: 'big' })
    assert.equal(result.ok, true)
    assert.equal(result.truncated, true)
    assert.ok(Buffer.byteLength(result.content) <= 1_024)
    const audit = store.readJsonl('roles/role-a/mcp-audit.jsonl')
    assert.equal(audit[0].truncated, true)
  })
})

describe('4. write tools are not auto-approved', () => {
  it('refuses a write call when autoApproveWrite is off', async () => {
    const { manager } = harness({ config: configWith() })
    manager.attach('role-a', ['github'])
    const result = await manager.call({ roleId: 'role-a', server: 'github', tool: 'delete_repo', write: true })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'E_MCP_WRITE_APPROVAL')
  })

  it('refuses even with autoApproveWrite on unless the confirmation matches', async () => {
    const { manager } = harness({ config: configWith({ autoApproveWrite: true }) })
    manager.attach('role-a', ['github'])
    const wrong = await manager.call({ roleId: 'role-a', server: 'github', tool: 'delete_repo', write: true, confirm: 'yes' })
    assert.equal(wrong.code, 'E_MCP_WRITE_APPROVAL')
    const right = await manager.call({ roleId: 'role-a', server: 'github', tool: 'delete_repo', write: true, confirm: 'MCP github' })
    assert.equal(right.ok, true)
  })

  it('read calls need no approval', async () => {
    const { manager } = harness({ config: configWith() })
    manager.attach('role-a', ['github'])
    const result = await manager.call({ roleId: 'role-a', server: 'github', tool: 'list_repos' })
    assert.equal(result.ok, true)
  })
})

describe('5. unload kills every child process', () => {
  it('detachAll leaves no live pid', async () => {
    const children = []
    const { manager } = harness({
      config: configWith(),
      spawn: () => {
        const child = spawnRealSleeper()
        children.push(child)
        return child
      },
    })
    const attached = manager.attach('role-a', ['github'])
    assert.equal(attached.ok, true, JSON.stringify(attached))
    assert.equal(children.length, 1)
    const pid = children[0].pid
    assert.equal(pidAlive(pid), true, 'the sleeper should be running')

    manager.detachAll()
    // SIGKILL is not instantaneous; poll briefly rather than sleeping blindly.
    const deadline = Date.now() + 5_000
    while (pidAlive(pid) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    assert.equal(pidAlive(pid), false, `pid ${pid} survived detachAll`)
    children[0].unref?.()
  })

  it('kills the whole process group, not just the direct child', async () => {
    // A stdio server commonly spawns helpers; killing only the direct child
    // leaves them behind holding the same credentials.
    const { spawn: nodeSpawn } = await import('node:child_process')
    const children = []
    const { manager } = harness({
      config: configWith(),
      spawn: () => {
        const child = nodeSpawn(process.execPath, ['-e', 'const c=require("child_process").spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore"});console.log(c.pid);setInterval(()=>{},1000)'], {
          stdio: ['ignore', 'pipe', 'ignore'],
          detached: true,
        })
        children.push(child)
        return child
      },
    })
    const attached = manager.attach('role-a', ['github'])
    assert.equal(attached.ok, true, JSON.stringify(attached))
    const grandchildPid = await new Promise(resolve => {
      let buffer = ''
      children[0].stdout.on('data', chunk => {
        buffer += chunk
        const match = /^(\d+)/.exec(buffer)
        if (match) resolve(Number(match[1]))
      })
      setTimeout(() => resolve(0), 5_000)
    })
    assert.ok(grandchildPid > 0, 'the helper must have started')
    manager.detachAll()
    const deadline = Date.now() + 5_000
    while (pidAlive(grandchildPid) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    assert.equal(pidAlive(grandchildPid), false, `grandchild ${grandchildPid} survived`)
    children[0].unref?.()
  })
})

describe('6. audit trail', () => {
  it('records who, which server, which tool, args, outcome and duration', async () => {
    let clock = 1_000
    const { manager, store } = harness({ config: configWith(), now: () => (clock += 25) })
    manager.attach('role-a', ['github'])
    await manager.call({ roleId: 'role-a', server: 'github', tool: 'list_repos', args: { q: 'x' } })
    const audit = store.readJsonl('roles/role-a/mcp-audit.jsonl')
    assert.equal(audit.length, 1)
    assert.equal(audit[0].roleId, 'role-a')
    assert.equal(audit[0].server, 'github')
    assert.equal(audit[0].tool, 'list_repos')
    assert.equal(audit[0].outcome, 'ok')
    assert.equal(audit[0].code, 'OK')
    assert.equal(typeof audit[0].durationMs, 'number')
    assert.match(audit[0].args, /"q"/)
    assert.equal(typeof audit[0].ts, 'string')
  })

  it('records refusals too, so a blocked attempt is visible', async () => {
    // A role outside the allowlist: the refusal is recorded, not silently
    // dropped, so an operator can see an attempt that was blocked.
    const { manager, store } = harness({ config: configWith() })
    await manager.call({ roleId: 'role-z', server: 'github', tool: 'x' })
    const audit = store.readJsonl('roles/role-z/mcp-audit.jsonl')
    assert.equal(audit.length, 1)
    assert.equal(audit[0].outcome, 'refused')
    assert.equal(audit[0].code, 'E_MCP_ROLE')
  })

  it('records a call to an unattached server as refused', async () => {
    const { manager, store } = harness({ config: configWith() })
    const result = await manager.call({ roleId: 'role-a', server: 'github', tool: 'x' })
    assert.equal(result.code, 'E_MCP_NOT_ATTACHED')
    const audit = store.readJsonl('roles/role-a/mcp-audit.jsonl')
    assert.equal(audit[0].code, 'E_MCP_NOT_ATTACHED')
  })

  it('redacts secret-shaped argument values', () => {
    const summary = summarizeArgs({ token: 'abc123', password: 'hunter2', query: 'keep' })
    assert.equal(summary.includes('abc123'), false)
    assert.equal(summary.includes('hunter2'), false)
    assert.match(summary, /"query":"keep"/)
  })
})

describe('7. registration goes through mcpManager and is role-scoped', () => {
  it('tool names follow mcp__<server>__<tool>', () => {
    assert.equal(toolNameOf('github', 'list_repos'), 'mcp__github__list_repos')
    assert.equal(serverOfToolName('mcp__github__list_repos'), 'github')
    assert.equal(serverOfToolName('note_read'), null)
  })

  it('a role can only see tools of servers it attached', () => {
    const { manager, mcpManager } = harness({ config: configWith() })
    manager.attach('role-a', ['github'])
    assert.deepEqual([...mcpManager.registrations.keys()], ['github'])
    assert.equal(mcpManager.registrations.has('web'), false, 'an unattached server must not register')
  })
})

describe('8. servers outside the allowlist are never registered', () => {
  it('refuses a server the role names but the administrator never declared', () => {
    const { manager, mcpManager } = harness({ config: configWith() })
    const result = manager.attach('role-a', ['evil'])
    assert.equal(result.ok, false)
    assert.deepEqual(result.refused.map(item => item.code), ['E_MCP_NOT_ALLOWED'])
    assert.equal(mcpManager.registrations.size, 0, 'nothing may be registered')
  })

  it('an empty roleAllowlist means nobody', () => {
    const { manager } = harness({ config: configWith({ roleAllowlist: [] }) })
    const result = manager.attach('role-a', ['github'])
    assert.equal(result.ok, false)
    assert.equal(result.code, 'E_MCP_ROLE')
  })

  it('authorizeCall refuses an unlisted server even if attach was somehow bypassed', () => {
    const settings = normalizeConfig(configWith())
    const decision = authorizeCall({ settings, roleId: 'role-a', server: 'evil', tool: 'x', write: false })
    assert.equal(decision.ok, false)
    assert.equal(decision.code, 'E_MCP_SERVER')
  })
})

describe('config validation fails closed', () => {
  it('drops a non-http(s) url', () => {
    const settings = normalizeConfig({ servers: { bad: { transport: 'http', url: 'file:///etc/passwd' } } })
    assert.equal(settings.servers.has('bad'), false)
  })

  it('drops a url with embedded credentials', () => {
    const settings = normalizeConfig({ servers: { bad: { transport: 'http', url: 'https://user:pw@example.com/mcp' } } })
    assert.equal(settings.servers.has('bad'), false)
    assert.ok(settings.warnings.some(warning => /凭据/.test(warning)))
  })

  it('refuses plaintext http to a public host unless the operator opts in', () => {
    // Graded rather than banned: loopback/RFC1918 warn, public is refused.
    // See http-scope.test.mjs for the full matrix and the bypass cases.
    const refused = normalizeConfig({ servers: { web: { transport: 'http', url: 'http://example.com/mcp' } } })
    assert.equal(refused.servers.has('web'), false)
    assert.ok(refused.warnings.some(warning => /公网地址/.test(warning)))

    const optedIn = normalizeConfig({
      servers: { web: { transport: 'http', url: 'http://example.com/mcp' } },
      allowInsecureHttp: true,
    })
    assert.equal(optedIn.servers.has('web'), true)
    assert.ok(optedIn.warnings.some(warning => /⚠ 明文 http 到公网/.test(warning)))
  })

  it('rejects an illegal server name', () => {
    const settings = normalizeConfig({ servers: { 'Bad Name!': { transport: 'stdio', argv: ['x'] } } })
    assert.equal(settings.servers.size, 0)
  })

  it('rejects an unknown transport', () => {
    const settings = normalizeConfig({ servers: { s: { transport: 'carrier-pigeon', argv: ['x'] } } })
    assert.equal(settings.servers.size, 0)
  })

  it('a role id outside the pattern is dropped from roleAllowlist', () => {
    const settings = normalizeConfig({ servers: SERVERS, roleAllowlist: ['role-a', '../etc', 'ok-role'] })
    assert.deepEqual(settings.roleAllowlist, ['role-a', 'ok-role'])
  })

  it('roleAllowed is false for an empty or unknown role', () => {
    const settings = normalizeConfig(configWith())
    assert.equal(roleAllowed(settings, 'role-a'), true)
    assert.equal(roleAllowed(settings, 'role-b'), false)
    assert.equal(roleAllowed(settings, ''), false)
  })
})


describe('B3 in-container stdio prefix', () => {
  it('registers the wrapped container command and does not spawn a host child', () => {
    const seen = []
    const { manager, mcpManager, calls } = harness({
      config: configWith(),
      services: {
        computerManager: {
          wrapCommand(roleId, argv) {
            seen.push({ roleId, argv })
            return { command: 'docker', args: ['exec', '-i', 'agentsoftware-role-a', ...argv] }
          },
        },
      },
    })
    manager.attach('role-a', ['github'])
    assert.deepEqual(seen[0].argv, ['node', 'github-server.js'])
    const entry = mcpManager.registrations.get('github')
    assert.equal(entry.command, 'docker')
    assert.deepEqual(entry.args, ['exec', '-i', 'agentsoftware-role-a', 'node', 'github-server.js'])
    assert.equal(calls.length, 0, 'host spawn must be skipped when wrapCommand succeeded')
  })

  it('falls back to host spawn when no computer is available', () => {
    const { manager, mcpManager, calls } = harness({ config: configWith() })
    manager.attach('role-a', ['github'])
    assert.equal(calls.length, 1)
    assert.equal(mcpManager.registrations.get('github').command, 'node')
  })
})
