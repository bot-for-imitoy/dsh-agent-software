/**
 * remote.js — the Typert wire metadata a plain-JavaScript plugin writes by
 * hand (same protocol shape as agent-software-panel).
 *
 * The Gateway's source-mode fallback reads the versioned prototype descriptor,
 * resolves each public method's parameter names from the function source, and
 * exports the methods under the `agentSoftwareSessionUi` namespace. Parameter
 * names therefore matter: keep them plain identifiers matching the client
 * descriptors in `client.js`.
 *
 * @module agent-software-session-ui/remote
 */

/** Stable protocol key for the prototype descriptor (see @deepseek-ai/dsh-typert-protocol). */
export const REMOTE_METHOD_DESCRIPTOR = '@deepseek-ai/dsh-typert-protocol/remote-methods'

/** Wire namespace this plugin exports. */
export const REMOTE_NAMESPACE = 'agentSoftwareSessionUi'

/** Cordis service key of the Host half. */
export const SERVICE_KEY = 'agentSoftwareSessionUi'

/** Exported methods, in the order the client documentation lists them. */
export const REMOTE_METHODS = Object.freeze([
  'mapping.resolve',
  'mapping.syncTitles',
  'activity.page',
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
      throw new TypeError(`agent-software-session-ui: Remote method ${JSON.stringify(method)} is not implemented`)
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
