import {
  formatCodevalancheRunStatusCopy,
  formatCodevalancheRunTechnicalStatusCopy,
} from "../../localization/codevalancheRunStatusCopy.ts"

type TechnicalAssistantStatus = "applied" | "rejected" | "failed"

const TECHNICAL_MARKS = [
  "Run:",
  "Evidence captured:",
  "Tool output:",
  "Tool exited:",
  "Tool resolved:",
  "Recent agent events:",
  "generated a workspace diff",
]

/**
 * Early versions saved a run's technical report as the assistant's answer. The
 * chat shows it as a sentence; any other answer comes back as it was written.
 * The engine does the same for the history it serves: both follow the cases in
 * tests/fixtures/contracts/technical-assistant-bodies.json.
 */
export function readableAssistantBody(body: string, knownStatus?: TechnicalAssistantStatus): string {
  if (!TECHNICAL_MARKS.some((mark) => body.includes(mark))) return body
  const files = readField(body, "Changed files")
  const status = knownStatus ?? readField(body, "Status")?.toLowerCase()
  return [
    formatCodevalancheRunStatusCopy("studio.runStatus.workedOnRequest"),
    ...(files ? [formatCodevalancheRunStatusCopy("studio.runStatus.filesTouched", { files })] : []),
    formatCodevalancheRunTechnicalStatusCopy(isTechnicalAssistantStatus(status) ? status : null),
  ].join("\n")
}

export function isTechnicalAssistantStatus(value: unknown): value is TechnicalAssistantStatus {
  return value === "applied" || value === "rejected" || value === "failed"
}

function readField(body: string, label: string): string | undefined {
  const line = body.split("\n").find((row) => row.startsWith(`${label}:`))
  return line?.slice(label.length + 1).trim().replace(/\.+$/, "")
}
