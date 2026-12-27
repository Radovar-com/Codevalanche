import { getCodevalancheTimePresentation } from "../localization/codevalancheLocalePresentationRef.ts"
import { formatCodevalancheDate } from "../localization/codevalancheTimeFormat.ts"

import { invokeDesktopBuildInfo, type DesktopBuildInfo as CodevalancheDesktopBuildInfo } from "../generated/contracts/desktop-host/index.ts"

export type { CodevalancheDesktopBuildInfo }

type CodevalancheDesktopBuildInfoGlobalLike = {
  codevalancheDesktop?: {
    getBuildInfo?: unknown
  }
}

// The title bar uses the fallback for every unsuccessful outcome.
export async function getCodevalancheDesktopBuildInfoFromGlobal(
  globalLike: CodevalancheDesktopBuildInfoGlobalLike = globalThis as CodevalancheDesktopBuildInfoGlobalLike,
) {
  const getBuildInfo = globalLike.codevalancheDesktop?.getBuildInfo
  return invokeDesktopBuildInfo(typeof getBuildInfo === "function" ? () => getBuildInfo() : undefined)
}

// "2026-07-08T13:18:56.734Z" -> "Jul 8, 2026" in the CURRENT interface
// language. Empty string when the date is missing/unknown/unparseable so the
// caller can hide the "Released" clause.
//
// Previously pinned to "en-US". The presentation comes from the published
// localization snapshot because this is called from render paths with no locale
// in scope; before the runtime answers it is the shipped English default, so
// the English output is byte-identical to what it was.
export function formatCodevalancheDesktopReleaseDate(generatedAt: string): string {
  const trimmed = generatedAt.trim()
  if (!trimmed || trimmed.toLowerCase() === "unknown") return ""
  const timestamp = new Date(trimmed).getTime()
  if (!Number.isFinite(timestamp)) return ""
  return formatCodevalancheDate(new Date(timestamp), getCodevalancheTimePresentation(), {
    month: "short",
  })
}

// Short build provenance line, e.g. "dev · slim-l1 · 688e5b90". Segments that
// are missing/unknown are dropped so we never render "unknown" to the user.
export function formatCodevalancheDesktopBuildProvenance(buildInfo: CodevalancheDesktopBuildInfo): string {
  const commit = buildInfo.commit && buildInfo.commit.toLowerCase() !== "unknown"
    ? buildInfo.commit.slice(0, 12)
    : ""
  return [buildInfo.channel, buildInfo.buildLabel, commit]
    .map((segment) => segment.trim())
    .filter(Boolean)
    .join(" · ")
}
