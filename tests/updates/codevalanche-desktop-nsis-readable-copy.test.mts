import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { crc32, deflateRawSync, inflateRawSync } from "node:zlib"
import {
  openCodevalancheDesktopNsisPayloadExtraction,
  writeReadableNsisCopy,
} from "../../scripts/codevalanche-desktop-nsis-payload-extraction.mjs"

const START = 1024
const DATA = START + 28
const LIMIT = 1 << 24
const HEADER_BYTES = 600

/** An NSIS container the way makensis lays it out: stub, first header, one solid deflate stream, checksum. */
function container(packed: Buffer, headerBytes = HEADER_BYTES) {
  const head = Buffer.alloc(DATA, 7)
  head.writeUInt32LE(0, START)
  Buffer.from("efbeadde4e756c6c736f6674496e7374", "hex").copy(head, START + 4)
  head.writeUInt32LE(headerBytes, START + 20)
  head.writeUInt32LE(28 + packed.length + 4, START + 24)
  const body = Buffer.concat([head, packed])
  const checksum = Buffer.alloc(4)
  checksum.writeUInt32LE(crc32(body.subarray(512)))
  return Buffer.concat([body, checksum])
}

const raw = Buffer.alloc(0x1f7f, "Section Codevalanche ")
raw.writeUInt32LE(HEADER_BYTES, 0)
// A stored block starts with its length and that length inverted: 0x1f7f puts 0x80 in the fourth byte, as in the real case.
const misread = deflateRawSync(raw, { level: 0 })
const readable = deflateRawSync(raw, { level: 9 })

function folder(t: { after(done: () => void): void }) {
  const root = mkdtempSync(path.join(tmpdir(), "nsis-readable-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

test("an installer whose fourth compressed byte is 0x80 gets a copy with the same contents and a valid checksum", t => {
  const root = folder(t), installer = path.join(root, "setup.exe"), copy = path.join(root, "copy.exe")
  const original = container(misread)
  writeFileSync(installer, original)
  assert.equal(original[DATA + 3], 0x80)

  assert.equal(writeReadableNsisCopy(installer, copy, LIMIT), true)

  const written = readFileSync(copy)
  assert.notEqual(written[DATA + 3], 0x80)
  assert.deepEqual(inflateRawSync(written.subarray(DATA, -4)), raw)
  assert.equal(written.readUInt32LE(START + 24), written.length - START)
  assert.equal(written.readUInt32LE(written.length - 4), crc32(written.subarray(512, -4)))
  assert.deepEqual(written.subarray(0, START + 24), original.subarray(0, START + 24))
  assert.deepEqual(readFileSync(installer), original, "the installer itself is never changed")
})

test("a damaged, foreign, oversized or readable installer gets no copy", t => {
  const root = folder(t), installer = path.join(root, "setup.exe"), copy = path.join(root, "copy.exe")
  const damaged = container(misread)
  damaged[DATA + 100] ^= 1
  const cases: Array<[string, Buffer, number?]> = [
    ["one changed byte", damaged],
    ["cut short", container(misread).subarray(0, -10)],
    ["another byte there", container(readable)],
    ["bytes after the stream", container(Buffer.concat([misread, Buffer.from("extra")]))],
    ["another header length", container(misread, HEADER_BYTES + 1)],
    ["not a stream", container(Buffer.from([255, 255, 255, 0x80, 1, 2, 3]))],
    ["no NSIS signature", Buffer.alloc(4096, 1)],
    ["larger than allowed", container(misread), raw.length - 1],
  ]
  for (const [name, bytes, limit = LIMIT] of cases) {
    writeFileSync(installer, bytes)
    assert.equal(writeReadableNsisCopy(installer, copy, limit), false, name)
    assert.equal(existsSync(copy), false, name)
  }
})

const listing = [
  "Path = setup.exe", "Type = Nsis", "", "----------",
  "Path = $R8\\Codevalanche.exe", "Size = 4", "", "Path = $R8\\resources\\runtime.bin", "Size = 4", "",
].join("\n")

/** Stands for 7-Zip 25.01: refuses every file with 0x80 there, and lists `answer` for the others. */
function sevenZip(root: string, answer = listing) {
  const tool = path.join(root, "7z.exe"), read: string[] = []
  writeFileSync(tool, "tool")
  const spawnSyncImpl = (_command: string, args: string[]) => {
    const done = (status: number, stdout = "", stderr = "") => ({ status, signal: null, stdout, stderr })
    if (args[0] === "i") return done(0, "7-Zip 25.01 (x64) : Copyright\n")
    const file = String(args.at(-1))
    read.push(`${args[0]} ${path.basename(file)}`)
    if (readFileSync(file)[DATA + 3] === 0x80) return done(2, "", "ERROR: Cannot open the file as [Nsis] archive")
    if (args[0] === "l") return done(0, answer)
    const target = String(args.find(arg => arg.startsWith("-o"))).slice(2)
    for (const [name, bytes] of [["Codevalanche.exe", "main"], ["resources/runtime.bin", "data"]] as const) {
      const at = path.join(target, "$R8", name)
      mkdirSync(path.dirname(at), { recursive: true })
      writeFileSync(at, bytes)
    }
    return done(0)
  }
  return { sevenZipPath: tool, spawnSyncImpl, read }
}

test("the build reads a misread installer from its copy, and leaves only the extracted app behind", t => {
  const root = folder(t), installerPath = path.join(root, "setup.exe"), stageParent = path.join(root, "stage")
  writeFileSync(installerPath, container(misread))
  const { read, ...tool } = sevenZip(root)
  const extraction = openCodevalancheDesktopNsisPayloadExtraction({ installerPath, stageParent, ...tool })
  assert.deepEqual(read, ["l setup.exe", "l readable-copy.exe", "x readable-copy.exe"])
  assert.equal(readFileSync(path.join(extraction.payloadRoot, "Codevalanche.exe"), "utf8"), "main")
  assert.equal(readdirSync(stageParent).length, 1)
  extraction.cleanup()
  assert.deepEqual(readdirSync(stageParent), [])
})

test("the copy passes the same archive checks, and a damaged installer keeps 7-Zip's refusal", t => {
  const root = folder(t), installerPath = path.join(root, "setup.exe"), stageParent = path.join(root, "stage")
  writeFileSync(installerPath, container(misread))
  const unsafe = sevenZip(root, listing.replace("$R8\\resources", "..\\resources"))
  assert.throws(() => openCodevalancheDesktopNsisPayloadExtraction({ installerPath, stageParent, ...unsafe }), /nsis_archive_unsafe_path/u)
  assert.deepEqual(unsafe.read, ["l setup.exe", "l readable-copy.exe"])
  assert.deepEqual(readdirSync(stageParent), [])

  const damaged = container(misread)
  damaged[DATA + 100] ^= 1
  writeFileSync(installerPath, damaged)
  const refused = sevenZip(root)
  assert.throws(() => openCodevalancheDesktopNsisPayloadExtraction({ installerPath, stageParent, ...refused }), /nsis_archive_listing_failed:2/u)
  assert.deepEqual(refused.read, ["l setup.exe"])
  assert.deepEqual(readdirSync(stageParent), [])
})
