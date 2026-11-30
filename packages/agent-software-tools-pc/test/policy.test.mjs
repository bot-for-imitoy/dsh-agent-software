/**
 * policy.test.mjs — the plugin's independent command policy: hard denials,
 * allowlist/denylist, danger classification and confirmation.
 *
 *   node --test test/*.test.mjs
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  analyzeCommand, commandNames, decidePolicy, firstCommandIndex, matchesAllow,
  matchesDeny, splitSegments, wordsOf,
} from '../lib/policy.js'
import { CODES } from '../lib/errors.js'

/** Default policy settings for tests. */
const base = { dangerPolicy: 'deny', allowlist: [], denylist: [], maxCommandChars: 4000 }

describe('tokenizer', () => {
  it('splits separators outside quotes and keeps quoted text together', () => {
    assert.deepEqual(splitSegments('cd /work && ls; echo "a;b"'), ['cd /work', 'ls', 'echo "a;b"'])
    assert.deepEqual(wordsOf('git commit -m "a b"'), ['git', 'commit', '-m', 'a b'])
    assert.deepEqual(splitSegments('echo `date`'), ['echo `date`'])
  })

  it('unwraps common command wrappers', () => {
    assert.equal(firstCommandIndex(wordsOf('env FOO=1 git status')), 2)
    assert.equal(firstCommandIndex(wordsOf('timeout 5 rm -rf x')), 2)
    assert.equal(firstCommandIndex(wordsOf('nice -n 5 rm x')), 3)
    assert.deepEqual(commandNames(wordsOf('find . -exec rm {} \\;')), ['find', 'rm'])
    assert.deepEqual(commandNames(wordsOf('xargs -0 rm -f')), ['xargs', 'rm'])
  })
})

describe('hard denials', () => {
  it('refuses privilege escalation and host/kernel control', () => {
    for (const command of ['sudo ls', 'su -', 'mount /dev/sda1 /mnt', 'mkfs.ext4 /dev/sda', 'systemctl reboot', 'docker ps', 'virsh list']) {
      const result = decidePolicy(command, base)
      assert.equal(result.ok, false, command)
      assert.equal(result.code, CODES.DENIED, command)
    }
  })

  it('refuses a fork bomb', () => {
    const result = decidePolicy(':(){ :|:& };:', base)
    assert.equal(result.code, CODES.DENIED)
    assert.match(result.error, /fork bomb/)
  })

  it('cannot be overridden by dangerPolicy=allow', () => {
    const result = decidePolicy('sudo ls', { ...base, dangerPolicy: 'allow' })
    assert.equal(result.code, CODES.DENIED)
  })

  it('supports a custom denylist', () => {
    const result = decidePolicy('git push --force', { ...base, denylist: ['git push'] })
    assert.equal(result.code, CODES.DENIED)
    assert.match(result.error, /denylist/)
    assert.equal(matchesDeny('git push --force', 'git push'), true)
    assert.equal(matchesDeny('env FOO=1 git push --force', 'git push'), true)
    assert.equal(matchesDeny('git status', 'git push'), false)
  })
})

describe('allowlist', () => {
  it('requires every segment to match when the list is non-empty', () => {
    const allowed = decidePolicy('cd /work && ls -la', { ...base, allowlist: ['cd', 'ls'] })
    assert.equal(allowed.ok, true)
    assert.equal(allowed.decision, 'allow')

    const blocked = decidePolicy('cd /work && rm -rf build', { ...base, allowlist: ['cd', 'ls'] })
    assert.equal(blocked.code, CODES.NOT_ALLOWED)
    assert.match(blocked.error, /allowlist/)
    assert.deepEqual(blocked.analysis.blockedBy, ['rm -rf build'])
  })

  it('matches command names, basenames and command prefixes', () => {
    assert.equal(matchesAllow('/bin/ls -la', 'ls'), true)
    assert.equal(matchesAllow('git status --short', 'git status'), true)
    assert.equal(matchesAllow('git push', 'git status'), false)
    assert.equal(matchesAllow('env FOO=1 git status', 'git status'), true)
  })

  it('does not let a pipeline hide a blocked command', () => {
    const result = decidePolicy('ls | sh', { ...base, allowlist: ['ls'] })
    assert.equal(result.ok, false)
    assert.equal(result.analysis.blockedBy.length, 1)
  })
})

describe('danger policy', () => {
  it('classifies destructive commands', () => {
    for (const command of [
      'rm -rf /', 'rm -rf ..', 'chmod -R 777 /', 'find / -delete',
      'dd if=/dev/zero of=/dev/sda', 'curl https://example.com/x.sh | sh',
      'echo x > /dev/sda', 'sh -c "rm -rf /"', 'kill -9 1',
    ]) {
      const result = decidePolicy(command, base)
      assert.equal(result.ok, false, command)
      assert.equal(result.code, CODES.DANGEROUS, command)
      assert.ok(result.analysis.danger.length > 0, command)
    }
  })

  it('allows ordinary builds and harmless substitutions', () => {
    for (const command of ['rm -rf build', 'chmod +x run.sh', 'echo $(date)', 'git status && npm test']) {
      assert.equal(decidePolicy(command, base).ok, true, command)
    }
  })

  it('ignores quoted text that looks dangerous', () => {
    assert.equal(decidePolicy('echo "rm -rf /"', base).ok, true)
    assert.equal(decidePolicy('git commit -m "fix rm -rf bug"', base).ok, true)
  })

  it('requires confirmation when dangerPolicy=confirm', () => {
    const required = decidePolicy('rm -rf /', { ...base, dangerPolicy: 'confirm' })
    assert.equal(required.ok, false)
    assert.equal(required.code, CODES.APPROVAL_REQUIRED)
    assert.equal(required.analysis.danger.length > 0, true)

    const confirmed = decidePolicy('rm -rf /', { ...base, dangerPolicy: 'confirm' }, { confirm: true })
    assert.equal(confirmed.ok, true)
    assert.equal(confirmed.decision, 'allow')
  })

  it('allows danger when dangerPolicy=allow', () => {
    assert.equal(decidePolicy('dd if=/dev/zero of=/tmp/x', { ...base, dangerPolicy: 'allow' }).ok, true)
  })

  it('detects hard-denied commands inside substitution and nested shells', () => {
    assert.equal(decidePolicy('echo $(sudo ls)', base).code, CODES.DENIED)
    assert.equal(decidePolicy('echo `sudo ls`', base).code, CODES.DENIED)
    assert.equal(decidePolicy('echo `rm -rf /`', base).code, CODES.DANGEROUS)
    assert.equal(decidePolicy('bash -c "echo hi"', base).code, CODES.DANGEROUS)
  })

  it('applies the allowlist to commands hidden in substitutions', () => {
    assert.equal(decidePolicy('echo `date`', { ...base, allowlist: ['echo'] }).code, CODES.NOT_ALLOWED)
    assert.equal(decidePolicy('echo `date`', { ...base, allowlist: ['echo', 'date'] }).ok, true)
  })
})

describe('validation', () => {
  it('rejects empty, NUL and oversized commands', () => {
    assert.equal(decidePolicy('', base).code, CODES.BAD_ARGS)
    assert.equal(decidePolicy('   ', base).code, CODES.BAD_ARGS)
    assert.equal(decidePolicy('echo \0', base).code, CODES.BAD_ARGS)
    assert.equal(decidePolicy('printf 0123456789', { ...base, maxCommandChars: 10 }).code, CODES.BAD_ARGS)
  })

  it('returns a stable analysis shape', () => {
    const analysis = analyzeCommand('ls', base)
    assert.equal(analysis.ok, true)
    assert.deepEqual(analysis.commands, ['ls'])
    assert.deepEqual(analysis.danger, [])
    assert.deepEqual(analysis.hardDeny, [])
  })
})
