"use client"

import type { CodevalancheWorkspaceAgentLoopRun } from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
import { buildAgentRunVerdict, type GenerationResultTone } from "@/app/studio/_components/generationResultCardModel"
import { CHAT_ICON_CLASS, CHAT_META_CLASS, CHAT_META_NAME_CLASS } from "@/lib/ui/conversation-styles"
import { buildCodevalancheStudioPreviewEvidencePresentation } from "@/app/studio/_components/codevalancheStudioPreviewEvidenceModel"

export function AgentRunVerdictLine(input: { run: CodevalancheWorkspaceAgentLoopRun }) {
  const verdict = buildAgentRunVerdict(input.run)
  const previewEvidence = buildCodevalancheStudioPreviewEvidencePresentation(input.run)

  // Beside the changed-files card (shown whenever files changed) the count is the card's to say.
  const line = input.run.changedPaths?.length > 0 ? verdict.detail : verdict.line

  return (
    <>
      {line ? <p className={`mt-[var(--cv-chat-gap-block)] flex items-start gap-[var(--cv-space-2)] ${CHAT_META_CLASS}`}>
        <span aria-hidden className={CHAT_ICON_CLASS}><span className={`size-[var(--cv-space-2)] rounded-full ${getAgentRunVerdictDotClass(verdict.tone)}`} /></span>
        <span>{line}</span>
      </p> : null}
      {previewEvidence ? (
        <p
          className={`mt-[var(--cv-chat-gap-row)] flex items-start gap-[var(--cv-space-2)] ${CHAT_META_CLASS}`}
          data-testid="codevalanche-preview-evidence"
          title={previewEvidence.title}
        >
          <span aria-hidden className={CHAT_ICON_CLASS}><span className={`size-[var(--cv-space-2)] rounded-full ${previewEvidence.tone === "warning" ? "bg-[var(--cv-warning)]" : "bg-[var(--codevalanche-neutral-300)]"}`} /></span>
          <span className={CHAT_META_NAME_CLASS}>{previewEvidence.label}</span>
          <span>{previewEvidence.detail}</span>
        </p>
      ) : null}
    </>
  )
}

function getAgentRunVerdictDotClass(tone: GenerationResultTone) {
  if (tone === "danger") return "bg-[var(--cv-danger)]"
  if (tone === "warning") return "bg-[var(--cv-warning)]"
  if (tone === "success") return "bg-[var(--cv-success)]"
  return "bg-[var(--codevalanche-neutral-300)]"
}
