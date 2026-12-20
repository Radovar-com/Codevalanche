import { win32, posix } from 'node:path'

// Set by the authenticated bridge, never copied from a browser envelope.
// Spoofing this header can only add a restriction; it grants no authority.
// It is deliberately not an x-codevalanche-* authority header: the native
// proxy removes those. This ordinary restriction survives its unmodified door.
export const BROWSER_WORKSPACE_POLICY_HEADER = 'x-browser-workspace-policy'

function canonical(value, platform) {
  if (typeof value !== 'string' || !value || value.includes('\0')) return null
  const spelling = value.replace(/^\\\\\?\\/u, '')
  const windows = platform === 'win32' || /^[A-Za-z]:[/\\]/u.test(spelling)
  const paths = windows ? win32 : posix
  if (!paths.isAbsolute(spelling)) return null
  const normalized = paths.resolve(spelling).replace(/\\/gu, '/').replace(/\/+$/u, '') || '/'
  return windows ? normalized.toLowerCase() : normalized
}

const within = (value, root) => value === root || value.startsWith(root === '/' ? '/' : root + '/')

/** One policy for both lexical admission and physical, already-registered roots.
 * resolvePhysicalPath is supplied only at the native filesystem boundary.
 * It resolves directory identities, never reads any file contents.
 * @param {string} value
 * @param {readonly (string | undefined)[]} privateRoots
 * @param {{ platform?: NodeJS.Platform, resolvePhysicalPath?: (path: string) => string }} [options]
 */
export function isBrowserWorkspaceOutsidePrivateRoots(value, privateRoots, { platform = process.platform, resolvePhysicalPath } = {}) {
  try {
    const resolve = input => canonical(resolvePhysicalPath ? resolvePhysicalPath(input) : input, platform)
    const root = resolve(value)
    if (!root || !Array.isArray(privateRoots) || privateRoots.length === 0) return false
    return privateRoots.every(input => {
      const protectedRoot = resolve(input)
      return protectedRoot !== null && !within(root, protectedRoot) && !within(protectedRoot, root)
    })
  } catch {
    // An unavailable authority or an unresolved physical directory is not a grant.
    return false
  }
}
