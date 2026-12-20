/** Build a seven-route production reference by importing the original pages. */
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const referenceRoot = path.join(root, '.audit-fn8a/reference-app')
const originalRoutes = Object.freeze({
  '/': 'app/page.tsx', '/studio': 'app/studio/page.tsx', '/account': 'app/account/page.tsx',
  '/studio/settings': 'app/studio/settings/page.tsx', '/studio/quick-ask': 'app/studio/quick-ask/page.tsx',
  '/studio/computer-use-pip': 'app/studio/computer-use-pip/page.tsx',
  '/internal/design-tokens': 'app/internal/design-tokens/page.tsx',
})

/** Every process gets an empty owned profile; inherited credentials are omitted. */
function isolatedEnvironment(profile, extras = {}) {
  const env = Object.fromEntries(['SystemRoot', 'WINDIR', 'COMSPEC', 'PATH', 'PATHEXT', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE']
    .filter(key => process.env[key]).map(key => [key, process.env[key]]))
  return { ...env, NODE_ENV: 'production', NEXT_TELEMETRY_DISABLED: '1',
    TEMP: path.join(profile, 'temp'), TMP: path.join(profile, 'temp'),
    HOME: profile, USERPROFILE: profile, APPDATA: path.join(profile, 'roaming'), LOCALAPPDATA: path.join(profile, 'local'),
    CODEVALANCHE_WORKSPACE_ROOT: path.join(profile, 'workspaces'),
    CODEVALANCHE_DESKTOP_USER_DATA_DIR: path.join(profile, 'user-data'),
    CODEVALANCHE_AGENT_EVENT_LOG_ROOT: path.join(profile, 'agent-events'),
    CODEVALANCHE_DESKTOP_SETTINGS_PATH: path.join(profile, 'settings.json'),
    CODEVALANCHE_AUDIT_LOCAL_CHAIN: '1', CODEVALANCHE_AUDIT_LOCAL_CHAIN_ROOT: path.join(profile, 'audit'),
    CODEVALANCHE_WORKSPACE_GIT_INIT: '0', CODEVALANCHE_IDENTITY_ADAPTER: 'desktop-cookie',
    MANAGED_ENGINE_DISABLE_SIDECAR: '1', ...extras }
}

async function prepareProfile(profile) {
  for (const dir of ['', 'temp', 'roaming', 'local', 'workspaces', 'user-data', 'agent-events', 'audit']) {
    await fs.mkdir(path.join(profile, dir), { recursive: true })
  }
}

async function write(relative, value) {
  const file = path.join(referenceRoot, relative)
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, value)
}

export async function prepareReference() {
  for (const source of Object.values(originalRoutes)) {
    await write(source, `export { default } from '@/` + source.replace(/\.tsx$/u, '') + `'\n`)
  }
  await write('app/layout.tsx', `export { default, metadata } from '@/app/layout'\n`)
  await write('app/studio/layout.tsx', `export { default } from '@/app/studio/layout'\n`)
  await write('package.json', JSON.stringify({ name: 'fn8a-original-page-reference', private: true, type: 'module' }, null, 2))
  await write('tsconfig.json', JSON.stringify({ extends: '../../tsconfig.json', compilerOptions: {
    paths: { '@/*': ['../../*'] }, tsBuildInfoFile: './.next/cache/reference-typescript.tsbuildinfo',
  }, include: ['next-env.d.ts', 'app/**/*.tsx', 'proxy.ts', '.next/types/**/*.ts'], exclude: ['node_modules'] }, null, 2))
  await write('postcss.config.mjs', `export {default} from '../../postcss.config.mjs'\n`)
  await write('next.config.mjs', `import path from 'node:path'\nimport {fileURLToPath} from 'node:url'\nconst root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')\nexport default { agentRules: false, images: {unoptimized: true}, outputFileTracingRoot: root, experimental: {externalDir: true}, typescript: {ignoreBuildErrors: true}, serverExternalPackages: ['onnxruntime-node','pino','thread-stream','@openai/codex','@modelcontextprotocol/sdk','ts-morph','@ts-morph/common','typescript'] }\n`)
  // This is a documented harness proxy, not the desktop request gate. It only
  // supplies the original layout's nonce with the canonical production policy.
  await write('proxy.ts', `import {NextResponse, type NextRequest} from 'next/server'\nimport {buildCodevalancheDocumentContentSecurityPolicy,createCodevalancheCspNonce,CODEVALANCHE_CSP_NONCE_REQUEST_HEADER} from '@/lib/security/codevalancheContentSecurityPolicy.ts'\nexport function proxy(request: NextRequest) {const headers = new Headers(request.headers); const nonce=createCodevalancheCspNonce(); const policy=buildCodevalancheDocumentContentSecurityPolicy({nonce}); headers.set('content-security-policy',policy);headers.set(CODEVALANCHE_CSP_NONCE_REQUEST_HEADER,nonce);const response=NextResponse.next({request:{headers}});response.headers.set('content-security-policy',policy);return response}\nexport const config = {matcher: ['/:path*']}\n`)
  await fs.cp(path.join(root, 'public'), path.join(referenceRoot, 'public'), { recursive: true })
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await prepareReference()
  if (!process.argv.includes('--prepare-only')) {
    const available = await fs.statfs(root)
    assert.ok(available.bavail * available.bsize >= 8 * 1024 ** 3, 'C: must have at least 8 GiB free before a reference compilation')
    const profile = path.join(root, '.audit-fn8a/reference-build-profile')
    await prepareProfile(profile)
    await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(root, 'node_modules/next/dist/bin/next'), 'build', referenceRoot, '--webpack'], {
        cwd: root, env: isolatedEnvironment(profile, { CODEVALANCHE_SESSION_SECRET: 'fn8a-reference-build-empty-profile-only' }), stdio: 'inherit',
      })
      child.once('error', reject)
      child.once('exit', code => code === 0 ? resolve() : reject(new Error(`Original-page reference compilation exited ${code}`)))
    })
  }
}
