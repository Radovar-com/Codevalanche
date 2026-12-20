export type CodevalancheDesktopUpdateAffordanceMode = "hidden" | "manual_update_available"

export type CodevalancheDesktopUpdateAffordance = {
  mode: CodevalancheDesktopUpdateAffordanceMode
  visible: boolean
  label: string
  title: string
  detail: string[]
  releasesUrl: string | null
  /** #185: the versions the in-app notice names; null while hidden. */
  currentVersion: string | null
  latestVersion: string | null
}

export type CodevalancheDesktopUpdateStatusLike = {
  appName: string
  currentVersion: string
  latestVersion: string
  currentCommit: string
  latestCommit: string
  updateSource: string
  releasesUrl: string
  available: boolean
  autoUpdateEnabled: boolean
  status: "up_to_date" | "update_available" | "manual_check_only"
  downloadUrl?: string
}

export function buildCodevalancheDesktopUpdateAffordance(
  status: CodevalancheDesktopUpdateStatusLike | null | undefined,
): CodevalancheDesktopUpdateAffordance {
  if (!status?.available) {
    return {
      mode: "hidden",
      visible: false,
      label: "Codevalanche is up to date",
      title: "No update available",
      detail: [],
      releasesUrl: null,
      currentVersion: null,
      latestVersion: null,
    }
  }

  const releasesUrl = status.releasesUrl && status.releasesUrl !== "not-configured"
    ? status.releasesUrl
    : null
  const mode = "manual_update_available"
  const title = `Update available: ${status.latestVersion}`

  return {
    mode,
    visible: true,
    label: title,
    title,
    releasesUrl,
    currentVersion: status.currentVersion,
    latestVersion: status.latestVersion,
    detail: [
      `${status.appName} update available`,
      `Current: ${status.currentVersion} (${status.currentCommit})`,
      `Latest: ${status.latestVersion} (${status.latestCommit})`,
      `Source: ${status.updateSource}`,
      releasesUrl || "Release source is not configured yet.",
      "Manual install is required until a public feed or bounded entitlement delivery path is approved.",
    ],
  }
}

/**
 * #185 (13 Oct 2026): what the header's update badge says when it is pressed.
 * It used to open a `window.alert` of the English `detail` lines -- commits,
 * the update source id, the feed URL and "a public feed or bounded entitlement
 * delivery path" -- whatever language the person reads. Now it is one plain
 * sentence from the Studio bundles, shown as the app's own notice, naming only
 * the two versions. The details stay in `detail` for diagnostics.
 */
export function describeCodevalancheDesktopUpdateNotice(
  affordance: CodevalancheDesktopUpdateAffordance,
  translate: (key: "studio.update.manualNotice", values: { latest: string; current: string }) => string,
): string | null {
  if (!affordance.visible || !affordance.latestVersion) return null
  return translate("studio.update.manualNotice", {
    latest: affordance.latestVersion,
    current: affordance.currentVersion ?? "",
  })
}

export function summarizeCodevalancheDesktopUpdateAffordance(
  affordance: CodevalancheDesktopUpdateAffordance,
): string {
  return affordance.detail.join("\n")
}
