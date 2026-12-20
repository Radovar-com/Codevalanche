import fs from "node:fs"

import { createServerConversationTurnLedger } from "../../lib/codevalanche/workspace/conversationTurnLedger.ts"

const [mode, rootDir, tenantId, workspaceId, conversationId, driverRunId, turnKey, releasePath, ttlRaw] =
  process.argv.slice(2)

if (!mode || !rootDir || !tenantId || !workspaceId || !conversationId || !driverRunId || !turnKey) {
  throw new Error("codevalanche-conversation-turn-ledger-worker requires mode/root/identity/run arguments")
}

const ledger = createServerConversationTurnLedger({
  rootDir,
  identity: { tenantId, workspaceId, conversationId },
  reservationTtlMs: Number(ttlRaw || 50),
})
const result = await ledger.reserve({ driverRunId, turnKey })
process.stdout.write(`RESULT:${JSON.stringify(result)}\n`)

if (mode === "hold") {
  if (!releasePath) throw new Error("hold mode requires a release path")
  process.stdout.write("READY\n")
  while (!fs.existsSync(releasePath)) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
  }
}
