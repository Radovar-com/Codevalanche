import { createRequire } from 'node:module'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { getEnvironment } from '../../lib/config/environment.ts'
import { readWindowsEnvValue } from '../codevalanche-desktop-build-env.mjs'

export const VERIFICATION_ENTRY = 'verifica:schimbarea'
const CATALOG = 'scripts/testing/verification-suites.json'

function readPackage(root) {
  return JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
}

function describeSuite(definition, profiles) {
  if (Array.isArray(definition.steps)) return definition.steps.join(' && ')
  if (typeof definition.shell === 'string') return definition.shell
  const flags = profiles[definition.profile]
  if (!Array.isArray(flags) || !Array.isArray(definition.args)) throw new Error('Profil de test necunoscut.')
  return ['node', ...flags, ...definition.args].join(' ')
}

export function parseVerificationSuites(text) {
  if (text === undefined) return {}
  const { profiles, suites } = JSON.parse(text)
  if (!suites || typeof suites !== 'object' || Array.isArray(suites)) throw new Error('Catalog de suite invalid.')
  return Object.fromEntries(Object.entries(suites).map(([name, definition]) => [
    name, describeSuite(definition, profiles),
  ]))
}

function readSuites(root) {
  const location = path.join(root, CATALOG)
  return parseVerificationSuites(existsSync(location) ? readFileSync(location, 'utf8') : undefined)
}

/** Report the actual named recipes, including operations still exposed as npm scripts. */
export function readVerificationScripts(root, scripts = readPackage(root).scripts) {
  return { ...readSuites(root), ...scripts }
}

export function verificationNpmArgs(scripts, name, args = [], { lifecycle = true } = {}) {
  if (Object.hasOwn(scripts, name)) {
    return ['run', name, ...(lifecycle ? [] : ['--ignore-scripts']), ...(args.length ? ['--', ...args] : [])]
  }
  return ['run', VERIFICATION_ENTRY, '--', '--suita', name, ...(lifecycle ? [] : ['--fara-carlige']),
    ...(args.length ? ['--', ...args] : [])]
}

function routeSuiteCalls(command, operational, recipes) {
  return command.replace(
    /(^|&&\s*|\|\|\s*)npm\s+(?:(?:run|run-script)\s+([\w:.-]+)|(test)\b)(\s+--ignore-scripts\b)?/gu,
    (original, before, runName, testName, noHooks) => {
      const name = runName ?? testName
      if (Object.hasOwn(operational, name) || !Object.hasOwn(recipes, name)) return original
      const args = verificationNpmArgs(operational, name, [], { lifecycle: !noHooks })
      return before + ['npm', ...args].join(' ')
    },
  )
}

/**
 * Reuse the launcher of the npm CLI that invoked this entry. It supplies the
 * local bin path and shell quoting for the few suites that use a pipeline.
 */
export async function runVerificationSuite(root, name, args, { lifecycle = true } = {}) {
  const pkg = readPackage(root)
  const recipes = readSuites(root)
  if (!Object.hasOwn(recipes, name)) {
    console.error(`Suită necunoscută: ${name}`)
    return 2
  }
  const env = getEnvironment()
  const npm = readWindowsEnvValue(env, 'npm_execpath')
  if (!npm || !path.isAbsolute(npm)) {
    console.error(`Porniți suita prin npm run ${VERIFICATION_ENTRY}.`)
    return 2
  }
  const runScript = createRequire(npm)('@npmcli/run-script')
  const scripts = { ...recipes, ...pkg.scripts }
  const hooks = lifecycle && readWindowsEnvValue(env, 'npm_config_ignore_scripts') !== 'true'
  const scriptShell = readWindowsEnvValue(env, 'npm_config_script_shell')
  const events = hooks ? ['pre' + name, name, 'post' + name] : [name]
  try {
    for (const event of events) {
      if (!Object.hasOwn(scripts, event)) continue
      await runScript({
        event,
        path: root,
        pkg,
        cmd: routeSuiteCalls(scripts[event], pkg.scripts, recipes),
        args: event === name ? args : [],
        scriptShell,
        stdio: 'inherit',
      })
    }
  } catch (error) {
    if (Number.isInteger(error?.code) && error.code > 0) return error.code
    console.error(error?.message ?? String(error))
    return 1
  }
  return 0
}
