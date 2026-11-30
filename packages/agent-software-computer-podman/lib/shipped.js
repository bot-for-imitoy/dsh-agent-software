/**
 * shipped.js — resolve a package that ships with the DSH installation.
 *
 * A DSH bundle must not declare dependencies on packages dsh already ships, and
 * a locally linked bundle resolves bare imports from its own directory (not from
 * the profile). This helper first tries the normal resolver (profile hoisting /
 * bundled host) and then resolves from the DSH installation directory, so the
 * plugin works both as a linked workspace package and inside a profile.
 *
 * Packages that are dual CJS/ESM (`schemastery`) are imported through their ESM
 * entry: importing the CJS build can race with another plugin's in-flight ESM
 * graph (`ERR_REQUIRE_ESM_RACE_CONDITION`), which would make a plugin fail to
 * activate depending on load order.
 *
 * @module agent-software-computer-podman/shipped
 */
import { createRequire } from 'node:module'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

/** Resolved module namespaces, keyed by bare specifier. */
const cache = new Map()

/** Resolver races worth retrying after the other module graph settles. */
const RETRYABLE = new Set(['ERR_REQUIRE_ESM_RACE_CONDITION', 'ERR_MODULE_NOT_FOUND'])

/**
 * Candidate DSH installation directories.
 *
 * @returns {string[]} absolute candidate directories, most specific first
 */
function installDirs() {
  const dirs = []
  if (typeof process.env.DSH_INSTALL_DIR === 'string' && process.env.DSH_INSTALL_DIR !== '') {
    dirs.push(process.env.DSH_INSTALL_DIR)
  }
  const entry = process.argv[1]
  if (typeof entry === 'string' && entry !== '') {
    let dir = path.dirname(path.resolve(entry))
    for (let depth = 0; depth < 10; depth += 1) {
      try {
        const manifest = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'))
        if (manifest?.name === '@deepseek-ai/dsh') {
          dirs.push(dir)
          break
        }
      } catch {}
      const parent = path.dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  const common = '/usr/lib/node_modules/@deepseek-ai/dsh'
  if (existsSync(common)) dirs.push(common)
  return [...new Set(dirs)]
}

/**
 * Prefer an ESM sibling over a CJS entry, so `import()` never has to `require()`
 * a module that another plugin is still evaluating.
 *
 * @param {string} resolved path from `require.resolve`
 * @returns {string} URL to import
 */
function esmEntryUrl(resolved) {
  if (resolved.endsWith('.cjs')) {
    const sibling = `${resolved.slice(0, -'.cjs'.length)}.mjs`
    if (existsSync(sibling)) return pathToFileURL(sibling).href
  }
  return pathToFileURL(resolved).href
}

/**
 * Import one package from the DSH installation.
 *
 * @param {string} name bare package specifier
 * @returns {Promise<any>} module namespace
 */
export async function loadShipped(name) {
  const cached = cache.get(name)
  if (cached !== undefined) return cached
  const pending = (async () => {
    let lastError
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        return await import(name)
      } catch (error) {
        lastError = error
        if (error?.code !== 'ERR_MODULE_NOT_FOUND' && error?.code !== 'MODULE_NOT_FOUND') throw error
      }
      for (const dir of installDirs()) {
        try {
          const require = createRequire(path.join(dir, 'package.json'))
          const resolved = require.resolve(name)
          return await import(esmEntryUrl(resolved))
        } catch (error) {
          lastError = error
          if (error?.code === 'ERR_MODULE_NOT_FOUND' || error?.code === 'MODULE_NOT_FOUND') continue
          if (RETRYABLE.has(error?.code)) break
          throw error
        }
      }
      // A concurrent plugin import may still be evaluating a dependency; give it
      // a turn before retrying the whole chain.
      await new Promise(resolve => setTimeout(resolve, 10 * (attempt + 1)))
    }
    throw new Error(
      `无法解析 dsh 内置包 ${name}：既不在当前 profile，也不在 DSH 安装目录（${installDirs().join(', ') || '未找到'}）。`
      + (lastError === undefined ? '' : ` 最后一次错误：${lastError?.code ?? ''} ${lastError?.message ?? lastError}`),
    )
  })()
  cache.set(name, pending)
  return pending
}
