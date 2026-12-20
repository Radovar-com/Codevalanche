/**
 * Review A3-01 / A3-02 (22 Oct 2026): the approval for `preview_start` runs the
 * project's own code (its dev server) on this computer, outside the agent's
 * protection. The card showed "Terminal command" over a raw `preview_start` and
 * the Projects attention list a raw scope or an English sentence, so the person
 * did not learn what they were approving.
 *
 * Recognized from the native request each harness already records, never from
 * text the model wrote:
 *   - Codex: the only dynamic tool call that asks for approval is our own
 *     `preview_start` (`item/tool/call`, command preview `preview_start`);
 *   - Claude Code: its permission prompt names the MCP tool,
 *     `mcp__<server>__preview_start`.
 */
export const CODEVALANCHE_PREVIEW_START_APPROVAL_LABEL = "preview_start"
/** Codex's approval reason (agent-facing English); the Projects list has stored it as a label. */
export const CODEVALANCHE_PREVIEW_START_APPROVAL_REASON = "Start this project's preview server. It runs the project's own code (its dev server) on this computer."

export function isCodevalancheAgentPreviewStartApproval(nativeRequest: unknown): boolean {
  if (!nativeRequest || typeof nativeRequest !== "object") return false
  const { harnessId, method, commandPreview } = nativeRequest as Record<string, unknown>
  if (harnessId === "codex") return method === "item/tool/call" && commandPreview === "preview_start"
  if (harnessId === "claude-code") return typeof method === "string" && /^mcp__[^\s]+__preview_start$/.test(method)
  return false
}
