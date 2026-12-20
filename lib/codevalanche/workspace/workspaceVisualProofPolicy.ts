import { hasCodevalancheAgentRunStatusCapability, readCodevalancheAgentRunStatusCapabilities } from "../../agent/codevalancheAgentRunStatusTable.ts"

export function isVisualProofLocalUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password &&
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  } catch { return false }
}

export function hasVisualProofChanges(paths: readonly string[]): boolean {
  return paths.some(value => !/(^|\/)(?:api|tests?|__tests__|node_modules|audit|docs)\//i.test(value) &&
    /\.(?:[cm]?[jt]sx?|css|scss|sass|less|html|vue|svelte|svg|png|jpe?g|webp)$/i.test(value))
}

/** Only concrete Next routes can be derived from a file; dynamic routes need a real open page. */
function visualProofRoute(paths: readonly string[]): string | null {
  for (const value of paths) {
    const normalized = value.replace(/\\/g, "/").replace(/^src\//, "")
    if (/(^|\/)api\//.test(normalized)) continue
    const app = normalized.match(/^app\/(.*?)\/?page\.[jt]sx?$/)
    const match = app ?? normalized.match(/^pages\/(.*)\.[jt]sx?$/)
    if (!match || /\[|\]|^_/.test(match[1]!)) continue
    const parts = match[1]!.split("/").filter(part => part && !/^\(.*\)$/.test(part))
    if (!app && parts.at(-1) === "index") parts.pop()
    return "/" + parts.join("/")
  }
  return null
}

export function visualProofChangesForProjection(projection: {
  status: string
  externalDiff?: { changedPaths: string[] } | null
  externalDiffDecision?: { result: string | null; changedPaths: string[] } | null
  workspaceMutationAudit?: { status: string; changedPaths: string[] } | null
}): string[] {
  // P04: a turn that ended well, by the one status table (finished, or a native diff that is ready or decided).
  if (readCodevalancheAgentRunStatusCapabilities(projection.status)?.outcome !== "succeeded") return []
  if (projection.externalDiffDecision?.result && projection.externalDiffDecision.result !== "applied") return []
  return projection.externalDiffDecision?.changedPaths ?? projection.externalDiff?.changedPaths ??
    (projection.workspaceMutationAudit?.status === "captured" ? projection.workspaceMutationAudit.changedPaths : [])
}

export function selectVisualProofUrl(base: string, paths: readonly string[], tabs: readonly { url: string; visible?: unknown }[]): string | null {
  if (!isVisualProofLocalUrl(base)) return null
  const target = new URL(base)
  const route = visualProofRoute(paths)
  if (route) { target.pathname = route; target.search = ""; target.hash = ""; return target.href }
  const local = tabs.filter(tab => isVisualProofLocalUrl(tab.url) && new URL(tab.url).origin === target.origin)
  const dynamicRoutes = paths.map(value => value.replace(/\\/g, "/").replace(/^src\//, ""))
    .map(value => value.match(/^app\/(.*?)\/?page\.[jt]sx?$/)?.[1] ?? value.match(/^pages\/(.*)\.[jt]sx?$/)?.[1])
    .filter((value): value is string => Boolean(value?.includes("[")))
  if (dynamicRoutes.length) {
    const patterns = dynamicRoutes.map(route => new RegExp("^/" + route.split("/").filter(part => part && !/^\(.*\)$/.test(part)).map(part => {
      if (/^\[\[\.\.\..+\]\]$/.test(part)) return ".*"
      if (/^\[\.\.\..+\]$/.test(part)) return ".+"
      if (/^\[.+\]$/.test(part)) return "[^/]+"
      return part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    }).join("/") + "/?$"))
    return (local.find(tab => tab.visible === true && patterns.some(pattern => pattern.test(new URL(tab.url).pathname))) ??
      local.find(tab => patterns.some(pattern => pattern.test(new URL(tab.url).pathname))))?.url ?? null
  }
  const current = local.find(tab => tab.visible === true) ?? local.at(-1)
  if (current) return current.url
  if (paths.some(value => /(?:^|\/)app\/.*\[.*\].*page\.[jt]sx?$/.test(value) || /(?:^|\/)pages\/.*\[.*\]/.test(value))) return null
  return target.href
}

export function visualProofChangesForWatchedTransition(from: string | undefined, projection: Parameters<typeof visualProofChangesForProjection>[0], lifecycleOwnsRun: boolean): string[] {
  // P04: only a run that could still act before this read can have just produced visual changes.
  if (lifecycleOwnsRun || !hasCodevalancheAgentRunStatusCapability(from, "mayStillAct")) return []
  return visualProofChangesForProjection(projection)
}
