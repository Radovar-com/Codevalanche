import fs from "node:fs"

import {
  createJsonlCodevalancheAgentEventStore,
  resolveCodevalancheAgentDurableEventLogPaths,
} from "../../lib/agent/codevalancheAgentDurableEventLog.ts"
import { resolveCodevalancheRunLeasePath } from "../../lib/agent/codevalancheAgentRunLease.ts"
import type { CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"

const rootDir = String(process.env.CODEVALANCHE_CRASH_ROOT || "")
const ownerId = String(process.env.CODEVALANCHE_CRASH_OWNER || "")
const crashPoint = String(process.env.CODEVALANCHE_CRASH_POINT || "")
const event = JSON.parse(String(process.env.CODEVALANCHE_CRASH_EVENT || "null")) as CodevalancheAgentEvent
if (!rootDir || !ownerId || !event) throw new Error("codevalanche_crash_fixture_input_missing")

const store = createJsonlCodevalancheAgentEventStore({
  rootDir,
  createdAt: "fixture-existing-log",
  leaseOwnerId: ownerId,
  leaseTtlMs: 60_000,
})
const paths = resolveCodevalancheAgentDurableEventLogPaths(rootDir)
const leasePath = resolveCodevalancheRunLeasePath(rootDir, event.runId)
const fdPaths = new Map<number, string>()
const originalOpenSync = fs.openSync
const originalCloseSync = fs.closeSync
const originalFsyncSync = fs.fsyncSync
const originalRenameSync = fs.renameSync
const originalRmSync = fs.rmSync

const crash = (point: string) => {
  if (crashPoint === point) process.exit(86)
}

;(fs as unknown as { openSync: typeof fs.openSync }).openSync = ((filePath: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
  const fd = originalOpenSync(filePath, flags, mode)
  fdPaths.set(fd, String(filePath))
  return fd
}) as typeof fs.openSync
;(fs as unknown as { closeSync: typeof fs.closeSync }).closeSync = ((fd: number) => {
  fdPaths.delete(fd)
  return originalCloseSync(fd)
}) as typeof fs.closeSync
;(fs as unknown as { fsyncSync: typeof fs.fsyncSync }).fsyncSync = ((fd: number) => {
  const result = originalFsyncSync(fd)
  const filePath = fdPaths.get(fd)
  if (filePath === paths.eventsPath) crash("after_events_sync")
  if (filePath === paths.auditPath) crash("after_audit_sync")
  return result
}) as typeof fs.fsyncSync
;(fs as unknown as { renameSync: typeof fs.renameSync }).renameSync = ((oldPath: fs.PathLike, newPath: fs.PathLike) => {
  const result = originalRenameSync(oldPath, newPath)
  const target = String(newPath)
  if (target === paths.transactionPath) crash("after_journal")
  if (target === leasePath) crash("after_lease")
  if (target === paths.headPath) crash("after_head")
  if (target === paths.anchorPath) crash("after_anchor")
  return result
}) as typeof fs.renameSync
;(fs as unknown as { rmSync: typeof fs.rmSync }).rmSync = ((filePath: fs.PathLike, options?: fs.RmDirOptions) => {
  const target = String(filePath)
  const result = originalRmSync(filePath, options)
  if (target === leasePath) crash("after_terminal_lease_release")
  return result
}) as typeof fs.rmSync

store.append(event)
