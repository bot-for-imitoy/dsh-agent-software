/**
 * http-scope.test.mjs — plaintext HTTP is graded, not banned (P3-3 ①).
 *
 * `https` is always fine. `http` to loopback/RFC1918 is allowed with a warning,
 * because self-hosted MCP on the same host or LAN is a normal setup. `http` to a
 * public address is **refused** unless the operator sets `allowInsecureHttp`,
 * because tool arguments routinely carry paths, identifiers and business
 * content, and the clear channel exposes all of it.
 *
 * The classifier works on `new URL(...).hostname`, never on the URL text: a
 * prefix test would treat `http://127.0.0.1.evil.com` as loopback, which is the
 * bypass the second block below pins.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { hostScope, MIN_MAX_OUTPUT_BYTES, normalizeConfig } from '../lib/config.js'

/**
 * Normalize a config with one http server.
 *
 * @param {string} url endpoint
 * @param {Record<string, any>} [overrides] extra settings
 * @returns {any} normalized settings
 */
function withUrl(url, overrides = {}) {
  return normalizeConfig({ servers: { s: { transport: 'http', url } }, roleAllowlist: ['role-a'], ...overrides })
}

describe('hostScope', () => {
  const cases = [
    ['127.0.0.1', 'loopback'],
    ['127.0.0.53', 'loopback'],
    ['localhost', 'loopback'],
    ['LOCALHOST', 'loopback'],
    ['10.0.0.1', 'private'],
    ['10.255.255.255', 'private'],
    ['172.16.0.1', 'private'],
    ['172.31.255.255', 'private'],
    ['192.168.1.5', 'private'],
    ['[::1]', 'loopback'],
    ['[fc00::1]', 'private'],
    ['[fe80::1]', 'private'],
    ['example.com', 'public'],
    ['8.8.8.8', 'public'],
    ['172.32.0.1', 'public'],
    ['172.15.0.1', 'public'],
    ['[::2]', 'public'],
    ['', 'public'],
  ]
  for (const [host, expected] of cases) {
    it(`${host || '(empty)'} -> ${expected}`, () => {
      assert.equal(hostScope(host), expected)
    })
  }

  it('a public name that merely starts with a private range is public', () => {
    // The whole reason for parsing rather than prefix matching.
    for (const host of ['127.0.0.1.evil.com', '10.0.0.1.evil.com', '192.168.1.1.evil.com', '172.16.0.1.nip.io']) {
      assert.equal(hostScope(host), 'public', `${host} must not be treated as private`)
    }
  })

  it('a non-address with five octets is not an address', () => {
    assert.equal(hostScope('1.2.3.4.5'), 'public')
  })

  it('an octet above 255 is not a private address', () => {
    assert.equal(hostScope('10.0.0.256'), 'public')
  })
})

describe('plaintext http grading', () => {
  it('https is always accepted without a warning', () => {
    const settings = withUrl('https://mcp.example.com/mcp')
    assert.equal(settings.servers.has('s'), true)
    assert.equal(settings.warnings.some(warning => /明文 http/.test(warning)), false)
    assert.equal(settings.servers.get('s').scope, 'public')
  })

  it('http to loopback is accepted with a warning', () => {
    const settings = withUrl('http://127.0.0.1:8080/mcp')
    assert.equal(settings.servers.has('s'), true)
    assert.equal(settings.servers.get('s').scope, 'loopback')
    assert.ok(settings.warnings.some(warning => /明文 http 到内网/.test(warning)))
  })

  it('http to a private address is accepted with a warning', () => {
    for (const url of ['http://10.1.2.3/mcp', 'http://192.168.0.10/mcp', 'http://172.20.0.1/mcp', 'http://[::1]/mcp']) {
      const settings = withUrl(url)
      assert.equal(settings.servers.has('s'), true, `${url} should be accepted`)
      assert.ok(settings.warnings.some(warning => /明文 http 到内网/.test(warning)), `${url} should warn`)
    }
  })

  it('http to a public address is refused by default', () => {
    const settings = withUrl('http://mcp.example.com/mcp')
    assert.equal(settings.servers.has('s'), false, 'public plaintext http must be refused')
    assert.ok(settings.warnings.some(warning => /公网地址/.test(warning)))
    assert.ok(settings.warnings.some(warning => /allowInsecureHttp/.test(warning)), 'the refusal must name the escape hatch')
  })

  it('http to a public address is accepted when allowInsecureHttp is set, with a loud warning', () => {
    const settings = withUrl('http://mcp.example.com/mcp', { allowInsecureHttp: true })
    assert.equal(settings.servers.has('s'), true)
    assert.ok(settings.warnings.some(warning => /⚠ 明文 http 到公网/.test(warning)))
  })

  it('allowInsecureHttp does not downgrade the https path', () => {
    const settings = withUrl('https://mcp.example.com/mcp', { allowInsecureHttp: true })
    assert.equal(settings.warnings.some(warning => /明文 http/.test(warning)), false)
  })
})

describe('public-address bypasses', () => {
  const bypasses = [
    'http://127.0.0.1.evil.com/mcp',
    'http://10.0.0.1.evil.com/mcp',
    'http://192.168.1.1.nip.io/mcp',
    'http://localhost.evil.com/mcp',
  ]
  for (const url of bypasses) {
    it(`${url} is treated as public and refused`, () => {
      const settings = withUrl(url)
      assert.equal(settings.servers.has('s'), false, `${url} must not pass as private`)
    })
  }

  it('userinfo trickery is refused outright', () => {
    // `http://127.0.0.1@evil.com/` has hostname evil.com; credentials in a URL
    // are refused before the scope check anyway.
    const settings = withUrl('http://127.0.0.1@evil.com/mcp')
    assert.equal(settings.servers.has('s'), false)
    assert.ok(settings.warnings.some(warning => /凭据/.test(warning)))
  })

  it('a url with a path that looks like a host is judged by its real host', () => {
    const settings = withUrl('http://evil.com/127.0.0.1/mcp')
    assert.equal(settings.servers.has('s'), false)
  })

  it('trailing-dot and case variants resolve to the same host', () => {
    assert.equal(hostScope('localhost.'), 'public', 'a trailing dot is a different DNS name; fail closed')
    assert.equal(hostScope('LocalHost'), 'loopback')
  })
})

describe('MIN_MAX_OUTPUT_BYTES', () => {
  it('is 1 KiB and is the floor the config enforces', () => {
    assert.equal(MIN_MAX_OUTPUT_BYTES, 1_024)
    const settings = normalizeConfig({ maxOutputBytes: 64 })
    assert.equal(settings.maxOutputBytes, MIN_MAX_OUTPUT_BYTES, 'a tiny cap is raised to the floor')
  })

  it('a cap above the floor is kept', () => {
    assert.equal(normalizeConfig({ maxOutputBytes: 4_096 }).maxOutputBytes, 4_096)
  })
})
