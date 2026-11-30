/**
 * helpers.mjs — fake store, fake context, and a controllable real-time source.
 *
 * @module agent-software-clock/test/helpers
 */
/**
 * An in-memory `agentSoftwareStore` substitute with the three methods the
 * clock uses.
 *
 * @returns {object} fake store
 */
export function fakeStore() {
  const files = new Map()
  return {
    files,
    appendJsonl(rel, record) {
      files.set(rel, `${files.get(rel) ?? ''}${JSON.stringify(record)}\n`)
    },
    readJsonl(rel) {
      const text = files.get(rel) ?? ''
      return text.split('\n').filter(line => line.trim() !== '').map(line => JSON.parse(line))
    },
    readJson(rel, fallback) {
      const text = files.get(rel)
      if (text === undefined) return fallback
      return JSON.parse(text)
    },
    writeJson(rel, value) {
      files.set(rel, JSON.stringify(value))
    },
    list(dir, listOptions = {}) {
      const suffix = listOptions.suffix ?? ''
      return [...files.keys()]
        .filter(key => key.startsWith(`${dir}/`) && !key.slice(dir.length + 1).includes('/'))
        .map(key => key.slice(dir.length + 1))
        .filter(name => name.endsWith(suffix))
        .sort()
    },
  }
}

/**
 * Controllable real-time source.
 *
 * @param {number} start epoch milliseconds
 * @returns {{ now: () => number, advance: (ms: number) => void, set: (ms: number) => void }} clock source
 */
export function fakeNow(start) {
  let current = start
  return {
    now: () => current,
    advance(ms) {
      current += ms
    },
    set(ms) {
      current = ms
    },
  }
}

/**
 * Fake interval pair that never schedules real work.
 *
 * @returns {{ setIntervalFn: Function, clearIntervalFn: Function, active: () => number }} stubs
 */
export function fakeIntervals() {
  const active = new Set()
  let seq = 0
  return {
    setIntervalFn(callback, ms) {
      seq += 1
      const handle = { id: seq, callback, ms, unref() {} }
      active.add(handle)
      return handle
    },
    clearIntervalFn(handle) {
      active.delete(handle)
    },
    active: () => active.size,
  }
}

/**
 * Fake Cordis context with only what `apply()` touches.
 *
 * @param {{ services?: Record<string, unknown> }} [options] initial services
 * @returns {object} fake context
 */
export function fakeContext(options = {}) {
  const provided = new Map(Object.entries(options.services ?? {}))
  const logs = []
  const effects = []
  return {
    provided,
    logs,
    effects,
    logger: {
      info: message => logs.push({ level: 'info', message }),
      warn: (message, error) => logs.push({ level: 'warn', message, error }),
      error: (message, error) => logs.push({ level: 'error', message, error }),
    },
    get(name) {
      return provided.get(name)
    },
    provide(name, value) {
      if (provided.has(name)) throw new Error(`service "${name}" has been registered at <test>`)
      provided.set(name, value)
      return () => provided.delete(name)
    },
    effect(execute) {
      const dispose = execute()
      effects.push(dispose)
      return () => dispose?.()
    },
  }
}
