// The ONE seam between the probe and the bridge under test.
//
// A bridge host is a child process speaking the shell's line-delimited JSON on
// stdin/stdout (`{"id":1,"method":"start","params":{...}}` -> `{"id":1,"result":{...}}`),
// the protocol the retired Node host spoke and the Rust bridge speaks: the host is
// the Rust example executable (codevalanche-phone-bridge examples/phone_bridge_host.rs).
// The probe only ever uses this interface:
//
//   adapter.start({profileDir, engineUrl, launchToken, relayOrigin}) -> {state, tls, port}
//   adapter.openPairing()   -> {ok, code, expiresAt, endpoints, qrPayload}
//   adapter.revokeDevice(id)-> {ok, ...}
//   adapter.listDevices()   -> {ok, devices}
//   adapter.stop()
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { createServer } from 'node:net'
import { mkdirSync, writeFileSync, openSync, closeSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { deriveCompanionRelayRoomId } from '../../cloudflare/companion/room.mjs'
import { writeTlsMaterial } from './tls.mjs'

export const RELAY_OWNER_CONFIG_FILE = 'companion-relay-owner.json'
// Only what a child needs to run; never the parent's tokens (the shell env carries update credentials).
const ENV_ALLOWLIST = ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'windir', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'COMSPEC', 'PATHEXT', 'ProgramData', 'ProgramFiles', 'NUMBER_OF_PROCESSORS', 'OS']
const cleanEnv = (extra = {}) => ({ ...Object.fromEntries(ENV_ALLOWLIST.filter(k => process.env[k] !== undefined).map(k => [k, process.env[k]])), ...extra })

export async function freePort() {
  const probe = createServer()
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const { port } = probe.address()
  await new Promise((resolve) => probe.close(resolve))
  return port
}

/**
 * Provision a fresh private relay room for this run: a random host token (never an
 * owner's), the derived room id, and the owner config file the bridge reads from
 * beside its device registry. relayOrigin null -> relay explicitly OFF.
 */
export async function writeRelayOwnerConfig(profileDir, relayOrigin) {
  const file = join(profileDir, RELAY_OWNER_CONFIG_FILE)
  if (!relayOrigin) { writeFileSync(file, JSON.stringify({ enabled: false }), { mode: 0o600 }); return null }
  const hostToken = randomBytes(32).toString('base64url')
  const roomId = await deriveCompanionRelayRoomId(hostToken)
  const origin = new URL(relayOrigin)
  const value = { enabled: true, url: `${origin.protocol}//${origin.host}/v1/companion-relay/${roomId}`, roomId, hostToken }
  const handle = openSync(file, 'wx', 0o600)
  try { writeSync(handle, JSON.stringify(value)) } finally { closeSync(handle) }
  return { roomId, url: value.url }   // the host token stays in the file, never reported
}

export function createHostProcessAdapter({ command, args = [], cwd, label = 'host-process', env = {} }) {
  let child, next = 0, stderr = ''
  const pending = new Map()
  let exited = Promise.resolve()

  function call(method, params = {}, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const id = ++next
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`host ${method} timed out`)) }, timeoutMs)
      pending.set(id, { resolve, timer })
      child.stdin.write(JSON.stringify({ id, method, params }) + '\n')
    })
  }

  return {
    name: label,
    get diagnostics() { return stderr.slice(-2000) },
    async start({ profileDir, engineUrl, launchToken, relayOrigin = null, port }) {
      const registryDir = join(profileDir, 'bridge')
      mkdirSync(registryDir, { recursive: true })
      const tls = writeTlsMaterial(join(profileDir, 'tls'))
      const relay = await writeRelayOwnerConfig(registryDir, relayOrigin)
      const listenPort = port ?? await freePort()
      child = spawn(command, args, { cwd, env: cleanEnv(env), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
      exited = new Promise((resolve) => child.once('close', resolve))
      child.stderr.on('data', (d) => { stderr += d })
      const lines = createInterface({ input: child.stdout })
      lines.on('line', (line) => {
        let frame; try { frame = JSON.parse(line) } catch { return }
        const entry = pending.get(frame.id)
        if (entry) { pending.delete(frame.id); clearTimeout(entry.timer); entry.resolve(frame.result) }
      })
      const state = await call('start', { target: engineUrl, launchToken, registryPath: join(registryDir, 'devices.json'), port: listenPort, tls }, 30000)
      return { state, tls, port: state?.port ?? listenPort, relay }
    },
    getState: () => call('getState'),
    openPairing: () => call('openPairing', {}, 20000),
    listDevices: () => call('listDevices'),
    revokeDevice: (deviceId) => call('revokeDevice', { deviceId }),
    readAudit: (limit) => call('readAudit', { limit }),
    async stop() {
      if (!child) return
      try { await call('stop', {}, 5000) } catch { /* host may already be gone */ }
      try { child.stdin.end() } catch { /* closed */ }
      const timer = setTimeout(() => child.kill(), 4000)
      await exited
      clearTimeout(timer)
    },
  }
}
