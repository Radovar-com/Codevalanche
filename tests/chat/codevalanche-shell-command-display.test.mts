import assert from "node:assert/strict"
import test from "node:test"

import {
  describeCodevalancheShellCommand,
  readCodevalancheApprovalPreviewText,
  tokenizeShellWords,
} from "../../lib/agent/codevalancheAgentShellCommandDisplay.ts"
import {
  applyAgentChatDesktopProtocolStreamEvent,
  createAgentChatHarnessTelemetry,
} from "../../app/studio/_components/containers/agentChatRunEventHandlers.ts"
import { formatCodevalancheAgentPlanActivity } from "../../app/studio/_components/codevalancheResponseTimelineModel.ts"
import type { StudioChatState } from "../../app/studio/_state/studioReducer.ts"
import type { CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"

/**
 * Q2 (QA night, 25 Sep 2026, 0.2.7811, Codex 6 Astra): the status line read
 * `Running "C:\\WINDOWS\\System32\\WindowsPowerShell...`. The strings below are
 * the `command` fields Codex wrote into the owner's journal for that run,
 * byte for byte (the doubled backslashes are Codex's own quoting).
 */
const CODEX_WINDOWS_RG = String.raw`"C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command "rg -n 'h1|@media' src/style.css"`
const CODEX_WINDOWS_SCRIPT = String.raw`"C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command '$cssPath = Join-Path (Get-Location) '"'src/style.css'` + "\n"
  + String.raw`"'$cssText = [System.IO.File]::ReadAllText($cssPath)` + "\n" + "npm run build'"

test("Q2: a Codex command on Windows reads as the command, without the PowerShell carrier", () => {
  assert.equal(describeCodevalancheShellCommand(CODEX_WINDOWS_RG), "rg -n 'h1|@media' src/style.css")
  assert.equal(
    describeCodevalancheShellCommand(CODEX_WINDOWS_SCRIPT),
    "$cssPath = Join-Path (Get-Location) 'src/style.css' $cssText = [System.IO.File]::ReadAllText($cssPath) npm run build",
  )
})

test("Q2: Codex's own commandActions win over unwrapping", () => {
  assert.equal(
    describeCodevalancheShellCommand(CODEX_WINDOWS_RG, { actions: [{ type: "unknown", command: "npm install" }] }),
    "npm install",
  )
  assert.equal(
    describeCodevalancheShellCommand("bash -lc 'cat a && cat b'", {
      actions: [{ type: "read", command: "cat a", name: "a" }, { type: "read", command: "cat b", name: "b" }],
    }),
    "cat a && cat b",
  )
  // A malformed action list is not trusted: the wrapper is removed instead.
  assert.equal(describeCodevalancheShellCommand(CODEX_WINDOWS_RG, { actions: [{ type: "unknown" }] }), "rg -n 'h1|@media' src/style.css")
})

test("Q2: every common wrapper is removed, flags included, and nothing else is rewritten", () => {
  const cases: Array<[unknown, string]> = [
    ["powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command \"npm install\"", "npm install"],
    ["pwsh -NoLogo -c 'npm run dev -- --port 5001'", "npm run dev -- --port 5001"],
    ["C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -Command Get-ChildItem -Force", "Get-ChildItem -Force"],
    ["\"C:\\Program Files\\PowerShell\\7\\pwsh.exe\" -File scripts\\build.ps1 -Release", "scripts\\build.ps1 -Release"],
    ["cmd.exe /d /s /c \"npm install\"", "npm install"],
    ["C:\\WINDOWS\\system32\\cmd.exe /c npm test", "npm test"],
    ["/bin/bash -lc 'npm test'", "npm test"],
    ["bash --login -c \"npx vite --host 127.0.0.1\"", "npx vite --host 127.0.0.1"],
    ["sh -c 'ls -la'", "ls -la"],
    // A wrapper inside a wrapper is unwrapped to the innermost command.
    ["bash -lc \"powershell -NoProfile -Command 'npm test'\"", "npm test"],
    // Already a plain command: returned as written (only whitespace collapsed).
    ["npm   install\n --include=dev", "npm install --include=dev"],
    ["cd frontend && npm install", "cd frontend && npm install"],
    // A script run by a shell is not a wrapper.
    ["bash scripts/setup.sh", "bash scripts/setup.sh"],
    // An encoded command is shown as written: its text cannot be shown honestly.
    ["powershell -EncodedCommand ZQBjAGgAbwAgAGgAaQA=", "powershell -EncodedCommand ZQBjAGgAbwAgAGgAaQA="],
    // An argv array (the shape other harnesses record).
    [["C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", "-Command", "npm run build"], "npm run build"],
    [["npm", "test"], "npm test"],
    // An unbalanced quote cannot be split, so the line is shown as written.
    ["powershell -Command \"npm install", "powershell -Command \"npm install"],
    [null, ""],
    ["", ""],
  ]
  for (const [input, expected] of cases) {
    assert.equal(describeCodevalancheShellCommand(input), expected, JSON.stringify(input))
  }
})

test("Q2: the tokenizer keeps Windows paths and undoes POSIX double-quote escapes", () => {
  assert.deepEqual(tokenizeShellWords(String.raw`"C:\\WINDOWS\\x.exe" -Command "a \"b\""`), ["C:\\WINDOWS\\x.exe", "-Command", "a \"b\""])
  assert.deepEqual(tokenizeShellWords(String.raw`C:\WINDOWS\x.exe /c dir`), ["C:\\WINDOWS\\x.exe", "/c", "dir"])
  assert.deepEqual(tokenizeShellWords(String.raw`"C:\Program Files\x.exe" a`), ["C:\\Program Files\\x.exe", "a"])
  assert.equal(tokenizeShellWords("'open"), null)
})

test("Q2: the live status line shows the command while it runs and when it is done", () => {
  const telemetry = createAgentChatHarnessTelemetry()
  const labels: string[] = []
  let state = { runningElapsedMs: 1_000, runningStatusLabel: null } as unknown as StudioChatState
  let seq = 0
  const deliver = (eventType: string, raw: unknown) => applyAgentChatDesktopProtocolStreamEvent({
    conversationKey: "c", assistantEntryId: "a", telemetry,
    event: { v: 1, runId: "run-q2", seq: ++seq, ts: "2026-09-25T00:00:00.000Z", kind: "tool.stdout", payloadV: 1,
      payload: { capabilityId: "external_agent.run", chunk: JSON.stringify({ schema: "codevalanche.harness_semantic_event.v1", harnessId: "codex", eventType, raw }) } } as CodevalancheAgentEvent,
    getConversationChatState: () => state,
    dispatchChatActionForConversation: (_key, action) => {
      if (action.type !== "chat/setRunningProgress" || !action.label) return
      labels.push(action.label)
      state = { ...state, runningStatusLabel: action.label } as StudioChatState
    },
  })
  const item = { id: "exec-q2", type: "commandExecution", command: CODEX_WINDOWS_RG, status: "inProgress" }
  deliver("item/started", { item })
  deliver("item/commandExecution/outputDelta", { itemId: "exec-q2", delta: "src/style.css:12:h1 {" })
  deliver("item/completed", { item: { ...item, status: "completed", exitCode: 0 } })
  assert.deepEqual(labels, ["Running rg -n 'h1|@media' src/style.css", "Done: rg -n 'h1|@media' src/style.css"])
  assert.equal(labels.some((label) => label.includes("WindowsPowerShell") || label.includes("\\\\")), false)
})

test("Q2: the plan activity line, which every harness goes through, shows the command", () => {
  assert.equal(formatCodevalancheAgentPlanActivity({ kind: "run", target: CODEX_WINDOWS_RG }), "Running rg -n 'h1|@media' src/style.css")
  assert.equal(formatCodevalancheAgentPlanActivity({ kind: "run", target: "npm test" }), "Running npm test")
})

test("1.1.72.19: an approval saved as raw tool input reads as its command or its file, not JSON", () => {
  assert.equal(describeCodevalancheShellCommand('{"CommandLine":"node test.js","WaitMsBeforeAsync":10000}'), "node test.js")
  assert.equal(describeCodevalancheShellCommand('{"Path":"calc.js","Replacement":"return a * b"}'), "calc.js")
  assert.equal(readCodevalancheApprovalPreviewText('{"file_path":"src/a.ts","content":"x"}'), "src/a.ts")
  assert.equal(readCodevalancheApprovalPreviewText('{"cmd":["git","status"]}'), "git status")
  assert.equal(readCodevalancheApprovalPreviewText('{"content":"x"}'), '{"content":"x"}')
  assert.equal(readCodevalancheApprovalPreviewText("{not json"), "{not json")
  assert.equal(readCodevalancheApprovalPreviewText("npm test"), "npm test")
})
