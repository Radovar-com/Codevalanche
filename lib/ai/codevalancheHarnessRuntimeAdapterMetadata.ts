import { hasClaudeCliLiveInput, hasCodexCliLiveInput } from "../desktop/codevalancheCliLiveInputObserver.ts"

/**
 * Shipped read capabilities; registry declarations alone cannot advertise an operation.
 * `steerAttachments`: a steered message may carry the person's files.
 * `steerNow`: stop and redirect (Esc + message) in one operation.
 *
 * Both say what the native engine delivers TODAY, not what the harness could
 * take: its steer route (`http/runs/controls.rs`) refuses files and mode "now"
 * for every harness. So a message with files waits in the queue with them, and
 * Stop with words in the box only stops and leaves the words there.
 * RETIRED HERE: both were true for Claude Code and Codex. The refusal carries
 * no receipt, so the message stayed "Not confirmed yet." for good, and Stop
 * never stopped the run. Turn one on only together with the engine's delivery.
 */
export const CODEVALANCHE_HARNESS_RUNTIME_METADATA = Object.freeze([
  Object.freeze({ harnessId: "claude-code", hasLiveFollowUp: hasClaudeCliLiveInput, hasNativeParameterWriter: false, steerAttachments: false, steerNow: false }),
  Object.freeze({ harnessId: "codex", hasLiveFollowUp: hasCodexCliLiveInput, hasNativeParameterWriter: true, steerAttachments: false, steerNow: false }),
  // Pi's `steer` takes words (images only, no other files) and has no stop-and-redirect of its own.
  // Its live input is held by the native runtime, never by this process.
  Object.freeze({ harnessId: "pi", hasLiveFollowUp: (_runId: string) => false, hasNativeParameterWriter: false, steerAttachments: false, steerNow: false }),
] as const)
