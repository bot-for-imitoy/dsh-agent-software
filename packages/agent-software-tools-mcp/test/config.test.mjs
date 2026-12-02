import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

describe('group rules (read-only, unwired)', () => {
  it('reads upstream mcp_group_rules.json and marks it unwired', async () => {
    const { readGroupRules } = await import('../lib/config.js')
    const store = {
      readJson(rel, fallback) {
        if (rel !== 'mcp_group_rules.json') return fallback
        return {
          servers: ['@modelcontextprotocol/server-filesystem'],
          groups: [{ name: 'file_ops', description: 'x', match: ['read_file', 'write_file'] }],
        }
      },
    }
    const rules = readGroupRules(store)
    assert.equal(rules.ok, true)
    assert.equal(rules.wired, false, 'reading only; permissions are not wired yet')
    assert.deepEqual(rules.servers, ['@modelcontextprotocol/server-filesystem'])
    assert.deepEqual(rules.groups, [{ name: 'file_ops', match: ['read_file', 'write_file'] }])
  })

  it('degrades cleanly when the file is missing or the store is absent', async () => {
    const { readGroupRules } = await import('../lib/config.js')
    assert.equal(readGroupRules(undefined).ok, false)
    assert.deepEqual(readGroupRules({ readJson: (_rel, fb) => fb }).groups, [])
  })
})
