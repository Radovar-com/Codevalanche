import { createHash, createHmac } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { ProjectScope } from '../../lib/projects/codevalancheProjectsContracts.ts'

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
/** The key order the signature was computed over. */
const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (!value || typeof value !== 'object') return JSON.stringify(value)
  const record = value as Record<string, unknown>
  return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`
}
const pretty = (value: unknown) => JSON.stringify(value, null, 2) + '\n'

/** The files of a signed journal, where the Node service of older versions kept them. */
export function legacyControlJournalPaths(rootDir: string) {
  const root = path.resolve(rootDir)
  const real = fs.realpathSync.native(root)
  const identity = sha256(process.platform === 'win32' ? real.toLowerCase() : real)
  return {
    rootDir: root,
    manifestPath: path.join(root, 'manifest.json'),
    eventsPath: path.join(root, 'events.jsonl'),
    auditPath: path.join(root, 'events.audit.jsonl'),
    headPath: path.join(root, 'events.head.json'),
    auditKeyPath: path.join(root, 'events.audit.key'),
    transactionPath: path.join(root, 'events.transaction.json'),
    anchorPath: path.join(path.dirname(root), '.creator-agent-log-anchors', identity + '.head.json'),
  }
}

/**
 * Adds a control stream to a signed journal exactly as the Node service of older
 * versions wrote it: event line, audit chain, head, anchor and lease. The app
 * must be stopped. A journal whose signed state is not whole is refused.
 */
export function writeLegacyControlJournal(input: {
  rootDir: string; ownerId: string; scope: ProjectScope; ts: string
  changes: { operationId: string; data: Record<string, unknown> }[]
}) {
  const { scope, ts, changes } = input
  const paths = legacyControlJournalPaths(input.rootDir)
  const { audit } = JSON.parse(fs.readFileSync(paths.manifestPath, 'utf8'))
  if (audit?.algorithm !== 'hmac-sha256' || audit.keyStorage !== 'local_file' || audit.keyPath) {
    throw new Error('Scrierea cere un jurnal semnat cu material local profilului.')
  }
  const secret = fs.readFileSync(paths.auditKeyPath, 'utf8').trim()
  if (sha256(secret).slice(0, 16) !== audit.keyId) throw new Error('Cheia jurnalului nu este cea din manifest.')
  const signed = <T extends object>(value: T) =>
    ({ ...value, mac: createHmac('sha256', secret).update(canonical(value)).digest('hex') })

  const { mac, ...head } = JSON.parse(fs.readFileSync(paths.headPath, 'utf8'))
  let events = fs.readFileSync(paths.eventsPath, 'utf8')
  let entries = fs.readFileSync(paths.auditPath, 'utf8')
  if (signed(head).mac !== mac || head.logId !== audit.logId || fs.existsSync(paths.transactionPath)
    || fs.readFileSync(paths.anchorPath, 'utf8') !== fs.readFileSync(paths.headPath, 'utf8')
    || Buffer.byteLength(events) !== head.eventsBytes || Buffer.byteLength(entries) !== head.auditBytes) {
    throw new Error('Jurnalul semnat nu este întreg.')
  }

  const streamId = 'project-control:' + sha256(JSON.stringify([scope.tenantId, scope.principalId, scope.projectId]))
  if (events.includes(JSON.stringify(streamId))) throw new Error('Jurnalul de control există deja.')
  let { eventCount, lastMac } = head as { eventCount: number; lastMac: string | null }
  changes.forEach(({ operationId, data: raw }, revision) => {
    const controllerTerm = 1
    const data = JSON.parse(canonical(raw)) as Record<string, unknown>
    const line = JSON.stringify({
      v: 1, runId: streamId, seq: revision + 1, ts, kind: revision ? 'project.transition' : 'project.created', payloadV: 1,
      payload: {
        scope, expectedRevision: revision, revision: revision + 1,
        expectedControllerTerm: revision ? controllerTerm : 0, controllerTerm, operationId,
        requestHash: sha256(canonical({ data, controllerTerm })), data,
      },
    })
    const entry = signed({
      v: 1, line: ++eventCount, runId: streamId, seq: revision + 1, algorithm: audit.algorithm, keyId: audit.keyId,
      eventHash: 'sha256:' + sha256(line), previousMac: lastMac,
    })
    lastMac = entry.mac
    events += line + '\n'
    entries += JSON.stringify(entry) + '\n'
  })

  const next = pretty(signed({
    v: 1, logId: audit.logId, algorithm: audit.algorithm, keyId: audit.keyId, eventCount, lastMac,
    eventsBytes: Buffer.byteLength(events), auditBytes: Buffer.byteLength(entries),
  }))
  fs.writeFileSync(paths.eventsPath, events)
  fs.writeFileSync(paths.auditPath, entries)
  fs.writeFileSync(paths.headPath, next)
  fs.writeFileSync(paths.anchorPath, next)
  // Only a shortcut for the old reader, which rebuilds it; what it says is now out of date.
  fs.rmSync(path.join(paths.rootDir, 'events.index-checkpoint.json'), { force: true })
  const now = Date.now()
  const at = new Date(now).toISOString()
  fs.mkdirSync(path.join(paths.rootDir, 'leases'), { recursive: true })
  fs.writeFileSync(path.join(paths.rootDir, 'leases', encodeURIComponent(streamId) + '.lease.json'),
    pretty({ v: 1, ownerId: input.ownerId, acquiredAt: at, heartbeatAt: at, expiresAt: new Date(now + 30_000).toISOString() }))
  return streamId
}
