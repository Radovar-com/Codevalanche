import type { CodevalancheVerificationDerivation } from "./codevalancheAgentVerificationDerivationTypes.ts"
export type { CodevalancheVerificationDerivation }

type CodevalancheNativeVerificationToolCall = {
  toolCallId: string
  capabilityId: string
  providerId: string
  status: string
  input?: unknown
}

type CodevalancheNativeVerificationEvidence = {
  toolCallId: string
  capabilityId: string
  providerId: string
  kind: string
  content: string
}

const CODEVALANCHE_NATIVE_NON_EVENT_EVIDENCE = Symbol("codevalanche-native-non-event-evidence")

function buildCodevalancheVerificationDerivation(input: CodevalancheVerificationDerivation): CodevalancheVerificationDerivation {
  return {
    method: input.method,
    inputs: input.inputs.map((item) => ({ ...item })),
    outcome: input.outcome,
    ...(input.details ? { details: { ...input.details } } : {}),
  }
}

export function deriveCodevalancheNativeExternalDiffVerification(input: {
  externalToolCall: CodevalancheNativeVerificationToolCall | undefined | null
  evidence: readonly CodevalancheNativeVerificationEvidence[]
  changedPaths: readonly string[]
  unifiedDiff: string
}): CodevalancheVerificationDerivation {
  const unavailable = (): CodevalancheVerificationDerivation => buildCodevalancheVerificationDerivation({
    method: "external-diff.codex-native-verification",
    inputs: [],
    outcome: "unavailable",
  })
  const toolCall = input.externalToolCall
  if (
    !toolCall ||
    toolCall.capabilityId !== "external_agent.run" ||
    toolCall.providerId !== "external-agent" ||
    toolCall.status !== "resolved"
  ) {
    return unavailable()
  }
  const unifiedDiffPaths = parseCodevalancheNativeUnifiedDiffPaths(input.unifiedDiff)
  const projectedPaths = normalizeCodevalancheNativeChangedPaths(input.changedPaths)
  if (
    !unifiedDiffPaths?.length ||
    !projectedPaths ||
    !equalCodevalancheNativeChangedPaths(unifiedDiffPaths, projectedPaths)
  ) {
    return unavailable()
  }
  const expectedPaths = unifiedDiffPaths
  const verificationCommand = readCodevalancheNativeVerificationCommand(toolCall.input)
  if (!verificationCommand) return unavailable()

  const completedFileChanges: Array<{ index: number; paths: string[] }> = []
  const nativeEvents: Array<{ index: number; itemId: string; itemType: string; details: Record<string, unknown> }> = []
  const seenItemIds = new Set<string>()
  for (const [index, evidence] of input.evidence.entries()) {
    const event = parseBoundCodevalancheCodexNativeEvidence(evidence, toolCall.toolCallId)
    if (event === CODEVALANCHE_NATIVE_NON_EVENT_EVIDENCE) continue
    if (!event) return unavailable()
    if (seenItemIds.has(event.itemId)) return unavailable()
    seenItemIds.add(event.itemId)
    nativeEvents.push({ index, ...event })
    if (event.itemType === "file_change") {
      const paths = readCodevalancheCodexNativeFileChangePaths(event.details)
      if (!paths) return unavailable()
      completedFileChanges.push({ index, paths })
    }
  }
  const finalFileChange = completedFileChanges.at(-1)
  if (!finalFileChange) return unavailable()
  const observedPaths = normalizeCodevalancheNativeChangedPaths(completedFileChanges.flatMap((item) => item.paths))
  if (!observedPaths || !equalCodevalancheNativeChangedPaths(observedPaths, expectedPaths)) return unavailable()

  const finalCommand = nativeEvents.filter((event) => event.itemType === "command_execution").at(-1)
  if (
    !finalCommand ||
    finalCommand.index <= finalFileChange.index ||
    !isSuccessfulCodevalancheCodexNativeCommand(finalCommand.details, verificationCommand)
  ) {
    return unavailable()
  }
  return buildCodevalancheVerificationDerivation({
    method: "external-diff.codex-native-verification",
    inputs: [
      ...completedFileChanges.map((item) => ({
        kind: "artifact",
        ref: `${toolCall.toolCallId}:codevalanche.harness_semantic_event.v1:file_change:${item.index}`,
      })),
      {
        kind: "artifact",
        ref: `${toolCall.toolCallId}:codevalanche.harness_semantic_event.v1:command_execution:${finalCommand.index}`,
      },
    ],
    outcome: "verified",
    details: {
      externalToolCallId: toolCall.toolCallId,
      changedPathCount: expectedPaths.length,
    },
  })
}

function parseBoundCodevalancheCodexNativeEvidence(
  evidence: CodevalancheNativeVerificationEvidence,
  externalToolCallId: string,
): {
  itemId: string
  itemType: string
  details: Record<string, unknown>
} | typeof CODEVALANCHE_NATIVE_NON_EVENT_EVIDENCE | null {
  if (
    (evidence.kind !== "artifact" && evidence.kind !== "stream_json") ||
    evidence.toolCallId !== externalToolCallId ||
    evidence.capabilityId !== "external_agent.run" ||
    evidence.providerId !== "external-agent"
  ) {
    return CODEVALANCHE_NATIVE_NON_EVENT_EVIDENCE
  }
  try {
    const parsed = JSON.parse(evidence.content) as Record<string, unknown>
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
    if (parsed.schema !== "codevalanche.harness_semantic_event.v1") return CODEVALANCHE_NATIVE_NON_EVENT_EVIDENCE
    if (parsed.harnessId !== "codex") return CODEVALANCHE_NATIVE_NON_EVENT_EVIDENCE
    const eventType = typeof parsed.eventType === "string" ? parsed.eventType : ""
    const raw = parsed.raw
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
    const details = (raw as Record<string, unknown>).item

    if (eventType === "thread/started" || eventType === "turn/started" || eventType === "turn/completed" || eventType === "turn/failed" || eventType === "error") {
      return CODEVALANCHE_NATIVE_NON_EVENT_EVIDENCE
    }

    if (!details || typeof details !== "object" || Array.isArray(details)) return null
    const item = details as Record<string, unknown>
    const itemId = typeof item.id === "string" ? item.id.trim() : ""
    const rawItemType = typeof item.type === "string" ? item.type : ""
    const itemType = rawItemType === "fileChange"
      ? "file_change"
      : rawItemType === "commandExecution" ? "command_execution" : rawItemType
    if (!itemId || !itemType) return null
    if (eventType === "item/started" || eventType === "item/updated") {
      return CODEVALANCHE_NATIVE_NON_EVENT_EVIDENCE
    }
    if (eventType !== "item/completed") return null
    return { itemId, itemType, details: item }
  } catch {
    return null
  }
}

function readCodevalancheCodexNativeFileChangePaths(details: Record<string, unknown>): string[] | null {
  if (details.status !== "completed" || !Array.isArray(details.changes) || details.changes.length === 0) return null
  const paths: string[] = []
  for (const change of details.changes) {
    if (!change || typeof change !== "object" || Array.isArray(change)) return null
    const path = (change as { path?: unknown }).path
    const kind = (change as { kind?: unknown }).kind
    if (
      typeof path !== "string" ||
      !path.trim() ||
      (kind !== "add" && kind !== "update" && kind !== "delete")
    ) {
      return null
    }
    paths.push(path)
  }
  return paths
}

function readCodevalancheNativeVerificationCommand(input: unknown): string | null {
  const verificationCommand = (input as { verificationCommand?: unknown } | null)?.verificationCommand
  return typeof verificationCommand === "string" && verificationCommand.trim()
    ? verificationCommand.trim()
    : null
}

function isSuccessfulCodevalancheCodexNativeCommand(
  details: Record<string, unknown>,
  verificationCommand: string,
): boolean {
  return typeof details.command === "string"
    && isExactCodevalancheNativeVerificationCommand(details.command.trim(), verificationCommand)
    && details.status === "completed"
    && details.exitCode === 0
}

function isExactCodevalancheNativeVerificationCommand(observed: string, expected: string): boolean {
  if (observed === expected) return true
  const match = /^(?:"([^"]+)"|([^\s"]+))\s+-Command\s+(["'])([^"']*)\3$/i.exec(observed)
  const executable = (match?.[1] || match?.[2] || "").replace(/\//g, "\\")
  const basename = executable.slice(executable.lastIndexOf("\\") + 1).toLowerCase()
  const absolute = /^[a-z]:\\/i.test(executable) || /^\\\\[^\\]+\\[^\\]+/.test(executable)
  return absolute && basename === "powershell.exe" && match?.[4] === expected
}

function normalizeCodevalancheNativeChangedPaths(paths: readonly string[]): string[] | null {
  const normalizedPaths: string[] = []
  for (const value of paths) {
    let normalized = value.trim().replace(/^"|"$/g, "").replace(/\\/g, "/")
    while (normalized.startsWith("./")) normalized = normalized.slice(2)
    if (
      !normalized ||
      normalized.startsWith("/") ||
      /^[a-z]:\//i.test(normalized)
    ) {
      return null
    }
    const segments = normalized.split("/")
    if (segments.some((segment) => !segment || segment === "." || segment === "..")) return null
    normalizedPaths.push(normalized)
  }
  return [...new Set(normalizedPaths)].sort()
}

function equalCodevalancheNativeChangedPaths(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

function parseCodevalancheNativeUnifiedDiffPaths(value: string): string[] | null {
  const paths: string[] = []
  let blockOpen = false
  let sawOldHeader = false
  let sawNewHeader = false
  let sawHunk = false
  const finishBlock = () => !blockOpen || (sawOldHeader && sawNewHeader && sawHunk)
  for (const line of value.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      if (!finishBlock()) return null
      const match = /^diff --git a\/(\S+) b\/(\S+)$/.exec(line)
      if (!match) return null
      paths.push(match[1], match[2])
      blockOpen = true
      sawOldHeader = false
      sawNewHeader = false
      sawHunk = false
      continue
    }
    if (!blockOpen || sawHunk) continue
    if (line.startsWith("--- ")) {
      sawOldHeader = true
      continue
    }
    if (line.startsWith("+++ ")) {
      sawNewHeader = true
      continue
    }
    if (line.startsWith("@@")) sawHunk = true
  }
  if (!blockOpen || !finishBlock()) return null
  return normalizeCodevalancheNativeChangedPaths(paths)
}
