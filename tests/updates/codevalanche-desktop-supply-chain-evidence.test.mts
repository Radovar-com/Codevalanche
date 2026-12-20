import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  buildSupplyChainDocuments,
  createNativePayloadInventory,
  createNpmPackageInventory,
  parseCargoLockPackages,
  verifySupplyChainEvidence,
} from "../../scripts/codevalanche-desktop-supply-chain-evidence.mjs"

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex")
const sha512 = (value: string) => createHash("sha512").update(value).digest("hex")
const sha512Base64 = (value: string) => createHash("sha512").update(value).digest("base64")
const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), "codevalanche-supply-chain-"))
const TAURI_CLI_IDENTITY = {
  schema: "codevalanche.desktop.tauri-cli-identity@1",
  name: "@tauri-apps/cli",
  version: "2.11.4",
  entry: "tauri.js",
  entrySha256: "1".repeat(64),
  packageJsonSha256: "2".repeat(64),
  packageTree: { fileCount: 10, totalBytes: 1_000, sha256: "3".repeat(64) },
  platformPackage: {
    name: "@tauri-apps/cli-win32-x64-msvc",
    version: "2.11.4",
    packageJsonSha256: "4".repeat(64),
    packageTree: { fileCount: 2, totalBytes: 2_000, sha256: "5".repeat(64) },
  },
  lock: {
    wrapper: { version: "2.11.4", resolved: "https://registry.example/tauri-cli.tgz", integrity: "sha512-wrapper" },
    platform: { version: "2.11.4", resolved: "https://registry.example/tauri-cli-win.tgz", integrity: "sha512-platform" },
  },
}
const SEVEN_ZIP_IDENTITY = {
  schema: "codevalanche.desktop.seven-zip-identity@1",
  fileName: "7z.exe",
  size: 1_000,
  sha256: "6".repeat(64),
  version: "25.01",
  architecture: "x64",
  versionOutputSha256: "7".repeat(64),
  canonicalPathSha256: "8".repeat(64),
}
const BUILD_TOOL_IDENTITIES = {
  tauriCli: TAURI_CLI_IDENTITY,
  sevenZip: SEVEN_ZIP_IDENTITY,
}
const NSIS_EXTRACTION_DESCRIPTOR = {
  schema: "codevalanche.desktop.nsis-payload-extraction@1",
  tool: SEVEN_ZIP_IDENTITY,
  limits: {
    maxEntries: 100_000,
    maxTotalBytes: 2 * 1024 * 1024 * 1024,
    maxEntryBytes: 512 * 1024 * 1024,
    maxDepth: 64,
    maxPathLength: 512,
    maxUnsizedEntries: 4,
  },
  archive: {
    entryCount: 100,
    totalUncompressedBytes: 10_000,

    unsizedEntryCount: 0,
    largestEntryBytes: 1_000,
    deepestPath: 2,
    longestPath: 26,
    payloadRoot: "$R8",
  },
}

test.after(async () => {
  await rm(fixtureRoot, { recursive: true, force: true })
})

async function writeFixtureBuildReceipt({
  receiptPath,
  installerPath,
  postBundleRoot,
  commit,
  buildLabel,
  installerSources,
}: {
  receiptPath: string
  installerPath: string
  postBundleRoot: string
  commit: string
  buildLabel: string
  installerSources?: unknown
}) {
  const installerBytes = await readFile(installerPath)
  const postBundleFiles = await createNativePayloadInventory(postBundleRoot)
  const unpackedBytes = postBundleFiles.reduce((total, entry) => total + entry.size, 0)
  const receipt = {
    schema: "codevalanche.desktop.tauri-build-receipt@1",
    generatedAt: "2026-09-01T00:00:00.000Z",
    shell: "tauri",
    tauriCli: "2.11.4",
    tools: BUILD_TOOL_IDENTITIES,
    nsisExtraction: NSIS_EXTRACTION_DESCRIPTOR,
    payloadProfile: "full",
    omittedPayload: [],
    installIdentity: "production",
    productionIdentityInRehearsal: false,
    rehearsal: false,
    releaseBindable: true,
    commit,
    version: "0.2.0",
    buildLabel,
    channel: "dev",
    installer: {
      path: installerPath,
      fileName: path.basename(installerPath),
      sizeBytes: installerBytes.length,
      sha512: createHash("sha512").update(installerBytes).digest("base64"),
    },
    unpackedRoot: postBundleRoot,
    unpackedBytes,
    unpackedFileCount: postBundleFiles.length,
    nsisTemplate: path.join(path.dirname(receiptPath), "installer-template.nsi"),
    installerHooks: path.join(path.dirname(receiptPath), "installer-hooks.nsh"),
    ...(installerSources === undefined ? {} : { installerSources }),
  }
  await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`)
  return receipt
}

test("npm inventory is ordered, lossless, and rejects incomplete or malformed lock entries", () => {
  const lockfile = {
    lockfileVersion: 3,
    packages: {
      "": { name: "desktop", version: "1.0.0" },
      "node_modules/zeta": {
        version: "3.2.1",
        integrity: "sha512-zeta",
        resolved: "https://registry.example/zeta.tgz",
        license: "MIT",
        dev: true,
        optional: false,
        peer: false,
      },
      "node_modules/@scope/alpha": {
        version: "2.0.0",
        license: "Apache-2.0",
        optional: true,
        peer: true,
      },
    },
  }

  assert.deepEqual(createNpmPackageInventory(lockfile, "locks/package-lock.json"), [
    {
      ecosystem: "npm",
      name: "@scope/alpha",
      version: "2.0.0",
      path: "node_modules/@scope/alpha",
      integrity: null,
      resolved: null,
      license: "Apache-2.0",
      dev: false,
      optional: true,
      peer: true,
    },
    {
      ecosystem: "npm",
      name: "zeta",
      version: "3.2.1",
      path: "node_modules/zeta",
      integrity: "sha512-zeta",
      resolved: "https://registry.example/zeta.tgz",
      license: "MIT",
      dev: true,
      optional: false,
      peer: false,
    },
  ])

  assert.throws(
    () => createNpmPackageInventory({ lockfileVersion: 2, packages: {} }),
    /lockfileVersion.*3/i,
  )
  assert.throws(
    () => createNpmPackageInventory({ lockfileVersion: 3, packages: { "node_modules/x": { license: "MIT" } } }),
    /version/i,
  )
  assert.throws(
    () => createNpmPackageInventory({ lockfileVersion: 3, packages: { "node_modules/x": { version: "1.0.0" } } }),
    /license/i,
  )
  assert.throws(
    () => createNpmPackageInventory({ lockfileVersion: 3, packages: { "packages/x": { version: "1.0.0", license: "MIT" } } }),
    /path/i,
  )
  assert.throws(
    () => createNpmPackageInventory({
      lockfileVersion: 3,
      packages: {
        "node_modules/x": {
          version: "1.0.0",
          license: "MIT",
          resolved: "git+file:///C:/private/npm-package",
        },
      },
    }),
    /local|absolute|file/i,
  )
})

test("Cargo inventory accepts v4 with registry checksums and fails closed otherwise", () => {
  const checksum = "a".repeat(64)
  const lock = `version = 4\n\n[[package]]\nname = "zeta"\nversion = "2.0.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\nchecksum = "${checksum}"\ndependencies = [\n "alpha 1.0.0",\n]\n\n[[package]]\nname = "alpha"\nversion = "1.0.0"\n`
  assert.deepEqual(parseCargoLockPackages(lock, "desktop/src-tauri/Cargo.lock"), [
    { name: "alpha", version: "1.0.0", source: null, checksum: null, dependencies: [] },
    {
      name: "zeta",
      version: "2.0.0",
      source: "registry+https://github.com/rust-lang/crates.io-index",
      checksum,
      dependencies: ["alpha 1.0.0"],
    },
  ])
  assert.throws(
    () => parseCargoLockPackages(lock.replace(`checksum = "${checksum}"\n`, ""), "Cargo.lock"),
    /checksum/i,
  )
  assert.throws(() => parseCargoLockPackages(lock.replace("version = 4", "version = 3"), "Cargo.lock"), /version.*4/i)
  assert.throws(
    () => parseCargoLockPackages(
      lock.replace(
        "registry+https://github.com/rust-lang/crates.io-index",
        "registry+file:///C:/private/cargo-index",
      ),
      "Cargo.lock",
    ),
    /local|absolute|file/i,
  )
})

test("native payload inventory has stable slash paths, literal hashes, and rejects aliases", async () => {
  const root = path.join(fixtureRoot, "payload")
  await mkdir(path.join(root, "nested"), { recursive: true })
  await writeFile(path.join(root, "z.txt"), "z")
  await writeFile(path.join(root, "nested", "a.bin"), "ABC")

  assert.deepEqual(await createNativePayloadInventory(root), [
    { path: "nested/a.bin", size: 3, sha256: sha256("ABC") },
    { path: "z.txt", size: 1, sha256: sha256("z") },
  ])

  await writeFile(path.join(root, "UPPER.DLL"), "uppercase is a valid payload path")
  assert.ok(
    (await createNativePayloadInventory(root)).some((entry) => entry.path === "UPPER.DLL"),
    "one uppercase file is not a case collision",
  )
  await rm(path.join(root, "UPPER.DLL"), { force: true })

  if (process.platform !== "win32") {
    await writeFile(path.join(root, "A.txt"), "A")
    await writeFile(path.join(root, "a.txt"), "a")
    await assert.rejects(() => createNativePayloadInventory(root), /case.*collision/i)
    await rm(path.join(root, "A.txt"), { force: true })
    await rm(path.join(root, "a.txt"), { force: true })
  }
  await symlink(path.join(root, "z.txt"), path.join(root, "linked.txt"))
  await assert.rejects(() => createNativePayloadInventory(root), /symlink/i)
})

test("supply-chain documents are canonical and bind dependencies, licenses, and installer digests", async () => {
  const root = path.join(fixtureRoot, "canonical")
  const installerPath = path.join(root, "Codevalanche-setup.exe")
  const npmLockPath = path.join(root, "package-lock.json")
  const cargoLockPath = path.join(root, "Cargo.lock")
  const preBundleRoot = path.join(root, "pre-bundle")
  const postBundleRoot = path.join(root, "post-bundle")
  const buildReceiptPath = path.join(root, "codevalanche-desktop-tauri-build-receipt.json")
  await mkdir(preBundleRoot, { recursive: true })
  await mkdir(postBundleRoot, { recursive: true })
  await writeFile(installerPath, "installer bytes")
  await writeFile(npmLockPath, "npm lock")
  await writeFile(cargoLockPath, "cargo lock")
  for (const nativeRoot of [preBundleRoot, postBundleRoot]) {
    await writeFile(path.join(nativeRoot, "app.bin"), "native bytes")
    await writeFile(path.join(nativeRoot, "LICENSE-third-party.txt"), "third-party license")
  }
  await writeFile(path.join(preBundleRoot, "Codevalanche.exe"), "pre-bundle-exe")
  await writeFile(path.join(postBundleRoot, "Codevalanche.exe"), "postbundle-exe")
  await writeFixtureBuildReceipt({
    receiptPath: buildReceiptPath,
    installerPath,
    postBundleRoot,
    commit: "1".repeat(40),
    buildLabel: "canonical.1",
  })

  const npmPackages = [
    { ecosystem: "npm", name: "npm-package", version: "1.0.0", path: "node_modules/npm-package", integrity: null, resolved: null, license: "MIT", dev: false, optional: false, peer: false },
    { ecosystem: "npm", name: "@scope/alpha", version: "2.0.0", path: "node_modules/@scope/alpha", integrity: null, resolved: null, license: "BSD-3-Clause", dev: false, optional: false, peer: false },
  ]
  const cargoPackages = [{ name: "rust-package", version: "2.0.0", source: "registry+https://github.com/rust-lang/crates.io-index", checksum: "b".repeat(64), dependencies: [], license: "Apache-2.0" }]
  const nativePayload = {
    pre_bundle: await createNativePayloadInventory(preBundleRoot),
    post_bundle: await createNativePayloadInventory(postBundleRoot),
  }
  const input = {
    gitCommit: "1".repeat(40),
    toolIdentities: BUILD_TOOL_IDENTITIES,
    nsisExtraction: NSIS_EXTRACTION_DESCRIPTOR,
    buildReceipt: { path: buildReceiptPath, fileName: path.basename(buildReceiptPath) },
    installer: { path: installerPath, fileName: "Codevalanche-setup.exe" },
    lockfiles: [{ path: npmLockPath, fileName: "package-lock.json" }, { path: cargoLockPath, fileName: "desktop/src-tauri/Cargo.lock" }],
    npmPackages,
    cargoPackages,
    nativePayload,
  }
  await assert.rejects(
    () => buildSupplyChainDocuments({
      ...input,
      nativePayload: {
        pre_bundle: nativePayload.pre_bundle.filter((entry) => entry.path !== "app.bin"),
        post_bundle: nativePayload.post_bundle,
      },
    }),
    /path sets do not match \(pre=2 post=3 only_pre=\[\] only_post=\["app\.bin"\]\)/u,
  )
  const documents = await buildSupplyChainDocuments(input)
  const reordered = await buildSupplyChainDocuments({
    ...input,
    lockfiles: [...input.lockfiles].reverse(),
    npmPackages: [...npmPackages].reverse(),
    cargoPackages: [...cargoPackages].reverse(),
    nativePayload: {
      pre_bundle: [...nativePayload.pre_bundle].reverse(),
      post_bundle: [...nativePayload.post_bundle].reverse(),
    },
  })

  assert.deepEqual(Object.keys(documents.files).sort(), [
    "codevalanche-desktop-license-manifest.json",
    "codevalanche-desktop-package-inventory.json",
    "codevalanche-desktop-provenance.intoto.json",
    "codevalanche-desktop-sbom.cdx.json",
  ])
  for (const fileName of Object.keys(documents.files)) {
    assert.deepEqual(documents.files[fileName], reordered.files[fileName], `${fileName} must be byte-stable`)
  }
  const inventory = JSON.parse(Buffer.from(documents.files["codevalanche-desktop-package-inventory.json"]).toString("utf8"))
  const licenses = JSON.parse(Buffer.from(documents.files["codevalanche-desktop-license-manifest.json"]).toString("utf8"))
  const sbom = JSON.parse(Buffer.from(documents.files["codevalanche-desktop-sbom.cdx.json"]).toString("utf8"))
  const provenance = JSON.parse(Buffer.from(documents.files["codevalanche-desktop-provenance.intoto.json"]).toString("utf8"))
  const allText = Object.values(documents.files).map((value) => Buffer.from(value).toString("utf8")).join("\n")

  assert.equal(inventory.installer.fileName, "Codevalanche-setup.exe")
  assert.equal(inventory.installer.size, Buffer.byteLength("installer bytes"))
  assert.equal(inventory.installer.sha256, sha256("installer bytes"))
  assert.equal(inventory.installer.sha512, sha512("installer bytes"))
  assert.deepEqual(inventory.lockfiles, [
    { path: "desktop/src-tauri/Cargo.lock", sha256: sha256("cargo lock") },
    { path: "package-lock.json", sha256: sha256("npm lock") },
  ])
  assert.match(JSON.stringify(licenses), /MIT/u)
  assert.match(JSON.stringify(licenses), /Apache-2\.0/u)
  assert.match(JSON.stringify(licenses), /LICENSE-third-party\.txt/u)
  assert.equal(sbom.bomFormat, "CycloneDX")
  assert.equal(sbom.specVersion, "1.6")
  assert.equal(sbom.$schema, "https://cyclonedx.org/schema/bom-1.6.schema.json")
  assert.match(JSON.stringify(sbom.components), /npm-package/)
  assert.match(JSON.stringify(sbom.components), /rust-package/)
  assert.match(JSON.stringify(sbom.components), /app\.bin/)
  assert.ok(
    sbom.components.some((component: { purl?: string }) => component.purl === "pkg:npm/%40scope/alpha@2.0.0"),
    "scoped npm package purls must preserve the namespace separator",
  )
  assert.equal(provenance._type, "https://in-toto.io/Statement/v1")
  assert.equal(provenance.predicateType, "https://slsa.dev/provenance/v1")
  assert.match(JSON.stringify(provenance), new RegExp("1".repeat(40)))
  assert.match(JSON.stringify(provenance), new RegExp(sha256("npm lock")))
  assert.equal(
    provenance.predicate.buildDefinition.resolvedDependencies[0].digest.gitCommit,
    "1".repeat(40),
  )
  assert.doesNotMatch(allText, new RegExp(root.replaceAll("\\\\", "\\\\\\\\"), "i"))
  assert.doesNotMatch(allText, /created|timestamp|\d{4}-\d{2}-\d{2}T/u)
})

test("external Cargo packages without license metadata are refused", async () => {
  const root = path.join(fixtureRoot, "missing-cargo-license")
  const installerPath = path.join(root, "Codevalanche-setup.exe")
  const lockPath = path.join(root, "Cargo.lock")
  const preBundleRoot = path.join(root, "pre-bundle")
  const postBundleRoot = path.join(root, "post-bundle")
  const buildReceiptPath = path.join(root, "codevalanche-desktop-tauri-build-receipt.json")
  await mkdir(root, { recursive: true })
  await mkdir(preBundleRoot)
  await mkdir(postBundleRoot)
  await writeFile(installerPath, "installer bytes")
  await writeFile(lockPath, "cargo lock")
  await writeFile(path.join(preBundleRoot, "Codevalanche.exe"), "pre-bundle-exe")
  await writeFile(path.join(postBundleRoot, "Codevalanche.exe"), "postbundle-exe")
  await writeFixtureBuildReceipt({
    receiptPath: buildReceiptPath,
    installerPath,
    postBundleRoot,
    commit: "4".repeat(40),
    buildLabel: "missing-license.4",
  })
  const nativePayload = {
    pre_bundle: await createNativePayloadInventory(preBundleRoot),
    post_bundle: await createNativePayloadInventory(postBundleRoot),
  }

  await assert.rejects(
    () => buildSupplyChainDocuments({
      gitCommit: "4".repeat(40),
      toolIdentities: BUILD_TOOL_IDENTITIES,
      nsisExtraction: NSIS_EXTRACTION_DESCRIPTOR,
      buildReceipt: { path: buildReceiptPath, fileName: path.basename(buildReceiptPath) },
      installer: { path: installerPath, fileName: "Codevalanche-setup.exe" },
      lockfiles: [{ path: lockPath, fileName: "desktop/native/rust/Cargo.lock" }],
      npmPackages: [],
      cargoPackages: [{
        name: "unlicensed-external",
        version: "1.0.0",
        source: "registry+https://github.com/rust-lang/crates.io-index",
        checksum: "c".repeat(64),
        dependencies: [],
      }],
      nativePayload,
    }),
    /cargo.*license|license.*cargo/i,
  )
})

async function createAuthorizedTauriTransitionFixture(name: string) {
  const root = path.join(fixtureRoot, name)
  const distDir = path.join(root, "dist")
  const preBundleRoot = path.join(root, "pre-bundle")
  const postBundleRoot = path.join(root, "post-bundle")
  const installerPath = path.join(distDir, "Codevalanche-Desktop-Setup-fixture.exe")
  const buildReceiptPath = path.join(distDir, "codevalanche-desktop-tauri-build-receipt.json")
  const lockPath = path.join(root, "package-lock.json")
  const commit = "6".repeat(40)
  const preExecutable = "header:__TAURI_BUNDLE_TYPE_VAR_UNK:footer"
  const postExecutable = "header:__TAURI_BUNDLE_TYPE_VAR_NSS:footer"
  const supportBytes = "unchanged runtime bytes"
  const installerBytes = "installer fixture bytes"
  await mkdir(distDir, { recursive: true })
  await mkdir(preBundleRoot, { recursive: true })
  await mkdir(postBundleRoot, { recursive: true })
  await writeFile(installerPath, installerBytes)
  await writeFile(lockPath, JSON.stringify({ lockfileVersion: 3, packages: {} }))
  await writeFile(path.join(preBundleRoot, "Codevalanche.exe"), preExecutable)
  await writeFile(path.join(postBundleRoot, "Codevalanche.exe"), postExecutable)
  await writeFile(path.join(preBundleRoot, "runtime.bin"), supportBytes)
  await writeFile(path.join(postBundleRoot, "runtime.bin"), supportBytes)
  await writeFile(buildReceiptPath, `${JSON.stringify({
    schema: "codevalanche.desktop.tauri-build-receipt@1",
    generatedAt: "2026-09-01T00:00:00.000Z",
    shell: "tauri",
    tauriCli: "2.11.4",
    tools: BUILD_TOOL_IDENTITIES,
    nsisExtraction: NSIS_EXTRACTION_DESCRIPTOR,
    payloadProfile: "full",
    omittedPayload: [],
    installIdentity: "production",
    productionIdentityInRehearsal: false,
    rehearsal: false,
    releaseBindable: true,
    commit,
    version: "0.2.0",
    buildLabel: "fixture.6",
    channel: "dev",
    installer: {
      path: installerPath,
      fileName: path.basename(installerPath),
      sizeBytes: Buffer.byteLength(installerBytes),
      sha512: sha512Base64(installerBytes),
    },
    unpackedRoot: postBundleRoot,
    unpackedBytes: Buffer.byteLength(postExecutable) + Buffer.byteLength(supportBytes),
    unpackedFileCount: 2,
    nsisTemplate: path.join(root, "installer-template.nsi"),
    installerHooks: path.join(root, "installer-hooks.nsh"),
  }, null, 2)}\n`)

  const documents = await buildSupplyChainDocuments({
    gitCommit: commit,
    toolIdentities: BUILD_TOOL_IDENTITIES,
    nsisExtraction: NSIS_EXTRACTION_DESCRIPTOR,
    buildReceipt: {
      path: buildReceiptPath,
      fileName: path.basename(buildReceiptPath),
    },
    installer: { path: installerPath, fileName: path.basename(installerPath) },
    lockfiles: [{ path: lockPath, fileName: "package-lock.json" }],
    npmPackages: [],
    cargoPackages: [],
    nativePayload: {
      pre_bundle: await createNativePayloadInventory(preBundleRoot),
      post_bundle: await createNativePayloadInventory(postBundleRoot),
    },
  })
  for (const [name, bytes] of Object.entries(documents.files)) {
    await writeFile(path.join(distDir, name), bytes)
  }

  return {
    root,
    distDir,
    preBundleRoot,
    postBundleRoot,
    buildReceiptPath,
    commit,
    preExecutable,
    postExecutable,
    supportBytes,
    documents,
    verifyInput: {
      distDir,
      unpackedRoot: postBundleRoot,
      expectedCommit: commit,
      repoRoot: root,
      expectedCargoLockPaths: [],
      measureTauriCliIdentityImpl: () => ({ identity: TAURI_CLI_IDENTITY }),
    },
  }
}

test("authorized Tauri NSIS bundle-type patch binds pre_bundle to post_bundle and verifies installed bytes", async () => {
  const fixture = await createAuthorizedTauriTransitionFixture("authorized-tauri-nsis-transition")

  await assert.doesNotReject(() => verifySupplyChainEvidence(fixture.verifyInput))
  let extractionCleanupCalls = 0
  await assert.doesNotReject(() => verifySupplyChainEvidence({
    ...fixture.verifyInput,
    unpackedRoot: undefined,
    extractInstaller: true,
    extractPayloadImpl: (input: { expectedToolIdentity?: unknown }) => {
      assert.deepEqual(input.expectedToolIdentity, SEVEN_ZIP_IDENTITY)
      return {
        payloadRoot: fixture.postBundleRoot,
        descriptor: NSIS_EXTRACTION_DESCRIPTOR,
        cleanup() { extractionCleanupCalls += 1 },
      }
    },
  }))
  assert.equal(extractionCleanupCalls, 1)
  const inventory = JSON.parse(await readFile(
    path.join(fixture.distDir, "codevalanche-desktop-package-inventory.json"),
    "utf8",
  ))
  assert.equal(inventory.schemaVersion, 2)
  assert.deepEqual(inventory.tools, BUILD_TOOL_IDENTITIES)
  assert.deepEqual(inventory.nsisExtraction, NSIS_EXTRACTION_DESCRIPTOR)
  assert.equal(inventory.nativePayload.transitions[0].tool.version, inventory.tools.tauriCli.version)
  assert.match(inventory.nativePayload.transitions[0].tool.identitySha256, /^[a-f0-9]{64}$/u)
  assert.equal(inventory.nativePayload.byteClasses.pre_bundle.files[0].sha256, sha256(fixture.preExecutable))
  assert.equal(inventory.nativePayload.byteClasses.post_bundle.files[0].sha256, sha256(fixture.postExecutable))
  assert.deepEqual(inventory.nativePayload.unchanged, [{
    path: "runtime.bin",
    size: Buffer.byteLength(fixture.supportBytes),
    sha256: sha256(fixture.supportBytes),
  }])
  assert.equal(inventory.nativePayload.transitions.length, 1)
  assert.equal(inventory.nativePayload.transitions[0].path, "Codevalanche.exe")

  const sbom = JSON.parse(Buffer.from(
    fixture.documents.files["codevalanche-desktop-sbom.cdx.json"],
  ).toString("utf8"))
  const executableComponent = sbom.components.find((entry: { name?: string }) => (
    entry.name === "Codevalanche.exe"
  ))
  assert.deepEqual(executableComponent.hashes, [{ alg: "SHA-256", content: sha256(fixture.postExecutable) }])
  assert.ok(executableComponent.properties.some((entry: { name: string; value: string }) => (
    entry.name === "codevalanche:transition:pre-bundle-sha256"
      && entry.value === sha256(fixture.preExecutable)
  )))
  const provenance = JSON.parse(Buffer.from(
    fixture.documents.files["codevalanche-desktop-provenance.intoto.json"],
  ).toString("utf8"))
  assert.equal(
    provenance.predicate.buildDefinition.internalParameters.buildReceipt.identitySha256,
    inventory.buildReceipt.identitySha256,
  )
  assert.deepEqual(
    provenance.predicate.buildDefinition.internalParameters.nativePayloadTransitions,
    inventory.nativePayload.transitions,
  )
})

test("schema-v1 migration requires two independent measured stages and bound identities", async (t) => {
  const migrationModule = await import(
    "../../scripts/codevalanche-desktop-supply-chain-evidence.mjs"
  ) as {
    migrateSupplyChainInventoryV1?: (input: Record<string, unknown>) => Promise<any>
  }
  assert.equal(
    typeof migrationModule.migrateSupplyChainInventoryV1,
    "function",
    "schema v1 must have one explicit measured migration authority",
  )
  const fixture = await createAuthorizedTauriTransitionFixture("schema-v1-migration")
  const current = JSON.parse(await readFile(
    path.join(fixture.distDir, "codevalanche-desktop-package-inventory.json"),
    "utf8",
  ))
  const legacy = {
    schemaVersion: 1,
    installer: current.installer,
    lockfiles: current.lockfiles,
    npmPackages: current.npmPackages,
    cargoPackages: current.cargoPackages,
    nativePayload: current.nativePayload.byteClasses.pre_bundle.files,
  }
  const migrate = (overrides: Record<string, unknown> = {}) => (
    migrationModule.migrateSupplyChainInventoryV1?.({
      legacyInventory: structuredClone(legacy),
      preBundleRoot: fixture.preBundleRoot,
      postBundleRoot: fixture.postBundleRoot,
      gitCommit: fixture.commit,
      installer: {
        path: path.join(fixture.distDir, current.installer.fileName),
        fileName: current.installer.fileName,
      },
      buildReceipt: {
        path: fixture.buildReceiptPath,
        fileName: "codevalanche-desktop-tauri-build-receipt.json",
      },
      toolIdentities: BUILD_TOOL_IDENTITIES,
      nsisExtraction: NSIS_EXTRACTION_DESCRIPTOR,
      ...overrides,
    })
  )

  assert.deepEqual(await migrate(), current)

  await t.test("missing either independent stage is refused", async () => {
    await assert.rejects(() => migrate({ preBundleRoot: undefined }), /pre_bundle.*root/i)
    await assert.rejects(() => migrate({ postBundleRoot: undefined }), /post_bundle.*root/i)
  })
  await t.test("one physical root cannot impersonate both stages", async () => {
    await assert.rejects(
      () => migrate({ postBundleRoot: fixture.preBundleRoot }),
      /independent|distinct/i,
    )
  })
  await t.test("missing tool identity is refused", async () => {
    await assert.rejects(() => migrate({ toolIdentities: undefined }), /tool identities/i)
    await assert.rejects(() => migrate({ nsisExtraction: undefined }), /NSIS extraction descriptor/i)
  })
  await t.test("tool and extraction identities must agree", async () => {
    const tools = structuredClone(BUILD_TOOL_IDENTITIES)
    tools.sevenZip.version = "24.09"
    await assert.rejects(
      () => migrate({ toolIdentities: tools }),
      /extraction descriptor.*tool|tool does not match/i,
    )
  })
  await t.test("legacy bytes must match the independently measured pre_bundle", async () => {
    const mismatch = structuredClone(legacy)
    mismatch.nativePayload[0].sha256 = "e".repeat(64)
    await assert.rejects(
      () => migrate({ legacyInventory: mismatch }),
      /legacy native payload.*pre_bundle/i,
    )
  })
  await t.test("a second pre-bundle copy cannot fabricate post_bundle", async () => {
    const fakePost = path.join(fixture.root, "fake-post")
    await mkdir(fakePost)
    await writeFile(path.join(fakePost, "Codevalanche.exe"), fixture.preExecutable)
    await writeFile(path.join(fakePost, "runtime.bin"), fixture.supportBytes)
    await assert.rejects(
      () => migrate({ postBundleRoot: fakePost }),
      /transition did not change bytes/i,
    )
  })
  await t.test("legacy installer mismatch is refused", async () => {
    const installerPath = path.join(fixture.distDir, current.installer.fileName)
    await writeFile(installerPath, "tampered installer")
    await assert.rejects(() => migrate(), /legacy installer.*measured installer/i)
    await writeFile(installerPath, "installer fixture bytes")
  })
  await t.test("build receipt extraction mismatch is refused", async () => {
    const receipt = JSON.parse(await readFile(fixture.buildReceiptPath, "utf8"))
    receipt.nsisExtraction.archive.entryCount += 1
    await writeFile(fixture.buildReceiptPath, `${JSON.stringify(receipt, null, 2)}\n`)
    await assert.rejects(
      () => migrate(),
      /extraction descriptor does not match the measured archive/i,
    )
    receipt.nsisExtraction.archive.entryCount -= 1
    await writeFile(fixture.buildReceiptPath, `${JSON.stringify(receipt, null, 2)}\n`)
  })
})

test("native byte-class verifier refuses every mutation outside the exact measured Tauri transition", async (t) => {
  const fixture = await createAuthorizedTauriTransitionFixture("tauri-transition-mutations")
  const inventoryPath = path.join(fixture.distDir, "codevalanche-desktop-package-inventory.json")
  const originalInventory = JSON.parse(await readFile(inventoryPath, "utf8"))
  const writeInventory = async (value: unknown) => writeFile(
    inventoryPath,
    `${JSON.stringify(value, null, 2)}\n`,
  )
  const mutations: Array<{
    name: string
    mutate(value: any): void
    pattern: RegExp
  }> = [
    {
      name: "missing post_bundle byte class",
      mutate(value) { delete value.nativePayload.byteClasses.post_bundle },
      pattern: /byteClasses.*malformed schema keys/i,
    },
    {
      name: "missing stage receipt identity",
      mutate(value) { delete value.nativePayload.byteClasses.pre_bundle.buildReceiptIdentity },
      pattern: /pre_bundle.*malformed schema keys/i,
    },
    {
      name: "swapped transition hashes",
      mutate(value) {
        const transition = value.nativePayload.transitions[0]
        ;[transition.before.sha256, transition.after.sha256] = [transition.after.sha256, transition.before.sha256]
      },
      pattern: /transition.*bindings.*byte classes/i,
    },
    {
      name: "wrong transition size",
      mutate(value) { value.nativePayload.transitions[0].after.size += 1 },
      pattern: /transition.*bindings.*byte classes/i,
    },
    {
      name: "wrong transition path",
      mutate(value) { value.nativePayload.transitions[0].path = "resources/runtime.bin" },
      pattern: /transition path must be Codevalanche\.exe/i,
    },
    {
      name: "wrong stage source commit",
      mutate(value) { value.nativePayload.byteClasses.pre_bundle.sourceCommit = "7".repeat(40) },
      pattern: /pre_bundle.*source commit.*inventory/i,
    },
    {
      name: "wrong transition receipt identity",
      mutate(value) { value.nativePayload.transitions[0].buildReceiptIdentity = "a".repeat(64) },
      pattern: /transition build receipt identity.*inventory/i,
    },
    {
      name: "wrong transition reason",
      mutate(value) { value.nativePayload.transitions[0].reason = "generic_bundle_rewrite" },
      pattern: /transition reason is unsupported/i,
    },
    {
      name: "wrong transition tool",
      mutate(value) { value.nativePayload.transitions[0].tool.name = "generic-patcher" },
      pattern: /transition tool is unsupported/i,
    },
    {
      name: "wrong transition tool byte identity",
      mutate(value) { value.nativePayload.transitions[0].tool.identitySha256 = "c".repeat(64) },
      pattern: /transition tool identity does not match inventory tools/i,
    },
    {
      name: "extra transition",
      mutate(value) { value.nativePayload.transitions.push(structuredClone(value.nativePayload.transitions[0])) },
      pattern: /exactly one transition/i,
    },
    {
      name: "mutation in an unchanged support file",
      mutate(value) {
        value.nativePayload.byteClasses.post_bundle.files
          .find((entry: { path: string }) => entry.path === "runtime.bin").sha256 = "b".repeat(64)
      },
      pattern: /unexplained native payload mutation.*runtime\.bin/i,
    },
  ]

  for (const mutation of mutations) {
    await t.test(mutation.name, async () => {
      const inventory = structuredClone(originalInventory)
      mutation.mutate(inventory)
      await writeInventory(inventory)
      await assert.rejects(() => verifySupplyChainEvidence(fixture.verifyInput), mutation.pattern)
    })
  }
  await writeInventory(originalInventory)

  await t.test("wrong installed main executable bytes", async () => {
    await writeFile(
      path.join(fixture.postBundleRoot, "Codevalanche.exe"),
      fixture.postExecutable.replace("NSS", "BAD"),
    )
    await assert.rejects(
      () => verifySupplyChainEvidence(fixture.verifyInput),
      /post_bundle native payload set, size, or digest mismatch/i,
    )
    await writeFile(path.join(fixture.postBundleRoot, "Codevalanche.exe"), fixture.postExecutable)
  })

  await t.test("wrong build receipt identity", async () => {
    const receipt = JSON.parse(await readFile(fixture.buildReceiptPath, "utf8"))
    const originalBuildLabel = receipt.buildLabel
    receipt.buildLabel = "different-build-identity"
    await writeFile(fixture.buildReceiptPath, `${JSON.stringify(receipt, null, 2)}\n`)
    await assert.rejects(
      () => verifySupplyChainEvidence(fixture.verifyInput),
      /build receipt identity does not match package inventory/i,
    )
    receipt.buildLabel = originalBuildLabel
    await writeFile(fixture.buildReceiptPath, `${JSON.stringify(receipt, null, 2)}\n`)
  })

  await t.test("stale 7-Zip receipt identity", async () => {
    const receipt = JSON.parse(await readFile(fixture.buildReceiptPath, "utf8"))
    receipt.tools.sevenZip.version = "24.09"
    await writeFile(fixture.buildReceiptPath, `${JSON.stringify(receipt, null, 2)}\n`)
    await assert.rejects(
      () => verifySupplyChainEvidence(fixture.verifyInput),
      /tool identities do not match the measured build tools/i,
    )
    receipt.tools.sevenZip.version = SEVEN_ZIP_IDENTITY.version
    await writeFile(fixture.buildReceiptPath, `${JSON.stringify(receipt, null, 2)}\n`)
  })

  await t.test("replaced installed Tauri CLI identity", async () => {
    const replaced = structuredClone(TAURI_CLI_IDENTITY)
    replaced.entrySha256 = "d".repeat(64)
    await assert.rejects(
      () => verifySupplyChainEvidence({
        ...fixture.verifyInput,
        measureTauriCliIdentityImpl: () => ({ identity: replaced }),
      }),
      /Tauri CLI identity does not match package inventory tools/i,
    )
  })

  await t.test("default extraction never runs before receipt identity verification", async () => {
    const receipt = JSON.parse(await readFile(fixture.buildReceiptPath, "utf8"))
    const originalBuildLabel = receipt.buildLabel
    receipt.buildLabel = "untrusted-build-identity"
    await writeFile(fixture.buildReceiptPath, `${JSON.stringify(receipt, null, 2)}\n`)
    let extractionCalls = 0
    await assert.rejects(
      () => verifySupplyChainEvidence({
        ...fixture.verifyInput,
        unpackedRoot: undefined,
        extractInstaller: true,
        extractPayloadImpl() {
          extractionCalls += 1
          return fixture.postBundleRoot
        },
      }),
      /build receipt identity does not match package inventory/i,
    )
    assert.equal(extractionCalls, 0)
    receipt.buildLabel = originalBuildLabel
    await writeFile(fixture.buildReceiptPath, `${JSON.stringify(receipt, null, 2)}\n`)
  })

  await t.test("inspection error still cleans the owned extraction", async () => {
    let cleanupCalls = 0
    await assert.rejects(
      () => verifySupplyChainEvidence({
        ...fixture.verifyInput,
        unpackedRoot: undefined,
        extractInstaller: true,
        extractPayloadImpl: () => ({
          payloadRoot: fixture.postBundleRoot,
          descriptor: NSIS_EXTRACTION_DESCRIPTOR,
          cleanup() { cleanupCalls += 1 },
        }),
        inspectPostBundle() { throw new Error("inspection exploded") },
      }),
      /inspection exploded/i,
    )
    assert.equal(cleanupCalls, 1)
  })

  await t.test("wrong expected source commit", async () => {
    await assert.rejects(
      () => verifySupplyChainEvidence({ ...fixture.verifyInput, expectedCommit: "8".repeat(40) }),
      /inventory source commit does not match expected commit/i,
    )
  })
})

test("verification detects missing evidence and every bound artifact mismatch", async () => {
  const root = path.join(fixtureRoot, "verification")
  const distDir = path.join(root, "dist")
  const preBundleRoot = path.join(root, "pre-bundle")
  const unpackedRoot = path.join(root, "post-bundle")
  const installerPath = path.join(distDir, "Codevalanche-setup.exe")
  const buildReceiptPath = path.join(distDir, "codevalanche-desktop-tauri-build-receipt.json")
  const lockPath = path.join(root, "package-lock.json")
  await mkdir(preBundleRoot, { recursive: true })
  await mkdir(unpackedRoot, { recursive: true })
  await mkdir(distDir, { recursive: true })
  await writeFile(installerPath, "installer bytes")
  const lockContents = JSON.stringify({
    lockfileVersion: 3,
    packages: {
      "": { name: "creator-desktop", version: "0.2.0" },
      "node_modules/x": { version: "1.0.0", license: "MIT" },
    },
  })
  await writeFile(lockPath, lockContents)
  await writeFile(path.join(preBundleRoot, "app.bin"), "native bytes")
  await writeFile(path.join(unpackedRoot, "app.bin"), "native bytes")
  await writeFile(path.join(preBundleRoot, "Codevalanche.exe"), "pre-bundle-exe")
  await writeFile(path.join(unpackedRoot, "Codevalanche.exe"), "postbundle-exe")
  await writeFixtureBuildReceipt({
    receiptPath: buildReceiptPath,
    installerPath,
    postBundleRoot: unpackedRoot,
    commit: "2".repeat(40),
    buildLabel: "verification.2",
  })
  const input = {
    gitCommit: "2".repeat(40),
    toolIdentities: BUILD_TOOL_IDENTITIES,
    nsisExtraction: NSIS_EXTRACTION_DESCRIPTOR,
    buildReceipt: { path: buildReceiptPath, fileName: path.basename(buildReceiptPath) },
    installer: { path: installerPath, fileName: "Codevalanche-setup.exe" },
    lockfiles: [{ path: lockPath, fileName: "package-lock.json" }],
    npmPackages: [{ ecosystem: "npm", name: "x", version: "1.0.0", path: "node_modules/x", integrity: null, resolved: null, license: "MIT", dev: false, optional: false, peer: false }],
    cargoPackages: [],
    nativePayload: {
      pre_bundle: await createNativePayloadInventory(preBundleRoot),
      post_bundle: await createNativePayloadInventory(unpackedRoot),
    },
  }
  const documents = await buildSupplyChainDocuments(input)
  for (const [name, content] of Object.entries(documents.files)) await writeFile(path.join(distDir, name), content)
  const verifyInput = {
    distDir,
    unpackedRoot,
    expectedCommit: input.gitCommit,
    measureTauriCliIdentityImpl: () => ({ identity: TAURI_CLI_IDENTITY }),
  }
  await assert.doesNotReject(() => verifySupplyChainEvidence(verifyInput))

  const omittedDocuments = await buildSupplyChainDocuments({ ...input, npmPackages: [] })
  for (const [name, content] of Object.entries(omittedDocuments.files)) await writeFile(path.join(distDir, name), content)
  await assert.rejects(
    () => verifySupplyChainEvidence(verifyInput),
    /npm|package.*inventory|lockfile/i,
  )
  for (const [name, content] of Object.entries(documents.files)) await writeFile(path.join(distDir, name), content)

  await writeFile(lockPath, `${lockContents}\n`)
  await assert.rejects(
    () => verifySupplyChainEvidence(verifyInput),
    /lockfile|digest|package-lock/i,
  )
  await writeFile(lockPath, lockContents)
  await rm(lockPath)
  await assert.rejects(
    () => verifySupplyChainEvidence(verifyInput),
    /missing.*lock|lockfile.*missing|package-lock/i,
  )
  await writeFile(lockPath, lockContents)

  await rm(path.join(distDir, "codevalanche-desktop-sbom.cdx.json"))
  await assert.rejects(() => verifySupplyChainEvidence(verifyInput), /missing/i)
  await writeFile(path.join(distDir, "codevalanche-desktop-sbom.cdx.json"), documents.files["codevalanche-desktop-sbom.cdx.json"])
  await writeFile(installerPath, "tampered installer")
  await assert.rejects(() => verifySupplyChainEvidence(verifyInput), /installer|digest|sha/i)
  await writeFile(installerPath, "installer bytes")
  await writeFile(path.join(unpackedRoot, "app.bin"), "tampered native")
  await assert.rejects(() => verifySupplyChainEvidence(verifyInput), /native|payload|digest|sha/i)
  await writeFile(path.join(unpackedRoot, "app.bin"), "native bytes")
  await assert.rejects(() => verifySupplyChainEvidence({ ...verifyInput, expectedCommit: "3".repeat(40) }), /commit|provenance/i)
  await writeFile(path.join(distDir, "codevalanche-desktop-license-manifest.json"), "{}")
  await assert.rejects(() => verifySupplyChainEvidence(verifyInput), /evidence|digest|license/i)
})
// Update rollback phase 2: the receipt hashes the NSIS sources the installer was
// compiled from (scripts/codevalanche-desktop-nsis-installer-sources.mjs), and
// the evidence binds them into the receipt identity; older receipts verify as before.
test("the receipt identity binds the NSIS installer sources when the receipt carries them", async () => {
  const root = path.join(fixtureRoot, "installer-sources")
  const installerPath = path.join(root, "Codevalanche-setup.exe")
  const npmLockPath = path.join(root, "package-lock.json")
  const preBundleRoot = path.join(root, "pre-bundle")
  const postBundleRoot = path.join(root, "post-bundle")
  const buildReceiptPath = path.join(root, "codevalanche-desktop-tauri-build-receipt.json")
  await mkdir(preBundleRoot, { recursive: true })
  await mkdir(postBundleRoot, { recursive: true })
  await writeFile(installerPath, "installer bytes")
  await writeFile(npmLockPath, "npm lock")
  for (const nativeRoot of [preBundleRoot, postBundleRoot]) await writeFile(path.join(nativeRoot, "app.bin"), "native bytes")
  await writeFile(path.join(preBundleRoot, "Codevalanche.exe"), "pre-bundle-exe")
  await writeFile(path.join(postBundleRoot, "Codevalanche.exe"), "postbundle-exe")
  const nativePayload = {
    pre_bundle: await createNativePayloadInventory(preBundleRoot),
    post_bundle: await createNativePayloadInventory(postBundleRoot),
  }
  const identityFor = async (installerSources?: unknown, sourceIdentity?: unknown) => {
    await writeFixtureBuildReceipt({
      receiptPath: buildReceiptPath, installerPath, postBundleRoot, commit: "1".repeat(40), buildLabel: "sources.1", installerSources,
    })
    if (sourceIdentity !== undefined) {
      const receipt = JSON.parse(await readFile(buildReceiptPath, "utf8"))
      await writeFile(buildReceiptPath, JSON.stringify({ ...receipt, sourceIdentity }))
    }
    const documents = await buildSupplyChainDocuments({
      gitCommit: "1".repeat(40),
      toolIdentities: BUILD_TOOL_IDENTITIES,
      nsisExtraction: NSIS_EXTRACTION_DESCRIPTOR,
      buildReceipt: { path: buildReceiptPath, fileName: path.basename(buildReceiptPath) },
      installer: { path: installerPath, fileName: "Codevalanche-setup.exe" },
      lockfiles: [{ path: npmLockPath, fileName: "package-lock.json" }],
      npmPackages: [],
      cargoPackages: [],
      nativePayload,
    })
    const inventory = JSON.parse(Buffer.from(documents.files["codevalanche-desktop-package-inventory.json"]).toString("utf8"))
    return inventory.buildReceipt.identitySha256 as string
  }
  const sources = [
    { path: "desktop/src-tauri/installer-hooks.nsh", sha256: "a".repeat(64), sizeBytes: 10 },
    { path: "desktop/src-tauri/installer-rollback.nsh", sha256: "b".repeat(64), sizeBytes: 20 },
    { path: "desktop/src-tauri/installer-template.nsi", sha256: "c".repeat(64), sizeBytes: 30 },
  ]
  const without = await identityFor()
  const bound = await identityFor(sources)
  assert.notEqual(bound, without, "the hashes are part of the receipt identity")
  const changed = await identityFor([sources[0], { ...sources[1], sha256: "d".repeat(64) }, sources[2]])
  assert.notEqual(changed, bound, "one changed .nsh changes the identity")
  const sourceIdentity = (tree: string) => {
    const body = { schema: "codevalanche.desktop.source-identity@2", kind: "git", declaredCommit: null,
      git: { commit: "1".repeat(40), tree, sourcePrefix: "", dirty: false, diffSha256: null },
      inputs: [".node-version", "desktop/native/rust/Cargo.lock", "desktop/src-tauri/Cargo.lock", "desktop/src-tauri/Cargo.toml", "package-lock.json", "package.json"].map(path => ({ path, sizeBytes: null, sha256: null })),
      releaseBindable: true }
    const canonical = JSON.stringify(body, (_key, v) => v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v)
    return { ...body, identitySha256: sha256(canonical) }
  }
  const sourceBound = await identityFor(sources, sourceIdentity("2".repeat(40)))
  assert.notEqual(sourceBound, bound, "source identity is included in existing receipt identity")
  assert.notEqual(await identityFor(sources, sourceIdentity("3".repeat(40))), sourceBound, "same commit with different tree cannot retain a receipt identity")
  await assert.rejects(identityFor(sources, { ...sourceIdentity("2".repeat(40)), identitySha256: "f".repeat(64) }), /source_identity/u)
  for (const [name, malformed] of [
    ["empty", []],
    ["unsorted", [sources[1], sources[0], sources[2]]],
    ["duplicate", [sources[0], sources[0], sources[2]]],
    ["without the hooks", [sources[1], sources[2]]],
    ["a bad digest", [{ ...sources[0], sha256: "A".repeat(64) }, sources[1], sources[2]]],
    ["an absolute path", [{ ...sources[0], path: "C:/repo/desktop/src-tauri/installer-hooks.nsh" }, sources[1], sources[2]]],
    ["an extra key", [{ ...sources[0], mtime: 1 }, sources[1], sources[2]]],
  ] as const) {
    await assert.rejects(identityFor(malformed), /installerSources/u, name)
  }
})
