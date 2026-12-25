// Shared by the provisioning CLI and the retained provider. Loading this
// module must never construct an agent, contact a service, or spawn Git.
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { findCodevalancheHarness } from "../../lib/ai/codevalancheHarnessRegistry.ts"

/**
 * Where the pinned harness lives and how to boot its ACP server. Absent or
 * unbuilt ⇒ a typed refusal; nothing is guessed and no other harness is
 * silently started instead.
 */
export type CodevalancheDesktopDeepseekHarnessEntry = {
  readonly harnessRoot: string
  readonly acpBinPath: string
  readonly loaderPath: string
  readonly compositionPath: string
  readonly closureManifestPath: string
}

export const CODEVALANCHE_DEEPSEEK_HARNESS_CLOSURE_SCHEMA = "codevalanche.deepseek-harness.executable-closure@1"
const CODEVALANCHE_DEEPSEEK_HARNESS_CLOSURE_MANIFEST = "codevalanche-deepseek-harness-executable-closure.json"
/** Reviewed source trust root. No macOS/Windows closure is pinned on this Mac. */
export const CODEVALANCHE_DEEPSEEK_HARNESS_CLOSURE_MANIFEST_SHA256: Readonly<Partial<Record<NodeJS.Platform, string>>> = {
  darwin: undefined,
  win32: undefined,
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

export function verifyCodevalancheDesktopDeepseekHarnessExecutableClosure(input: {
  readonly entry: Pick<CodevalancheDesktopDeepseekHarnessEntry, "harnessRoot" | "loaderPath" | "closureManifestPath">
  readonly expectedCommit: string
  readonly expectedManifestSha256: string | null
}): boolean {
  try {
    const manifestBytes = readFileSync(input.entry.closureManifestPath)
    if (!input.expectedManifestSha256 || sha256Hex(manifestBytes) !== input.expectedManifestSha256) return false
    const manifest = JSON.parse(manifestBytes.toString("utf8")) as {
      schema?: unknown; commit?: unknown; files?: unknown
    }
    const files = manifest.files
    if (!files || typeof files !== "object" || Array.isArray(files)) return false
    const loaderRelative = path.relative(input.entry.harnessRoot, input.entry.loaderPath).split(path.sep).join("/")
    const declared = (files as Record<string, unknown>)[loaderRelative]
    if (manifest.schema !== CODEVALANCHE_DEEPSEEK_HARNESS_CLOSURE_SCHEMA || manifest.commit !== input.expectedCommit) return false
    if (typeof declared !== "string" || !/^[0-9a-f]{64}$/u.test(declared)) return false
    if (Object.keys(files).length !== 1) return false
    return sha256Hex(readFileSync(input.entry.loaderPath)) === declared
  } catch {
    return false
  }
}

export type CodevalancheDesktopDeepseekHarnessCheckoutAttestation = {
  readonly commit: string
  readonly clean: boolean
}

export function inspectCodevalancheDesktopDeepseekHarnessCheckout(
  harnessRoot: string,
  runGit: (
    command: "git",
    args: readonly string[],
    options: { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  ) => string = execFileSync,
): CodevalancheDesktopDeepseekHarnessCheckoutAttestation | null {
  try {
    const readCheckout = (args: readonly string[]) => runGit("git", ["-C", harnessRoot, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
    const commit = readCheckout(["rev-parse", "HEAD"]).trim()
    // Provisioning writes this metadata beside the checkout. Its bytes are
    // verified against the reviewed digest separately; it is not upstream
    // source, and must not make every freshly provisioned checkout dirty.
    const status = readCheckout(["status", "--porcelain", "--untracked-files=all", "--", ".",
      `:(top,exclude)${CODEVALANCHE_DEEPSEEK_HARNESS_CLOSURE_MANIFEST}`])
    return commit.length > 0 ? { commit, clean: status.trim().length === 0 } : null
  } catch {
    return null
  }
}

export function resolveCodevalancheDesktopDeepseekHarnessEntry(input: {
  readonly repoRoot: string
  readonly exists?: (candidate: string) => boolean
  /** Injectable so the exact checkout identity can be tested without spawning Git. */
  readonly inspectCheckout?: (
    harnessRoot: string,
  ) => CodevalancheDesktopDeepseekHarnessCheckoutAttestation | null
  readonly verifyClosure?: (
    entry: Pick<CodevalancheDesktopDeepseekHarnessEntry, "harnessRoot" | "loaderPath" | "closureManifestPath">,
    expectedCommit: string,
  ) => boolean
}): CodevalancheDesktopDeepseekHarnessEntry | null {
  const fileExists = input.exists ?? existsSync
  const harnessRoot = path.join(/*turbopackIgnore: true*/ input.repoRoot, "desktop", "harnesses", "deepseek-harness")
  const acpBinPath = path.join(/*turbopackIgnore: true*/ harnessRoot, "packages", "examples", "acp-demo", "src", "bin.ts")
  const loaderPath = path.join(/*turbopackIgnore: true*/ harnessRoot, "node_modules", "tsx", "dist", "loader.mjs")
  const compositionPath = path.join(/*turbopackIgnore: true*/
    input.repoRoot, "desktop", "harnesses", "codevalanche-deepseek-acp.cordis.yml",
  )
  const closureManifestPath = path.join(/*turbopackIgnore: true*/ harnessRoot, CODEVALANCHE_DEEPSEEK_HARNESS_CLOSURE_MANIFEST)
  if (!fileExists(acpBinPath) || !fileExists(loaderPath) || !fileExists(compositionPath)) return null
  const expectedCommit = findCodevalancheHarness("deepseek-harness")?.upstreamPin?.commit
  if (!expectedCommit) return null
  const attestation = (input.inspectCheckout ?? inspectCodevalancheDesktopDeepseekHarnessCheckout)(harnessRoot)
  // The ACP source is tracked by the exact upstream Git commit, and `clean`
  // rejects a moved or locally modified checkout. A path-shaped directory with
  // the right filenames is not the pinned harness Codevalanche agreed to host.
  if (!attestation || attestation.clean !== true || attestation.commit !== expectedCommit) return null
  const entry = { harnessRoot, acpBinPath, loaderPath, compositionPath, closureManifestPath }
  if (!(input.verifyClosure ?? ((candidate, commit) =>
    verifyCodevalancheDesktopDeepseekHarnessExecutableClosure({ entry: candidate, expectedCommit: commit,
      expectedManifestSha256: CODEVALANCHE_DEEPSEEK_HARNESS_CLOSURE_MANIFEST_SHA256[process.platform] ?? null })))(entry, expectedCommit)) {
    return null
  }
  return entry
}
