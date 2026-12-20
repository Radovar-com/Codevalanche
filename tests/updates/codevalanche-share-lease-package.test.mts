import "../_helpers/codevalancheTestSandboxIsolate.mts"
import "../_helpers/declareTestRuntime.mts"

import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { prepareCodevalancheKernelHostPackage } from "../../scripts/prepare-codevalanche-kernel-host-package.mjs"
import { readCodevalancheShareLeasePackageManifest } from "../../lib/desktop/codevalancheKernelHostPath.ts"

test("kernel-host package stages and hashes the trusted share-lease addon", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-share-lease-package-"))
  const outputRoot = path.join(root, "package")
  const binary = path.join(root, "codevalanche-native-host.exe")
  const addon = path.join(root, "codevalanche-share-lease.node")
  try {
    await fs.writeFile(binary, "synthetic-kernel-host\n", "utf8")
    await fs.writeFile(addon, "synthetic-share-lease-addon\n", "utf8")
    const prepared = prepareCodevalancheKernelHostPackage({
      outputRoot,
      testArtifacts: { binary, shareLeaseAddon: addon },
      sourceRevision: "1".repeat(40),
      now: () => "2026-09-18T00:00:00.000Z",
    })

    assert.equal(await fs.readFile(prepared.stagedBinary, "utf8"), "synthetic-kernel-host\n")
    assert.equal(await fs.readFile(prepared.stagedShareLeaseAddon, "utf8"), "synthetic-share-lease-addon\n")
    const manifest = JSON.parse(await fs.readFile(path.join(outputRoot, "kernel-host-manifest.json"), "utf8"))
    const compatibility = {
      hostApiVersion: 1,
      shareLeaseProtocol: "codevalanche.share-lease/v1",
      localPrefixCacheRequest: "fsLocalPrefixCacheCommit",
      localPrefixCacheTransactionSchema: "codevalanche.local-prefix-cache-transaction/v1",
    }
    const compatibilitySha256 = sha256(JSON.stringify(compatibility))
    const binarySha256 = sha256("synthetic-kernel-host\n")
    const addonSha256 = sha256("synthetic-share-lease-addon\n")
    const packageIdentitySha256 = sha256([
      binarySha256,
      addonSha256,
      compatibilitySha256,
      "1".repeat(40),
    ].join("\0"))
    assert.deepEqual(manifest, {
      format: "codevalanche-kernel-host-package/v3",
      binary: "codevalanche-native-host.exe",
      sha256: binarySha256,
      shareLeaseAddon: "codevalanche-share-lease.node",
      shareLeaseAddonSha256: addonSha256,
      compatibility,
      compatibilitySha256,
      sourceRevision: "1".repeat(40),
      packageIdentitySha256,
      stagedAt: "2026-09-18T00:00:00.000Z",
    })
    assert.ok(readCodevalancheShareLeasePackageManifest(
      manifest,
      "local-prefix-cache",
      "codevalanche-native-host.exe",
    ))
    assert.equal(readCodevalancheShareLeasePackageManifest(
      { ...manifest, compatibility: { ...compatibility, localPrefixCacheRequest: "fsWriteAtomic" } },
      "local-prefix-cache",
      "codevalanche-native-host.exe",
    ), null)
    assert.equal(readCodevalancheShareLeasePackageManifest(
      { ...manifest, sourceRevision: "2".repeat(40) },
      "local-prefix-cache",
      "codevalanche-native-host.exe",
    ), null)
    assert.equal(readCodevalancheShareLeasePackageManifest(
      {
        format: "codevalanche-kernel-host-package/v2",
        binary: "codevalanche-native-host.exe",
        sha256: binarySha256,
        shareLeaseAddon: "codevalanche-share-lease.node",
        shareLeaseAddonSha256: addonSha256,
        stagedAt: "2026-09-18T00:00:00.000Z",
      },
      "local-prefix-cache",
      "codevalanche-native-host.exe",
    ), null, "a pre-cutover package can never admit the local prefix cache resource")
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("a missing addon refuses before replacing the previous package", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-share-lease-package-missing-"))
  const outputRoot = path.join(root, "package")
  const binary = path.join(root, "codevalanche-native-host.exe")
  const missingAddon = path.join(root, "missing-share-lease.node")
  try {
    await fs.mkdir(outputRoot)
    await fs.writeFile(path.join(outputRoot, "prior-package"), "preserve\n", "utf8")
    await fs.writeFile(binary, "synthetic-kernel-host\n", "utf8")
    assert.throws(
      () => prepareCodevalancheKernelHostPackage({
        outputRoot,
        testArtifacts: { binary, shareLeaseAddon: missingAddon },
        now: () => "2026-09-18T00:00:00.000Z",
      }),
      /share-lease addon missing/u,
    )
    assert.equal(await fs.readFile(path.join(outputRoot, "prior-package"), "utf8"), "preserve\n")
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex")
}
