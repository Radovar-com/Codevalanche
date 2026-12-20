/**
 * One finished Claude Code turn, as its journal would hold it: the harness's
 * own stream-json lines wrapped in `evidence.added` events between
 * `run.started` and `run.finished`. The gallery folds these with the product's
 * real folds (`foldCodevalancheAgentRunSteps`, the subagent folds) and serves
 * the result at the steps route's boundary, so "Worked for ... · steps" opens
 * into rows drawn by the shipped components.
 *
 * The turn: words, a Read, a Bash that FAILS, more words, a Task subagent with
 * its own tools (which must stay out of the parent's rows), an Edit, a
 * TodoWrite (shown elsewhere, never as a row), a passing Bash, and the answer.
 * Lines are serialized with `JSON.stringify` (compact, `type` first), the same
 * shape Claude Code writes and the folds read.
 */
import type { CodevalancheAgentEvent } from "../../../lib/agent/codevalancheAgentPlatformKernel.ts"

export const RESPONSE_GALLERY_TOOL_RUN_ID = "gallery-run-claude-tools-0001"
export const RESPONSE_GALLERY_TOOL_RUN_DURATION_MS = 167_000
export const RESPONSE_GALLERY_TOOL_RUN_TASK_ID = "toolu_gallery_task_01"

export const RESPONSE_GALLERY_TOOL_RUN_ANSWER = [
  "Am reparat citirea portului din `src/config.ts`: valoarea vine acum din mediu, cu 3000 ca implicit.",
  "",
  "- primul test a eșuat pentru că portul era fix;",
  "- subagentul a găsit 3 locuri care foloseau portul vechi;",
  "- după modificare, toate cele 12 teste trec.",
].join("\n")

export const RESPONSE_GALLERY_TOOL_RUN_NARRATION = [
  "Încep prin a citi configurația proiectului.",
  "Testul a eșuat din cauza portului fix. Delegez căutarea utilizărilor unui subagent.",
]

type Frame = Record<string, unknown>

function assistant(messageId: string, content: Frame[], parentToolUseId: string | null = null): Frame {
  return {
    type: "assistant",
    message: { id: messageId, type: "message", role: "assistant", model: "claude-sonnet", content },
    parent_tool_use_id: parentToolUseId,
    session_id: "gallery-session",
  }
}

function toolResult(toolUseId: string, content: unknown, isError: boolean, parentToolUseId: string | null = null): Frame {
  return {
    type: "user",
    message: { role: "user", content: [{ tool_use_id: toolUseId, type: "tool_result", content, is_error: isError }] },
    parent_tool_use_id: parentToolUseId,
    session_id: "gallery-session",
  }
}

/** The stream-json lines of the turn, in order. `root` is the project folder the paths live under. */
export function buildResponseGalleryClaudeToolRunFrames(root: string): Frame[] {
  const file = (relative: string) => `${root.replace(/[\\/]+$/u, "")}${root.includes("\\") ? "\\" : "/"}${relative.split("/").join(root.includes("\\") ? "\\" : "/")}`
  const task = RESPONSE_GALLERY_TOOL_RUN_TASK_ID
  return [
    { type: "system", subtype: "init", session_id: "gallery-session", cwd: root, tools: ["Read", "Edit", "Bash", "Task", "TodoWrite"] },
    assistant("msg_gallery_01", [{ type: "text", text: RESPONSE_GALLERY_TOOL_RUN_NARRATION[0] }]),
    assistant("msg_gallery_02", [{ type: "tool_use", id: "toolu_gallery_read_01", name: "Read", input: { file_path: file("src/config.ts") } }]),
    toolResult("toolu_gallery_read_01", "     1\texport const config = {\n     2\t  port: 3000,\n     3\t  host: \"localhost\",\n     4\t}\n", false),
    assistant("msg_gallery_03", [{
      type: "tool_use",
      id: "toolu_gallery_bash_01",
      name: "Bash",
      input: { command: "npm test -- --run src/config.test.ts", description: "Rulează testele de configurare" },
    }]),
    toolResult(
      "toolu_gallery_bash_01",
      "Exit code 1\n FAIL  src/config.test.ts\n  ✗ citește portul din mediu (4 ms)\n    Expected: 4100\n    Received: 3000\n\nTests: 1 failed, 11 passed, 12 total",
      true,
    ),
    assistant("msg_gallery_04", [{ type: "text", text: RESPONSE_GALLERY_TOOL_RUN_NARRATION[1] }]),
    assistant("msg_gallery_05", [{
      type: "tool_use",
      id: task,
      name: "Task",
      input: {
        description: "Caută utilizările portului",
        prompt: "Găsește toate locurile din proiect care citesc portul 3000 direct și raportează fișierul și linia.",
        subagent_type: "general-purpose",
      },
    }]),
    assistant("msg_gallery_sub_01", [{ type: "text", text: "Caut referințele la portul 3000." }], task),
    assistant("msg_gallery_sub_02", [{ type: "tool_use", id: "toolu_gallery_sub_grep_01", name: "Grep", input: { pattern: "3000", path: file("src") } }], task),
    toolResult("toolu_gallery_sub_grep_01", "src/config.ts:2\nsrc/server.ts:14\nsrc/dev/proxy.ts:8", false, task),
    assistant("msg_gallery_sub_03", [{ type: "text", text: "Am găsit 3 utilizări: src/config.ts:2, src/server.ts:14 și src/dev/proxy.ts:8." }], task),
    toolResult(task, [{ type: "text", text: "Am găsit 3 utilizări: src/config.ts:2, src/server.ts:14 și src/dev/proxy.ts:8." }], false),
    assistant("msg_gallery_06", [{
      type: "tool_use",
      id: "toolu_gallery_edit_01",
      name: "Edit",
      input: { file_path: file("src/config.ts"), old_string: "  port: 3000,", new_string: "  port: Number(process.env.PORT ?? 3000)," },
    }]),
    toolResult("toolu_gallery_edit_01", `The file ${file("src/config.ts")} has been updated.`, false),
    assistant("msg_gallery_07", [{
      type: "tool_use",
      id: "toolu_gallery_todo_01",
      name: "TodoWrite",
      input: {
        todos: [
          { content: "Citește configurația", status: "completed", activeForm: "Citesc configurația" },
          { content: "Repară portul", status: "completed", activeForm: "Repar portul" },
          { content: "Rulează testele", status: "in_progress", activeForm: "Rulez testele" },
        ],
      },
    }]),
    toolResult("toolu_gallery_todo_01", "Todos have been modified successfully.", false),
    assistant("msg_gallery_08", [{ type: "tool_use", id: "toolu_gallery_bash_02", name: "Bash", input: { command: "npm test", description: "Rulează toate testele" } }]),
    toolResult("toolu_gallery_bash_02", " PASS  src/config.test.ts\n PASS  src/server.test.ts\n\nTests: 12 passed, 12 total", false),
    assistant("msg_gallery_09", [{ type: "text", text: RESPONSE_GALLERY_TOOL_RUN_ANSWER }]),
    { type: "result", subtype: "success", is_error: false, duration_ms: RESPONSE_GALLERY_TOOL_RUN_DURATION_MS, num_turns: 9, result: RESPONSE_GALLERY_TOOL_RUN_ANSWER, session_id: "gallery-session" },
  ]
}

/** The run's journal: `run.started`, one `evidence.added` per line, `run.finished`. */
export function buildResponseGalleryClaudeToolRunEvents(input: { root: string; endedAtMs: number }): CodevalancheAgentEvent[] {
  const runId = RESPONSE_GALLERY_TOOL_RUN_ID
  const frames = buildResponseGalleryClaudeToolRunFrames(input.root)
  const startedAtMs = input.endedAtMs - RESPONSE_GALLERY_TOOL_RUN_DURATION_MS
  const step = Math.floor(RESPONSE_GALLERY_TOOL_RUN_DURATION_MS / (frames.length + 1))
  const at = (index: number) => new Date(startedAtMs + index * step).toISOString()
  const events: CodevalancheAgentEvent[] = [{
    v: 1,
    runId,
    seq: 1,
    ts: at(0),
    kind: "run.started",
    payloadV: 1,
    payload: {
      workspace: { rootRef: `local:${input.root}` },
      engine: { modelChoice: { harnessId: "claude-code", modelId: "claude-sonnet" } },
    },
  }]
  frames.forEach((frame, index) => {
    events.push({
      v: 1,
      runId,
      seq: index + 2,
      ts: at(index + 1),
      kind: "evidence.added",
      payloadV: 1,
      payload: { kind: "stream_json", content: JSON.stringify(frame) },
    })
  })
  events.push({
    v: 1,
    runId,
    seq: frames.length + 2,
    ts: new Date(input.endedAtMs).toISOString(),
    kind: "run.finished",
    payloadV: 1,
    payload: { status: "finished", summary: "Portul vine din mediu; testele trec." },
  })
  return events
}
