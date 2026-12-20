import { formatCodevalancheDuration as formatSharedDuration } from "../../../lib/localization/codevalancheDisplayFormat.ts"
import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
export type RunningAgentProgressAttachment = {
  kind: "image" | "document"
  sizeBytes: number
}

export type RunningAgentProgress = {
  status: CodevalancheStudioAgentLiveStatus
  statusLabel: string
  activeStepTitle: string
  durationLabel: string
  tokenEstimate: number
  tokenLabel: string
  ariaLabel: string
}

export type CodevalancheStudioAgentLiveStatus =
  | "thinking"
  | "responding"
  | "running_tool"
  | "awaiting_approval"
  | "done"
  | "error"

export function buildRunningAgentProgress(input: {
  status: CodevalancheStudioAgentLiveStatus
  label: string
  elapsedMs: number
  prompt: string
  attachments: RunningAgentProgressAttachment[]
}): RunningAgentProgress {
  const status = input.status
  const statusLabel = formatCodevalancheStudioAgentLiveStatus(status)
  const activeStepTitle = resolveRunningProgressStepTitle(input.elapsedMs, input.label)
  const durationLabel = formatRunningDuration(input.elapsedMs)
  const tokenEstimate = estimateRunningTokenUsage(input)
  const tokenLabel = formatRunningTokenUsage(tokenEstimate)

  return {
    status,
    statusLabel,
    activeStepTitle,
    durationLabel,
    tokenEstimate,
    tokenLabel,
    ariaLabel: `${statusLabel} - ${activeStepTitle} - Working for ${durationLabel} - about ${tokenLabel} tokens`,
  }
}

export function formatCodevalancheStudioAgentLiveStatus(status: CodevalancheStudioAgentLiveStatus) {
  switch (status) {
    case "thinking":
      return studioT("studio.messageStatus.label.thinking")
    case "responding":
      return studioT("studio.messageStatus.label.responding")
    case "running_tool":
      return studioT("studio.messageStatus.label.usingTools")
    case "awaiting_approval":
      return studioT("studio.core.awaitingApproval")
    case "done":
      return studioT("studio.core.done")
    case "error":
      return studioT("studio.remaining.error")
  }
}

// Single source for the agent live-status pill tone. The chat message body and
// the running-status messages rendered byte-identical copies of this switch;
// keeping one keeps their badges in lockstep.
export function getCodevalancheStudioAgentStatusToneClass(status: CodevalancheStudioAgentLiveStatus) {
  switch (status) {
    case "thinking":
      return "bg-transparent text-[var(--codevalanche-neutral-600)] ring-1 ring-[var(--cv-border-subtle)]"
    case "responding":
      return "bg-transparent text-[var(--codevalanche-neutral-700)] ring-1 ring-[var(--cv-border-subtle)]"
    case "running_tool":
      return "bg-[var(--cv-surface-raised)] text-[var(--codevalanche-neutral-700)]"
    case "awaiting_approval":
      return "bg-[color-mix(in_srgb,var(--cv-warning)_16%,var(--cv-surface))] text-[var(--cv-warning)]"
    case "done":
      return "bg-[color-mix(in_srgb,var(--cv-success)_14%,var(--cv-surface))] text-[var(--cv-success)]"
    case "error":
      return "bg-[color-mix(in_srgb,var(--cv-danger)_14%,var(--cv-surface))] text-[var(--cv-danger)]"
  }
}

export function resolveRunningProgressStepTitle(_elapsedMs: number, fallbackLabel: string) {
  if (fallbackLabel.trim()) {
    return fallbackLabel
  }
  return studioT("studio.liveStatus.startingWorkspaceRun")
}

export function estimateRunningTokenUsage(input: {
  prompt: string
  attachments: RunningAgentProgressAttachment[]
  elapsedMs: number
}) {
  const promptTokens = estimateTextTokens(input.prompt)
  const attachmentTokens = input.attachments.reduce(
    (total, attachment) => total + estimateAttachmentTokens(attachment),
    0,
  )
  const lightweightPrompt = input.attachments.length === 0 && promptTokens <= 180
  const baselineContextTokens = lightweightPrompt ? 1800 : 3500

  return Math.max(
    1,
    Math.round(promptTokens + attachmentTokens + baselineContextTokens),
  )
}

export function formatRunningTokenUsage(tokens: number) {
  if (tokens >= 1000) {
    const value = tokens / 1000
    return `${Number.isInteger(value) ? value.toFixed(0) : value.toFixed(1)}k`
  }
  return `${tokens}`
}

export function formatRunningDuration(durationMs: number) {
  return formatSharedDuration(durationMs)
}

function estimateTextTokens(text: string) {
  return Math.max(1, Math.ceil(text.trim().length / 4))
}

function estimateAttachmentTokens(attachment: RunningAgentProgressAttachment) {
  if (attachment.kind === "image") {
    return Math.min(4000, Math.max(500, Math.ceil(attachment.sizeBytes / 1024) * 8))
  }
  return Math.min(8000, Math.max(700, Math.ceil(attachment.sizeBytes / 2048)))
}
