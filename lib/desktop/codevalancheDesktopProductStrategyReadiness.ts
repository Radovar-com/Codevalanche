import {
  buildCodevalancheDesktopMvpReadinessReport,
  getCodevalancheDesktopMvpReadinessRequirement,
  type CodevalancheDesktopMvpReadinessReport,
  type CodevalancheDesktopMvpReadinessStatus,
} from "./codevalancheDesktopMvpReadiness.ts"
import type {
  CodevalancheDesktopReleaseReadiness,
  CodevalancheDesktopReleaseRequirementStatus,
} from "./updates/codevalancheDesktopReleaseReadiness.ts"
import type {
  CodevalancheDesktopSignedReleasePreflight,
} from "./updates/codevalancheDesktopSignedReleasePreflight.ts"

type CodevalancheDesktopProductStrategyAreaId =
  | "architecture_contract"
  | "studio_product_surface"
  | "mvp0_internal_demo"
  | "mvp1_daily_driver"
  | "mvp2_agent_platform"
  | "mvp3_windows_distribution"
  | "future_mac_distribution"

type CodevalancheDesktopProductStrategyStatus = CodevalancheDesktopMvpReadinessStatus

type CodevalancheDesktopProductStrategyArea = {
  id: CodevalancheDesktopProductStrategyAreaId
  title: string
  status: CodevalancheDesktopProductStrategyStatus
  evidence: string[]
  nextAction: string | null
}

export type CodevalancheDesktopProductStrategyReadiness = {
  generatedFrom: "mvp-and-release-readiness"
  readyForInternalDailyUse: boolean
  readyForFinalProduct: boolean
  status: CodevalancheDesktopProductStrategyStatus
  areas: CodevalancheDesktopProductStrategyArea[]
  nextActions: string[]
}

export type CodevalancheDesktopProductStrategyReadinessInput = {
  mvpReport?: CodevalancheDesktopMvpReadinessReport
  windowsReleaseReadiness?: CodevalancheDesktopReleaseReadiness | null
  macReleaseReadiness?: CodevalancheDesktopReleaseReadiness | null
  windowsSignedReleasePreflight?: CodevalancheDesktopSignedReleasePreflight | null
  macSignedReleasePreflight?: CodevalancheDesktopSignedReleasePreflight | null
  includeMacDistribution?: boolean
}

export function buildCodevalancheDesktopProductStrategyReadiness(
  input: CodevalancheDesktopProductStrategyReadinessInput = {},
): CodevalancheDesktopProductStrategyReadiness {
  const mvpReport = input.mvpReport || buildCodevalancheDesktopMvpReadinessReport()
  const windowsRelease = input.windowsReleaseReadiness || null
  const macRelease = input.macReleaseReadiness || null
  const windowsSignedPreflight = input.windowsSignedReleasePreflight || null
  const macSignedPreflight = input.macSignedReleasePreflight || null
  const includeMacDistribution = input.includeMacDistribution === true
  const areas = buildProductStrategyAreas(
    mvpReport,
    windowsRelease,
    macRelease,
    windowsSignedPreflight,
    macSignedPreflight,
    includeMacDistribution,
  )
  const activeAreas = includeMacDistribution ? areas : areas.filter((area) => area.id !== "future_mac_distribution")
  const status = summarizeProductStrategyStatus(activeAreas)
  const mvp0 = mvpReport.milestones.find((milestone) => milestone.milestone === "mvp0")
  const mvp1 = mvpReport.milestones.find((milestone) => milestone.milestone === "mvp1")
  const mvp2 = mvpReport.milestones.find((milestone) => milestone.milestone === "mvp2")
  const dailyCoreReady = Boolean(mvp0?.ready && mvp1?.ready && mvp2?.ready)
  const readyForInternalDailyUse = dailyCoreReady && windowsRelease?.readyForManualRelease === true
  const readyForFinalProduct =
    status === "verified"
    && windowsRelease?.readyForAutoUpdate === true
    && windowsSignedPreflight?.readyForSignedRelease === true
    && (!includeMacDistribution || (
      macRelease?.readyForAutoUpdate === true
      && macSignedPreflight?.readyForSignedRelease === true
    ))

  return {
    generatedFrom: "mvp-and-release-readiness",
    readyForInternalDailyUse,
    readyForFinalProduct,
    status,
    areas,
    nextActions: areas
      .filter((area) => area.status !== "verified" && area.nextAction)
      .map((area) => area.nextAction!)
      .slice(0, 8),
  }
}

export function summarizeCodevalancheDesktopProductStrategyReadiness(
  readiness: CodevalancheDesktopProductStrategyReadiness,
): string[] {
  return [
    `Internal daily use: ${readiness.readyForInternalDailyUse ? "ready" : "not ready"}`,
    `Final product: ${readiness.readyForFinalProduct ? "ready" : "not ready"}`,
    `Status: ${readiness.status}`,
    ...readiness.nextActions.map((action) => `Next: ${action}`),
  ]
}

function buildProductStrategyAreas(
  mvpReport: CodevalancheDesktopMvpReadinessReport,
  windowsRelease: CodevalancheDesktopReleaseReadiness | null,
  macRelease: CodevalancheDesktopReleaseReadiness | null,
  windowsSignedPreflight: CodevalancheDesktopSignedReleasePreflight | null,
  macSignedPreflight: CodevalancheDesktopSignedReleasePreflight | null,
  includeMacDistribution: boolean,
): CodevalancheDesktopProductStrategyArea[] {
  const mvp0 = requireMilestoneStatus(mvpReport, "mvp0")
  const mvp1 = requireMilestoneStatus(mvpReport, "mvp1")
  const mvp2 = requireMilestoneStatus(mvpReport, "mvp2")
  const mvp3 = requireMilestoneStatus(mvpReport, "mvp3")
  const shell = getCodevalancheDesktopMvpReadinessRequirement(mvpReport, "mvp0.preserved_studio_shell")
  const portal = getCodevalancheDesktopMvpReadinessRequirement(mvpReport, "mvp1.portal_pruning_polish")
  const windowsDistributionStatus = resolveWindowsDistributionStatus(mvp3.status, windowsRelease, windowsSignedPreflight)
  const macDistributionStatus = includeMacDistribution
    ? resolveMacDistributionStatus(macRelease, macSignedPreflight)
    : "planned"

  return [
    {
      id: "architecture_contract",
      title: "Final agent architecture contract is centralized and guarded",
      status: "verified",
      evidence: [
        "wiki/docs/architecture/codevalanche-agent-platform-architecture.md",
        "wiki/docs/codevalanche-agent-platform-master-plan.md",
        "tests/codevalanche-agent-gates.test.mts",
        "lib/agent",
      ],
      nextAction: null,
    },
    {
      id: "studio_product_surface",
      title: "Studio remains the product UI while portal routes stay removed",
      status: shell?.status === "verified" && portal?.status === "verified" ? "verified" : "partial",
      evidence: [
        ...(shell?.evidence || []),
        ...(portal?.evidence || []),
        "wiki/docs/codevalanche-desktop-product-constitution.md",
      ],
      nextAction: shell?.status === "verified" && portal?.status === "verified"
        ? null
        : "Restore the preserved Studio shell and portal-pruning guards before adding new surfaces.",
    },
    {
      id: "mvp0_internal_demo",
      title: "MVP0 internal demo loop",
      status: mvp0.status,
      evidence: mvpReport.requirements
        .filter((requirement) => requirement.milestone === "mvp0")
        .flatMap((requirement) => requirement.evidence)
        .slice(0, 12),
      nextAction: mvp0.nextActions[0] || null,
    },
    {
      id: "mvp1_daily_driver",
      title: "MVP1 daily driver foundation",
      status: mvp1.status,
      evidence: mvpReport.requirements
        .filter((requirement) => requirement.milestone === "mvp1")
        .flatMap((requirement) => requirement.evidence)
        .slice(0, 12),
      nextAction: mvp1.nextActions[0] || null,
    },
    {
      id: "mvp2_agent_platform",
      title: "MVP2 productive agent platform",
      status: mvp2.status,
      evidence: mvpReport.requirements
        .filter((requirement) => requirement.milestone === "mvp2")
        .flatMap((requirement) => requirement.evidence)
        .slice(0, 12),
      nextAction: mvp2.nextActions[0] || null,
    },
    {
      id: "mvp3_windows_distribution",
      title: "MVP3 signed Windows distribution and update path",
      status: windowsDistributionStatus,
      evidence: [
        ...(windowsRelease?.requirements.flatMap((requirement) => requirement.evidence) || []),
        ...(windowsSignedPreflight?.checks.flatMap((check) => check.evidence) || []),
        ...mvpReport.requirements
          .filter((requirement) => requirement.milestone === "mvp3")
          .flatMap((requirement) => requirement.evidence)
          .slice(0, 8),
      ],
      nextAction: windowsDistributionStatus === "verified"
        ? null
        : windowsSignedPreflight?.nextActions[0]
          || windowsRelease?.nextActions[0]
          || mvp3.nextActions[0]
          || "Finish signed Windows release gates.",
    },
    {
      id: "future_mac_distribution",
      title: "Future Mac packaging and notarized installed-app smoke",
      status: macDistributionStatus,
      evidence: [
        includeMacDistribution
          ? "Mac release track enabled for this readiness run"
          : "Mac release track paused until Windows release loop is complete",
        ...(includeMacDistribution
          ? macRelease?.requirements.flatMap((requirement) => requirement.evidence) || [
            "wiki/docs/codevalanche-desktop-packaging-audit.md",
          ]
          : ["wiki/docs/codevalanche-desktop-packaging-audit.md"]),
        ...(includeMacDistribution ? macSignedPreflight?.checks.flatMap((check) => check.evidence) || [] : []),
      ],
      nextAction: !includeMacDistribution
        ? null
        : macDistributionStatus === "verified"
        ? null
        : macSignedPreflight?.nextActions[0]
          || macRelease?.nextActions[0]
          || "Run Mac packaging, signing, notarization, and installed-app smoke on macOS hardware.",
    },
  ]
}

function requireMilestoneStatus(
  report: CodevalancheDesktopMvpReadinessReport,
  milestone: "mvp0" | "mvp1" | "mvp2" | "mvp3",
) {
  const summary = report.milestones.find((candidate) => candidate.milestone === milestone)
  if (!summary) {
    throw new Error(`Missing Codevalanche ${milestone} readiness summary`)
  }
  return summary
}

function resolveWindowsDistributionStatus(
  mvp3Status: CodevalancheDesktopMvpReadinessStatus,
  release: CodevalancheDesktopReleaseReadiness | null,
  signedPreflight: CodevalancheDesktopSignedReleasePreflight | null,
): CodevalancheDesktopProductStrategyStatus {
  if (signedPreflight && !signedPreflight.readyForSignedRelease) return "blocked"
  if (!release) return mvp3Status
  if (release.readyForAutoUpdate && (!signedPreflight || signedPreflight.readyForSignedRelease)) return "verified"
  if (release.readyForManualRelease) return "partial"
  return releaseStatusToProductStatus(release.status)
}

function resolveMacDistributionStatus(
  release: CodevalancheDesktopReleaseReadiness | null,
  signedPreflight: CodevalancheDesktopSignedReleasePreflight | null,
): CodevalancheDesktopProductStrategyStatus {
  if (signedPreflight && !signedPreflight.readyForSignedRelease) return "blocked"
  if (release?.readyForAutoUpdate && (!signedPreflight || signedPreflight.readyForSignedRelease)) return "verified"
  return releaseStatusToProductStatus(release?.status || "planned")
}

function releaseStatusToProductStatus(
  status: CodevalancheDesktopReleaseRequirementStatus,
): CodevalancheDesktopProductStrategyStatus {
  return status
}

function summarizeProductStrategyStatus(
  areas: readonly CodevalancheDesktopProductStrategyArea[],
): CodevalancheDesktopProductStrategyStatus {
  if (areas.some((area) => area.status === "blocked")) return "blocked"
  if (areas.some((area) => area.status === "partial")) return "partial"
  if (areas.some((area) => area.status === "planned")) {
    return areas.some((area) => area.status === "verified") ? "partial" : "planned"
  }
  return "verified"
}
