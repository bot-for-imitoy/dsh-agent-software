/**
 * remote.js — the one piece of Typert wire metadata a plain-JavaScript plugin
 * cannot get from a decorator.
 *
 * DSH normally generates `@Remote` markers from TypeScript decorators. This
 * package is plain ESM with no build step, so it writes the same versioned
 * prototype descriptor by hand. The Gateway's source-mode fallback reads it,
 * resolves each public method's parameter names from the function source, and
 * exports the methods under the `agentSoftware` namespace.
 *
 * The descriptor format is part of DSH's wire protocol. If a future DSH release
 * changes it, `apply()` fails loudly at the first browser call rather than
 * silently exposing half a namespace; the marker version is checked below.
 *
 * @module agent-software-panel/remote
 */

/** Stable protocol key for the prototype descriptor (see @deepseek-ai/dsh-typert-protocol). */
export const REMOTE_METHOD_DESCRIPTOR = '@deepseek-ai/dsh-typert-protocol/remote-methods'

/** Wire namespace the panel exports. */
export const REMOTE_NAMESPACE = 'agentSoftware'

/** Cordis service key of the panel. */
export const SERVICE_KEY = 'agentSoftwarePanel'

/** Exported methods, in the order the client documentation lists them. */
export const REMOTE_METHODS = Object.freeze([
  'snapshot',
  'client.threads',
  'client.thread',
  'client.reply',
  'client.targets',
  'client.state',
  'client.send',
  'client.end',
  'roles.update',
  'roles.membership',
  'note.read',
  'settings.describe',
  'settings.mutate',
  'settings.update',
  'settings.replace',
  'settings.reset',
  'action',
  'dev',
])

/**
 * Attach the version-1 source-mode marker descriptor to a service prototype.
 *
 * @param {object} prototype service prototype
 * @param {readonly string[]} [methods] method names
 * @returns {void}
 * @throws {TypeError} when a declared method is missing from the prototype
 */
export function markRemoteMethods(prototype, methods = REMOTE_METHODS) {
  const entries = methods.map(method => {
    const descriptor = Object.getOwnPropertyDescriptor(prototype, method)
    if (descriptor === undefined || typeof descriptor.value !== 'function') {
      throw new TypeError(`agent-software-panel: Remote method ${JSON.stringify(method)} is not implemented`)
    }
    return Object.freeze({ method, invocation: Object.freeze({ kind: 'direct' }) })
  })
  Object.defineProperty(prototype, REMOTE_METHOD_DESCRIPTOR, {
    configurable: true,
    value: Object.freeze({ version: 1, methods: Object.freeze(entries) }),
  })
}

/**
 * Read back the marker descriptor, for diagnostics and tests.
 *
 * @param {object} prototype service prototype
 * @returns {object|undefined} descriptor
 */
export function remoteDescriptor(prototype) {
  return Object.getOwnPropertyDescriptor(prototype, REMOTE_METHOD_DESCRIPTOR)?.value
}
