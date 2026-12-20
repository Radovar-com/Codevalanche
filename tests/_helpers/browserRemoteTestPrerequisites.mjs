import { existsSync, statSync } from 'node:fs'
import path from 'node:path'

const unavailable = name => { throw new Error(`NOT QUALIFIED: configure existing ${name}; no installation or build is performed`) }
export function requireBrowserRemoteExecutable(name, env = process.env) {
  const file = env[name]
  if (typeof file !== 'string' || !path.isAbsolute(file)) unavailable(name)
  try { if (!statSync(file).isFile()) unavailable(name) } catch { unavailable(name) }
  return file
}
export function requireBrowserRemoteDependencies(env = process.env) {
  const deps = env.CODEVALANCHE_BROWSER_DEPS
  if (typeof deps !== 'string' || !path.isAbsolute(deps) || !['next', 'typescript', 'react'].every(name => existsSync(path.join(deps, name, 'package.json')))
    || !existsSync(path.join(deps, 'next/dist/compiled/webpack/webpack.js'))) unavailable('CODEVALANCHE_BROWSER_DEPS')
  return deps
}
export function verifyBrowserRemoteHostPrerequisites(env = process.env) {
  if (env.CODEVALANCHE_BROWSER_TEST_OPT_IN !== '1') unavailable('CODEVALANCHE_BROWSER_TEST_OPT_IN=1')
  const kernelHost = requireBrowserRemoteExecutable('CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH', env)
  return { kernelHost, deps: requireBrowserRemoteDependencies(env), chrome: requireBrowserRemoteExecutable('CODEVALANCHE_TEST_CHROME', env),
    openssl: requireBrowserRemoteExecutable('CODEVALANCHE_TEST_OPENSSL', env), tlsHost: requireBrowserRemoteExecutable('CODEVALANCHE_BRIDGE_TLS_HOST', env),
    nativeProducer: requireBrowserRemoteExecutable('SEC1_AUDIT_PRODUCER_MODULE', env), nativeFixture: requireBrowserRemoteExecutable('SEC1_NATIVE_AUDIT_FIXTURE', env), tlsFixture: requireBrowserRemoteTlsFixture(env) }
}
export function requireBrowserRemoteTlsFixture(env = process.env) {
  const root = env.BASE64_TLS_FIXTURE_ROOT
  if (typeof root !== 'string' || !path.isAbsolute(root) || !['fixture.crt', 'fixture.key'].every(file => existsSync(path.join(root, file)))) unavailable('BASE64_TLS_FIXTURE_ROOT')
  return root
}
export function verifyBrowserRemoteIdbPrerequisites(env = process.env) {
  if (env.CODEVALANCHE_BROWSER_TEST_OPT_IN !== '1') unavailable('CODEVALANCHE_BROWSER_TEST_OPT_IN=1')
  return { chrome: requireBrowserRemoteExecutable('CODEVALANCHE_TEST_CHROME', env), openssl: requireBrowserRemoteExecutable('CODEVALANCHE_TEST_OPENSSL', env) }
}
