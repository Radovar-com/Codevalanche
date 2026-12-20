import {
  CODEVALANCHE_AGENT_FS_WRITE_FILE_CAPABILITY,
  type CodevalancheAgentEvent,
  type CodevalancheAgentFsWriteFileOutput,
  type CodevalancheAgentFsWriteFileSnapshot,
} from "./codevalancheAgentPlatformKernel.ts"
import { redactSecretLikeJsonLines, redactSecretLikeStructure } from "./codevalancheSecretLikeRedaction.ts"
import { redactCodevalancheAgentUserFacingErrorText } from "./codevalancheAgentErrorPresentation.ts"

/** Typed NEW failure fields, including error extras, select diagnostics; output keeps its own rule. */
export function sanitizeCodevalancheAgentFailureEvent(event: CodevalancheAgentEvent): CodevalancheAgentEvent {
  if (event.kind !== "tool.failed" && event.kind !== "run.failed") return event
  const payload = event.payload as { reason?: string; error?: { code: string; message: string } }
  if (event.kind === "run.failed") return typeof payload.reason === "string" ? {
    ...event, payload: { ...payload, reason: redactCodevalancheAgentUserFacingErrorText(payload.reason) },
  } : event
  if (!payload.error) return event
  return { ...event, payload: { ...payload, error: redactSecretLikeStructure(payload.error, "diagnostic-fields") } }
}

export function sanitizeCodevalancheAgentSnapshotForJson(snapshot: CodevalancheAgentFsWriteFileSnapshot): CodevalancheAgentFsWriteFileSnapshot {
  return {
    ...snapshot,
    previousContent: snapshot.previousContent
      ? snapshot.previousContent.replace(/\b((?:[A-Z][A-Z0-9_]*_)?(?:API_KEY|TOKEN|SECRET|PASSWORD)\s*=\s*)[^\s;]+/gi, "$1***REDACTED***")
      : snapshot.previousContent,
  }
}

export function sanitizeCodevalancheAgentProviderResultEvent(event: CodevalancheAgentEvent): CodevalancheAgentEvent {
  if (event.kind !== "tool.resolved" && event.kind !== "tool.failed") return event
  const payload = event.payload as { capabilityId?: string; output?: unknown; error?: unknown }
  if (event.kind === "tool.failed") {
    // Typed diagnostics must see the original header/ANSI before model/literal sanitization.
    const diagnostic = sanitizeCodevalancheAgentFailureEvent(event).payload as { error?: { code: string; message: string } }
    return {
      ...event,
      payload: {
        ...payload,
        output: sanitizeCodevalancheAgentEventValue(payload.output),
        error: diagnostic.error,
      },
    }
  }

  // BYTE-EXACT ON PURPOSE — a unified-diff artifact in a RESOLVED output is
  // the mutation payload: the desktop runtime reads it back from this event's
  // state and pipes it to `git apply` against the user's real workspace, so
  // rewriting it here writes text the agent never produced into the user's
  // files (`+const token = 'x'` became `+const [REDACTED]`). The display seams
  // (stream chunks above, the studio projection's own redactor) still redact;
  // the apply-time plan validator still refuses payloads carrying secret-like
  // text, so preserving bytes cannot smuggle an applied secret past a guard.
  const sanitizedOutput = preserveUnifiedDiffArtifactContent(
    payload.output,
    sanitizeCodevalancheAgentEventValue(payload.output),
  )
  const basePayload = {
    ...payload,
    output: sanitizedOutput,
  }
  if (payload.capabilityId !== CODEVALANCHE_AGENT_FS_WRITE_FILE_CAPABILITY.id) {
    return {
      ...event,
      payload: basePayload,
    }
  }

  const output = payload.output as CodevalancheAgentFsWriteFileOutput | undefined
  if (!output?.snapshot) return event

  return {
    ...event,
    payload: {
      ...basePayload,
      output: {
        ...(sanitizedOutput as CodevalancheAgentFsWriteFileOutput),
        snapshot: sanitizeCodevalancheAgentSnapshotForJson(output.snapshot),
      },
    },
  }
}

function preserveUnifiedDiffArtifactContent(original: unknown, sanitized: unknown): unknown {
  const source = original as { diffArtifact?: { format?: unknown; content?: unknown } } | null | undefined
  const target = sanitized as { diffArtifact?: { format?: unknown; content?: unknown } } | null | undefined
  if (!source?.diffArtifact || !target?.diffArtifact) return sanitized
  if (source.diffArtifact.format !== "unified_diff") return sanitized
  if (typeof source.diffArtifact.content !== "string") return sanitized
  return {
    ...(target as Record<string, unknown>),
    diffArtifact: {
      ...(target.diffArtifact as Record<string, unknown>),
      content: source.diffArtifact.content,
    },
  }
}

function sanitizeCodevalancheAgentEventValue(value: unknown): unknown {
  if (typeof value === "string") return redactSecretLikeJsonLines(value)
  if (Array.isArray(value)) return value.map(sanitizeCodevalancheAgentEventValue)
  if (!value || typeof value !== "object") return value
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, item]) => [
      key,
      sanitizeCodevalancheAgentEventValue(item),
    ]),
  )
}
