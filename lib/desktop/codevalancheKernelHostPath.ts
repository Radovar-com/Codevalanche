import { getEnvironment } from '../config/environment.ts'
/**
 * Where the kernel host binary is, in development and in a packaged app.
 *
 * # Why this exists as its own module
 *
 * Two engines had a private copy of this resolution, and both looked only in
 * `desktop/native/rust/target/release`. That path exists in a checkout and does
 * not exist inside an installed application, so switching either engine on in
 * the shipped product would have found nothing — they were `Selectable` in
 * development and unreachable everywhere else. The packaged build did not ship
 * the binary at all, which is the other half of the same gap and is fixed in
 * `electron-builder.production.yml`.
 *
 * One resolver, so a third caller cannot repeat it.
 *
 * # The order, and why it is this way round
 *
 * 1. `CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH` — an explicit operator override wins
 *    over everything, including a binary the installer shipped, because the
 *    reason to set it is usually that the shipped one is the thing under
 *    suspicion.
 * 2. `resources/runtime/kernel-host/` — where electron-builder puts the staged
 *    package. Checked BEFORE the checkout path so an installed application
 *    never reaches past itself into a developer tree that happens to be on the
 *    same machine.
 * 3. The checkout's `target/release` — development only.
 */

import { createHash } from "node:crypto"
import fs, { existsSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { codevalancheDesktopPlatform } from "./codevalancheDesktopPlatform.ts"
import type {
  PackedFilePublisher,
  ShareLeaseAddon,
  ShareLeasePackageManifest,
  ShareLeaseResource,
} from "./shareLeaseScope.ts"

import {
  CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH_ENV,
  CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH_ENV,
} from "./codevalancheDesktopSidecarLaunchEnvironment.ts"

/** Where electron-builder maps `.creator/kernel-host-package`. */
export const CODEVALANCHE_KERNEL_HOST_PACKAGED_SUBPATH = path.join("runtime", "kernel-host")

/** The override an operator sets to point at a specific binary. */
const CODEVALANCHE_KERNEL_HOST_PATH_ENV = CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH_ENV

/**
 * How the Electron main process tells the Next sidecar where the app lives.
 *
 * `process.resourcesPath` is set by Electron and nowhere else. The product's
 * search and inventory routes run in the sidecar — an ordinary Node process —
 * so without this variable the packaged branch is unreachable in the only
 * process that needs it.
 */
const CODEVALANCHE_PACKAGED_RESOURCES_PATH_ENV = CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH_ENV

/**
 * The resources path from the environment, if it is usable.
 *
 * Validated rather than trusted. A relative value joined onto whatever working
 * directory the sidecar happens to have produces a path that is neither the
 * packaged location nor an error, and the resulting failure looks like a
 * missing binary rather than a misconfigured launch.
 */
function readPackagedResourcesPath(env: NodeJS.ProcessEnv): string | null {
  const raw = env[CODEVALANCHE_PACKAGED_RESOURCES_PATH_ENV]
  if (!raw) return null
  const trimmed = raw.trim()
  if (trimmed === "") return null
  if (!path.isAbsolute(trimmed)) return null
  return trimmed
}

export function codevalancheKernelHostBinaryName(platform: NodeJS.Platform = process.platform): string {
  return codevalancheDesktopPlatform(platform).executableName("codevalanche-native-host")
}

/**
 * Every place the host could be, in the order they are tried.
 *
 * Returned as a list rather than a single answer so a caller that finds nothing
 * can say WHERE it looked. "No kernel host binary was found" is unactionable;
 * the same message with three paths under it is a bug report.
 */
export function codevalancheKernelHostCandidatePaths(input: {
  readonly env?: NodeJS.ProcessEnv
  readonly repoRoot?: string
  readonly resourcesPath?: string
  readonly platform?: NodeJS.Platform
} = {}): readonly string[] {
  const env = input.env ?? getEnvironment()
  const platform = input.platform ?? process.platform
  const binary = codevalancheKernelHostBinaryName(platform)
  const candidates: string[] = []

  const override = env[CODEVALANCHE_KERNEL_HOST_PATH_ENV]
  if (override && override.trim() !== "") candidates.push(override.trim())

  // Where the resources directory is, from the point of view of whoever is
  // asking.
  //
  // `process.resourcesPath` is set by Electron and ONLY by Electron. The
  // product's search and inventory routes do not run in the Electron main
  // process — they run in the Next sidecar, an ordinary Node process the main
  // process spawns, where that property is undefined. Resolving from it alone
  // meant the packaged branch was dead in exactly the process that needed it,
  // and the resolver would fall through to a checkout path that does not exist
  // on an installed machine.
  //
  // `CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH` is how the main process tells the
  // sidecar where it lives. It is validated rather than trusted: an empty or
  // relative value is ignored, because joining a relative resources path onto a
  // sidecar's working directory produces a path that is neither the packaged
  // location nor an error, and the failure then looks like a missing binary.
  const resources = input.resourcesPath
    ?? readPackagedResourcesPath(env)
    ?? (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  if (resources) {
    candidates.push(path.join(resources, CODEVALANCHE_KERNEL_HOST_PACKAGED_SUBPATH, binary))
  }

  const repoRoot = input.repoRoot ?? process.cwd()
  candidates.push(
    path.join(/*turbopackIgnore: true*/ repoRoot, "desktop", "native", "rust", "target", "release", binary),
  )

  return candidates
}

/**
 * The first candidate that exists, or null.
 *
 * `exists` is injectable so the ordering can be tested without a filesystem —
 * the ordering is the part that was wrong, and it is the part worth pinning.
 */
export function resolveCodevalancheKernelHostPath(input: {
  readonly env?: NodeJS.ProcessEnv
  readonly repoRoot?: string
  readonly resourcesPath?: string
  readonly platform?: NodeJS.Platform
  readonly exists?: (candidate: string) => boolean
} = {}): string | null {
  const exists = input.exists ?? existsSync
  for (const candidate of codevalancheKernelHostCandidatePaths(input)) {
    if (exists(candidate)) return candidate
  }
  return null
}

// ---------------------------------------------------------------------------
// The packaged share-lease addon that ships beside the kernel host: its digest-checked
// resolution, loading and the durable-file publisher it carries. Here (execution 36) so the
// canonical writer (`desktop/bridge/durable-file-io.mjs`) and the share-lease scope, which writes
// through that writer, both depend on it without depending on each other.
// ---------------------------------------------------------------------------

const addonCache = new Map<string, ShareLeaseAddon>()
const require = createRequire(import.meta.url)
export const SHA256 = /^[a-f0-9]{64}$/u
const GIT_SHA1 = /^[a-f0-9]{40}$/u
const PACKAGE_COMPATIBILITY = Object.freeze({
  hostApiVersion: 1,
  shareLeaseProtocol: "codevalanche.share-lease/v1",
  localPrefixCacheRequest: "fsLocalPrefixCacheCommit",
  localPrefixCacheTransactionSchema: "codevalanche.local-prefix-cache-transaction/v1",
})

let packagedPublisher: { resources: string; override: string | undefined; value: PackedFilePublisher | null } | undefined

/** Resolve the packaged Windows writer through the same digest-checked addon as share leases. */
export function getPackagedFilePublisher(): PackedFilePublisher | null {
  if (process.platform !== "win32") return null
  const env = getEnvironment()
  const resources = env[CODEVALANCHE_PACKAGED_RESOURCES_PATH_ENV]
  if (!resources || !path.isAbsolute(resources)) return null
  const override = env[CODEVALANCHE_KERNEL_HOST_PATH_ENV]
  if (packagedPublisher?.resources === resources && packagedPublisher.override === override) {
    return packagedPublisher.value
  }
  const addon = loadAddon(resolvePackagedShareLeaseAddonPath("workspace-agent-tool-history"))
  const value = typeof addon.publishDurableFile === "function" ? addon as PackedFilePublisher : null
  packagedPublisher = { resources, override, value }
  return value
}

export function resolvePackagedShareLeaseAddonPath(resource: ShareLeaseResource) {
  const kernelHost = resolveCodevalancheKernelHostPath()
  if (!kernelHost) throw new Error("share_lease_addon_unavailable")
  const directory = path.dirname(kernelHost)
  const manifestPath = path.join(/*turbopackIgnore: true*/ directory, "kernel-host-manifest.json")
  let manifest: unknown
  try {
    const stats = fs.lstatSync(/*turbopackIgnore: true*/ manifestPath)
    if (stats.isSymbolicLink() || !stats.isFile() || stats.size <= 0 || stats.size > 16_384) {
      throw new Error("manifest kind or size")
    }
    manifest = JSON.parse(fs.readFileSync(/*turbopackIgnore: true*/ manifestPath, "utf8"))
  } catch (error) {
    throw new Error("share_lease_package_manifest_invalid", { cause: error })
  }
  const record = readCodevalancheShareLeasePackageManifest(
    manifest,
    resource,
    path.basename(kernelHost),
  )
  if (!record) {
    throw new Error("share_lease_package_manifest_invalid")
  }
  const addonPath = path.join(/*turbopackIgnore: true*/ directory, record.shareLeaseAddon)
  let actualSha256: string
  let actualBinarySha256: string
  try {
    const binaryStats = fs.lstatSync(/*turbopackIgnore: true*/ kernelHost)
    if (binaryStats.isSymbolicLink() || !binaryStats.isFile()) throw new Error("binary kind")
    actualBinarySha256 = createHash("sha256")
      .update(fs.readFileSync(/*turbopackIgnore: true*/ kernelHost))
      .digest("hex")
    const stats = fs.lstatSync(/*turbopackIgnore: true*/ addonPath)
    if (stats.isSymbolicLink() || !stats.isFile()) throw new Error("addon kind")
    actualSha256 = createHash("sha256")
      .update(fs.readFileSync(/*turbopackIgnore: true*/ addonPath))
      .digest("hex")
  } catch (error) {
    throw new Error("share_lease_addon_unavailable", { cause: error })
  }
  if (actualBinarySha256 !== record.sha256) {
    throw new Error("share_lease_host_digest_mismatch")
  }
  if (actualSha256 !== record.shareLeaseAddonSha256) {
    throw new Error("share_lease_addon_digest_mismatch")
  }
  return addonPath
}

export function readCodevalancheShareLeasePackageManifest(
  value: unknown,
  resource: ShareLeaseResource,
  expectedBinary: string,
): ShareLeasePackageManifest | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const commonValid = record.binary === expectedBinary
    && typeof record.sha256 === "string" && SHA256.test(record.sha256)
    && record.shareLeaseAddon === "codevalanche-share-lease.node"
    && typeof record.shareLeaseAddonSha256 === "string" && SHA256.test(record.shareLeaseAddonSha256)
    && typeof record.stagedAt === "string" && record.stagedAt.length > 0
  if (!commonValid) return null

  if (record.format === "codevalanche-kernel-host-package/v2") {
    if (resource !== "workspace-agent-tool-history") return null
    if (!hasExactKeys(record, [
      "format", "binary", "sha256", "shareLeaseAddon", "shareLeaseAddonSha256", "stagedAt",
    ])) return null
    return record as ShareLeasePackageManifest
  }
  if (record.format !== "codevalanche-kernel-host-package/v3") return null
  if (!hasExactKeys(record, [
    "format", "binary", "sha256", "shareLeaseAddon", "shareLeaseAddonSha256",
    "compatibility", "compatibilitySha256", "sourceRevision", "packageIdentitySha256", "stagedAt",
  ])) return null
  if (!hasExactKeys(record.compatibility, Object.keys(PACKAGE_COMPATIBILITY))) return null
  const suppliedCompatibility = record.compatibility as Record<string, unknown>
  if (Object.entries(PACKAGE_COMPATIBILITY).some(([key, expected]) =>
    suppliedCompatibility[key] !== expected)) return null
  const compatibilitySha256 = createHash("sha256")
    .update(JSON.stringify(PACKAGE_COMPATIBILITY))
    .digest("hex")
  if (record.compatibilitySha256 !== compatibilitySha256) return null
  if (typeof record.sourceRevision !== "string" || !GIT_SHA1.test(record.sourceRevision)) return null
  const packageIdentitySha256 = createHash("sha256")
    .update([
      record.sha256,
      record.shareLeaseAddonSha256,
      compatibilitySha256,
      record.sourceRevision,
    ].join("\0"))
    .digest("hex")
  if (record.packageIdentitySha256 !== packageIdentitySha256) return null
  return record as ShareLeasePackageManifest
}

function hasExactKeys(value: unknown, keys: ReadonlyArray<string>): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const actual = Object.keys(value as Record<string, unknown>).sort()
  const expected = [...keys].sort()
  return actual.length === expected.length && actual.every((key, index) => key === expected[index])
}

export function loadAddon(addonPath: string): ShareLeaseAddon {
  const cached = addonCache.get(addonPath)
  if (cached) return cached
  let loaded: unknown
  try {
    loaded = require(/*turbopackIgnore: true*/ addonPath)
  } catch (error) {
    throw new Error("share_lease_addon_unavailable", { cause: error })
  }
  if (!loaded || typeof loaded !== "object"
    || typeof (loaded as Partial<ShareLeaseAddon>).acquireExistingShareLease !== "function") {
    throw new Error("share_lease_addon_contract_invalid")
  }
  const addon = loaded as ShareLeaseAddon
  addonCache.set(addonPath, addon)
  return addon
}
