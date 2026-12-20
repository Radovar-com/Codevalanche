import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import test from "node:test"

import {
  createNativePayloadInventory,
  verifySupplyChainEvidence,
  writeCodevalancheDesktopSupplyChainEvidence,
} from "../../scripts/codevalanche-desktop-supply-chain-evidence.mjs"
import { measureCodevalancheTauriCliIdentity } from "../../scripts/codevalanche-desktop-build-tool-identity.mjs"

const REPO_ROOT = process.cwd()
const SCRIPT_PATH = path.join(REPO_ROOT, "scripts", "codevalanche-desktop-supply-chain-evidence.mjs")

type ArchiveEntry = {
  path: string
  // null models the EMPTY size 7-Zip prints for the last entry of a solid
  // block; omitSize models a listing with no Size field at all.
  size: number | null
  attributes?: string
  extra?: Record<string, string>
  omitSize?: boolean
}

function nsisSlt(entries: ArchiveEntry[]) {
  return [
    "7-Zip 25.01 (x64) : fixture",
    "",
    "Path = fixture-installer.exe",
    "Type = Nsis",
    "Physical Size = 100",
    "",
    "----------",
    ...entries.flatMap((entry) => [
      `Path = ${entry.path}`,
      ...(entry.omitSize ? [] : [`Size = ${entry.size ?? ""}`]),
      `Attributes = ${entry.attributes ?? "A"}`,
      ...Object.entries(entry.extra ?? {}).map(([key, value]) => `${key} = ${value}`),
      "",
    ]),
  ].join("\n")
}

const VALID_NSIS_ENTRIES: ArchiveEntry[] = [
  { path: "$PLUGINSDIR\\System.dll", size: 2 },
  { path: "$R8\\Codevalanche.exe", size: 10 },
  { path: "$R8\\resources\\runtime.bin", size: 7 },
]
const FIXTURE_SEVEN_ZIP_IDENTITY = {
  schema: "codevalanche.desktop.seven-zip-identity@1",
  fileName: "7z.exe",
  size: 1_000,
  sha256: "6".repeat(64),
  version: "25.01",
  architecture: "x64",
  versionOutputSha256: "7".repeat(64),
  canonicalPathSha256: "8".repeat(64),
}

test("NSIS extraction locates the one exact installed payload root and refuses ambiguity", async (t) => {
  const extractionModule = await import(
    "../../scripts/codevalanche-desktop-nsis-payload-extraction.mjs"
  ).catch(() => ({})) as {
    locateCodevalancheDesktopExtractedPayloadRoot?: (root: string) => string
  }
  assert.equal(
    typeof extractionModule.locateCodevalancheDesktopExtractedPayloadRoot,
    "function",
    "the supply-chain build needs a real NSIS payload locator",
  )
  const scratchpad = path.join(REPO_ROOT, "scratchpad")
  await mkdir(scratchpad, { recursive: true })
  const root = await mkdtemp(path.join(scratchpad, "nsis-extraction-layout-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const installedRoot = path.join(root, "$R8")
  await mkdir(path.join(installedRoot, "resources"), { recursive: true })
  await mkdir(path.join(root, "$PLUGINSDIR"), { recursive: true })
  await writeFile(path.join(installedRoot, "Codevalanche.exe"), "post-bundle bytes")
  await writeFile(path.join(installedRoot, "resources", "runtime.bin"), "runtime")
  await writeFile(path.join(root, "$PLUGINSDIR", "System.dll"), "plugin")

  assert.equal(
    extractionModule.locateCodevalancheDesktopExtractedPayloadRoot?.(root),
    installedRoot,
  )

  const duplicate = path.join(root, "duplicate")
  await mkdir(path.join(duplicate, "resources"), { recursive: true })
  await writeFile(path.join(duplicate, "Codevalanche.exe"), "other bytes")
  assert.throws(
    () => extractionModule.locateCodevalancheDesktopExtractedPayloadRoot?.(root),
    /candidate_count_invalid:2/i,
  )
})

test("a real solid-block listing whose last entry has no size is measured, not refused", async () => {
  // 7-Zip prints an EMPTY Size for the final entry of a solid block. Every
  // synthetic fixture had a size on every entry, so this shape was refused and
  // only the real installer build exposed it. The parser now admits a BOUNDED
  // number of such entries, counts them, and contributes no bytes for them.
  const { parseAndValidateNsisListing } = await import(
    "../../scripts/codevalanche-desktop-nsis-payload-extraction.mjs"
  ) as { parseAndValidateNsisListing: (stdout: string, limits?: unknown) => any }

  const archive = parseAndValidateNsisListing(nsisSlt([
    ...VALID_NSIS_ENTRIES,
    { path: "$PLUGINSDIR\\legacy-cleanup.ps1", size: null },
  ]))
  assert.equal(archive.unsizedEntryCount, 1)
  assert.equal(archive.entryCount, VALID_NSIS_ENTRIES.length + 1)
  assert.equal(
    archive.totalUncompressedBytes,
    VALID_NSIS_ENTRIES.reduce((total, entry) => total + (entry.size ?? 0), 0),
    "an unsized entry must not invent bytes it could not measure",
  )

  // Bounded: an archive that hides many entries behind a blank size is refused.
  assert.throws(
    () => parseAndValidateNsisListing(nsisSlt([
      ...VALID_NSIS_ENTRIES,
      ...Array.from({ length: 5 }, (_ignored, index) => ({
        path: `$PLUGINSDIR\\blank-${index}.dat`,
        size: null,
      })),
    ])),
    /nsis_archive_unsized_entry_limit_exceeded/u,
  )

  // A listing with no Size field at all is still malformed and still refuses.
  assert.throws(
    () => parseAndValidateNsisListing(nsisSlt([
      ...VALID_NSIS_ENTRIES,
      { path: "$PLUGINSDIR\\no-size-field.dat", size: null, omitSize: true },
    ])),
    /nsis_archive_entry_size_invalid/u,
  )
})

test("NSIS archive policy rejects every bomb and path attack before extraction", async (t) => {
  const extractionModule = await import(
    "../../scripts/codevalanche-desktop-nsis-payload-extraction.mjs"
  ) as {
    openCodevalancheDesktopNsisPayloadExtraction?: (input: Record<string, unknown>) => {
      payloadRoot: string
      cleanup(): void
    }
  }
  assert.equal(
    typeof extractionModule.openCodevalancheDesktopNsisPayloadExtraction,
    "function",
    "the extractor must expose an owned list-first lifecycle",
  )
  const scratchpad = path.join(REPO_ROOT, "scratchpad")
  await mkdir(scratchpad, { recursive: true })
  const root = await mkdtemp(path.join(scratchpad, "nsis-list-policy-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const installerPath = path.join(root, "fixture-installer.exe")
  const sevenZipPath = path.join(root, "fixture-7z.exe")
  await writeFile(installerPath, "installer")
  await writeFile(sevenZipPath, "seven-zip-tool")

  const cases: Array<{
    name: string
    entries?: ArchiveEntry[]
    limits?: Record<string, number>
    pattern: RegExp
  }> = [
    { name: "entry-count bomb", limits: { maxEntries: 2 }, pattern: /entry_count/i },
    { name: "total-size bomb", limits: { maxTotalBytes: 18 }, pattern: /total.*bytes/i },
    { name: "per-entry bomb", limits: { maxEntryBytes: 9 }, pattern: /entry.*bytes/i },
    {
      name: "path-depth bomb",
      entries: [...VALID_NSIS_ENTRIES, { path: "$R8\\a\\b\\c\\d\\e.bin", size: 1 }],
      limits: { maxDepth: 5 },
      pattern: /depth/i,
    },
    {
      name: "path-length bomb",
      entries: [...VALID_NSIS_ENTRIES, { path: `$R8\\resources\\${"x".repeat(80)}.bin`, size: 1 }],
      limits: { maxPathLength: 64 },
      pattern: /path_length/i,
    },
    { name: "absolute drive path", entries: [...VALID_NSIS_ENTRIES, { path: "C:\\escape.bin", size: 1 }], pattern: /unsafe.*path/i },
    { name: "absolute UNC path", entries: [...VALID_NSIS_ENTRIES, { path: "\\\\server\\share\\escape.bin", size: 1 }], pattern: /unsafe.*path/i },
    { name: "traversal path", entries: [...VALID_NSIS_ENTRIES, { path: "$R8\\..\\escape.bin", size: 1 }], pattern: /unsafe.*path/i },
    { name: "device path", entries: [...VALID_NSIS_ENTRIES, { path: "$R8\\resources\\CON.txt", size: 1 }], pattern: /unsafe.*path/i },
    { name: "alternate data stream", entries: [...VALID_NSIS_ENTRIES, { path: "$R8\\resources\\file.txt:secret", size: 1 }], pattern: /unsafe.*path/i },
    {
      name: "symbolic-link metadata",
      entries: [...VALID_NSIS_ENTRIES, { path: "$R8\\resources\\link", size: 1, extra: { "Symbolic Link": "target" } }],
      pattern: /link.*forbidden/i,
    },
    {
      name: "reparse metadata",
      entries: [...VALID_NSIS_ENTRIES, { path: "$R8\\resources\\reparse", size: 1, extra: { Reparse: "true" } }],
      pattern: /link.*forbidden/i,
    },
    {
      name: "ambiguous payload roots",
      entries: [
        ...VALID_NSIS_ENTRIES,
        { path: "$R9\\Codevalanche.exe", size: 10 },
        { path: "$R9\\resources\\runtime.bin", size: 7 },
      ],
      pattern: /payload_root.*ambiguous/i,
    },
    {
      name: "case-colliding archive path",
      entries: [...VALID_NSIS_ENTRIES, { path: "$R8\\RESOURCES\\runtime.bin", size: 7 }],
      pattern: /path_collision/i,
    },
  ]

  for (const attack of cases) {
    await t.test(attack.name, async () => {
      const stageParent = path.join(root, `stage-${attack.name.replaceAll(" ", "-")}`)
      let extractCalls = 0
      const entries = attack.entries ?? VALID_NSIS_ENTRIES
      assert.throws(
        () => extractionModule.openCodevalancheDesktopNsisPayloadExtraction?.({
          installerPath,
          stageParent,
          sevenZipPath,
          limits: attack.limits,
          spawnSyncImpl(_command: string, args: string[]) {
            if (args[0] === "i") {
              return { status: 0, signal: null, stdout: "7-Zip 25.01 (x64) : fixture\n", stderr: "" }
            }
            if (args[0] === "l") {
              return { status: 0, signal: null, stdout: nsisSlt(entries), stderr: "" }
            }
            if (args[0] === "x") extractCalls += 1
            return { status: 0, signal: null, stdout: "", stderr: "" }
          },
        }),
        attack.pattern,
      )
      assert.equal(extractCalls, 0, "a rejected listing must never reach 7z x")
      assert.deepEqual(
        await readdir(stageParent).catch((error) => error?.code === "ENOENT" ? [] : Promise.reject(error)),
        [],
        "a rejected listing must not leave or allocate an owned extraction root",
      )
    })
  }
})

test("NSIS extraction lists before extracting and its owned handle cleans immediately", async (t) => {
  const extractionModule = await import(
    "../../scripts/codevalanche-desktop-nsis-payload-extraction.mjs"
  ) as {
    openCodevalancheDesktopNsisPayloadExtraction?: (input: Record<string, unknown>) => {
      payloadRoot: string
      descriptor: { tool: { sha256: string }; archive: { entryCount: number } }
      cleanup(): void
    }
  }
  assert.equal(
    typeof extractionModule.openCodevalancheDesktopNsisPayloadExtraction,
    "function",
    "the supply-chain build needs a list-first NSIS extractor",
  )
  const scratchpad = path.join(REPO_ROOT, "scratchpad")
  await mkdir(scratchpad, { recursive: true })
  const root = await mkdtemp(path.join(scratchpad, "nsis-extractor-boundary-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const installerPath = path.join(root, "fixture-installer.exe")
  const sevenZipPath = path.join(root, "fixture-7z.exe")
  const stageParent = path.join(root, "staging")
  await writeFile(installerPath, "installer")
  await writeFile(sevenZipPath, "seven-zip-tool")
  const calls: Array<{ command: string; args: string[]; options: Record<string, unknown> }> = []

  const extraction = extractionModule.openCodevalancheDesktopNsisPayloadExtraction?.({
    installerPath,
    stageParent,
    sevenZipPath,
    spawnSyncImpl(command: string, args: string[], options: Record<string, unknown>) {
      calls.push({ command, args, options })
      if (args[0] === "i") {
        return { status: 0, signal: null, stdout: "7-Zip 25.01 (x64) : fixture\n", stderr: "" }
      }
      if (args[0] === "l") {
        return { status: 0, signal: null, stdout: nsisSlt(VALID_NSIS_ENTRIES), stderr: "" }
      }
      if (args[0] === "x") {
        const output = args.find((entry) => entry.startsWith("-o"))?.slice(2)
        assert.ok(output)
        const installed = path.join(output, "$R8")
        mkdirSync(path.join(installed, "resources"), { recursive: true })
        writeFileSync(path.join(installed, "Codevalanche.exe"), "post-bundle")
        writeFileSync(path.join(installed, "resources", "runtime.bin"), "runtime")
      }
      return { status: 0, signal: null, stdout: "", stderr: "" }
    },
  })

  assert.equal(await readFile(path.join(extraction!.payloadRoot, "Codevalanche.exe"), "utf8"), "post-bundle")
  assert.deepEqual(calls.map((entry) => entry.args[0]), ["i", "l", "x"])
  assert.ok(calls.every((entry) => entry.command === sevenZipPath))
  assert.ok(calls.every((entry) => entry.options.shell === false))
  assert.equal(extraction!.descriptor.archive.entryCount, VALID_NSIS_ENTRIES.length)
  assert.equal(extraction!.descriptor.tool.sha256, createHash("sha256").update("seven-zip-tool").digest("hex"))
  extraction!.cleanup()
  extraction!.cleanup()
  assert.deepEqual(await readdir(stageParent), [])
})

test("abnormal NSIS extraction paths and transient cleanup failures leave no owned roots", async (t) => {
  const { openCodevalancheDesktopNsisPayloadExtraction } = await import(
    "../../scripts/codevalanche-desktop-nsis-payload-extraction.mjs"
  )
  const scratchpad = path.join(REPO_ROOT, "scratchpad")
  await mkdir(scratchpad, { recursive: true })
  const root = await mkdtemp(path.join(scratchpad, "nsis-extractor-cleanup-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const installerPath = path.join(root, "fixture-installer.exe")
  const sevenZipPath = path.join(root, "fixture-7z.exe")
  await writeFile(installerPath, "installer")
  await writeFile(sevenZipPath, "seven-zip-tool")

  const run = ({
    stageParent,
    onExtract,
    rmSyncImpl,
  }: {
    stageParent: string
    onExtract(output: string): { status: number; signal: null; stdout: string; stderr: string }
    rmSyncImpl?: typeof rmSync
  }) => openCodevalancheDesktopNsisPayloadExtraction({
    installerPath,
    stageParent,
    sevenZipPath,
    rmSyncImpl,
    spawnSyncImpl(_command: string, args: string[]) {
      if (args[0] === "i") return { status: 0, signal: null, stdout: "7-Zip 25.01 (x64) : fixture\n", stderr: "" }
      if (args[0] === "l") return { status: 0, signal: null, stdout: nsisSlt(VALID_NSIS_ENTRIES), stderr: "" }
      const output = args.find((entry) => entry.startsWith("-o"))?.slice(2)
      assert.ok(output)
      return onExtract(output)
    },
  })

  await t.test("extract command failure cleans its allocated root", async () => {
    const stageParent = path.join(root, "extract-failure")
    assert.throws(
      () => run({
        stageParent,
        onExtract: () => ({ status: 2, signal: null, stdout: "", stderr: "refused" }),
      }),
      /nsis_extraction_failed/i,
    )
    assert.deepEqual(await readdir(stageParent), [])
  })

  await t.test("post-extraction shape failure cleans its allocated root", async () => {
    const stageParent = path.join(root, "shape-failure")
    assert.throws(
      () => run({
        stageParent,
        onExtract: () => ({ status: 0, signal: null, stdout: "", stderr: "" }),
      }),
      /candidate_count_invalid:0/i,
    )
    assert.deepEqual(await readdir(stageParent), [])
  })

  await t.test("7-Zip replacement after listing is refused before extraction", async () => {
    const stageParent = path.join(root, "tool-replaced-before-extract")
    let extractCalls = 0
    assert.throws(
      () => openCodevalancheDesktopNsisPayloadExtraction({
        installerPath,
        stageParent,
        sevenZipPath,
        spawnSyncImpl(_command: string, args: string[]) {
          if (args[0] === "i") return { status: 0, signal: null, stdout: "7-Zip 25.01 (x64) : fixture\n", stderr: "" }
          if (args[0] === "l") {
            writeFileSync(sevenZipPath, "replaced-seven-zip-tool")
            return { status: 0, signal: null, stdout: nsisSlt(VALID_NSIS_ENTRIES), stderr: "" }
          }
          extractCalls += 1
          return { status: 0, signal: null, stdout: "", stderr: "" }
        },
      }),
      /seven_zip_replaced_during_extraction/i,
    )
    assert.equal(extractCalls, 0)
    assert.deepEqual(await readdir(stageParent).catch((error) => error?.code === "ENOENT" ? [] : Promise.reject(error)), [])
    await writeFile(sevenZipPath, "seven-zip-tool")
  })

  await t.test("7-Zip replacement during extraction cleans the owned root", async () => {
    const stageParent = path.join(root, "tool-replaced-during-extract")
    assert.throws(
      () => run({
        stageParent,
        onExtract(output) {
          const installed = path.join(output, "$R8")
          mkdirSync(path.join(installed, "resources"), { recursive: true })
          writeFileSync(path.join(installed, "Codevalanche.exe"), "post-bundle")
          writeFileSync(path.join(installed, "resources", "runtime.bin"), "runtime")
          writeFileSync(sevenZipPath, "replaced-seven-zip-tool")
          return { status: 0, signal: null, stdout: "", stderr: "" }
        },
      }),
      /seven_zip_replaced_during_extraction/i,
    )
    assert.deepEqual(await readdir(stageParent), [])
    await writeFile(sevenZipPath, "seven-zip-tool")
  })

  await t.test("cleanup verifies deletion and retries a no-op removal", async () => {
    const stageParent = path.join(root, "cleanup-retry")
    let cleanupAttempts = 0
    const extraction = run({
      stageParent,
      onExtract(output) {
        const installed = path.join(output, "$R8")
        mkdirSync(path.join(installed, "resources"), { recursive: true })
        writeFileSync(path.join(installed, "Codevalanche.exe"), "post-bundle")
        writeFileSync(path.join(installed, "resources", "runtime.bin"), "runtime")
        return { status: 0, signal: null, stdout: "", stderr: "" }
      },
      rmSyncImpl(target, options) {
        cleanupAttempts += 1
        if (cleanupAttempts === 1) return
        rmSync(target, options)
      },
    })
    const ownedRoot = path.dirname(extraction.payloadRoot)
    extraction.cleanup()
    assert.equal(cleanupAttempts, 2)
    assert.equal(existsSync(ownedRoot), false)
    assert.deepEqual(await readdir(stageParent), [])
  })

  await t.test("cleanup falls back to the native remover after an injected remover fails", async () => {
    const stageParent = path.join(root, "cleanup-native-fallback")
    const extraction = run({
      stageParent,
      onExtract(output) {
        const installed = path.join(output, "$R8")
        mkdirSync(path.join(installed, "resources"), { recursive: true })
        writeFileSync(path.join(installed, "Codevalanche.exe"), "post-bundle")
        writeFileSync(path.join(installed, "resources", "runtime.bin"), "runtime")
        return { status: 0, signal: null, stdout: "", stderr: "" }
      },
      rmSyncImpl() { throw new Error("injected removal failure") },
    })
    const ownedRoot = path.dirname(extraction.payloadRoot)
    extraction.cleanup()
    assert.equal(existsSync(ownedRoot), false)
    assert.deepEqual(await readdir(stageParent), [])
  })
})

test("Tauri CLI identity binds the executed wrapper, platform package, root pin, and lock entries", async (t) => {
  const identityModule = await import(
    "../../scripts/codevalanche-desktop-build-tool-identity.mjs"
  ).catch(() => ({})) as {
    measureCodevalancheTauriCliIdentity?: (input: Record<string, unknown>) => {
      entryPath: string
      identity: any
    }
  }
  assert.equal(
    typeof identityModule.measureCodevalancheTauriCliIdentity,
    "function",
    "the build must measure the exact installed Tauri CLI it executes",
  )
  const scratchpad = path.join(REPO_ROOT, "scratchpad")
  await mkdir(scratchpad, { recursive: true })
  const root = await mkdtemp(path.join(scratchpad, "tauri-cli-identity-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const wrapperName = "@tauri-apps/cli"
  const platformName = "@tauri-apps/cli-win32-x64-msvc"
  const wrapperRoot = path.join(root, "node_modules", "@tauri-apps", "cli")
  const platformRoot = path.join(root, "node_modules", "@tauri-apps", "cli-win32-x64-msvc")
  await mkdir(wrapperRoot, { recursive: true })
  await mkdir(platformRoot, { recursive: true })
  await writeFile(path.join(root, "package.json"), JSON.stringify({
    devDependencies: { [wrapperName]: "2.11.4" },
  }))
  await writeFile(path.join(root, "package-lock.json"), JSON.stringify({
    lockfileVersion: 3,
    packages: {
      "": { devDependencies: { [wrapperName]: "2.11.4" } },
      "node_modules/@tauri-apps/cli": {
        version: "2.11.4",
        resolved: "https://registry.npmjs.org/@tauri-apps/cli/-/cli-2.11.4.tgz",
        integrity: "sha512-wrapper",
      },
      "node_modules/@tauri-apps/cli-win32-x64-msvc": {
        version: "2.11.4",
        resolved: "https://registry.npmjs.org/@tauri-apps/cli-win32-x64-msvc/-/cli-win32-x64-msvc-2.11.4.tgz",
        integrity: "sha512-platform",
      },
    },
  }))
  await writeFile(path.join(wrapperRoot, "package.json"), JSON.stringify({
    name: wrapperName,
    version: "2.11.4",
    optionalDependencies: { [platformName]: "2.11.4" },
  }))
  await writeFile(path.join(wrapperRoot, "tauri.js"), "wrapper entry")
  await writeFile(path.join(wrapperRoot, "index.js"), "wrapper loader")
  await writeFile(path.join(platformRoot, "package.json"), JSON.stringify({ name: platformName, version: "2.11.4" }))
  await writeFile(path.join(platformRoot, "cli.win32-x64-msvc.node"), "native binding")

  const measure = (expectedIdentity?: unknown) => identityModule.measureCodevalancheTauriCliIdentity?.({
    repoRoot: root,
    platformPackageName: platformName,
    expectedIdentity,
  })
  const measured = measure()!
  assert.equal(measured.entryPath, path.join(wrapperRoot, "tauri.js"))
  assert.equal(measured.identity.version, "2.11.4")
  assert.equal(measured.identity.entrySha256, createHash("sha256").update("wrapper entry").digest("hex"))
  assert.equal(measured.identity.platformPackage.name, platformName)
  assert.equal(measured.identity.lock.wrapper.integrity, "sha512-wrapper")
  assert.equal(measured.identity.lock.platform.integrity, "sha512-platform")

  await t.test("replaced executed entry is rejected against the measured identity", async () => {
    await writeFile(path.join(wrapperRoot, "tauri.js"), "replaced entry")
    assert.throws(() => measure(measured.identity), /tauri_cli_identity_mismatch/i)
    await writeFile(path.join(wrapperRoot, "tauri.js"), "wrapper entry")
  })
  await t.test("platform package byte replacement is rejected", async () => {
    await writeFile(path.join(platformRoot, "cli.win32-x64-msvc.node"), "replaced native binding")
    assert.throws(() => measure(measured.identity), /tauri_cli_identity_mismatch/i)
    await writeFile(path.join(platformRoot, "cli.win32-x64-msvc.node"), "native binding")
  })
  await t.test("wrapper version mismatch is refused before execution", async () => {
    await writeFile(path.join(wrapperRoot, "package.json"), JSON.stringify({
      name: wrapperName,
      version: "2.11.3",
      optionalDependencies: { [platformName]: "2.11.4" },
    }))
    assert.throws(() => measure(), /tauri_cli_version_mismatch/i)
    await writeFile(path.join(wrapperRoot, "package.json"), JSON.stringify({
      name: wrapperName,
      version: "2.11.4",
      optionalDependencies: { [platformName]: "2.11.4" },
    }))
  })
  await t.test("lockfile version mismatch is refused before execution", async () => {
    const lockPath = path.join(root, "package-lock.json")
    const lock = JSON.parse(await readFile(lockPath, "utf8"))
    lock.packages["node_modules/@tauri-apps/cli"].version = "2.11.3"
    await writeFile(lockPath, JSON.stringify(lock))
    assert.throws(() => measure(), /tauri_cli_version_mismatch/i)
  })
})

test("release evidence collects every tracked lock, assigns exact Cargo licenses, writes, and verifies", async (t) => {
  const fixture = await createReleaseFixture(t)
  const calls: Array<{ command: string; args: string[]; options: Record<string, unknown> }> = []
  const result = await writeCodevalancheDesktopSupplyChainEvidence({
    ...fixture,
    spawnSyncImpl(command: string, args: string[], options: Record<string, unknown>) {
      calls.push({ command, args, options })
      if (command === "git") {
        return {
          status: 0,
          signal: null,
          stdout: "desktop/native/rust/Cargo.lock\ndesktop/src-tauri/Cargo.lock\n",
          stderr: "",
        }
      }
      if (command === "cargo") {
        return {
          status: 0,
          signal: null,
          stdout: JSON.stringify({
            packages: [
              {
                name: "codevalanche-shell",
                version: "0.2.0",
                source: null,
                license: null,
                license_file: null,
                manifest_path: path.join(fixture.repoRoot, "desktop", "src-tauri", "Cargo.toml"),
              },
              {
                name: "third-party-crate",
                version: "1.2.3",
                source: "registry+https://github.com/rust-lang/crates.io-index",
                license: "Apache-2.0",
                license_file: null,
                manifest_path: path.join(fixture.repoRoot, "cargo-cache", "third-party-crate", "Cargo.toml"),
              },
            ],
          }),
          stderr: "",
        }
      }
      throw new Error(`unexpected command: ${command}`)
    },
  })

  assert.equal(result.npmPackageCount, 3)
  assert.equal(result.cargoPackageCount, 5)
  assert.equal(result.nativeFileCount, 3)
  await assert.doesNotReject(() => verifySupplyChainEvidence({
    distDir: fixture.distDir,
    unpackedRoot: fixture.postBundleRoot,
    expectedCommit: fixture.gitCommit,
  }))

  const inventory = JSON.parse(await readFile(
    path.join(fixture.distDir, "codevalanche-desktop-package-inventory.json"),
    "utf8",
  ))
  const licenses = JSON.parse(await readFile(
    path.join(fixture.distDir, "codevalanche-desktop-license-manifest.json"),
    "utf8",
  ))
  assert.deepEqual(inventory.lockfiles.map((entry: { path: string }) => entry.path), [
    "desktop/native/rust/Cargo.lock",
    "desktop/src-tauri/Cargo.lock",
    "package-lock.json",
  ])
  const sharedCargo = inventory.cargoPackages.find((entry: { name: string }) => entry.name === "third-party-crate")
  assert.deepEqual(sharedCargo.dependencies, ["dep-a", "dep-b"])
  assert.match(JSON.stringify(licenses), /LicenseRef-Codevalanche-Proprietary/u)
  assert.match(JSON.stringify(licenses), /Apache-2\.0/u)
  assert.match(JSON.stringify(licenses), /LICENSE-runtime\.txt/u)

  const cargoCall = calls.find((entry) => entry.command === "cargo")
  assert.ok(cargoCall)
  assert.deepEqual(cargoCall.args.slice(0, 5), [
    "metadata",
    "--format-version",
    "1",
    "--locked",
    "--all-features",
  ])
  assert.equal(cargoCall.options.shell, false)
  assert.equal(cargoCall.options.encoding, "utf8")
  assert.equal(calls.filter((entry) => entry.command === "cargo").length, 2)
})

test("release evidence refuses incomplete Cargo license metadata and unsafe tracked lock paths", async (t) => {
  const fixture = await createReleaseFixture(t)
  const metadataWithoutLicense = {
    status: 0,
    signal: null,
    stdout: JSON.stringify({
      packages: [{
        name: "third-party-crate",
        version: "1.2.3",
        source: "registry+https://github.com/rust-lang/crates.io-index",
        license: null,
        license_file: null,
        manifest_path: path.join(fixture.repoRoot, "cargo-cache", "third-party-crate", "Cargo.toml"),
      }],
    }),
    stderr: "",
  }

  await assert.rejects(
    () => writeCodevalancheDesktopSupplyChainEvidence({
      ...fixture,
      spawnSyncImpl(command: string) {
        return command === "git"
          ? { status: 0, signal: null, stdout: "desktop/src-tauri/Cargo.lock\n", stderr: "" }
          : metadataWithoutLicense
      },
    }),
    /cargo.*license|license.*cargo/i,
  )
  await assert.rejects(
    () => writeCodevalancheDesktopSupplyChainEvidence({
      ...fixture,
      spawnSyncImpl(command: string) {
        return command === "git"
          ? { status: 0, signal: null, stdout: "../outside/Cargo.lock\n", stderr: "" }
          : metadataWithoutLicense
      },
    }),
    /cargo.*path|path.*cargo|unsafe/i,
  )
})

test("the real verifier CLI succeeds on intact evidence and fails on tampering", async (t) => {
  const fixture = await createReleaseFixture(t)
  await writeCodevalancheDesktopSupplyChainEvidence({
    ...fixture,
    spawnSyncImpl(command: string) {
      if (command === "git") {
        return { status: 0, signal: null, stdout: "desktop/src-tauri/Cargo.lock\n", stderr: "" }
      }
      return {
        status: 0,
        signal: null,
        stdout: JSON.stringify({ packages: [{
          name: "third-party-crate",
          version: "1.2.3",
          source: "registry+https://github.com/rust-lang/crates.io-index",
          license: "Apache-2.0",
          license_file: null,
          manifest_path: path.join(fixture.repoRoot, "cargo-cache", "third-party-crate", "Cargo.toml"),
        }] }),
        stderr: "",
      }
    },
  })

  const args = [
    SCRIPT_PATH,
    "--verify",
    "--dist", fixture.distDir,
    "--unpacked", fixture.postBundleRoot,
    "--commit", fixture.gitCommit,
  ]
  const intact = spawnSync(process.execPath, args, { encoding: "utf8", shell: false, windowsHide: true })
  assert.equal(intact.status, 0, `${intact.stdout}\n${intact.stderr}`)

  await writeFile(path.join(fixture.postBundleRoot, "runtime.bin"), "tampered")
  const tampered = spawnSync(process.execPath, args, { encoding: "utf8", shell: false, windowsHide: true })
  assert.notEqual(tampered.status, 0)
  assert.match(`${tampered.stdout}\n${tampered.stderr}`, /native|payload|digest|sha/i)
})

async function createReleaseFixture(t: test.TestContext) {
  const scratchpad = path.join(REPO_ROOT, "scratchpad")
  await mkdir(scratchpad, { recursive: true })
  const root = await mkdtemp(path.join(scratchpad, "supply-chain-release-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const repoRoot = path.join(root, "repo")
  const distDir = path.join(repoRoot, "dist-tauri")
  const preBundleRoot = path.join(root, "pre-bundle")
  const postBundleRoot = path.join(root, "post-bundle")
  const installerPath = path.join(distDir, "Codevalanche-Desktop-Setup-fixture.exe")
  const buildReceiptPath = path.join(distDir, "codevalanche-desktop-tauri-build-receipt.json")
  const cargoRoot = path.join(repoRoot, "desktop", "src-tauri")
  const nativeCargoRoot = path.join(repoRoot, "desktop", "native", "rust")
  await mkdir(cargoRoot, { recursive: true })
  await mkdir(nativeCargoRoot, { recursive: true })
  await mkdir(distDir, { recursive: true })
  await mkdir(preBundleRoot, { recursive: true })
  await mkdir(postBundleRoot, { recursive: true })
  await writeFile(installerPath, "installer fixture")
  for (const nativeRoot of [preBundleRoot, postBundleRoot]) {
    await writeFile(path.join(nativeRoot, "runtime.bin"), "runtime fixture")
    await writeFile(path.join(nativeRoot, "LICENSE-runtime.txt"), "runtime license")
  }
  await writeFile(path.join(preBundleRoot, "Codevalanche.exe"), "pre-bundle-exe")
  await writeFile(path.join(postBundleRoot, "Codevalanche.exe"), "postbundle-exe")
  await writeFile(path.join(cargoRoot, "Cargo.toml"), "[package]\nname='codevalanche-shell'\nversion='0.2.0'\n")
  await writeFile(
    path.join(cargoRoot, "Cargo.lock"),
    `version = 4\n\n[[package]]\nname = "codevalanche-shell"\nversion = "0.2.0"\n\n[[package]]\nname = "dep-a"\nversion = "0.1.0"\n\n[[package]]\nname = "third-party-crate"\nversion = "1.2.3"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\nchecksum = "${"a".repeat(64)}"\ndependencies = [\n "dep-a",\n]\n`,
  )
  await writeFile(nativeCargoRoot + path.sep + "Cargo.toml", "[package]\nname='codevalanche-native'\nversion='0.2.0'\n")
  await writeFile(
    path.join(nativeCargoRoot, "Cargo.lock"),
    `version = 4\n\n[[package]]\nname = "codevalanche-native"\nversion = "0.2.0"\n\n[[package]]\nname = "dep-b"\nversion = "0.1.0"\n\n[[package]]\nname = "third-party-crate"\nversion = "1.2.3"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\nchecksum = "${"a".repeat(64)}"\ndependencies = [\n "dep-b",\n]\n`,
  )
  const wrapperName = "@tauri-apps/cli"
  const platformAbi = process.platform === "win32"
    ? "-msvc"
    : process.platform === "linux"
      ? process.arch === "arm" ? "-gnueabihf" : "-gnu"
      : ""
  const platformSuffix = `${process.platform}-${process.arch}${platformAbi}`
  const platformName = `@tauri-apps/cli-${platformSuffix}`
  const wrapperRoot = path.join(repoRoot, "node_modules", "@tauri-apps", "cli")
  const platformRoot = path.join(repoRoot, "node_modules", ...platformName.split("/"))
  await mkdir(wrapperRoot, { recursive: true })
  await mkdir(platformRoot, { recursive: true })
  await writeFile(path.join(repoRoot, "package.json"), JSON.stringify({
    devDependencies: { [wrapperName]: "2.11.4" },
  }))
  await writeFile(path.join(wrapperRoot, "package.json"), JSON.stringify({
    name: wrapperName,
    version: "2.11.4",
    license: "Apache-2.0 OR MIT",
    optionalDependencies: { [platformName]: "2.11.4" },
  }))
  await writeFile(path.join(wrapperRoot, "tauri.js"), "wrapper entry")
  await writeFile(path.join(wrapperRoot, "index.js"), "wrapper loader")
  await writeFile(path.join(platformRoot, "package.json"), JSON.stringify({
    name: platformName,
    version: "2.11.4",
    license: "Apache-2.0 OR MIT",
  }))
  await writeFile(path.join(platformRoot, `cli.${platformSuffix}.node`), "native binding")
  await writeFile(
    path.join(repoRoot, "package-lock.json"),
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { name: "creator-desktop", version: "0.2.0", devDependencies: { [wrapperName]: "2.11.4" } },
        "node_modules/npm-package": { version: "1.0.0", license: "MIT" },
        "node_modules/@tauri-apps/cli": {
          version: "2.11.4",
          resolved: "https://registry.npmjs.org/@tauri-apps/cli/-/cli-2.11.4.tgz",
          integrity: "sha512-wrapper",
          license: "Apache-2.0 OR MIT",
        },
        [`node_modules/${platformName}`]: {
          version: "2.11.4",
          resolved: `https://registry.npmjs.org/${platformName}/-/cli-${platformSuffix}-2.11.4.tgz`,
          integrity: "sha512-platform",
          license: "Apache-2.0 OR MIT",
        },
      },
    }),
  )
  const gitCommit = "5".repeat(40)
  const tauriCliIdentity = measureCodevalancheTauriCliIdentity({
    repoRoot,
  }).identity
  const toolIdentities = { tauriCli: tauriCliIdentity, sevenZip: FIXTURE_SEVEN_ZIP_IDENTITY }
  const installerBytes = await readFile(installerPath)
  const postBundleFiles = await createNativePayloadInventory(postBundleRoot)
  const nsisExtraction = {
    schema: "codevalanche.desktop.nsis-payload-extraction@1",
    tool: FIXTURE_SEVEN_ZIP_IDENTITY,
    limits: {
      maxEntries: 100_000,
      maxTotalBytes: 2 * 1024 * 1024 * 1024,
      maxEntryBytes: 512 * 1024 * 1024,
      maxDepth: 64,
      maxPathLength: 512,
      maxUnsizedEntries: 4,
    },
    archive: {
      entryCount: postBundleFiles.length,
      totalUncompressedBytes: postBundleFiles.reduce((total, entry) => total + entry.size, 0),

      unsizedEntryCount: 0,
      largestEntryBytes: Math.max(...postBundleFiles.map((entry) => entry.size)),
      deepestPath: 1,
      longestPath: Math.max(...postBundleFiles.map((entry) => entry.path.length)),
      payloadRoot: "$R8",
    },
  }
  await writeFile(buildReceiptPath, `${JSON.stringify({
    schema: "codevalanche.desktop.tauri-build-receipt@1",
    generatedAt: "2026-09-01T00:00:00.000Z",
    shell: "tauri",
    tauriCli: "2.11.4",
    tools: toolIdentities,
    nsisExtraction,
    payloadProfile: "full",
    omittedPayload: [],
    installIdentity: "production",
    productionIdentityInRehearsal: false,
    rehearsal: false,
    releaseBindable: true,
    commit: gitCommit,
    version: "0.2.0",
    buildLabel: "release-fixture.5",
    channel: "dev",
    installer: {
      path: installerPath,
      fileName: path.basename(installerPath),
      sizeBytes: installerBytes.length,
      sha512: createHash("sha512").update(installerBytes).digest("base64"),
    },
    unpackedRoot: postBundleRoot,
    unpackedBytes: postBundleFiles.reduce((total, entry) => total + entry.size, 0),
    unpackedFileCount: postBundleFiles.length,
    nsisTemplate: path.join(repoRoot, "desktop", "src-tauri", "installer-template.nsi"),
    installerHooks: path.join(repoRoot, "desktop", "src-tauri", "installer-hooks.nsh"),
  }, null, 2)}\n`)
  return {
    repoRoot,
    distDir,
    preBundleRoot,
    postBundleRoot,
    buildReceiptPath,
    gitCommit,
    installerPath,
    installerFileName: path.basename(installerPath),
    toolIdentities,
    nsisExtraction,
  }
}
