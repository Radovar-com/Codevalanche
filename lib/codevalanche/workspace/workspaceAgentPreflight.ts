import { normalizeCodevalancheWorkspaceRelativePath } from "./workspacePathPolicy.ts"
import type {
  CodevalancheWorkspaceAgentLoopIntakeAlignment,
  CodevalancheWorkspaceAgentLoopPreflightFile,
} from "./workspaceSchemas.ts"

const HIGH_RISK_ROOT_FILES = new Set([
  "package.json",
  "next.config.ts",
  "next.config.js",
  "next.config.mjs",
  "tsconfig.json",
])
const HIGH_RISK_WORKSPACE_PATHS = new Set(["app/layout.tsx"])
const LARGE_FILE_LINE_LIMIT = 500
const LARGE_DELTA_LINE_LIMIT = 250
const INTAKE_ROUTE_TAG = "outside_intake_route_targets"
const INTAKE_CONTRACT_TAG = "outside_intake_contract_targets"

export function classifyCodevalancheWorkspaceAgentWriteRisk(input: {
  path: string
  operation: "create" | "update"
  previousLineCount: number
  nextLineCount: number
  lineDelta: number
  intakeAlignment?: CodevalancheWorkspaceAgentLoopIntakeAlignment
}) {
  const reasons: string[] = []
  const guardrailTags: string[] = []

  if (HIGH_RISK_ROOT_FILES.has(input.path)) {
    reasons.push("Root configuration/package file changes can affect install, build, or CI behavior.")
    guardrailTags.push("root_config")
  }
  if (HIGH_RISK_WORKSPACE_PATHS.has(input.path)) {
    reasons.push("Shared application surface changes can affect every route in the workspace.")
    guardrailTags.push("shared_surface")
  }
  if (input.operation === "update" && input.previousLineCount > 0) {
    reasons.push("Existing file replacement should preserve current project intent.")
    guardrailTags.push("existing_replacement")
  }
  if (input.operation === "create" && isRoutePagePath(input.path) && !isIntakeTargetPath({
    path: input.path,
    targets: input.intakeAlignment?.routeTargets || [],
  })) {
    reasons.push("New route is outside the project intake route targets and needs product review.")
    guardrailTags.push(INTAKE_ROUTE_TAG)
  }
  if (input.operation === "create" && isContractPath(input.path) && !isIntakeTargetPath({
    path: input.path,
    targets: input.intakeAlignment?.contractTargets || [],
  })) {
    reasons.push("New contract is outside the project intake contract targets and needs developer review.")
    guardrailTags.push(INTAKE_CONTRACT_TAG)
  }
  if (input.nextLineCount > LARGE_FILE_LINE_LIMIT) {
    reasons.push(`Generated file is large (${input.nextLineCount} lines).`)
    guardrailTags.push("large_file")
  }
  if (Math.abs(input.lineDelta) > LARGE_DELTA_LINE_LIMIT) {
    reasons.push(`Large line delta (${input.lineDelta}) requires developer review.`)
    guardrailTags.push("large_delta")
  }

  const normalizedReasons = reasons.length > 0
      ? reasons
      : ["Write is inside the approved workspace surface with bounded size."]
  return {
    riskLevel: deriveWriteRiskLevel(normalizedReasons),
    reasons: normalizedReasons,
    guardrailTags,
  }
}

function deriveWriteRiskLevel(reasons: string[]): CodevalancheWorkspaceAgentLoopPreflightFile["riskLevel"] {
  if (reasons.some((reason) =>
    /Root configuration|Shared application surface|large \(|Large line delta/i.test(reason)
  )) {
    return "high"
  }
  if (reasons.some((reason) => /Existing file replacement|outside the project intake/i.test(reason))) {
    return "medium"
  }
  return "low"
}

function isRoutePagePath(path: string) {
  return path.startsWith("app/") && path.endsWith("/page.tsx")
}

function isContractPath(path: string) {
  return path.startsWith("lib/contracts/") && path.endsWith(".ts")
}

function isIntakeTargetPath(input: { path: string; targets: string[] }) {
  if (input.targets.length === 0) {
    return true
  }
  const normalizedTargets = new Set(input.targets.map(normalizeCodevalancheWorkspaceRelativePath))
  return normalizedTargets.has(input.path)
}
