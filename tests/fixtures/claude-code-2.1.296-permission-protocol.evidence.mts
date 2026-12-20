// Original contract examples for a simulated CLI. No vendor implementation is included.
export const CLAUDE_INITIALIZE = [
  { response: { commands: [], current_permission_mode: "default" }, mode: "default", label: "Manual" },
  { response: { commands: [], current_permission_mode: "acceptEdits" }, mode: "acceptEdits", label: "Accept edits" },
] as const
export const CLAUDE_INIT = {
  type: "system", subtype: "init", permissionMode: "acceptEdits", model: "claude-opus-5",
  session_id: "00000000-0000-4000-8000-000000000001",
} as const
