import assert from "node:assert/strict"
import crypto from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
const module = await import("../lib/android/codevalancheAndroidInstall.ts").catch(() => null)
const bytes = Buffer.from("official fixture archive")
const checksum = crypto.createHash("sha256").update(bytes).digest("hex")
const catalogue = `<repository xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:g="http://schemas.android.com/repository/android/generic/02"><license id="sdk">Full licence &amp; terms\nAccept personally.</license>${["cmdline-tools;latest", "platform-tools", "emulator", "system-images;android-37.0;google_apis;x86_64"].map(id => `<remotePackage path="${id}"><type-details xsi:type="g:genericDetailsType"/><revision><major>1</major></revision><display-name>${id}</display-name><channelRef ref="channel-0"/><uses-license ref="sdk"/><archives><archive><host-os>windows</host-os><complete><size>${bytes.length}</size><checksum type="sha256">${checksum}</checksum><url>${id.split(";")[0]}.zip</url></complete></archive></archives></remotePackage>`).join("")}</repository>`
test("Android official catalogue produces exact sizes, checksums and full licence text", () => {
  assert.ok(module, "installer missing")
  const packages = module.parseAndroidCatalogue(catalogue, "https://dl.google.com/android/repository/", "windows", "x86_64")
  assert.equal(packages.length, 4)
  assert.equal(packages[0].licence, "Full licence & terms\nAccept personally.")
  assert.equal(packages[0].sha, checksum)
  assert.equal(packages[0].bytes, bytes.length)
  assert.ok(packages.every(p => p.url.startsWith("https://dl.google.com/android/repository/")))
})
test("Android official x64 host architecture aliases remain installable on Windows and Intel Macs", () => {
  assert.ok(module)
  for (const host of ["windows", "macosx"]) {
    const xml = catalogue.replaceAll("<host-os>windows</host-os>", `<host-os>${host}</host-os><host-arch>x64</host-arch>`)
    const plan = module.createAndroidInstallPlan(module.parseAndroidCatalogue(xml, "https://dl.google.com/android/repository/", host, "x86_64"), process.cwd())
    assert.equal(plan.packages.length, 4)
  }
})
test("Android installer performs no network or disk mutation before consent and every licence acceptance", async t => {
  assert.ok(module)
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-android-consent-"))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const packages = module.parseAndroidCatalogue(catalogue, "https://dl.google.com/android/repository/", "windows", "x86_64")
  const plan = module.createAndroidInstallPlan(packages, root)
  for (const acceptance of [{ planId: plan.id, accepted: false, licences: [] }, { planId: plan.id, accepted: true, licences: [] }, { planId: "different", accepted: true, licences: plan.licences.map(l => l.hash) }]) {
    await assert.rejects(module.installAndroidPackages(plan, acceptance, { fetch: async () => { assert.fail("download before consent") }, freeBytes: async () => 100e9 }), /android\.(consent|licence)/)
    assert.deepEqual(await fs.readdir(root), [])
  }
})
test("Android downloader resumes, verifies exact byte count and hash, refuses off-Google URLs", async t => {
  assert.ok(module)
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-android-download-"))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const item = module.parseAndroidCatalogue(catalogue, "https://dl.google.com/android/repository/", "windows", "x86_64")[0]
  const file = path.join(root, "archive.part")
  await fs.writeFile(file, bytes.subarray(0, 5))
  await module.downloadAndroidArchive(item, file, async (_url, init) => {
    assert.equal(new Headers(init?.headers).get("range"), "bytes=5-")
    return new Response(bytes.subarray(5), { status: 206, headers: { "content-range": `bytes 5-${bytes.length - 1}/${bytes.length}` } })
  })
  assert.deepEqual(await fs.readFile(file), bytes)
  await assert.rejects(module.downloadAndroidArchive({ ...item, url: "https://example.com/emulator.zip" }, file, async () => { assert.fail("non Google download") }), /android\.catalogue/)
  await assert.rejects(module.downloadAndroidArchive({ ...item, sha: "0".repeat(64) }, file, async () => new Response(bytes)), /android\.checksum/)
})
test("Android installer refuses insufficient disk before fetching a package", async t => {
  assert.ok(module)
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-android-space-"))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const plan = module.createAndroidInstallPlan(module.parseAndroidCatalogue(catalogue, "https://dl.google.com/android/repository/", "windows", "x86_64"), root)
  await assert.rejects(module.installAndroidPackages(plan, { planId: plan.id, accepted: true, licences: plan.licences.map(l => l.hash) }, { fetch: async () => { assert.fail("download with no space") }, freeBytes: async () => 1, java: async () => ({ executable: "java-fixture", version: 17, source: "path" }) }), /android\.space/)
  assert.deepEqual(await fs.readdir(root), [])
})
