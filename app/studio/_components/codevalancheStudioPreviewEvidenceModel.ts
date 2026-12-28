import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import type { CodevalancheWorkspaceAgentLoopRun } from "@/lib/codevalanche/workspace/workspaceSchemas.ts"

export type CodevalancheStudioPreviewCapturePresentation = Readonly<{
  label: string
  detail: string
  title: string
  tone: "neutral" | "warning"
}>

export function buildCodevalancheStudioPreviewEvidencePresentation(
  run: Pick<CodevalancheWorkspaceAgentLoopRun, "steps">,
): CodevalancheStudioPreviewCapturePresentation | null {
  const steps = run.steps ?? []
  let latest: CodevalancheWorkspaceAgentLoopRun["steps"][number]["previewEvidence"]
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    if (steps[index]?.previewEvidence) {
      latest = steps[index].previewEvidence
      break
    }
  }
  if (!latest) return null

  const launchLabel = latest.launchId.replace(/[^a-z0-9]/gi, "").slice(0, 8) || "unknown"
  return Object.freeze({
    label: studioT("studio.previewEvidence.label"),
    detail: [
      studioT("studio.previewEvidence.launch", { id: launchLabel }),
      studioT("studio.previewEvidence.capture", { sequence: latest.evidenceSequence }),
      formatConsoleErrors(latest.consoleErrorCount),
      formatNetworkFailures(latest.networkFailureCount),
    ].join(" - "),
    title: studioT("studio.previewEvidence.captured", { at: latest.capturedAt, origin: latest.allowedOrigin }),
    tone: latest.consoleErrorCount > 0 || latest.networkFailureCount > 0 ? "warning" : "neutral",
  })
}

function formatConsoleErrors(count: number) {
  if (count === 0) return studioT("studio.preview.consoleClean")
  return studioT("studio.count.consoleErrors", { count })
}

function formatNetworkFailures(count: number) {
  if (count === 0) return studioT("studio.preview.networkClean")
  return studioT("studio.count.networkFailures", { count })
}
