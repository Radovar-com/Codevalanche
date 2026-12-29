import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { gzipSync } from "node:zlib"

import {
  CODEVALANCHE_LLAMA_SERVER_DISTRIBUTIONS,
  type CodevalancheLlamaServerDistributionDescriptor,
} from "../../tools/runtime-packs/codevalancheDesktopLlamaServerDistribution.ts"
import {
  CODEVALANCHE_LLAMA_SERVER_VENDOR_ARCHIVE_ENV,
  CODEVALANCHE_LLAMA_SERVER_VENDOR_ZIP_ENV,
  acquireCodevalancheLlamaServerVendorSource,
  codevalancheLlamaServerVendorAcquisitionReceipt,
  resolveCodevalancheLlamaServerVendorArchiveTool,
  runCodevalancheLlamaServerVendorAcquisitionCli,
} from "../../scripts/fetch-llama-server-binary.mjs"

const scratch = mkdtempSync(path.join(os.tmpdir(), "codevalanche-llama-vendor-acquisition-"))
test.after(() => rmSync(scratch, { recursive: true, force: true }))

const bytes = {
  entrypoint: Buffer.from("fixture-macho-entrypoint", "utf8"),
  dylib: Buffer.from("fixture-metal-dylib", "utf8"),
  licence: Buffer.from("fixture licence\n", "utf8"),
}

function sha256(value: Buffer): string {
  return createHash("sha256").update(value).digest("hex")
}

function makeFixtureArchive(name: string, symlinkTarget = "libmetal.1.dylib") {
  const source = path.join(scratch, `${name}-source`)
  const root = path.join(source, "fixture-root")
  mkdirSync(root, { recursive: true })
  writeFileSync(path.join(root, "llama-server"), bytes.entrypoint)
  writeFileSync(path.join(root, "libmetal.1.dylib"), bytes.dylib)
  symlinkSync(symlinkTarget, path.join(root, "libmetal.dylib"))
  writeFileSync(path.join(root, "LICENSE"), bytes.licence)
  writeFileSync(path.join(root, "unrelated-upstream-tool"), Buffer.from("must not be extracted", "utf8"))
  const archive = path.join(scratch, `${name}.tar.gz`)
  // Same archiver the acquisition spawns: a bare `tar` is GNU tar under Git Bash, which reads an absolute C: path as a remote host.
  const packed = spawnSync(resolveCodevalancheLlamaServerVendorArchiveTool(), ["-czf", archive, "fixture-root"], { cwd: source, encoding: "utf8" })
  assert.equal(packed.status, 0, packed.stderr)
  const archiveBytes = readFileSync(archive)
  return { archive, archiveBytes }
}

type TarEntry =
  | { readonly name: string; readonly kind: "directory" }
  | { readonly name: string; readonly kind: "file"; readonly bytes: Buffer }
  | { readonly name: string; readonly kind: "symlink"; readonly target: string }

function writeTarField(header: Buffer, offset: number, length: number, value: string): void {
  const encoded = Buffer.from(value, "utf8")
  assert.ok(encoded.byteLength <= length, `${value} exceeds tar field width ${length}`)
  encoded.copy(header, offset)
}

function writeTarOctal(header: Buffer, offset: number, length: number, value: number): void {
  writeTarField(header, offset, length, `${value.toString(8).padStart(length - 1, "0")}\0`)
}

function tarHeader(entry: TarEntry): Buffer {
  const header = Buffer.alloc(512)
  writeTarField(header, 0, 100, entry.name)
  writeTarOctal(header, 100, 8, entry.kind === "directory" ? 0o755 : 0o644)
  writeTarOctal(header, 108, 8, 0)
  writeTarOctal(header, 116, 8, 0)
  writeTarOctal(header, 124, 12, entry.kind === "file" ? entry.bytes.byteLength : 0)
  writeTarOctal(header, 136, 12, 1_700_000_000)
  header.fill(0x20, 148, 156)
  header[156] = entry.kind === "directory" ? 0x35 : entry.kind === "symlink" ? 0x32 : 0x30
  if (entry.kind === "symlink") writeTarField(header, 157, 100, entry.target)
  writeTarField(header, 257, 6, "ustar\0")
  writeTarField(header, 263, 2, "00")
  writeTarField(header, 265, 32, "codevalanche-test")
  writeTarField(header, 297, 32, "codevalanche-test")
  const checksum = header.reduce((sum, byte) => sum + byte, 0)
  writeTarField(header, 148, 8, `${checksum.toString(8).padStart(6, "0")}\0 `)
  return header
}

function makeExactTarGz(name: string, entries: readonly TarEntry[], outputRoot = scratch) {
  const chunks: Buffer[] = []
  for (const entry of entries) {
    chunks.push(tarHeader(entry))
    if (entry.kind !== "file") continue
    chunks.push(entry.bytes)
    const padding = (512 - (entry.bytes.byteLength % 512)) % 512
    if (padding > 0) chunks.push(Buffer.alloc(padding))
  }
  chunks.push(Buffer.alloc(1024))
  const archiveBytes = gzipSync(Buffer.concat(chunks), { mtime: 0 })
  const archive = path.join(outputRoot, `${name}.tar.gz`)
  writeFileSync(archive, archiveBytes)
  return { archive, archiveBytes }
}

function exactFixtureEntries(): TarEntry[] {
  return [
    { name: "fixture-root/", kind: "directory" },
    { name: "fixture-root/llama-server", kind: "file", bytes: bytes.entrypoint },
    { name: "fixture-root/libmetal.1.dylib", kind: "file", bytes: bytes.dylib },
    { name: "fixture-root/libmetal.dylib", kind: "symlink", target: "libmetal.1.dylib" },
    { name: "fixture-root/LICENSE", kind: "file", bytes: bytes.licence },
    { name: "fixture-root/unrelated-upstream-tool", kind: "file", bytes: Buffer.from("not selected", "utf8") },
  ]
}

function assertNoRefusalResidue(repositoryRoot: string, outsidePaths: readonly string[] = []): void {
  const vendorRoot = path.join(repositoryRoot, ".creator", "vendor")
  const stagedRoot = path.join(vendorRoot, "darwin-arm64-b10453-closure")
  assert.equal(existsSync(stagedRoot), false, "a refused archive must publish no staged closure")
  if (existsSync(vendorRoot)) {
    assert.deepEqual(readdirSync(vendorRoot), [], "temporary extraction state must be removed on refusal")
  }
  for (const outsidePath of outsidePaths) {
    assert.equal(existsSync(outsidePath), false, `archive refusal must not write ${outsidePath}`)
  }
}

function fixtureDescriptor(archiveBytes: Buffer): CodevalancheLlamaServerDistributionDescriptor {
  return {
    target: "darwin-arm64",
    platform: "darwin",
    arch: "arm64",
    upstream: {
      repository: "ggml-org/llama.cpp",
      tag: "b10453",
      commit: "3cb7ffb1a1f612d5e4a46244ae5a3c77ad934a70",
    },
    archive: {
      file: "fixture.tar.gz",
      url: "https://example.invalid/releases/download/b10453/fixture.tar.gz",
      sizeBytes: archiveBytes.byteLength,
      sha256: sha256(archiveBytes),
      root: "fixture-root",
      format: "tar.gz",
    },
    package: {
      schema: "codevalanche.llama-server.package@2",
      manifestFile: "codevalanche-llama-server-package.json",
      outputDirectoryName: "llama-server-package",
      entrypoint: "llama-server",
      licenceFile: "LICENSE",
    },
    licence: {
      name: "MIT",
      sizeBytes: bytes.licence.byteLength as 1078,
      sha256: sha256(bytes.licence) as CodevalancheLlamaServerDistributionDescriptor["licence"]["sha256"],
      archiveMember: "LICENSE",
    },
    accelerators: ["cpu", "metal"],
    files: [
      { runtimeName: "llama-server", sizeBytes: bytes.entrypoint.byteLength, sha256: sha256(bytes.entrypoint) },
      {
        runtimeName: "libmetal.dylib",
        archiveSymlinkTarget: "libmetal.1.dylib",
        sizeBytes: bytes.dylib.byteLength,
        sha256: sha256(bytes.dylib),
      },
    ],
    runtimePack: {
      packId: "llama-cpp-metal-arm64",
      os: ["macos"],
      arch: ["arm64"],
      accelerators: ["cpu", "metal"],
      artifactFormats: ["gguf"],
      operations: ["chat"],
      protocolVersions: [1],
    },
  }
}

test("windows archive tool is the System32 bsdtar and other platforms keep the PATH tar", () => {
  assert.equal(
    resolveCodevalancheLlamaServerVendorArchiveTool({ SystemRoot: "D:\\WINNT" }, "win32"),
    "D:\\WINNT\\System32\\tar.exe",
  )
  assert.equal(
    resolveCodevalancheLlamaServerVendorArchiveTool({}, "win32"),
    "C:\\Windows\\System32\\tar.exe",
  )
  assert.equal(resolveCodevalancheLlamaServerVendorArchiveTool({ SystemRoot: "C:\\WINDOWS" }, "linux"), "tar")
  assert.equal(resolveCodevalancheLlamaServerVendorArchiveTool({}, "darwin"), "tar")
})

test("target-aware acquisition verifies and materializes only the declared regular-file closure", () => {
  const { archive, archiveBytes } = makeFixtureArchive("good")
  const descriptor = fixtureDescriptor(archiveBytes)
  const repositoryRoot = path.join(scratch, "repository")
  mkdirSync(repositoryRoot)
  const acquired = acquireCodevalancheLlamaServerVendorSource({
    repositoryRoot,
    descriptor,
    env: { [CODEVALANCHE_LLAMA_SERVER_VENDOR_ZIP_ENV]: archive },
  })

  assert.equal(acquired.origin, "local-archive")
  assert.deepEqual(readdirSync(acquired.sourceDir).sort(), ["LICENSE", "libmetal.dylib", "llama-server"])
  for (const name of ["LICENSE", "libmetal.dylib", "llama-server"]) {
    assert.equal(lstatSync(path.join(acquired.sourceDir, name)).isFile(), true, `${name} must be a regular file`)
    assert.equal(lstatSync(path.join(acquired.sourceDir, name)).isSymbolicLink(), false)
  }
  assert.equal(readFileSync(path.join(acquired.sourceDir, "libmetal.dylib")).toString("utf8"), bytes.dylib.toString("utf8"))
  assert.equal(statSync(archive).size, descriptor.archive.sizeBytes)
})

test("archive size is checked before extraction", () => {
  const { archive, archiveBytes } = makeFixtureArchive("wrong-size")
  const descriptor = fixtureDescriptor(archiveBytes)
  const wrong = {
    ...descriptor,
    archive: { ...descriptor.archive, sizeBytes: descriptor.archive.sizeBytes! + 1 },
  }
  const repositoryRoot = path.join(scratch, "wrong-size-repository")
  mkdirSync(repositoryRoot)
  assert.throws(
    () => acquireCodevalancheLlamaServerVendorSource({
      repositoryRoot,
      descriptor: wrong,
      env: { [CODEVALANCHE_LLAMA_SERVER_VENDOR_ZIP_ENV]: archive },
    }),
    /archive_size_mismatch/,
  )
})

test("an escaping archive symlink is refused before materialization", () => {
  const { archive, archiveBytes } = makeFixtureArchive("escaping", "../outside.dylib")
  const descriptor = fixtureDescriptor(archiveBytes)
  const escaping = {
    ...descriptor,
    files: descriptor.files.map((file) => file.runtimeName === "libmetal.dylib"
      ? { ...file, archiveSymlinkTarget: "../outside.dylib" }
      : file),
  }
  const repositoryRoot = path.join(scratch, "escaping-repository")
  mkdirSync(repositoryRoot)
  assert.throws(
    () => acquireCodevalancheLlamaServerVendorSource({
      repositoryRoot,
      descriptor: escaping,
      env: { [CODEVALANCHE_LLAMA_SERVER_VENDOR_ZIP_ENV]: archive },
    }),
    /archive_symlink_target_invalid/,
  )
})

test("the Darwin CLI runner uses a synthetic archive and removes its injected repository in finally", () => {
  const cliRoot = mkdtempSync(path.join(os.tmpdir(), "codevalanche-llama-cli-hermetic-"))
  const cliRepositoryRoot = path.join(cliRoot, "repository")
  const extraFiles = Array.from({ length: 9 }, (_, index) => ({
    runtimeName: `libfixture-${index}.dylib`,
    bytes: Buffer.from(`fixture-support-${index}`, "utf8"),
  }))
  const { archive, archiveBytes } = makeExactTarGz("cli-fixture", [
    ...exactFixtureEntries(),
    ...extraFiles.map((file) => ({
      name: `fixture-root/${file.runtimeName}`,
      kind: "file" as const,
      bytes: file.bytes,
    })),
  ], cliRoot)
  const baseDescriptor = fixtureDescriptor(archiveBytes)
  const descriptor: CodevalancheLlamaServerDistributionDescriptor = {
    ...baseDescriptor,
    files: [
      ...baseDescriptor.files,
      ...extraFiles.map((file) => ({
        runtimeName: file.runtimeName,
        sizeBytes: file.bytes.byteLength,
        sha256: sha256(file.bytes),
      })),
    ],
  }
  let receipt: ReturnType<typeof codevalancheLlamaServerVendorAcquisitionReceipt> | null = null
  let stdout = ""
  let expectedSourceDir = ""
  try {
    mkdirSync(cliRepositoryRoot)
    expectedSourceDir = path.join(
      realpathSync(cliRepositoryRoot),
      ".creator", "vendor", "darwin-arm64-b10453-closure",
    )
    receipt = runCodevalancheLlamaServerVendorAcquisitionCli({
      repositoryRoot: cliRepositoryRoot,
      descriptor,
      env: {
        [CODEVALANCHE_LLAMA_SERVER_VENDOR_ARCHIVE_ENV]: archive,
      },
      write: (text: string) => { stdout += text },
    })
  } finally {
    rmSync(cliRoot, { recursive: true, force: true })
  }
  assert.equal(existsSync(cliRoot), false, "the hermetic CLI root must be removed even after acquisition")
  assert.ok(receipt)
  const expected = {
    schema: "codevalanche.llama-server.vendor-acquisition@2",
    status: "ADMIT",
    target: "darwin-arm64",
    origin: "local-archive",
    sourceDir: expectedSourceDir,
    vendorPayloadFileCount: 11,
    packageFileCount: 12,
  }
  assert.deepEqual(receipt, expected)
  assert.deepEqual(JSON.parse(stdout), expected)
})

test("pure receipt projection always pins Darwin 11/12 and Windows 24/25 without archive or network", () => {
  for (const fixture of [
    { target: "darwin-arm64" as const, sourceDir: "/tmp/darwin-closure", vendor: 11, package: 12 },
    { target: "win32-x64" as const, sourceDir: "C:\\Codevalanche\\win32-closure", vendor: 24, package: 25 },
  ]) {
    assert.deepEqual(codevalancheLlamaServerVendorAcquisitionReceipt({
      descriptor: CODEVALANCHE_LLAMA_SERVER_DISTRIBUTIONS[fixture.target],
      origin: "local-dir",
      sourceDir: fixture.sourceDir,
    }), {
      schema: "codevalanche.llama-server.vendor-acquisition@2",
      status: "ADMIT",
      target: fixture.target,
      origin: "local-dir",
      sourceDir: fixture.sourceDir,
      vendorPayloadFileCount: fixture.vendor,
      packageFileCount: fixture.package,
    })
  }
})

const archiveSecurityCases: readonly {
  readonly name: string
  readonly entries: () => TarEntry[]
  readonly mutateDescriptor?: (descriptor: CodevalancheLlamaServerDistributionDescriptor) => CodevalancheLlamaServerDistributionDescriptor
  readonly reason: RegExp
  readonly outsidePaths?: (repositoryRoot: string) => readonly string[]
}[] = [
    {
      name: "hash-mismatch",
      entries: exactFixtureEntries,
      mutateDescriptor: (descriptor) => ({
        ...descriptor,
        archive: { ...descriptor.archive, sha256: "0".repeat(64) },
      }),
      reason: /archive_hash_mismatch/,
    },
    {
      name: "traversal-member",
      entries: () => [
        ...exactFixtureEntries(),
        { name: "../escape", kind: "file", bytes: Buffer.from("escape", "utf8") },
      ],
      reason: /archive_traversal/,
      outsidePaths: (repositoryRoot) => [path.join(repositoryRoot, ".creator", "vendor", "escape")],
    },
    {
      name: "unexpected-symlink",
      entries: exactFixtureEntries,
      mutateDescriptor: (descriptor) => ({
        ...descriptor,
        files: [
          ...descriptor.files.map((file) => file.runtimeName === "libmetal.dylib"
            ? { runtimeName: file.runtimeName, sizeBytes: file.sizeBytes, sha256: file.sha256 }
            : file),
          { runtimeName: "libmetal.1.dylib", sizeBytes: bytes.dylib.byteLength, sha256: sha256(bytes.dylib) },
        ],
      }),
      reason: /source_symlink_unexpected/,
    },
    {
      name: "missing-selected-member",
      entries: () => exactFixtureEntries().filter((entry) => entry.name !== "fixture-root/llama-server"),
      reason: /archive_member_missing/,
    },
    {
      name: "duplicate-member",
      entries: () => [
        ...exactFixtureEntries(),
        { name: "fixture-root/LICENSE", kind: "file", bytes: bytes.licence },
      ],
      reason: /archive_member_duplicate/,
    },
]

for (const fixture of archiveSecurityCases) {
  test(`real archive refuses ${fixture.name} without staged or outside residue`, () => {
    const { archive, archiveBytes } = makeExactTarGz(`security-${fixture.name}`, fixture.entries())
    const baseDescriptor = fixtureDescriptor(archiveBytes)
    const descriptor = fixture.mutateDescriptor?.(baseDescriptor) ?? baseDescriptor
    const repositoryRoot = path.join(scratch, `security-${fixture.name}-repository`)
    mkdirSync(repositoryRoot)
    assert.throws(
      () => acquireCodevalancheLlamaServerVendorSource({
        repositoryRoot,
        descriptor,
        env: { [CODEVALANCHE_LLAMA_SERVER_VENDOR_ARCHIVE_ENV]: archive },
      }),
      fixture.reason,
      fixture.name,
    )
    assertNoRefusalResidue(repositoryRoot, fixture.outsidePaths?.(repositoryRoot))
  })
}
