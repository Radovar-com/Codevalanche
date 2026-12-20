import { execFileSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { resolveCodevalancheCargoOutputDirectory } from "./codevalanche-desktop-cargo-target.mjs"

/**
 * Builds and stages `codevalanche-native-host` for packaging.
 *
 * This is the kernel host behind the index and inventory engines. Until this
 * script existed, the packaged build shipped four Rust binaries — engine-host,
 * engine-control, the downloader and the process supervisor — and not this one,
 * so the two engines that now have product routes behind them could reach
 * `Selectable` and never reach `Packaged`: switching them on inside the shipped
 * application would have found no binary at all.
 *
 * Shape is deliberately identical to the siblings: a release build from the
 * checked-out sources, staged with a sha256 manifest so the packaged smoke can
 * hash-verify the shipped bytes rather than trust that a file with the right
 * name is the right file. The Tauri payload map stages
 * `.creator/kernel-host-package` at `resources/runtime/kernel-host`, which is the path
 * `resolveCodevalancheKernelHostPath` searches first inside a packaged app.
 */

const repoRoot = fileURLToPath(new URL("..", import.meta.url))
const workspaceRoot = path.join(repoRoot, "desktop", "native", "rust")
const binaryName = process.platform === "win32" ? "codevalanche-native-host.exe" : "codevalanche-native-host"
const shareLeaseAddonName = process.platform === "win32" ? "codevalanche-share-lease.node" : null
const compatibility = Object.freeze({
  hostApiVersion: 1,
  shareLeaseProtocol: "codevalanche.share-lease/v1",
  localPrefixCacheRequest: "fsLocalPrefixCacheCommit",
  localPrefixCacheTransactionSchema: "codevalanche.local-prefix-cache-transaction/v1",
})

export function prepareCodevalancheKernelHostPackage(input = {}) {
  const outputRoot = path.resolve(
    input.outputRoot || path.join(repoRoot, ".creator", "kernel-host-package"),
  )

  const testArtifacts = input.testArtifacts
  if (testArtifacts && process.env.NODE_ENV !== "test") {
    throw new Error("[kernel-host-package] synthetic artifacts are test-only")
  }
  if (!testArtifacts) {
    const packages = ["codevalanche-native-host"]
    if (process.platform === "win32") packages.push("codevalanche-share-lease-addon")
    execFileSync("cargo", ["build", "--release", ...packages.flatMap(name => ["-p", name])], {
      cwd: workspaceRoot,
      stdio: "inherit",
    })
  }

  const builtBinary = testArtifacts?.binary
    ? path.resolve(testArtifacts.binary)
    : path.join(resolveCodevalancheCargoOutputDirectory({ workspaceRoot }), binaryName)
  if (!existsSync(builtBinary)) {
    throw new Error(`[kernel-host-package] release binary missing after build: ${builtBinary}`)
  }
  const builtShareLeaseAddon = testArtifacts?.shareLeaseAddon
    ? path.resolve(testArtifacts.shareLeaseAddon)
    : process.platform === "win32"
      ? path.join(resolveCodevalancheCargoOutputDirectory({ workspaceRoot }), "codevalanche_share_lease_addon.dll")
      : null
  if (process.platform === "win32" && (!builtShareLeaseAddon || !existsSync(builtShareLeaseAddon))) {
    throw new Error(`[kernel-host-package] share-lease addon missing after build: ${builtShareLeaseAddon}`)
  }

  rmSync(outputRoot, { recursive: true, force: true })
  mkdirSync(outputRoot, { recursive: true })
  const stagedBinary = path.join(outputRoot, binaryName)
  copyFileSync(builtBinary, stagedBinary)
  const stagedShareLeaseAddon = builtShareLeaseAddon && shareLeaseAddonName
    ? path.join(outputRoot, shareLeaseAddonName)
    : null
  if (stagedShareLeaseAddon) copyFileSync(builtShareLeaseAddon, stagedShareLeaseAddon)

  const sha256 = createHash("sha256").update(readFileSync(stagedBinary)).digest("hex")
  const shareLeaseAddonSha256 = stagedShareLeaseAddon
    ? createHash("sha256").update(readFileSync(stagedShareLeaseAddon)).digest("hex")
    : null
  const sourceRevision = String(
    input.sourceRevision
      ?? execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim(),
  )
  if (!/^[a-f0-9]{40}$/u.test(sourceRevision)) {
    throw new Error("[kernel-host-package] source revision must be 40 lowercase hex characters")
  }
  const compatibilitySha256 = createHash("sha256")
    .update(JSON.stringify(compatibility))
    .digest("hex")
  const packageIdentitySha256 = createHash("sha256")
    .update([sha256, shareLeaseAddonSha256 ?? "", compatibilitySha256, sourceRevision].join("\0"))
    .digest("hex")
  const manifest = {
    format: "codevalanche-kernel-host-package/v3",
    binary: binaryName,
    sha256,
    shareLeaseAddon: shareLeaseAddonName,
    shareLeaseAddonSha256,
    compatibility,
    compatibilitySha256,
    sourceRevision,
    packageIdentitySha256,
    stagedAt: (input.now ?? (() => new Date().toISOString()))(),
  }
  writeFileSync(
    path.join(outputRoot, "kernel-host-manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  )
  return {
    outputRoot,
    stagedBinary,
    sha256,
    stagedShareLeaseAddon,
    shareLeaseAddonSha256,
    compatibilitySha256,
    sourceRevision,
    packageIdentitySha256,
  }
}

const isMain = process.argv[1]
  && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
if (isMain) {
  const staged = prepareCodevalancheKernelHostPackage()
  console.log(`[kernel-host-package] staged ${staged.stagedBinary} sha256=${staged.sha256}`)
}
