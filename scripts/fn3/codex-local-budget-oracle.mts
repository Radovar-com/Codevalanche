// L5h: the Codex local context budget, for
// desktop/native/rust/codevalanche-agent-runtime/src/provider_routes/codex_budget.rs.
// Runs Node's real `codexCliLocalContextBudget.ts` over synthetic prompts,
// windows, labels and transport failures: the pre-spawn refusal, the
// estimates, the version calibration check and the exhaustion verdict.
// Nothing real is read. Writes
// tests/fixtures/fn3-agent-runtime/codex-local-budget-node.json.
//
//   node scripts/fn3/codex-local-budget-oracle.mts
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"

assert.equal(process.version, "v24.18.1")
const root = path.resolve(import.meta.dirname, "../..")
const out = path.join(root, "tests/fixtures/fn3-agent-runtime/codex-local-budget-node.json")
const budget = await import("../../lib/desktop/codexCliLocalContextBudget.ts")

type Text = string | { repeat: string; count: number }
const expand = (text: Text): string => (typeof text === "string" ? text : text.repeat.repeat(text.count))

const windows: Array<number | null> = [null, 1, 8192, 12_711, 12_712, 16_384, 20_000, 262_144]
const maxes: Array<number | null> = [null, 8192, 262_144]
const prompts: Text[] = ["", "hi", "Fix the failing test.", { repeat: "word ", count: 2000 }, { repeat: "é", count: 40_001 }, { repeat: "日本", count: 5000 }, { repeat: "😀", count: 3000 }]
const tools: Text[] = ["", { repeat: "t", count: 9000 }]
const injected: Text[] = ["", "Extra"]
const labels = ["Qwen3 27B", "Local model"]

const refusals: unknown[] = []
for (const effective of windows) for (const max of maxes) for (const prompt of prompts) for (const tool of tools) {
  const extra = injected[(refusals.length) % injected.length]
  const label = labels[(refusals.length >> 1) % labels.length]
  const input = { effectiveWindowTokens: effective, maxWindowTokens: max, displayPrompt: expand(prompt), dynamicToolDefinitions: expand(tool), injectedInstructions: expand(extra), modelLabel: label }
  refusals.push({ input: { effectiveWindowTokens: effective, maxWindowTokens: max, displayPrompt: prompt, dynamicToolDefinitions: tool, injectedInstructions: extra, modelLabel: label }, verdict: budget.describeCodexLocalContextRefusal(input) })
}

const estimates: unknown[] = []
for (const prompt of prompts) for (const tool of tools) for (const extra of injected) {
  estimates.push({
    prompt, tools: tool, injected: extra,
    user: budget.estimateCodexLocalUserPromptTokens(expand(prompt)),
    total: budget.estimateCodexLocalPromptTokens(expand(prompt), expand(extra), expand(tool)),
  })
}

const versions: Array<string | null | undefined> = [null, undefined, "", "0.154.0", " 0.154.0 ", "0.156.1", "0.162.1", "0.154.01"]
const calibration = versions.map((version) => ({ version: version ?? null, calibrated: budget.isCodexLocalContextBudgetCalibratedFor(version) }))

const sentence = "The prompt is 9000 tokens, which does not fit this model's effective context window of 8192 tokens."
const sentenceNoCount = "The prompt does not fit this model's effective context window (8192)."
const failures: Array<{ status: number | null; code: string | null; reason: string } | null> = [
  null,
  { status: null, code: null, reason: "" },
  { status: 400, code: "context_window_exceeded", reason: "" },
  { status: 400, code: "context_window_exceeded", reason: sentence },
  { status: 400, code: null, reason: `HTTP 400 ${sentence} trailing` },
  { status: 400, code: null, reason: `{"error":"${sentenceNoCount}","type":"x"}` },
  { status: 400, code: null, reason: `{"message":"${sentence}"}` },
  { status: 400, code: null, reason: `${sentence}\nsecond line` },
  { status: 400, code: null, reason: "  context_window_exceeded  " },
  { status: 400, code: null, reason: "the context_window_exceeded_again" },
  { status: 400, code: null, reason: "xcontext_window_exceeded" },
  { status: 400, code: null, reason: "context_window_exceeded: The prompt does not fit this model's effective context window" },
  { status: 502, code: null, reason: "" },
  { status: null, code: null, reason: "502 Bad Gateway" },
  { status: null, code: null, reason: "got BAD GATEWAY from facade" },
  { status: null, code: null, reason: "error 5020 happened" },
  { status: null, code: null, reason: "x502y" },
  { status: null, code: null, reason: "status:502." },
  { status: 500, code: "upstream", reason: "internal error" },
  { status: 503, code: null, reason: "unavailable" },
  { status: null, code: "codevalanche_local_answer_incomplete", reason: "cut" },
]
const retained: Array<number | null> = [null, 1, 4000, 6143, 6144, 6145, 8000, 8192, 10_000]
const effectives: Array<number | null> = [null, 8192, 16_384]
const exhaustions: unknown[] = []
for (const failure of failures) for (const active of retained) for (const effective of effectives) {
  const label = labels[exhaustions.length % labels.length]
  exhaustions.push({
    input: { failure, activeContextTokens: active, estimatedPromptTokens: 1234, effectiveWindowTokens: effective, modelLabel: label },
    verdict: budget.describeCodexLocalContextExhaustion({ failure, activeContextTokens: active, estimatedPromptTokens: 1234, effectiveWindowTokens: effective, modelLabel: label }),
  })
}

fs.mkdirSync(path.dirname(out), { recursive: true })
fs.writeFileSync(out, `${JSON.stringify({
  constants: {
    overhead: budget.CODEX_LOCAL_HARNESS_PROMPT_OVERHEAD_TOKENS,
    headroom: budget.CODEX_LOCAL_ANSWER_HEADROOM_TOKENS,
    minimum: budget.CODEX_LOCAL_MINIMUM_CONTEXT_TOKENS,
    calibratedVersion: budget.CODEX_LOCAL_HARNESS_PROMPT_OVERHEAD_PROVENANCE.cliVersion,
  },
  refusals, estimates, calibration, exhaustions,
}, null, 1)}\n`)
console.log(`refusals ${refusals.length}, estimates ${estimates.length}, calibration ${calibration.length}, exhaustions ${exhaustions.length}`)
