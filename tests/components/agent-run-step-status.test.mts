import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test from "node:test"
import { buildSync } from "esbuild"
import { createElement, type FunctionComponent } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { CodevalancheAgentRunStep } from "../../lib/agent/codevalancheAgentRunSteps.ts"

const compiled = buildSync({
  stdin: { contents: 'export { AgentRunStepStatus } from "../../app/studio/_components/CodevalancheAgentRunSteps.tsx"', resolveDir: import.meta.dirname },
  bundle: true, platform: "node", packages: "external", format: "cjs", write: false, jsx: "automatic",
}).outputFiles[0]!.text
const loaded = { exports: {} }
new Function("require", "module", "exports", compiled)(createRequire(import.meta.url), loaded, loaded.exports)
const { AgentRunStepStatus } = loaded.exports as {
  AgentRunStepStatus: FunctionComponent<{ step: CodevalancheAgentRunStep; recovered?: boolean }>
}

function render(fields: Partial<CodevalancheAgentRunStep>, recovered = false) {
  const step: CodevalancheAgentRunStep = {
    id: "codex:sample", kind: "command", status: "failed", exitCode: null, output: null,
    durationMs: null, startedAt: null, fileAction: null, label: "sample", toolName: null, outputHidden: false,
    ...fields,
  }
  return renderToStaticMarkup(createElement(AgentRunStepStatus, { step, recovered }))
}

const output = (...lines: string[]) => ({ lines, omittedLineCount: 0, omitted: "after" as const })

test("a negative result is quiet but explicit failures keep their red mark and their own label", () => {
  const probe = render({ exitCode: 2 })
  assert.match(probe, /step-exit-code">Exit code 2</)
  assert.doesNotMatch(probe, /cv-danger|StatusError/)
  for (const [fields, label, suffix] of [
    [{ exitCode: 2, output: output("error TS2304: missing name") }, "Exit code 2", "failed"],
    [{ output: output("fatal: sample") }, "Failed", "failed"],
    [{ exitCode: 2, output: output("Permission denied") }, "Access denied", "access-denied"],
    [{ kind: "approval" }, "Denied", "failed"],
    [{ kind: "question" }, "Not answered", "failed"],
  ] as const) {
    const html = render(fields)
    assert.ok(html.includes(`data-testid="codevalanche-agent-run-step-${suffix}"`))
    assert.ok(html.includes(`<span>${label}</span>`))
    assert.match(html, /cv-danger/)
    assert.equal(html.match(/data-app-icon="StatusError"/g)?.length, 1)
  }
})

test("a background launch and a Stop without a confirmed exit never claim completion", () => {
  const uncertain = render({ status: "done", background: "running" })
  assert.match(uncertain, /Command may still be running/)
  assert.equal(render({ status: "stopped" }), uncertain)
  assert.match(render({ status: "stopped", exitCode: 0 }), />Stopped</)
  assert.match(render({ status: "done", background: "ended" }), />Done</)
  assert.match(render({ status: "running" }), />Running</)
})

test("no evidence, an empty search and a successful retry stay distinct and quiet", () => {
  assert.match(render({}), /step-inconclusive">Inconclusive</)
  assert.match(render({ kind: "search", output: output("No matches") }), /quiet-outcome">No matches</)
  assert.match(render({ output: output("fatal: sample") }, true), /quiet-outcome">Retried</)
})
