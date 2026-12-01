/**
 * check-instances.test.mjs — the multi-instance isolation checker (P3-4).
 *
 * "Multi-instance" here is profile-level: several `dsh web` processes, each with
 * its own `DSH_HOME`, port and company data directory. The checker exists
 * because two of those three axes fail *silently*:
 *
 * - `dataDir` defaults to `<process home>/.dsh/agent-software` and does **not**
 *   follow `DSH_HOME`, so two profiles that only set `DSH_HOME` write one
 *   `company.json` between them;
 * - two instances on one port simply do not both start.
 *
 * Both are "configured but not isolated", which looks fine until data crosses.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  checkIsolation, normalizeInstance, parseInstances, renderReport, resolveDataDir,
} from '../scripts/check-instances.mjs'

/** A fixed process home so the assertions do not depend on the machine. */
const HOME = '/home/tester'

/**
 * Normalize a list of raw declarations.
 *
 * @param {any[]} raws raw entries
 * @returns {object[]} normalized instances
 */
function normalize(raws) {
  return raws.map((raw, index) => normalizeInstance(raw, index, HOME))
}

describe('resolveDataDir', () => {
  it('an unconfigured dataDir falls back to the process home, not DSH_HOME', () => {
    // This is the trap: `dshHome` is present and different, yet the data
    // directory is identical because the default ignores it.
    const resolved = resolveDataDir({ dshHome: '/srv/other' }, HOME)
    assert.equal(resolved.dataDir, '/home/tester/.dsh/agent-software')
    assert.equal(resolved.source, 'default')
  })

  it('an explicit dataDir wins and is resolved against the process home', () => {
    assert.equal(resolveDataDir({ dataDir: '/srv/prod/company' }, HOME).dataDir, '/srv/prod/company')
    assert.equal(resolveDataDir({ dataDir: 'company' }, HOME).dataDir, '/home/tester/company')
    assert.equal(resolveDataDir({ dataDir: '~/x' }, HOME).dataDir, '/home/tester/x')
  })

  it('reports whether the value was defaulted', () => {
    assert.equal(resolveDataDir({}, HOME).source, 'default')
    assert.equal(resolveDataDir({ dataDir: '/x' }, HOME).source, 'configured')
  })
})

describe('checkIsolation', () => {
  it('passes a properly separated deployment', () => {
    const report = checkIsolation(normalize([
      { name: 'prod', dshHome: '/srv/prod', port: 3912, dataDir: '/srv/prod/company' },
      { name: 'dev', dshHome: '/srv/dev', port: 3913, dataDir: '/srv/dev/company' },
    ]))
    assert.equal(report.ok, true)
    assert.deepEqual(report.problems, [])
  })

  it('catches the default-dataDir trap: different DSH_HOME, same data', () => {
    // The exact mistake an operator makes: "I gave each profile its own
    // DSH_HOME, so they are isolated." They are not.
    const instances = normalize([
      { name: 'prod', dshHome: '/srv/prod', port: 3912 },
      { name: 'dev', dshHome: '/srv/dev', port: 3913 },
    ])
    const report = checkIsolation(instances)
    assert.equal(report.ok, false)
    const kinds = report.problems.map(problem => problem.kind)
    assert.ok(kinds.includes('data-dir-collision'), kinds.join(','))
    assert.ok(kinds.includes('dataDir-default'), 'each defaulted instance must be called out')
    assert.equal(instances[0].dataDir, instances[1].dataDir)
  })

  it('catches a shared DSH_HOME', () => {
    const report = checkIsolation(normalize([
      { name: 'a', dshHome: '/srv/same', port: 3912, dataDir: '/srv/a' },
      { name: 'b', dshHome: '/srv/same', port: 3913, dataDir: '/srv/b' },
    ]))
    assert.equal(report.ok, false)
    assert.ok(report.problems.some(problem => problem.kind === 'dsh-home-collision'))
  })

  it('catches a shared port', () => {
    const report = checkIsolation(normalize([
      { name: 'a', dshHome: '/srv/a', port: 3912, dataDir: '/srv/a/c' },
      { name: 'b', dshHome: '/srv/b', port: 3912, dataDir: '/srv/b/c' },
    ]))
    assert.equal(report.ok, false)
    assert.ok(report.problems.some(problem => problem.kind === 'port-collision'))
  })

  it('treats a missing port as an error', () => {
    const report = checkIsolation(normalize([
      { name: 'a', dshHome: '/srv/a', dataDir: '/srv/a/c' },
      { name: 'b', dshHome: '/srv/b', port: 3913, dataDir: '/srv/b/c' },
    ]))
    assert.equal(report.ok, false)
    assert.ok(report.problems.some(problem => problem.kind === 'port-missing'))
  })

  it('warns when one dataDir lives inside another DSH_HOME', () => {
    // Not a collision, but wiping one profile takes the other's data.
    const report = checkIsolation(normalize([
      { name: 'a', dshHome: '/srv/a', port: 3912, dataDir: '/srv/a/c' },
      { name: 'b', dshHome: '/srv/b', port: 3913, dataDir: '/srv/a/shared' },
    ]))
    assert.equal(report.ok, true, 'nesting is a warning, not a fatal error')
    assert.ok(report.problems.some(problem => problem.kind === 'data-dir-nested' && problem.severity === 'warn'))
  })

  it('does not flag a sibling directory that merely shares a prefix', () => {
    // `/srv/a` and `/srv/ab` are different directories; a prefix test would
    // call this nesting.
    const report = checkIsolation(normalize([
      { name: 'a', dshHome: '/srv/a', port: 3912, dataDir: '/srv/a/c' },
      { name: 'b', dshHome: '/srv/ab', port: 3913, dataDir: '/srv/ab/c' },
    ]))
    assert.equal(report.ok, true)
    assert.deepEqual(report.problems, [])
  })

  it('a single instance with a default dataDir is only a warning', () => {
    const report = checkIsolation(normalize([{ name: 'solo', dshHome: '/srv/solo', port: 3912 }]))
    assert.equal(report.ok, true)
    assert.equal(report.problems.every(problem => problem.severity === 'warn'), true)
  })

  it('three instances are checked pairwise', () => {
    const report = checkIsolation(normalize([
      { name: 'a', dshHome: '/srv/a', port: 3912, dataDir: '/srv/a/c' },
      { name: 'b', dshHome: '/srv/b', port: 3913, dataDir: '/srv/b/c' },
      { name: 'c', dshHome: '/srv/c', port: 3912, dataDir: '/srv/c/c' },
    ]))
    assert.equal(report.pairs.length, 3, 'C(3,2) pairs')
    assert.equal(report.ok, false)
    assert.ok(report.problems.some(problem => problem.kind === 'port-collision'
      && problem.instances.includes('a') && problem.instances.includes('c')))
  })

  it('an empty list is vacuously isolated', () => {
    const report = checkIsolation([])
    assert.equal(report.ok, true)
    assert.deepEqual(report.problems, [])
  })
})

describe('parseInstances', () => {
  it('accepts a bare array and an instances object', () => {
    assert.equal(parseInstances('[{"name":"a"}]').ok, true)
    const wrapped = parseInstances('{"instances":[{"name":"a"}]}')
    assert.equal(wrapped.ok, true)
    assert.equal(wrapped.instances.length, 1)
  })

  it('rejects malformed input with a readable message', () => {
    assert.equal(parseInstances('not json').ok, false)
    assert.equal(parseInstances('{"servers":[]}').ok, false)
    assert.equal(parseInstances('"a string"').ok, false)
  })
})

describe('normalizeInstance', () => {
  it('names unnamed entries by position', () => {
    const instances = normalize([{}, { name: '  ' }])
    assert.equal(instances[0].name, 'instance-1')
    assert.equal(instances[1].name, 'instance-2')
  })

  it('resolves a relative dshHome and keeps an absolute one', () => {
    const instances = normalize([
      { name: 'rel', dshHome: 'srv/x', port: 1 },
      { name: 'abs', dshHome: '/srv/y', port: 2 },
    ])
    assert.equal(path.isAbsolute(instances[0].dshHome), true)
    assert.equal(instances[1].dshHome, '/srv/y')
  })
})

describe('renderReport', () => {
  it('says plainly when the setup is not multi-instance', () => {
    const instances = normalize([
      { name: 'a', dshHome: '/srv/a', port: 3912 },
      { name: 'b', dshHome: '/srv/b', port: 3913 },
    ])
    const text = renderReport(instances, checkIsolation(instances))
    assert.match(text, /不是多实例/)
  })

  it('marks defaulted dataDir in the listing', () => {
    const instances = normalize([{ name: 'a', dshHome: '/srv/a', port: 1 }])
    assert.match(renderReport(instances, checkIsolation(instances)), /（默认值）/)
  })
})

// `path` is used by one assertion above.
import path from 'node:path'
