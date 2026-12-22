/**
 * Audit de performanță (7 nov 2026): „ușile” pentru mesajele pierdute nu mai
 * țin în memorie fiecare conversație deschisă vreodată.
 *
 * `AgentChatContainer` înregistrează la fiecare randare o ușă (o închidere
 * peste porturile acelei randări, care includ props-urile întregi ale
 * containerului: raportul conversației și istoricul agentului). Ușile nu se
 * ștergeau niciodată, deci la schimbarea rapidă între conversații fiecare
 * conversație vizitată rămânea în memorie până la închiderea ferestrei, iar
 * „Send again” putea ajunge printr-o randare veche într-o conversație închisă.
 *
 * Testul simulează exact tiparul containerului (o ușă pe randare, cheia
 * conversației deschise) cu modulul din BASE și cu cel actual și măsoară heapul
 * reținut după GC.
 */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { pathToFileURL } from "node:url"
import v8 from "node:v8"
import vm from "node:vm"

const ROOT = path.resolve(import.meta.dirname, "../..")
const BASE = "549274aaf500bbe38cfa764b05c57fb43f9f4426"
const MODULE = "app/studio/_components/containers/agentChatLostFollowUps.ts"
const CONVERSATIONS = 60
/** Un raport de conversație de mărime obișnuită: 120 de intrări a ~1 KB. */
const REPORT_BYTES = 120 * 1024

v8.setFlagsFromString("--expose_gc")
const gc = vm.runInNewContext("gc") as () => void

type DoorModule = {
  registerAgentChatLostFollowUpDoor: (key: string, door: (send: unknown) => void) => void
  releaseAgentChatLostFollowUpDoor?: (key: string) => void
  keepAgentChatLostFollowUp: (input: { conversationKey: string; words: string; send: Record<string, unknown> }) => { id: string } | null
  sendAgentChatLostFollowUpAgain: (id: string) => boolean
}

async function loadBase(t: test.TestContext): Promise<DoorModule> {
  const directory = mkdtempSync(path.join(os.tmpdir(), "perf-audit-doors-"))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const file = path.join(directory, "agentChatLostFollowUps.base.ts")
  writeFileSync(file, execFileSync("git", ["show", `${BASE}:${MODULE}`], { cwd: ROOT, encoding: "utf8" }))
  return await import(pathToFileURL(file).href) as DoorModule
}

async function loadCurrent(): Promise<DoorModule> {
  return await import(`${pathToFileURL(path.join(ROOT, MODULE)).href}?audit=${Date.now()}`) as DoorModule
}

function report(conversation: number) {
  const entries = Array.from({ length: 120 }, (_, index) => ({ id: `${conversation}-${index}`, body: `${conversation}:${index}:`.padEnd(1024, "x") + "ș" }))
  return { conversationId: `conversation-${conversation}`, entries }
}

/** Ce face containerul: la fiecare conversație deschisă, o randare înregistrează ușa ei. */
function visitConversations(module: DoorModule): number {
  gc()
  const before = process.memoryUsage().heapUsed
  let previous: string | null = null
  for (let conversation = 0; conversation < CONVERSATIONS; conversation += 1) {
    const key = `workspace-perf:conversation-${conversation}`
    const props = { conversation: report(conversation) }
    module.registerAgentChatLostFollowUpDoor(key, (send) => { void props.conversation.entries.length; void send })
    // Efectul containerului la schimbarea cheii (numai în versiunea reparată).
    if (previous && module.releaseAgentChatLostFollowUpDoor) module.releaseAgentChatLostFollowUpDoor(previous)
    previous = key
  }
  gc()
  return process.memoryUsage().heapUsed - before
}

test("schimbarea a 60 de conversații nu mai reține raportul fiecăreia", async (t) => {
  const retainedBefore = visitConversations(await loadBase(t))
  const retainedAfter = visitConversations(await loadCurrent())
  const mib = (bytes: number) => (bytes / 1024 / 1024).toFixed(2)
  console.log(`PERF lost_follow_up_doors conversations=${CONVERSATIONS} retained_before_mib=${mib(retainedBefore)} retained_after_mib=${mib(retainedAfter)}`)
  // Baza reține rapoartele tuturor conversațiilor vizitate (≈ 60 × 120 KB).
  assert.ok(retainedBefore > CONVERSATIONS * REPORT_BYTES * 0.4, `baza trebuia să rețină rapoartele, a reținut ${retainedBefore} B`)
  // După: numai conversația deschisă (plus zgomotul heapului).
  assert.ok(retainedAfter < 4 * REPORT_BYTES, `după reparație rămân ${retainedAfter} B reținuți`)
  assert.ok(retainedBefore > 10 * Math.max(retainedAfter, REPORT_BYTES))
})

test("o conversație care nu mai e deschisă nu are ușă: bula rămâne, nu pleacă printr-o randare veche", async () => {
  const module = await loadCurrent()
  const first = "workspace-perf:conversation-closed"
  const second = "workspace-perf:conversation-open"
  const sent: unknown[] = []
  module.registerAgentChatLostFollowUpDoor(first, () => { throw new Error("o randare veche nu primește mesajul") })
  const item = module.keepAgentChatLostFollowUp({ conversationKey: first, words: "cuvintele mele", send: { sentMessage: "cuvintele mele", reason: "retry_first", retryOf: null, fastModeSubmission: null, capturedAt: undefined, executionContext: undefined } })
  assert.ok(item)
  // Persoana trece în altă conversație: containerul eliberează ușa primei.
  module.registerAgentChatLostFollowUpDoor(second, (payload) => { sent.push(payload) })
  module.releaseAgentChatLostFollowUpDoor!(first)
  assert.equal(module.sendAgentChatLostFollowUpAgain(item.id), false)
  // Revine: noua randare are ușa ei, iar mesajul pleacă o dată.
  module.registerAgentChatLostFollowUpDoor(first, (payload) => { sent.push(payload) })
  assert.equal(module.sendAgentChatLostFollowUpAgain(item.id), true)
  assert.equal(sent.length, 1)
})

test("containerul eliberează ușa la schimbarea cheii și la demontare", () => {
  const source = readFileSync(path.join(ROOT, "app/studio/_components/containers/AgentChatContainer.tsx"), "utf8")
  assert.match(source, /useEffect\(\(\) => \(\) => releaseAgentChatLostFollowUpDoor\(activeConversationKey\), \[activeConversationKey\]\)/u)
})
