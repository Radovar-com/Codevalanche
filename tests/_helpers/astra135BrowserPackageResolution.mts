import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { moduleResolve } from 'import-meta-resolve'

/** Follow browser/import exports without activating a package's Node branch.
 * Legacy CommonJS files retain extension and directory lookup. */
export function resolveBrowserFixturePackage(specifier: string, from: string): string {
  try {
    return fileURLToPath(moduleResolve(specifier, pathToFileURL(from), new Set(['browser', 'import', 'default']), false))
  } catch (error) {
    if (!['ERR_MODULE_NOT_FOUND', 'ERR_UNSUPPORTED_DIR_IMPORT', 'ERR_PACKAGE_PATH_NOT_EXPORTED'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
    return createRequire(from).resolve(specifier)
  }
}
