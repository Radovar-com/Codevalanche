import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import net from 'node:net'
import { spawn } from 'node:child_process'

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-bundle-'))
const seed = path.join(root, 'seed.json')
const output = path.resolve(process.env.STUDIO_BENCH_OUTPUT || 'scratchpad/studio-bundle/production.json')
await fs.mkdir(path.dirname(output), { recursive: true })
const env = { ...process.env,
  CODEVALANCHE_WORKSPACE_ROOT: path.join(root, 'workspaces'),
  CODEVALANCHE_DESKTOP_USER_DATA_DIR: path.join(root, 'user-data'),
  CODEVALANCHE_AGENT_EVENT_LOG_ROOT: path.join(root, 'agent-events'),
  CODEVALANCHE_AUDIT_LOCAL_CHAIN: '1', CODEVALANCHE_AUDIT_LOCAL_CHAIN_ROOT: path.join(root, 'audit'),
  CODEVALANCHE_WORKSPACE_GIT_INIT: '0', CODEVALANCHE_IDENTITY_ADAPTER: 'desktop-cookie',
  CODEVALANCHE_SESSION_SECRET: crypto.randomBytes(32).toString('hex'),
  CODEVALANCHE_DESKTOP_LAUNCH_TOKEN: crypto.randomBytes(32).toString('hex'),
  STUDIO_BENCH_SEED: seed, STUDIO_BENCH_OUTPUT: output }
delete env.CODEVALANCHE_ALLOW_LOCAL_DEV
function run(args, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { env: { ...env, ...extraEnv }, stdio: 'inherit' })
    child.on('error', reject)
    child.on('exit', (code, signal) => code === 0 ? resolve() : reject(new Error(`${args[0]} exited ${code ?? signal}`)))
  })
}
let server
try {
  await run(['--experimental-strip-types', 'scripts/seed-studio-bundle-benchmark.mjs', seed], { NODE_ENV: 'test', CODEVALANCHE_IDENTITY_ADAPTER: 'local-dev' })
  const listener = net.createServer()
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve))
  const port = listener.address().port
  await new Promise(resolve => listener.close(resolve))
  env.STUDIO_BENCH_ORIGIN = `http://127.0.0.1:${port}`
  server = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '--hostname', '127.0.0.1', '--port', String(port)],
    { env: { ...env, NODE_ENV: 'production' }, stdio: ['ignore', 'pipe', 'pipe'] })
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Production server startup timed out')), 60_000)
    server.once('error', reject)
    server.once('exit', code => { clearTimeout(timer); reject(new Error(`Production server exited ${code}`)) })
    server.stdout.on('data', data => {
      if (String(data).includes('Ready in')) { clearTimeout(timer); resolve() }
    })
    server.stderr.on('data', data => process.stderr.write(data))
  })
  await run(['scripts/measure-studio-bundle.mjs'])
  await run(['scripts/check-studio-bundle.mjs', output])
} finally {
  if (server && server.exitCode === null) {
    const exited = new Promise(resolve => server.once('exit', resolve))
    server.kill('SIGTERM')
    const timer = setTimeout(() => server.kill('SIGKILL'), 5000)
    await exited
    clearTimeout(timer)
  }
  await fs.rm(root, { recursive: true, force: true })
}
