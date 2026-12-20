/** Measurement-only signed shell transport. It can launch only the caller's fake CLI in its disposable tree. */
import { spawn, execFile } from 'node:child_process'
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import { measurementCustodyExecutable } from './custody-build.mjs'

const REQUEST_DOMAIN = 'codevalanche-backend-lifecycle-v1\0'
const RESPONSE_DOMAIN = 'codevalanche-backend-lifecycle-response-v1\0'
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const within = (root, child) => { const relative = path.relative(root, child); return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative)) }

export async function startMeasurementShell({ capability, generation, profile, allowedExecutable, allowedRoot = profile, custodyExecutable = measurementCustodyExecutable() }) {
  const key = Buffer.from(capability, 'hex'), operations = new Map(), children = new Map(), custody = new Map()
  const permitted = await realpath(allowedExecutable), root = await realpath(allowedRoot)
  const stats = { requests: 0, spawned: 0, writes: 0, polls: 0, prepared: 0, proved: 0, settled: 0, refused: 0, refusalCodes: {} }
  const stable = value => JSON.stringify(Object.entries(value || {}).sort(([a], [b]) => a.localeCompare(b)))
  const refuse = code => { stats.refused++; stats.refusalCodes[code] = (stats.refusalCodes[code] || 0) + 1 }
  const custodyCall = input => new Promise((resolve, reject) => {
    const child = execFile(custodyExecutable, { maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) return reject(Error('measurement_custody_probe_failed: ' + stderr.slice(0, 300)))
      try { const value = JSON.parse(stdout); if (!value.ok) reject(Error(value.error)); else resolve(value) } catch (error) { reject(error) }
    })
    child.stdin.end(JSON.stringify({ ...input, profile }))
  })
  const operationFor = request => {
    const current = operations.get(request.operationId)
    if (!current || request.generation !== generation || request.permitNonce !== current.permitNonce) throw Error('measurement_operation_refused')
    return current
  }
  const handle = async message => {
    stats.requests++
    const request = message.request || message
    if (request.generation !== generation) return { ok: false, error: 'backend_generation_stale' }
    if (message.action === 'listUnpublished') return { ok: true, requestId: message.requestId, bindings: [], nextCursor: null }
    if (message.action === 'publishRunNotification') return { ok: true }
    if (message.action === 'wakePromptQueue') return { ok: true, wakeId: message.wakeId }
    if (message.action === 'operation') {
      const command = request.command
      if (command.method === 'reserveRun') {
        const old = operations.get(request.operationId)
        if (old) {
          if (old.runId !== command.runId || old.journalLogId !== command.journalLogId || stable(old.scope) !== stable(command.scope)) throw Error('measurement_reservation_conflict')
          return { ok: true, phase: old.phase, permitNonce: old.permitNonce }
        }
        if (request.sequence !== 0) throw Error('measurement_sequence_refused')
        const current = { phase: 'admitted', permitNonce: randomUUID(), runId: command.runId, journalLogId: command.journalLogId, scope: command.scope, requestSha256: command.scope.requestSha256, sequence: 0, mutations: new Map() }
        operations.set(request.operationId, current)
        return { ok: true, phase: current.phase, permitNonce: current.permitNonce }
      }
      const current = operationFor({ ...request, permitNonce: command.permitNonce })
      const oldMutation = current.mutations.get(request.sequence)
      if (oldMutation) { if (oldMutation.digest !== stable(command)) throw Error('measurement_sequence_conflict'); return oldMutation.reply }
      const allowed = { admitted: ['executing', 'releasing'], executing: ['persisting'], persisting: ['releasing'] }
      if (command.method !== 'phase' || request.sequence !== current.sequence + 1 || !allowed[current.phase]?.includes(command.phase)) throw Error('measurement_phase_refused')
      current.phase = command.phase; current.sequence = request.sequence
      const reply = { ok: true, phase: current.phase }
      current.mutations.set(request.sequence, { digest: stable(command), reply })
      return reply
    }
    if (message.action === 'proveTurnCustody') {
      const reference = custody.get(message.turnId)
      if (!reference || JSON.stringify(reference.binding) !== JSON.stringify(message.binding)) return { ok: false, error: 'measurement_custody_missing' }
      const result = await custodyCall({ action: 'prove', workspace: reference.workspace, turnId: reference.turnId, binding: reference.binding })
      stats.proved++
      return result
    }
    if (['settleCurrent', 'settleContained', 'settleUnpublished'].includes(message.action)) {
      const current = operations.get(request.operationId)
      if (!current || !['releasing', 'parked', 'released'].includes(current.phase) || request.targetGeneration !== generation || request.runId !== current.runId || request.journalLogId !== current.journalLogId || stable(request.scope) !== stable(current.scope) || !Number.isSafeInteger(request.terminalSequence) || request.terminalSequence < 2 || !Number.isSafeInteger(request.committedEventCount) || request.committedEventCount < request.terminalSequence || !['terminalEventSha256', 'committedHeadMac', 'projectionMessageSha256', 'cleanupReadbackSha256'].every(key => /^[a-f0-9]{64}$/u.test(request[key] || ''))) throw Error('measurement_settlement_refused')
      const digest = JSON.stringify([request.targetGeneration, request.operationId, request.runId, request.journalLogId, stable(request.scope), request.terminalSequence, request.terminalEventSha256, request.projectionMessageSha256, request.cleanupReadbackSha256])
      if (current.settlementDigest && current.settlementDigest !== digest) throw Error('measurement_settlement_conflict')
      current.settlementDigest = digest
      const alive = [...children.values()].some(entry => entry.operationId === request.operationId && !entry.closed.done)
      const previous = current.phase; current.phase = alive ? 'parked' : 'released'
      if (current.phase === 'released' && previous !== 'released') stats.settled++
      return { ok: true, phase: current.phase }
    }
    const current = operationFor(request)
    if (['validateExecution', 'prepareTurnCustody', 'attachTurnCustody', 'spawnProcess'].includes(message.action)) {
      if (current.phase !== 'executing') throw Error('measurement_execution_closed')
      if (request.runId !== current.runId || request.requestSha256 !== current.requestSha256) throw Error('measurement_execution_binding_refused')
    }
    if (message.action === 'validateExecution') return { ok: true, validationChallenge: message.validationChallenge }
    if (message.action === 'prepareTurnCustody') {
      const binding = { generation, operationId: request.operationId, runId: request.runId, requestSha256: request.requestSha256 }
      const result = await custodyCall({ action: 'prepare', workspace: request.workspaceRoot, turnId: request.turnId, binding, ownerPid: request.ownerPid })
      custody.set(result.custody.turnId, { ...result.custody, workspace: request.workspaceRoot, ownerPid: request.ownerPid })
      stats.prepared++
      return result
    }
    if (message.action === 'attachTurnCustody') { const stored = custody.get(request.turnId); const { turnId, binding, ticket, kind } = stored; return { ok: true, custody: { turnId, binding, ticket, kind } } }
    if (message.action === 'spawnProcess') {
      const executable = await realpath(request.executable).catch(() => '')
      const cwd = await realpath(request.cwd).catch(() => '')
      if (executable !== permitted || !within(root, cwd)) return { ok: false, error: 'measurement_executable_refused' }
      const identity = randomUUID(), output = [], closed = { done: false, code: null }
      const child = spawn(executable, request.args, { cwd, env: request.env, stdio: ['pipe', 'pipe', 'pipe'], detached: true, shell: false })
      await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject) })
      child.stdout.on('data', bytes => { for (let start = 0; start < bytes.length; start += 3072) output.push({ stream: 'stdout', data: bytes.subarray(start, start + 3072).toString('base64') }) })
      child.stderr.on('data', bytes => { for (let start = 0; start < bytes.length; start += 3072) output.push({ stream: 'stderr', data: bytes.subarray(start, start + 3072).toString('base64') }) })
      child.once('close', code => { closed.done = true; closed.code = code })
      children.set(identity, { child, operationId: request.operationId, output, closed })
      if (request.agentTurnCustody) {
        const reference = request.agentTurnCustody
        await custodyCall({ action: 'arm', workspace: request.cwd, turnId: reference.turnId, binding: reference.binding, attemptId: request.attemptId, processIdentity: identity, pid: child.pid })
      }
      stats.spawned++
      return { ok: true, processIdentity: identity, pid: child.pid, outputWaitMaxMs: 250, ...(request.agentTurnCustody ? { agentTurnCustody: request.agentTurnCustody } : {}) }
    }
    if (message.action === 'processIo') {
      const entry = children.get(request.processIdentity)
      if (!entry || entry.operationId !== request.operationId) return { ok: false, error: 'measurement_process_missing' }
      const command = request.command
      if (command.kind === 'write') { stats.writes++; entry.child.stdin.write(Buffer.from(command.dataBase64, 'base64')); return { ok: true } }
      if (command.kind === 'closeInput') { entry.child.stdin.end(); return { ok: true } }
      if (command.kind !== 'poll') return { ok: false, error: 'measurement_io_refused' }
      stats.polls++
      const deadline = Date.now() + Math.min(250, Number(command.waitMs) || 0)
      while (!entry.output.length && !entry.closed.done && Date.now() < deadline) await wait(5)
      const chunks = entry.output.splice(0, 2)
      const complete = entry.closed.done && !entry.output.length
      if (complete) chunks.push({ stream: 'stdout', closed: true }, { stream: 'stderr', closed: true })
      return { ok: true, chunks, exitCode: entry.closed.code, contained: complete, outputComplete: complete, inputFailed: false, waitExpired: chunks.length === 0 }
    }
    if (message.action === 'cancelProcess') {
      for (const [identity, entry] of children) if (entry.operationId === request.operationId && (!request.processIdentity || identity === request.processIdentity) && !entry.closed.done) { try { process.kill(-entry.child.pid, 'SIGTERM') } catch {} }
      return { ok: true, contained: true }
    }
    return { ok: false, error: 'measurement_action_unknown' }
  }
  const server = http.createServer((request, response) => {
    const chunks = []
    let size = 0
    request.on('data', chunk => { size += chunk.length; if (size > 262144) request.destroy(); else chunks.push(chunk) })
    request.on('end', () => {
      const body = Buffer.concat(chunks)
      const presented = request.headers['x-codevalanche-backend-signature']
      const expected = createHmac('sha256', key).update(REQUEST_DOMAIN).update(body).digest('hex')
      if (request.url !== '/__codevalanche_native/run-lifecycle/v1' || typeof presented !== 'string' || presented.length !== expected.length || !timingSafeEqual(Buffer.from(presented), Buffer.from(expected))) { refuse('measurement_signature_refused'); response.writeHead(403); response.end('{"ok":false,"error":"measurement_signature_refused"}'); return }
      const send = value => {
        if (value.ok !== true) refuse(value.error || 'measurement_handler_failed')
        const bytes = Buffer.from(JSON.stringify(value)), status = Buffer.alloc(2); status.writeUInt16BE(200)
        const signature = createHmac('sha256', key).update(RESPONSE_DOMAIN).update(status).update(createHash('sha256').update(body).digest()).update(bytes).digest('hex')
        response.writeHead(200, { 'content-type': 'application/json', 'x-codevalanche-backend-response-signature': signature }); response.end(bytes)
      }
      void Promise.resolve().then(() => handle(JSON.parse(body))).then(send, error => send({ ok: false, error: error.message }))
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return { origin: `http://127.0.0.1:${server.address().port}`, stats: () => ({ ...stats, operations: operations.size, released: [...operations.values()].filter(value => value.phase === 'released').length, liveChildren: [...children.values()].filter(value => !value.closed.done).length }), async close() {
    for (const entry of children.values()) if (!entry.closed.done) { try { process.kill(-entry.child.pid, 'SIGKILL') } catch {} }
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve))
  } }
}
