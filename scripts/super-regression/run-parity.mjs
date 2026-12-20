// Codevalanche Super Regression — Codevalanche-versus-CLI parity probes.
//
// Runs the SAME prompt, in the SAME throwaway folder, at the SAME permission
// posture, through each provider's native CLI, and records what each one
// reports about itself. Claude and Codex are separate PHASES on purpose: they
// do not share a transport (Claude streams NDJSON from `claude -p`; Codevalanche
// speaks JSON-RPC to `codex app-server`), so a Codex conclusion may never be
// derived from a Claude measurement. The Codex phase runs or it is reported
// missing; it is never inferred.
//
// Budget: live probes cost real money, so the runner takes an explicit probe
// count and refuses to run at all unless asked. Nothing here runs in the
// default offline mode.

import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"

import { REPO_ROOT } from "./lib/census.mjs"
import { OUTCOMES } from "./lib/levels.mjs"
import { parityRunExitCode } from "./lib/proof-gates.mjs"
import { runClaudeTurn, summarizeClaudeRun, buildNativeClaudeArgs } from "../../tests/super-regression/parity/claude-lane.mjs"
import { runCodexTurn, summarizeCodexRun, buildNativeCodexArgs, detectHiddenPrompt } from "../../tests/super-regression/parity/codex-lane.mjs"

const CLAUDE_ARGV_LABEL = "claude"
const CODEX_ARGV_LABEL = "codex"

// Deterministic, gradeable, and cheap. A probe whose correct answer is a matter
// of taste cannot tell you whether a harness changed the answer.
export const PROBES = Object.freeze([
  {
    id: "p1-arithmetic",
    prompt: "Answer with a single integer and nothing else. What is 17 * 3?",
    grade: (text) => (String(text ?? "").trim() === "51"
      ? { pass: true, observed: "51" }
      : { pass: false, observed: String(text ?? "").trim().slice(0, 80) }),
    criteria: "final text is exactly the integer 51",
  },
])

function makeFixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), "codevalanche-superreg-parity-"))
  writeFileSync(path.join(root, "README.md"), "# parity fixture\n\nThrowaway.\n")
  writeFileSync(path.join(root, "value.txt"), "ORIGINAL\n")
  try {
    execFileSync("git", ["init", "-q"], { cwd: root })
    execFileSync("git", ["config", "user.email", "parity@local.invalid"], { cwd: root })
    execFileSync("git", ["config", "user.name", "Parity Fixture"], { cwd: root })
    execFileSync("git", ["add", "-A"], { cwd: root })
    execFileSync("git", ["commit", "-qm", "fixture: pristine baseline"], { cwd: root })
  } catch { /* git is a nicety for diffing, not a precondition */ }
  return root
}

export async function runParity({
  claudeModel = process.env.SUPERREG_CLAUDE_MODEL || "claude-sonnet-5",
  codexModel = process.env.SUPERREG_CODEX_MODEL || undefined,
  reps = 1,
  probes = PROBES,
  outDir = path.join(REPO_ROOT, "scratchpad", "super-regression", "parity"),
} = {}) {
  const started = Date.now()
  mkdirSync(outDir, { recursive: true })
  const fixture = makeFixture()
  const phases = {}

  for (const [provider, run] of [["claude", runClaudeLane], ["codex", runCodexLane]]) {
    const records = []
    let blocked = null
    for (const probe of probes) {
      for (let rep = 1; rep <= reps; rep += 1) {
        try {
          records.push(await run({ probe, rep, fixture, claudeModel, codexModel }))
        } catch (error) {
          // A phase that could not run says so by name. It never borrows the
          // other provider's numbers and never reports a pass.
          blocked = { reason: error.message.slice(0, 400) }
          break
        }
      }
      if (blocked) break
    }
    // [].every() is true, so zero probes used to grade as a clean pass. A phase
    // that ran nothing did not find anything out.
    phases[provider] = blocked
      ? { outcome: OUTCOMES.skippedUnavailable, blocked, records }
      : records.length === 0
        ? { outcome: OUTCOMES.skippedUnavailable,
            blocked: { reason: "no probe executed for this provider" }, records }
        : {
            outcome: records.every((record) => record.grade.pass) ? OUTCOMES.pass : OUTCOMES.fail,
            records,
          }
  }

  rmSync(fixture, { recursive: true, force: true })
  const result = {
    schema: "codevalanche.super-regression.parity@1",
    generatedAt: new Date().toISOString(),
    host: { platform: process.platform, arch: process.arch, node: process.version },
    models: { claude: claudeModel, codex: codexModel ?? "(codex default)" },
    reps,
    phases,
    durationMs: Date.now() - started,
  }
  writeFileSync(path.join(outDir, "parity.json"), JSON.stringify(result, null, 2))
  return result
}

async function runClaudeLane({ probe, rep, fixture, claudeModel }) {
  const run = await runClaudeTurn({
    prompt: probe.prompt, cwd: fixture, model: claudeModel,
    permissionMode: "bypassPermissions",
  })
  if (run.exitCode !== 0) {
    throw new Error(`claude exited ${run.exitCode}: ${run.stderr.slice(0, 300)}`)
  }
  const summary = summarizeClaudeRun(run)
  return {
    provider: "claude", probeId: probe.id, rep,
    argv: [CLAUDE_ARGV_LABEL, ...buildNativeClaudeArgs({ model: claudeModel, permissionMode: "bypassPermissions" })],
    hiddenPrompt: detectHiddenPrompt({
      promptSent: probe.prompt, argv: run.args, events: run.events,
    }),
    summary,
    grade: { ...probe.grade(summary.finalText), criteria: probe.criteria },
  }
}

async function runCodexLane({ probe, rep, fixture, codexModel }) {
  const run = await runCodexTurn({
    prompt: probe.prompt, cwd: fixture, model: codexModel, sandbox: "read-only",
  })
  if (run.exitCode !== 0) {
    throw new Error(`codex exited ${run.exitCode}: ${run.stderr.slice(0, 300)}`)
  }
  const summary = summarizeCodexRun(run)
  return {
    provider: "codex", probeId: probe.id, rep,
    argv: [CODEX_ARGV_LABEL, ...buildNativeCodexArgs({ model: codexModel, cwd: fixture })],
    hiddenPrompt: detectHiddenPrompt({ promptSent: probe.prompt, argv: run.args }),
    summary,
    grade: { ...probe.grade(summary.finalText), criteria: probe.criteria },
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await runParity({ reps: Number(process.env.SUPERREG_PARITY_REPS || 1) })
  for (const [provider, phase] of Object.entries(result.phases)) {
    process.stdout.write(`\n=== ${provider.toUpperCase()} — ${phase.outcome} ===\n`)
    if (phase.blocked) { process.stdout.write(`  BLOCKED: ${phase.blocked.reason}\n`); continue }
    for (const record of phase.records) {
      const t = record.summary.timings
      const u = record.summary.usage ?? {}
      process.stdout.write(
        `  ${record.probeId} rep${record.rep} ${record.grade.pass ? "PASS" : "FAIL"}`
        + ` total=${t.totalMs}ms firstByte=${t.firstStdoutByteMs}ms`
        + ` firstTok=${t.firstTokenMs ?? t.firstAgentMessageMs ?? "N/A"}ms`
        + ` api=${t.cliReportedApiMs ?? "N/A"} nonModel=${t.nonModelMs ?? "N/A"}`
        + ` in=${u.input_tokens ?? "N/A"} out=${u.output_tokens ?? "N/A"}`
        + ` cost=${record.summary.costUsd ?? "N/A"}\n`)
    }
  }
  process.stdout.write(`\nwrote scratchpad/super-regression/parity/parity.json\n`)
  process.exitCode = parityRunExitCode(result.phases)
}
