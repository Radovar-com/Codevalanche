import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import path from "node:path"

const require = createRequire(import.meta.url)
const fs = require("node:fs")
const { mkdtempSync, rmSync, writeFileSync } = fs
const realStatSync = fs.statSync
const realLinkSync = fs.linkSync

let linkAttempts = 0
fs.statSync = (...args) => {
  throw Object.assign(new Error(process.env.CODEVALANCHE_LEASE_STAT_FAILURE), {
    code: process.env.CODEVALANCHE_LEASE_STAT_FAILURE,
  })
}
fs.linkSync = (...args) => {
  linkAttempts += 1
  return realLinkSync(...args)
}

const dir = mkdtempSync(path.join(tmpdir(), "codevalanche-turn-lease-"))
try {
  const ledgerFile = path.join(dir, "turns.jsonl")
  writeFileSync(
    ledgerFile + ".lock",
    JSON.stringify({
      v: 1,
      token: "held",
      identityHash: "other",
      pid: 999999,
      hostId: "some-other-host",
    }),
    "utf8",
  )
  const { acquireCodevalancheConversationTurnLedgerLease } = await import(
    "../../lib/codevalanche/workspace/conversationTurnLedgerLease.ts"
  )
  const release = await acquireCodevalancheConversationTurnLedgerLease({
    ledgerFile,
    identityHash: "mine",
    staleMs: 60000,
    holder: { isOwned: () => false, compromised: false },
  })
  if (release !== null) throw new Error("held_lock_was_acquired")
  process.stdout.write(String(linkAttempts))
} finally {
  fs.statSync = realStatSync
  fs.linkSync = realLinkSync
  rmSync(dir, { recursive: true, force: true })
}

