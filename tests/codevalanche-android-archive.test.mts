import assert from "node:assert/strict"
import { androidLocalPackageXml } from "../lib/android/codevalancheAndroidPackageMetadata.ts"
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test, { type TestContext } from "node:test"

import {
  createAndroidInstallPlan,
  extractAndroidArchive,
  installAndroidPackages,
  type AndroidInstallPlan,
  type AndroidPackage,
} from "../lib/android/codevalancheAndroidInstall.ts"

type ZipEntry = { name: string; text?: string; mode?: number }

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
  }
  return (crc ^ 0xffffffff) >>> 0
}

// A genuine uncompressed ZIP: local headers, payloads, central directory and EOCD.
// Unix mode bits are stored exactly where Google's Unix ZIPs store them.
function makeZip(entries: readonly ZipEntry[]): Buffer {
  const local: Buffer[] = [], central: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name), body = Buffer.from(entry.text ?? "")
    const crc = crc32(body), mode = entry.mode ?? (entry.name.endsWith("/") ? 0o40755 : 0o100644)
    const header = Buffer.alloc(30)
    header.writeUInt32LE(0x04034b50, 0)
    header.writeUInt16LE(20, 4)
    header.writeUInt16LE(0x800, 6)
    header.writeUInt32LE(crc, 14)
    header.writeUInt32LE(body.length, 18)
    header.writeUInt32LE(body.length, 22)
    header.writeUInt16LE(name.length, 26)
    local.push(header, name, body)

    const directory = Buffer.alloc(46)
    directory.writeUInt32LE(0x02014b50, 0)
    directory.writeUInt16LE(0x314, 4)
    directory.writeUInt16LE(20, 6)
    directory.writeUInt16LE(0x800, 8)
    directory.writeUInt32LE(crc, 16)
    directory.writeUInt32LE(body.length, 20)
    directory.writeUInt32LE(body.length, 24)
    directory.writeUInt16LE(name.length, 28)
    directory.writeUInt32LE(((mode << 16) | (entry.name.endsWith("/") ? 0x10 : 0)) >>> 0, 38)
    directory.writeUInt32LE(offset, 42)
    central.push(directory, name)
    offset += header.length + name.length + body.length
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...local, directory, end])
}

async function tempRoot(t: TestContext): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-android-archive-"))
  t.after(async () => {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()))
    assert.ok(path.basename(root).startsWith("codevalanche-android-archive-"))
    await fs.rm(root, { recursive: true, force: true })
  })
  return root
}

const absent = async (file: string) => {
  await assert.rejects(fs.lstat(file), { code: "ENOENT" })
}

function archiveFailure(error: unknown): boolean {
  assert.ok(error instanceof Error)
  assert.match(error.message, /android\.archive|invalid relative path|absolute path|invalid characters/i)
  return true
}

function installFixture(root: string) {
  const licence = "Fixture Google licence text. Accept personally.", licenceId = "android-sdk-license"
  const definitions = [
    { id: "cmdline-tools;latest", file: "cmdline-tools/bin/sdkmanager", text: "fixture sdkmanager\n", mode: 0o100755 },
    { id: "platform-tools", file: "platform-tools/adb", text: "fixture adb\n", mode: 0o100755 },
    { id: "emulator", file: "emulator/emulator", text: "fixture emulator\n", mode: 0o100755 },
    { id: "system-images;android-37.0;google_apis;x86_64", file: "x86_64/source.properties", text: "AndroidVersion.ApiLevel=37\n", mode: 0o100644 },
  ]
  const archives = new Map<string, Buffer>(), expected = new Map<string, string>()
  const packages: AndroidPackage[] = definitions.map((entry, index) => {
    const bytes = makeZip([{ name: entry.file, text: entry.text, mode: entry.mode }])
    const url = `https://dl.google.com/android/repository/fixture-${index}.zip`
    archives.set(url, bytes)
    const innerPath = entry.file.split("/").slice(1)
    expected.set(path.join(root, ...entry.id.split(";"), ...innerPath), entry.text)
    const packageXml = androidLocalPackageXml({
      repository: '<repository xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:g="http://schemas.android.com/repository/android/generic/02">',
      body: '<type-details xsi:type="g:genericDetailsType"/><revision><major>1</major></revision>',
      id: entry.id, name: entry.id, licence, licenceId,
    })
    return { packageXml, id: entry.id, name: entry.id, url, bytes: bytes.length, algorithm: "sha256", sha: createHash("sha256").update(bytes).digest("hex"), licence, licenceId }
  })
  const plan = createAndroidInstallPlan(packages, root)
  const acceptance = { planId: plan.id, accepted: true, licences: plan.licences.map(item => item.hash) }
  const requests: string[] = []
  const fetcher: NonNullable<Parameters<typeof installAndroidPackages>[2]>["fetch"] = async (url, init) => {
    requests.push(url)
    assert.equal(init?.redirect, "error")
    const bytes = archives.get(url)
    assert.ok(bytes, `unexpected network request: ${url}`)
    return new Response(new Uint8Array(bytes))
  }
  return { plan, acceptance, fetcher, requests, expected, licence, licenceId }
}

async function assertNoInstalledPackages(plan: AndroidInstallPlan): Promise<void> {
  for (const item of plan.packages) await absent(path.join(plan.root, ...item.id.split(";")))
  await absent(path.join(plan.root, "licenses"))
  const staging = path.join(plan.root, ".downloads")
  const children = await fs.readdir(staging).catch(() => [])
  assert.ok(children.every(name => name.endsWith(".part")), "cancelled extraction left unpacked files")
}

test("official-shaped ZIP extracts files and retains the Unix executable bit", { timeout: 5_000 }, async t => {
  const root = await tempRoot(t), archive = path.join(root, "official.zip"), staging = path.join(root, "staging")
  await fs.mkdir(staging)
  await fs.writeFile(archive, makeZip([
    { name: "cmdline-tools/" },
    { name: "cmdline-tools/bin/sdkmanager", text: "#!/bin/sh\nexit 0\n", mode: 0o100755 },
    { name: "cmdline-tools/source.properties", text: "Pkg.Revision=1\n" },
  ]))
  await extractAndroidArchive(archive, staging, 1024)
  const executable = path.join(staging, "cmdline-tools", "bin", "sdkmanager")
  assert.equal(await fs.readFile(executable, "utf8"), "#!/bin/sh\nexit 0\n")
  assert.equal(await fs.readFile(path.join(staging, "cmdline-tools", "source.properties"), "utf8"), "Pkg.Revision=1\n")
  if (process.platform !== "win32") {
    assert.notEqual((await fs.stat(executable)).mode & 0o111, 0)
    assert.equal((await fs.stat(path.join(staging, "cmdline-tools", "source.properties"))).mode & 0o111, 0)
  }
})

for (const attack of ["traversal", "absolute", "symlink", "size-cap"] as const) {
  test(`archive rejects ${attack} without writing outside staging`, { timeout: 5_000 }, async t => {
    const root = await tempRoot(t), archive = path.join(root, "attack.zip"), staging = path.join(root, "staging")
    const outside = path.join(root, "outside.txt"), marker = path.join(root, "keep.txt")
    await fs.mkdir(staging)
    await fs.writeFile(marker, "retain existing file")
    const entries: ZipEntry[] = attack === "traversal" ? [{ name: "../outside.txt", text: "escaped" }]
      : attack === "absolute" ? [{ name: outside.split(path.sep).join("/"), text: "escaped" }]
      : attack === "symlink" ? [{ name: "platform-tools/link", text: "../../outside.txt", mode: 0o120777 }, { name: "platform-tools/link/escaped", text: "escaped" }]
      : [{ name: "platform-tools/adb", text: "more than the limit" }]
    await fs.writeFile(archive, makeZip(entries))
    await assert.rejects(extractAndroidArchive(archive, staging, attack === "size-cap" ? 1 : 1024), archiveFailure)
    await absent(outside)
    assert.equal(await fs.readFile(marker, "utf8"), "retain existing file")
    assert.deepEqual(await fs.readdir(staging), [])
  })
}

test("archive size cap applies to the sum of uncompressed entries", { timeout: 5_000 }, async t => {
  const root = await tempRoot(t), archive = path.join(root, "sum.zip"), staging = path.join(root, "staging")
  await fs.mkdir(staging)
  await fs.writeFile(archive, makeZip([{ name: "emulator/first", text: "123" }, { name: "emulator/second", text: "456" }]))
  await assert.rejects(extractAndroidArchive(archive, staging, 5), archiveFailure)
  assert.equal(await fs.readFile(path.join(staging, "emulator", "first"), "utf8"), "123")
  await absent(path.join(staging, "emulator", "second"))
})

test("consented fixture installation creates SDK paths and the accepted licence receipt", { timeout: 5_000 }, async t => {
  const root = await tempRoot(t), sdk = path.join(root, "sdk"), fixture = installFixture(sdk)
  await fs.mkdir(sdk)
  await fs.writeFile(path.join(sdk, "user-note.txt"), "keep my SDK file")
  await installAndroidPackages(fixture.plan, fixture.acceptance, { fetch: fixture.fetcher, java: async () => ({ executable: "java-fixture", version: 17, source: "path" }), freeBytes: async () => 100e9 })
  for (const [file, text] of fixture.expected) assert.equal(await fs.readFile(file, "utf8"), text, file)
  for (const item of fixture.plan.packages) {
    assert.equal(await fs.readFile(path.join(sdk, ...item.id.split(";"), "package.xml"), "utf8"), item.packageXml)
  }
  assert.equal(fixture.requests.length, 4)
  assert.equal(await fs.readFile(path.join(sdk, "user-note.txt"), "utf8"), "keep my SDK file")
  const receipt = createHash("sha1").update(fixture.licence).digest("hex") + "\n"
  assert.equal(await fs.readFile(path.join(sdk, "licenses", fixture.licenceId), "utf8"), receipt)
  assert.deepEqual(await fs.readdir(path.join(sdk, ".downloads")), [])
})

test("fixture installation preserves an existing SDK package without downloading or overwriting it", { timeout: 5_000 }, async t => {
  const root = await tempRoot(t), sdk = path.join(root, "sdk"), fixture = installFixture(sdk)
  const adb = path.join(sdk, "platform-tools", "adb")
  await fs.mkdir(path.dirname(adb), { recursive: true })
  await fs.writeFile(adb, "user's existing adb")
  await fs.writeFile(path.join(path.dirname(adb), "user-config.txt"), "user configuration")
  await installAndroidPackages(fixture.plan, fixture.acceptance, { fetch: fixture.fetcher, java: async () => ({ executable: "java-fixture", version: 17, source: "path" }), freeBytes: async () => 100e9 })
  assert.equal(await fs.readFile(adb, "utf8"), "user's existing adb")
  assert.equal(await fs.readFile(path.join(path.dirname(adb), "user-config.txt"), "utf8"), "user configuration")
  assert.ok(!fixture.requests.includes(fixture.plan.packages.find(item => item.id === "platform-tools")!.url))
  assert.equal(fixture.requests.length, 3)
  for (const [file, text] of fixture.expected) if (file !== adb) assert.equal(await fs.readFile(file, "utf8"), text)
})

test("already-aborted extraction writes no package files", { timeout: 5_000 }, async t => {
  const root = await tempRoot(t), archive = path.join(root, "cancelled.zip"), staging = path.join(root, "staging")
  await fs.mkdir(staging)
  await fs.writeFile(archive, makeZip([{ name: "emulator/emulator", text: "do not unpack" }]))
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(extractAndroidArchive(archive, staging, 1024, controller.signal), { name: "AbortError" })
  assert.deepEqual(await fs.readdir(staging), [])
})

test("already-aborted installation never fetches or installs a package", { timeout: 5_000 }, async t => {
  const root = await tempRoot(t), fixture = installFixture(path.join(root, "sdk")), controller = new AbortController()
  controller.abort()
  await assert.rejects(installAndroidPackages(fixture.plan, fixture.acceptance, {
    fetch: async () => { assert.fail("fetch after cancellation") }, java: async () => ({ executable: "java-fixture", version: 17, source: "path" }), freeBytes: async () => 100e9,
  }, controller.signal), { name: "AbortError" })
  await assertNoInstalledPackages(fixture.plan)
})

test("abort after verified download prevents extraction and installation", { timeout: 5_000 }, async t => {
  const root = await tempRoot(t), fixture = installFixture(path.join(root, "sdk")), controller = new AbortController()
  const steps: string[] = []
  await assert.rejects(installAndroidPackages(fixture.plan, fixture.acceptance, {
    fetch: fixture.fetcher, java: async () => ({ executable: "java-fixture", version: 17, source: "path" }), freeBytes: async () => 100e9,
    progress: step => { steps.push(step); if (step === "extract") controller.abort() },
  }, controller.signal), { name: "AbortError" })
  assert.deepEqual(steps, ["download", "verify", "extract"])
  assert.equal(fixture.requests.length, 1)
  await assertNoInstalledPackages(fixture.plan)
})
