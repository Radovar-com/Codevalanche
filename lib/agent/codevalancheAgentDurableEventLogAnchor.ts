import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"

export type CodevalancheAgentDurableEventLogAnchorStat = (candidate: string) => fs.Stats | undefined

/**
 * Whether an ancestor exists, for the purpose of the anchor walk below.
 *
 * `fs.existsSync` answers false for EVERY stat failure. On 2026-09-11T07:01:46Z
 * the owner's sidecar recorded a transient Windows `UNKNOWN` lstat on the
 * tenant root, and the walk climbed past the workspace root, past the profile,
 * up to `AppData\Roaming`, then threw from there; the caller quarantined the
 * registry entry and the project vanished from the sidebar. Only "there is no
 * such entry" (`ENOENT`) and "a file sits where a directory was expected"
 * (`ENOTDIR`) mean the walk may climb; every other errno is the filesystem
 * refusing to answer, and that must fail loudly at the path it happened on.
 */
function statAncestor(candidate: string): fs.Stats | undefined {
  try {
    return fs.statSync(/*turbopackIgnore: true*/ candidate)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT" || code === "ENOTDIR") return undefined
    throw error
  }
}

export function resolveCodevalancheAgentDurableEventLogAnchorPath(
  rootDir: string,
  options: { statSync?: CodevalancheAgentDurableEventLogAnchorStat } = {},
): string {
  const statSync = options.statSync ?? statAncestor
  const resolvedRoot = path.resolve(rootDir)
  let ancestor = resolvedRoot
  const missingSegments: string[] = []
  while (!statSync(ancestor)) {
    const parent = path.dirname(ancestor)
    if (parent === ancestor) break
    missingSegments.unshift(path.basename(ancestor))
    ancestor = parent
  }
  let fileIdentity = path.join(fs.realpathSync.native(ancestor), ...missingSegments)
  if (process.platform === "win32") fileIdentity = fileIdentity.toLowerCase()
  const rootId = createHash("sha256").update(fileIdentity).digest("hex")
  return path.join(path.dirname(resolvedRoot), ".creator-agent-log-anchors", `${rootId}.head.json`)
}
