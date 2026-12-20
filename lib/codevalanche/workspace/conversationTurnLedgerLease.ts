import { randomUUID } from "node:crypto"
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs"
import os from "node:os"
import { openScratchFileSync, writeToDescriptorSync } from "../../../desktop/bridge/durable-file-io.mjs"

import type { CodevalancheConversationTurnProcessOwner } from "./conversationTurnLedgerContract.ts"

export type CodevalancheConversationTurnLedgerLeaseHolder = {
  compromised: boolean
  isOwned?: () => boolean
}

type OperationLeaseOwner = CodevalancheConversationTurnProcessOwner & {
  v: 1
  token: string
  identityHash: string
}

const PROCESS_STARTED_AT_MS = Date.now() - Math.floor(process.uptime() * 1_000)

export function getCodevalancheConversationTurnProcessOwner(): CodevalancheConversationTurnProcessOwner {
  return {
    pid: process.pid,
    host: os.hostname(),
    processStartedAtMs: PROCESS_STARTED_AT_MS,
  }
}

export function probeCodevalancheConversationTurnProcessOwner(
  owner: CodevalancheConversationTurnProcessOwner,
): "alive" | "dead" | "unknown" {
  if (owner.host !== os.hostname()) return "unknown"
  if (owner.pid === process.pid) {
    return owner.processStartedAtMs === PROCESS_STARTED_AT_MS ? "alive" : "dead"
  }
  try {
    process.kill(owner.pid, 0)
    return "alive"
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH" ? "dead" : "alive"
  }
}

/**
 * Exclusive create is both the lock and the owner marker. There is no gap in
 * which a live process owns a stale-able lock but has not published its PID.
 */
export async function acquireCodevalancheConversationTurnLedgerLease(input: {
  ledgerFile: string
  identityHash: string
  staleMs: number
  holder: CodevalancheConversationTurnLedgerLeaseHolder
}): Promise<(() => Promise<void>) | null> {
  const lockPath = `${input.ledgerFile}.lock`
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const owner: OperationLeaseOwner = {
      v: 1,
      token: randomUUID(),
      identityHash: input.identityHash,
      ...getCodevalancheConversationTurnProcessOwner(),
    }
    try {
      writeOwnerExclusively(lockPath, owner)
      input.holder.isOwned = () => ownerMatches(readOwner(lockPath), owner)
      return async () => {
        const current = readOwner(lockPath)
        if (!ownerMatches(current, owner)) {
          input.holder.compromised = true
          return
        }
        try { rmSync(/*turbopackIgnore: true*/ lockPath, { force: true }) } catch { input.holder.compromised = true }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      if (!removeRecoverableOwner(lockPath, input.staleMs)) return null
    }
  }
  return null
}

function writeOwnerExclusively(lockPath: string, owner: OperationLeaseOwner): void {
  const temporaryPath = `${lockPath}.${owner.token}.tmp`
  const fd = openScratchFileSync(/*turbopackIgnore: true*/ temporaryPath, "wx", 0o600)
  try {
    try { chmodSync(temporaryPath, 0o600) } catch { /* Windows ACLs remain OS-owned. */ }
    const bytes = Buffer.from(JSON.stringify(owner), "utf8")
    let offset = 0
    while (offset < bytes.byteLength) {
      const written = writeToDescriptorSync(fd, bytes, offset, bytes.byteLength - offset)
      if (!Number.isInteger(written) || written <= 0) throw new Error("Conversation ledger lock write stalled.")
      offset += written
    }
    fsyncSync(fd)
  } catch (error) {
    closeSync(fd)
    try { rmSync(/*turbopackIgnore: true*/ temporaryPath, { force: true }) } catch { /* acquisition already failed */ }
    throw error
  }
  closeSync(fd)
  try {
    // link(2) publishes a fully-written owner record and refuses replacement.
    linkSync(temporaryPath, lockPath)
    try { chmodSync(lockPath, 0o600) } catch { /* Windows ACLs remain OS-owned. */ }
  } finally {
    try { rmSync(/*turbopackIgnore: true*/ temporaryPath, { force: true }) } catch { /* lock inode remains published */ }
  }
}

function removeRecoverableOwner(lockPath: string, staleMs: number): boolean {
  const source = readSource(lockPath)
  if (!source) return true
  const owner = parseOwner(source)
  const ownerState = owner ? probeCodevalancheConversationTurnProcessOwner(owner) : "unknown"
  if (ownerState === "alive") return false
  if (ownerState === "unknown") {
    try {
      if (Date.now() - statSync(/*turbopackIgnore: true*/ lockPath).mtimeMs <= staleMs) return false
    } catch (error) {
      // Only a lock proven ABSENT is recoverable. An unobservable age (EACCES,
      // EIO, EPERM) is an unknown owner, and an unknown owner stays fail-closed
      // here exactly as it does in recoverableFileLock, spendReservationOwnerLease
      // and codevalancheAgentRunWorkerLease.
      return (error as NodeJS.ErrnoException).code === "ENOENT"
    }
  }
  try {
    if (readFileSync(/*turbopackIgnore: true*/ lockPath, "utf8") === source) rmSync(/*turbopackIgnore: true*/ lockPath, { force: true })
  } catch {
    return false
  }
  return !existsSync(/*turbopackIgnore: true*/ lockPath)
}

function readOwner(lockPath: string): OperationLeaseOwner | null {
  const source = readSource(lockPath)
  return source ? parseOwner(source) : null
}

function readSource(lockPath: string): string | null {
  try { return readFileSync(/*turbopackIgnore: true*/ lockPath, "utf8") } catch { return null }
}

function parseOwner(source: string): OperationLeaseOwner | null {
  try {
    const parsed = JSON.parse(source) as Partial<OperationLeaseOwner>
    if (
      parsed.v !== 1 || typeof parsed.token !== "string" || typeof parsed.identityHash !== "string" ||
      typeof parsed.pid !== "number" || typeof parsed.host !== "string" ||
      typeof parsed.processStartedAtMs !== "number"
    ) return null
    return parsed as OperationLeaseOwner
  } catch {
    return null
  }
}

function ownerMatches(left: OperationLeaseOwner | null, right: OperationLeaseOwner): boolean {
  return left?.token === right.token && left.identityHash === right.identityHash &&
    left.pid === right.pid && left.host === right.host && left.processStartedAtMs === right.processStartedAtMs
}
