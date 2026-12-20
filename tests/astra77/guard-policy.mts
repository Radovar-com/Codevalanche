import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'

export const ASTRA122_TASK_BASE = '9ae39371a6b20e7871fb238a351240736b563892'

export type ScreenStateRow = { file: string; line: number; hash: string; source: string; kinds: string[] }
// `context` pins a later, reviewed version of a file whose exclusion was reviewed
// against the task base: those exact bytes pass, any further edit fails again.
export type ScreenStateExclusion = { file: string; hash: string; reason: string; count: number; taskBase?: string; context?: { sha256: string; by: string } }
type ReadFile = (file: string) => Buffer

// A Windows checkout with core.autocrlf=true holds CRLF bytes for blobs git stores with LF. The pins are
// LF bytes, so every comparison reads line endings the way git stores them (8 Nov 2026, publish bar).
export function asStoredBytes(bytes: Buffer): Buffer {
 return bytes.includes(13) ? Buffer.from(bytes.toString('latin1').replaceAll('\r\n', '\n'), 'latin1') : bytes
}

export function readTaskBaseFile(file: string): Buffer {
 return execFileSync('git', ['show', `${ASTRA122_TASK_BASE}:${file}`], { maxBuffer: 4 * 1024 * 1024 })
}

/**
 * Files a later mandate the owner approved rebuilt on purpose (Astra 91 rebuilt
 * Local models to its approved mockup). The manifest itself never changes: each
 * entry pins the exact bytes that rebuild left, or `null` when it removed the
 * file, so a file here is either still the task-base bytes or exactly the
 * approved rebuild. Any other change still fails.
 */
export type ProtectedSupersession = { file: string; by: string; sha256: string | null }

export function readProtectedSupersessions(): ProtectedSupersession[] {
 return JSON.parse(fs.readFileSync('tests/astra77/superseded.json', 'utf8'))
}

function readOrNull(readCurrent: ReadFile, file: string): Buffer | null {
 try { return asStoredBytes(readCurrent(file)) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error }
}

export function assertProtectedFilesUnchanged(
 files: Record<string, string>, readCurrent: ReadFile = fs.readFileSync,
 superseded: ProtectedSupersession[] = readProtectedSupersessions(),
): void {
 const originalManifest = JSON.parse(readTaskBaseFile('tests/astra77/protected.json').toString('utf8'))
 assert.deepEqual(files, originalManifest, 'Protected file manifest must remain identical to the historical task-base manifest')
 for (const item of superseded) {
  assert.ok(Object.hasOwn(files, item.file), `${item.file}: only a protected file can be superseded`)
  assert.ok(item.by.trim(), `${item.file}: a supersession names the approved mandate`)
 }
 for (const file of Object.keys(files)) {
  const base = asStoredBytes(readTaskBaseFile(file))
  const current = readOrNull(readCurrent, file)
  if (current?.equals(base)) continue
  const approved = superseded.find((item) => item.file === file)
  const matchesApproved = approved !== undefined && (approved.sha256 === null
   ? current === null
   : current !== null && createHash('sha256').update(current).digest('hex') === approved.sha256)
  assert.ok(matchesApproved, `${file}: protected bytes differ from immutable task base ${ASTRA122_TASK_BASE}`)
 }
}

export function assertReviewedScreenStates(
 rows: ScreenStateRow[], protectedFiles: Record<string, string>, exclusions: ScreenStateExclusion[],
 readCurrent: ReadFile = fs.readFileSync,
): void {
 for (const item of exclusions) if (item.taskBase) {
  assert.equal(item.taskBase, ASTRA122_TASK_BASE, 'Reviewed exclusions must name the immutable task base')
  const current = asStoredBytes(readCurrent(item.file))
  const reviewed = item.context
   ? Boolean(item.context.by.trim()) && createHash('sha256').update(current).digest('hex') === item.context.sha256
   : current.equals(asStoredBytes(readTaskBaseFile(item.file)))
  assert.ok(reviewed, 'Reviewed exclusion context must remain identical to task base: ' + item.file)
 }
 const used = new Map<string, number>()
 const forbidden = rows.filter(row => row.kinds.some(kind => kind === 'empty' || kind === 'spinner')).filter(row => {
  if (protectedFiles[row.file]) return false
  const key = row.file + row.hash
  const count = (used.get(key) ?? 0) + 1
  used.set(key, count)
  const allowed = exclusions.find(item => item.file === row.file && item.hash === row.hash && item.reason)
  return !allowed || count > allowed.count
 })
 assert.deepEqual(forbidden.map(row => `${row.file}:${row.line}: ${row.source.slice(0, 160)}`), [])
 for (const item of exclusions) if (!protectedFiles[item.file]) {
  assert.equal(used.get(item.file + item.hash), item.count, 'Exclusion must not leave unused spinner/empty budget: ' + item.file)
 }
}
