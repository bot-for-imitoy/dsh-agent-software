/**
 * schema.js — structural helpers over the two shapes a schemastery schema has:
 *
 * - the live node (`Config`, what validation and secret walking need), and
 * - its JSON envelope (`Config.toJSON()`, what crosses the wire to the browser).
 *
 * The JSON envelope stores shared children under numeric `refs`; every function
 * here resolves those references first. Nothing in this module imports DSH's
 * settings package: the panel must also work in a headless profile where that
 * package is not mounted.
 *
 * @module agent-software-panel/schema
 */

/** Schema node types the panel understands without a raw fallback. */
export const KNOWN_TYPES = Object.freeze([
  'object', 'dict', 'array', 'union', 'intersect', 'transform', 'const',
  'string', 'number', 'boolean', 'any', 'never',
])

/**
 * Whether a value is a plain data object.
 *
 * @param {unknown} value candidate
 * @returns {boolean} true for `{}`-like values
 */
export function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * Resolve one JSON-envelope reference.
 *
 * @param {object} json schema envelope
 * @param {unknown} node reference or inline node
 * @returns {object|undefined} the resolved node
 */
export function resolveNode(json, node) {
  if (typeof node === 'number') return json?.refs?.[node]
  if (node !== null && typeof node === 'object') return node
  return undefined
}

/**
 * Resolve the root node of a schema envelope.
 *
 * @param {object} json schema envelope
 * @returns {object|undefined} root node
 */
export function rootNode(json) {
  return resolveNode(json, json?.uid)
}

/**
 * Replace every volatile reference in a live config with its plain value.
 *
 * @param {unknown} value live config value
 * @returns {unknown} detached plain value
 */
export function plainConfig(value) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') return plainConfig(value.get())
  if (Array.isArray(value)) return value.map(plainConfig)
  if (isPlainObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, plainConfig(child)]))
  }
  return value
}

/**
 * Whether a schema node declares a secret value.
 *
 * @param {object|undefined} node schema node
 * @returns {boolean} true for `role('secret')`
 */
export function isSecret(node) {
  return node?.meta?.role === 'secret'
}

/**
 * Remove every `role('secret')` field a live schema declares, and record each
 * position with whether it holds a value. Mirrors DSH's settings redaction,
 * without importing it.
 *
 * @param {object|undefined} node live schema node
 * @param {unknown} value value to strip
 * @returns {{ value: unknown, secrets: Array<{ path: string[], set: boolean }> }} stripped value and positions
 */
export function redactSecrets(node, value) {
  const secrets = []
  const walk = (current, input, path) => {
    if (current === undefined) return input
    if (isSecret(current)) {
      secrets.push({ path, set: input !== undefined })
      return undefined
    }
    switch (current.type) {
      case 'object': {
        const properties = current.dict ?? {}
        const source = isPlainObject(input) ? input : undefined
        const rebuilt = {}
        if (source !== undefined) {
          for (const [key, entry] of Object.entries(source)) {
            if (!Object.hasOwn(properties, key)) rebuilt[key] = entry
          }
        }
        for (const [key, child] of Object.entries(properties)) {
          const stripped = walk(child, source?.[key], [...path, key])
          if (stripped !== undefined) rebuilt[key] = stripped
        }
        return source === undefined && Object.keys(rebuilt).length === 0 ? input : rebuilt
      }
      case 'dict': {
        if (!isPlainObject(input)) return input
        const rebuilt = {}
        for (const [key, entry] of Object.entries(input)) {
          const stripped = walk(current.inner, entry, [...path, key])
          if (stripped !== undefined) rebuilt[key] = stripped
        }
        return rebuilt
      }
      case 'array': {
        if (!Array.isArray(input)) return input
        return input.map((entry, index) => walk(current.inner, entry, [...path, String(index)]))
      }
      case 'union':
      case 'intersect':
        return (current.list ?? []).reduce((carry, child) => walk(child, carry, path), input)
      case 'transform':
        return walk(current.inner, input, path)
      default:
        return input
    }
  }
  const stripped = walk(node, value, [])
  const unique = new Map()
  for (const secret of secrets) {
    const key = JSON.stringify(secret.path)
    const previous = unique.get(key)
    unique.set(key, { path: secret.path, set: secret.set || previous?.set === true })
  }
  return { value: stripped, secrets: [...unique.values()] }
}

/**
 * Walk the JSON envelope and collect every field the panel must render.
 *
 * A field is a *rendered control*: scalars, enums, lists of strings, and one
 * raw-JSON control for any subtree the form model does not flatten (dicts,
 * object arrays, unions of objects, unknown node kinds). Every top-level object
 * member yields exactly one field, so gate 1 (no field loss) is checkable by
 * comparing this list with the schema's top-level keys.
 *
 * @param {object} json schema envelope
 * @param {object} [node] starting node
 * @param {string[]} [prefix] path prefix
 * @param {Array<object>} [out] accumulator
 * @returns {Array<{ path: string[], node: object, kind: string }>} fields
 */
export function schemaFields(json, node = rootNode(json), prefix = [], out = []) {
  const current = resolveNode(json, node)
  if (current === undefined) return out
  if (current.type === 'object') {
    for (const [key, child] of Object.entries(current.dict ?? {})) {
      schemaFields(json, child, [...prefix, key], out)
    }
    return out
  }
  out.push({ path: prefix, node: current, kind: fieldKind(json, current) })
  return out
}

/**
 * Classify one node into the form model's control kind.
 *
 * @param {object} json schema envelope
 * @param {object} node resolved node
 * @returns {'string'|'multiline'|'number'|'boolean'|'enum'|'stringList'|'raw'|'secret'} kind
 */
export function fieldKind(json, node) {
  if (isSecret(node)) return 'secret'
  if (node.type === 'string') return 'string'
  if (node.type === 'number') return 'number'
  if (node.type === 'boolean') return 'boolean'
  if (node.type === 'const') return 'enum'
  if (node.type === 'union') {
    const children = (node.list ?? []).map(child => resolveNode(json, child))
    if (children.length > 0 && children.every(child => child?.type === 'const')) return 'enum'
    return 'raw'
  }
  if (node.type === 'array') {
    const inner = resolveNode(json, node.inner)
    if (inner?.type === 'string' && !isSecret(inner)) return 'stringList'
    return 'raw'
  }
  return 'raw'
}

/**
 * Find the node addressed by a path, for write validation.
 *
 * @param {object} json schema envelope
 * @param {string[]} path field path
 * @param {object} [node] starting node
 * @returns {{ node: object|undefined, ok: boolean, raw: boolean }} resolved node
 */
export function nodeAtPath(json, path, node = rootNode(json)) {
  let current = resolveNode(json, node)
  let raw = false
  for (const key of path) {
    if (current === undefined) return { node: undefined, ok: false, raw }
    if (raw) return { node: current, ok: true, raw }
    if (current.type === 'object') {
      const child = current.dict?.[key]
      if (child === undefined) return { node: undefined, ok: false, raw }
      current = resolveNode(json, child)
      continue
    }
    if (current.type === 'dict') {
      current = resolveNode(json, current.inner)
      continue
    }
    if (current.type === 'array') {
      if (!/^(0|[1-9][0-9]*)$/.test(key)) return { node: undefined, ok: false, raw }
      current = resolveNode(json, current.inner)
      continue
    }
    // A scalar/enum/union/raw subtree addresses its whole value; deeper keys
    // are only valid when that subtree is a raw JSON control.
    if (fieldKind(json, current) === 'raw') return { node: current, ok: true, raw: true }
    return { node: undefined, ok: false, raw }
  }
  return { node: current, ok: current !== undefined, raw: raw || (current !== undefined && fieldKind(json, current) === 'raw') }
}

/**
 * Apply ordered `set`/`unset` path edits to a JSON section without mutating it.
 *
 * @param {Record<string, unknown>} section current section
 * @param {ReadonlyArray<{ op: 'set', path: string[], value: unknown }|{ op: 'unset', path: string[] }>} ops edits
 * @returns {Record<string, unknown>} edited copy
 */
export function applyPathOps(section, ops) {
  let result = isPlainObject(section) ? section : {}
  for (const op of ops) {
    result = applyPathOp(result, op)
  }
  return result
}

/**
 * Apply one path edit.
 *
 * @param {Record<string, unknown>} section current section
 * @param {{ op: 'set', path: string[], value: unknown }|{ op: 'unset', path: string[] }} op edit
 * @returns {Record<string, unknown>} edited copy
 */
export function applyPathOp(section, op) {
  if (!Array.isArray(op?.path) || (op.op !== 'set' && op.op !== 'unset')) {
    throw new TypeError('配置编辑必须包含 op 与 path。')
  }
  const edit = (input, path) => {
    const [head, ...rest] = path
    if (head === undefined) return op.op === 'set' ? op.value : undefined
    const value = input
    if (Array.isArray(value)) {
      if (!/^(0|[1-9][0-9]*)$/.test(head)) throw new TypeError(`配置数组下标必须是整数：${JSON.stringify(head)}`)
      const index = Number(head)
      if (index > value.length || (index === value.length && (rest.length > 0 || op.op === 'unset'))) {
        throw new TypeError(`配置数组下标越界：${head}`)
      }
      const result = [...value]
      if (rest.length === 0 && op.op === 'unset') result.splice(index, 1)
      else result[index] = edit(value[index], rest)
      return result
    }
    const result = isPlainObject(value) ? { ...value } : {}
    const child = edit(Object.hasOwn(result, head) ? result[head] : undefined, rest)
    if (child === undefined) Reflect.deleteProperty(result, head)
    else result[head] = child
    return result
  }
  const result = edit(section, op.path)
  if (!isPlainObject(result)) throw new TypeError('配置根必须是一个对象。')
  return result
}

/**
 * Collect schema kinds the form model cannot flatten, so the developer page can
 * report them instead of hiding a field.
 *
 * @param {object} json schema envelope
 * @returns {Array<{ path: string, type: string }>} unknown kinds
 */
export function unknownKinds(json) {
  const found = []
  const seen = new Set()
  const visit = (nodeRef, path) => {
    const node = resolveNode(json, nodeRef)
    if (node === undefined || typeof node !== 'object') return
    const type = String(node.type ?? '')
    if (type !== '' && !KNOWN_TYPES.includes(type)) found.push({ path: path.join('.'), type })
    const role = node.meta?.role
    if (role !== undefined && role !== 'secret' && !seen.has(`role:${String(role)}`)) {
      seen.add(`role:${String(role)}`)
      found.push({ path: path.join('.'), type: `role:${String(role)}` })
    }
    switch (type) {
      case 'object':
        for (const [key, child] of Object.entries(node.dict ?? {})) visit(child, [...path, key])
        break
      case 'dict':
      case 'array':
      case 'transform':
        visit(node.inner, [...path, '*'])
        break
      case 'union':
      case 'intersect':
        for (const child of node.list ?? []) visit(child, path)
        break
      default:
        break
    }
  }
  visit(json?.uid, [])
  return found
}

/**
 * Detach and validate JSON-shaped input before a write.
 *
 * @param {unknown} root candidate
 * @returns {unknown} detached value
 * @throws {TypeError} when the value is not lossless JSON data
 */
export function cloneJsonShaped(root) {
  const visiting = new WeakSet()
  const clone = (value, path) => {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) throw new TypeError(`配置 ${path} 包含非有限数字。`)
      return value
    }
    if (Array.isArray(value)) {
      if (visiting.has(value)) throw new TypeError(`配置 ${path} 包含循环引用。`)
      visiting.add(value)
      const result = value.map((entry, index) => clone(entry, `${path}[${index}]`))
      visiting.delete(value)
      return result
    }
    if (isPlainObject(value)) {
      if (visiting.has(value)) throw new TypeError(`配置 ${path} 包含循环引用。`)
      visiting.add(value)
      const result = {}
      for (const [key, entry] of Object.entries(value)) {
        if (entry === undefined) continue
        result[key] = clone(entry, `${path}.${key}`)
      }
      visiting.delete(value)
      return result
    }
    throw new TypeError(`配置 ${path} 包含不能持久化的 ${typeof value}。`)
  }
  return clone(root, '$')
}
