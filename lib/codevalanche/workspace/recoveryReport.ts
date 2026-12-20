import type { CodevalancheWorkspaceMutationReceipt } from "./workspaceMutationReceipt.ts"

const CODEVALANCHE_RECOVERY_SURFACES = [
  "filesystem",
  "git",
  "run-events",
  "conversation-projection",
  "sandbox",
  "browser",
  "database",
  "external-services",
  "memory",
] as const

type SurfaceName = typeof CODEVALANCHE_RECOVERY_SURFACES[number]
type SurfaceState = "verified" | "unverified" | "not-covered"

export type CodevalancheRecoveryResult = "full" | "partial" | "failed" | "impossible"

export type CodevalancheRecoveryReport = {
  version: 1
  operation: string
  result: CodevalancheRecoveryResult
  completedIntendedScope: boolean
  surfaces: Array<{
    surface: SurfaceName
    state: SurfaceState
    evidenceRef?: string
    note?: string
  }>
}

export function deriveCodevalancheRecoveryResult(
  surfaces: CodevalancheRecoveryReport["surfaces"],
  input: { completedIntendedScope: boolean; failed?: boolean; impossible?: boolean },
): CodevalancheRecoveryResult {
  if (input.impossible) return "impossible"
  if (input.failed) return "failed"
  if (!input.completedIntendedScope) return "partial"
  const touched = surfaces.filter((surface) => surface.state !== "not-covered")
  if (touched.some((surface) => surface.state !== "verified")) return "partial"
  return "full"
}

export function buildCodevalancheRecoveryReport(input: {
  operation: string
  completedIntendedScope: boolean
  surfaces: Partial<Record<SurfaceName, Omit<CodevalancheRecoveryReport["surfaces"][number], "surface">>>
  failed?: boolean
  impossible?: boolean
}): CodevalancheRecoveryReport {
  const surfaces = CODEVALANCHE_RECOVERY_SURFACES.map((surface) => {
    const override = input.surfaces[surface]
    return {
      surface,
      state: override?.state ?? "not-covered",
      ...(override?.evidenceRef ? { evidenceRef: override.evidenceRef } : {}),
      ...(override?.note ? { note: override.note } : {}),
    }
  })
  const result = deriveCodevalancheRecoveryResult(surfaces, {
    completedIntendedScope: input.completedIntendedScope,
    failed: input.failed,
    impossible: input.impossible,
  })
  return {
    version: 1,
    operation: input.operation,
    result,
    completedIntendedScope: input.completedIntendedScope,
    surfaces,
  }
}

export function assertCodevalancheRecoveryReportConsistent(report: CodevalancheRecoveryReport): CodevalancheRecoveryReport {
  assertAllCodevalancheRecoverySurfacesPresent(report)
  const derived = deriveCodevalancheRecoveryResult(report.surfaces, {
    completedIntendedScope: report.completedIntendedScope,
    failed: report.result === "failed",
    impossible: report.result === "impossible",
  })
  if (derived !== report.result) {
    throw new Error(`codevalanche_recovery_report_inconsistent:${report.operation}:expected=${derived}:actual=${report.result}`)
  }
  return report
}

export function buildReportFromMutationReceipt(input: {
  operation: string
  receipt: CodevalancheWorkspaceMutationReceipt | null
  commitSha?: string | null
  completedIntendedScope?: boolean
}): CodevalancheRecoveryReport {
  const receiptRef = input.receipt
    ? `receipt:${input.receipt.createdAt}:${input.receipt.runId ?? "no-run"}`
    : "receipt:missing"
  return buildCodevalancheRecoveryReport({
    operation: input.operation,
    completedIntendedScope: input.completedIntendedScope ?? Boolean(input.receipt?.verified),
    surfaces: {
      filesystem: {
        state: input.receipt?.verified ? "verified" : "unverified",
        evidenceRef: receiptRef,
      },
      ...(input.commitSha
        ? {
            git: {
              state: "verified" as const,
              evidenceRef: `git:${input.commitSha}`,
            },
          }
        : {}),
    },
    failed: input.receipt ? !input.receipt.verified : false,
  })
}

export function buildReportFromProjectionReplay(input: {
  operation: string
  runId: string
  eventCount: number
  completedIntendedScope?: boolean
}): CodevalancheRecoveryReport {
  return buildCodevalancheRecoveryReport({
    operation: input.operation,
    completedIntendedScope: input.completedIntendedScope ?? true,
    surfaces: {
      "conversation-projection": {
        state: "verified",
        evidenceRef: `run:${input.runId}:events:${input.eventCount}`,
      },
    },
  })
}

export function parseCodevalancheRecoveryReport(value: unknown): CodevalancheRecoveryReport | null {
  const record = value as Partial<CodevalancheRecoveryReport> | null
  if (!record || typeof record !== "object") return null
  if (record.version !== 1 || typeof record.operation !== "string") return null
  if (
    record.result !== "full" &&
    record.result !== "partial" &&
    record.result !== "failed" &&
    record.result !== "impossible"
  ) {
    return null
  }
  if (typeof record.completedIntendedScope !== "boolean" || !Array.isArray(record.surfaces)) return null
  const surfaces = record.surfaces.map((surface) => {
    const item = surface as Partial<CodevalancheRecoveryReport["surfaces"][number]>
    if (!isSurfaceName(item.surface) || !isSurfaceState(item.state)) return null
    return {
      surface: item.surface,
      state: item.state,
      ...(typeof item.evidenceRef === "string" ? { evidenceRef: item.evidenceRef } : {}),
      ...(typeof item.note === "string" ? { note: item.note } : {}),
    }
  })
  if (surfaces.some((surface) => surface === null)) return null
  try {
    return assertCodevalancheRecoveryReportConsistent({
      version: 1,
      operation: record.operation,
      result: record.result,
      completedIntendedScope: record.completedIntendedScope,
      surfaces: surfaces as CodevalancheRecoveryReport["surfaces"],
    })
  } catch {
    return null
  }
}

export function summarizeCodevalancheRecoveryReport(report: CodevalancheRecoveryReport): string {
  const covered = report.surfaces
    .filter((surface) => surface.state !== "not-covered")
    .map((surface) => `${formatRecoverySurface(surface.surface)} ${formatRecoverySurfaceState(surface.state)}`)
    .join(", ")
  const notCovered = report.surfaces
    .filter((surface) => surface.state === "not-covered")
    .map((surface) => formatRecoverySurface(surface.surface))
    .join(", ")
  const details = [
    covered || "no covered surfaces",
    notCovered ? `not checked: ${notCovered}` : null,
  ].filter(Boolean).join("; ")
  return `${report.result}: ${details}`
}

function assertAllCodevalancheRecoverySurfacesPresent(report: CodevalancheRecoveryReport): void {
  const seen = new Set(report.surfaces.map((surface) => surface.surface))
  const missing = CODEVALANCHE_RECOVERY_SURFACES.filter((surface) => !seen.has(surface))
  if (missing.length > 0 || seen.size !== CODEVALANCHE_RECOVERY_SURFACES.length) {
    throw new Error(`codevalanche_recovery_report_missing_surfaces:${missing.join(",") || "duplicate"}`)
  }
}

function isSurfaceName(value: unknown): value is SurfaceName {
  return typeof value === "string" && (CODEVALANCHE_RECOVERY_SURFACES as readonly string[]).includes(value)
}

function isSurfaceState(value: unknown): value is SurfaceState {
  return value === "verified" || value === "unverified" || value === "not-covered"
}

function formatRecoverySurface(surface: SurfaceName): string {
  if (surface === "run-events") return "run events"
  if (surface === "conversation-projection") return "projection"
  if (surface === "external-services") return "external services"
  return surface
}

function formatRecoverySurfaceState(state: SurfaceState): string {
  if (state === "verified") return "verified"
  if (state === "unverified") return "unverified"
  return "not covered"
}
