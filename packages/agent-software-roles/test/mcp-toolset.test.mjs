/**
 * mcp-toolset.test.mjs — the roles side of the MCP allowlist (P3-3, rule 7).
 *
 * `allowedToolNames()` decides what a role's child agent may call. MCP tools
 * are named `mcp__<server>__<tool>` and are generated per server, so they cannot
 * be listed in `COMPANY_TOOL_NAMES`. The filter therefore has to consult the
 * MCP service: a role sees a server's tools only when it is in `roleAllowlist`
 * *and* has attached that server.
 *
 * The failure this prevents: a tool registered in `ctx.tools` because *some*
 * role attached a server becoming visible to *every* role.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { allowedMcpToolNames, allowedToolNames, MCP_TOOL_PREFIX } from '../lib/toolset.js'

/**
 * Build a context whose `tools.definitions()` returns the given names.
 *
 * @param {string[]} names tool names
 * @param {object} [services] extra services
 * @returns {any} context
 */
function ctxWith(names, services = {}) {
  return {
    get(key) {
      if (key === 'tools') {
        return { definitions: () => names.map(name => ({ name })) }
      }
      return services[key]
    },
  }
}

/**
 * Build a fake MCP provider service.
 *
 * @param {object} panel panel payload
 * @returns {any} service
 */
function mcpService(panel) {
  return { panel: () => panel }
}

describe('allowedMcpToolNames', () => {
  it('returns the attached servers as prefixes for an allowed role', () => {
    const ctx = ctxWith([], {
      agentSoftwareMcp: mcpService({ ok: true, roleAllowlist: ['role-a'], attached: ['github'] }),
    })
    const prefixes = allowedMcpToolNames(ctx, { id: 'role-a' })
    assert.deepEqual([...prefixes], [`${MCP_TOOL_PREFIX}github__`])
  })

  it('returns nothing for a role outside roleAllowlist', () => {
    const ctx = ctxWith([], {
      agentSoftwareMcp: mcpService({ ok: true, roleAllowlist: ['role-a'], attached: ['github'] }),
    })
    assert.equal(allowedMcpToolNames(ctx, { id: 'role-b' }).size, 0)
  })

  it('returns nothing when the role attached no server', () => {
    const ctx = ctxWith([], {
      agentSoftwareMcp: mcpService({ ok: true, roleAllowlist: ['role-a'], attached: [] }),
    })
    assert.equal(allowedMcpToolNames(ctx, { id: 'role-a' }).size, 0)
  })

  it('returns nothing when the MCP package is absent or broken', () => {
    assert.equal(allowedMcpToolNames(ctxWith([]), { id: 'role-a' }).size, 0)
    const broken = ctxWith([], { agentSoftwareMcp: { panel: () => { throw new Error('boom') } } })
    assert.equal(allowedMcpToolNames(broken, { id: 'role-a' }).size, 0)
    const notOk = ctxWith([], { agentSoftwareMcp: mcpService({ ok: false }) })
    assert.equal(allowedMcpToolNames(notOk, { id: 'role-a' }).size, 0)
  })
})

describe('allowedToolNames with MCP tools', () => {
  const TOOLS = ['note_read', 'mcp__github__list_repos', 'mcp__github__delete_repo', 'mcp__web__fetch']

  it('keeps the attached server tools and drops the others', () => {
    const ctx = ctxWith(TOOLS, {
      agentSoftwareMcp: mcpService({ ok: true, roleAllowlist: ['role-a'], attached: ['github'] }),
    })
    const allowed = allowedToolNames(ctx, { id: 'role-a', defaultTools: ['note_read'] }, ['note_read'])
    assert.ok(allowed.includes('note_read'))
    assert.ok(allowed.includes('mcp__github__list_repos'))
    assert.ok(allowed.includes('mcp__github__delete_repo'), 'write tools are filtered by approval, not by visibility')
    assert.equal(allowed.includes('mcp__web__fetch'), false, 'an unattached server must not leak its tools')
  })

  it('a role that attached nothing sees no MCP tools at all', () => {
    const ctx = ctxWith(TOOLS, {
      agentSoftwareMcp: mcpService({ ok: true, roleAllowlist: ['role-a'], attached: [] }),
    })
    const allowed = allowedToolNames(ctx, { id: 'role-a' }, [])
    assert.deepEqual(allowed.filter(name => name.startsWith(MCP_TOOL_PREFIX)), [])
  })

  it('another role attaching a server does not widen this role', () => {
    // The service reports only the caller's attachments; even if a tool is
    // registered globally, this role must not see it.
    const ctx = ctxWith(TOOLS, {
      agentSoftwareMcp: mcpService({ ok: true, roleAllowlist: ['role-a', 'role-b'], attached: [] }),
    })
    const allowed = allowedToolNames(ctx, { id: 'role-b' }, [])
    assert.deepEqual(allowed.filter(name => name.startsWith(MCP_TOOL_PREFIX)), [])
  })

  it('a server name that is a prefix of another does not leak', () => {
    // `mcp__git__x` must not be allowed by a `mcp__gitlab__` attachment: the
    // prefix includes the trailing `__`, which is what makes this safe.
    const ctx = ctxWith(['mcp__git__x', 'mcp__gitlab__y'], {
      agentSoftwareMcp: mcpService({ ok: true, roleAllowlist: ['role-a'], attached: ['gitlab'] }),
    })
    const allowed = allowedToolNames(ctx, { id: 'role-a' }, [])
    assert.ok(allowed.includes('mcp__gitlab__y'))
    assert.equal(allowed.includes('mcp__git__x'), false)
  })
})
