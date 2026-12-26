// #183: runs the incumbent's fork plan (`planCodevalancheNativeFork`) over
// every lineage answer and source read, and records what `announce` puts on
// the run (the `codevalanche.native_fork.v1` receipt and the summary line),
// with and without an in-turn refusal, for src/runtime/fork_announcement.rs.
import assert from "node:assert/strict"
import fs from "node:fs"
import { bindCodevalancheConversationNativeFork, planCodevalancheNativeFork, type CodevalancheNativeForkResolution } from "../../lib/desktop/chat/codevalancheConversationNativeFork.ts"
assert.equal(process.version, "v24.24.0")
process.env.CODEVALANCHE_DESKTOP_RUN_TRACE = "0"

const origin = (over: Record<string, unknown> = {}) => ({
  sourceConversationId: "conv_src", sourceRunId: "run_src", destination: { harnessId: "claude-code", connectionId: "c", driverId: "anthropic-cli" },
  claude: { sessionKey: "k".repeat(64), resumeAtEntryId: "11111111-1111-4111-8111-111111111111" }, codex: { threadId: "th_1", lastTurnId: "tu_1" },
  notInMemory: 0, failedAttempts: {}, ...over,
})
const resolutions: Array<[string, CodevalancheNativeForkResolution | "throws" | "unbound"]> = [
  ["unbound", "unbound"],
  ["not-forked", { kind: "not_forked" }],
  ["throws", "throws"],
  ["fresh-never-answered", { kind: "fresh", reason: "never_answered" }],
  ["fresh-unreadable", { kind: "fresh", reason: "lineage_unreadable" }],
  ["origin-claude", { kind: "origin", origin: origin() as never }],
  ["origin-claude-1-after", { kind: "origin", origin: origin({ notInMemory: 1 }) as never }],
  ["origin-claude-3-after", { kind: "origin", origin: origin({ notInMemory: 3 }) as never }],
  ["origin-codex", { kind: "origin", origin: origin({ destination: { harnessId: "codex", connectionId: "c", driverId: "codex" }, notInMemory: 2 }) as never }],
  ["origin-gemini", { kind: "origin", origin: origin({ destination: { harnessId: "gemini-cli", connectionId: "c", driverId: "gemini" } }) as never }],
  ["origin-other", { kind: "origin", origin: origin({ destination: { harnessId: "zcode", connectionId: "c", driverId: "zai" } }) as never }],
  ["origin-failed-claude-missing", { kind: "origin", origin: origin({ failedAttempts: { "claude-code": "source_session_missing" } }) as never }],
  ["origin-failed-codex-refused", { kind: "origin", origin: origin({ destination: { harnessId: "codex", connectionId: "c", driverId: "codex" }, failedAttempts: { codex: "fork_refused" } }) as never }],
]
const out: unknown[] = []
for (const harnessId of ["claude-code", "codex"] as const) {
  for (const [name, resolution] of resolutions) {
    for (const source of ["launch", "none", "throws"] as const) {
      for (const hasNativeSession of [false, true]) {
        const request = { runId: "run_new" } as never
        if (resolution !== "unbound") bindCodevalancheConversationNativeFork(request, async () => { if (resolution === "throws") throw new Error("x"); return resolution })
        let reads = 0
        const plan = await planCodevalancheNativeFork({ request, runId: "run_new", harnessId, hasNativeSession, readSource: async () => {
          reads += 1
          if (source === "throws") throw new Error("read")
          return source === "launch" ? { launch: true } : null
        } })
        const announced: Record<string, unknown[]> = {}
        for (const refused of [null, "source_session_missing", "fork_refused"] as const) {
          const items: unknown[] = []
          plan.announce({ evidence: (item) => items.push(item) }, refused ? { refused } : undefined)
          announced[refused ?? "none"] = items
        }
        out.push({ harnessId, resolution: name, source, hasNativeSession, launch: plan.launch !== null, reads, announced })
      }
    }
  }
}
fs.writeFileSync("tests/fixtures/fn3-agent-runtime/native-fork-announce-node.json", JSON.stringify({ origin: origin(), resolutions: Object.fromEntries(resolutions), cases: out }, null, 1) + "\n")
console.log(out.length, JSON.stringify((out as any[]).filter((c) => c.source === "none" && !c.hasNativeSession).map((c) => [c.harnessId, c.resolution, (c.announced.none as any[]).map((i) => i.kind)])))
