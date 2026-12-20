import { CODEVALANCHE_PREVIEW_START_APPROVAL_LABEL, CODEVALANCHE_PREVIEW_START_APPROVAL_REASON } from "../agent/codevalancheAgentPreviewStartApproval.ts"

/**
 * Review A3-02 (22 Oct 2026): an approval in the Projects attention list was
 * labelled with what the harness sent, which for most harnesses is only the raw
 * scope (`remote.execute`, `terminal.exec`), Codex's English preview reason, or
 * the bare fallback "Projects". Those stored labels are tokens, not words: the
 * list renders them in the reader's language. Items already in the journal keep
 * their stored label, so the mapping happens when the list is drawn. A question's
 * prompt and any other text are the agent's own words and stay as written.
 */
type ProjectsAttentionLabelKey =
  | "studio.projects.attention.requestTerminal" | "studio.projects.attention.requestFileChanges"
  | "studio.projects.attention.requestTool" | "studio.projects.attention.requestPreviewStart"
  | "studio.projects.attention.requestApproval"

const LABEL_KEYS: Readonly<Record<string, ProjectsAttentionLabelKey>> = {
  "terminal.exec": "studio.projects.attention.requestTerminal",
  "fs.write": "studio.projects.attention.requestFileChanges",
  "remote.execute": "studio.projects.attention.requestTool",
  "plugin.execute": "studio.projects.attention.requestTool",
  [CODEVALANCHE_PREVIEW_START_APPROVAL_LABEL]: "studio.projects.attention.requestPreviewStart",
  [CODEVALANCHE_PREVIEW_START_APPROVAL_REASON]: "studio.projects.attention.requestPreviewStart",
  Projects: "studio.projects.attention.requestApproval",
}

/** The localization key for a stored attention label that is a token, or null for real text. */
export function resolveProjectsAttentionLabelKey(label: string): ProjectsAttentionLabelKey | null {
  return Object.hasOwn(LABEL_KEYS, label) ? LABEL_KEYS[label]! : null
}
