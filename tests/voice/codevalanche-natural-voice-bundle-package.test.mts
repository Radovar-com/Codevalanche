/**
 * THE VOICE SHIPS INSIDE THE INSTALLER (owner, 11 Nov 2026: "I want this voice
 * to come in the package, natural for the user and as premium as it gets").
 *
 * The app has one voice and no other to fall back to, so the build stages it
 * (scripts/prepare-codevalanche-natural-voice-package.mjs) and the voice host
 * reads it in place. Three lists must agree, or the installed app answers
 * "not installed" with the files sitting right there:
 *   - voice/catalog.json "bundle": what the host calls ready, and what the
 *     build accepts;
 *   - codevalanche-voice/src/synthesis.rs PINS_BUNDLED: what the engine loads;
 *   - voice/catalog.rs BUNDLE: the folder's name.
 */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  CODEVALANCHE_NATURAL_VOICE_CATALOG,
  CODEVALANCHE_NATURAL_VOICE_PACKAGE_STAGE,
  readCodevalancheNaturalVoiceBundle,
  stageCodevalancheNaturalVoicePackage,
} from "../../scripts/prepare-codevalanche-natural-voice-package.mjs"
import {
  CODEVALANCHE_DESKTOP_NATURAL_VOICE_DESTINATION,
  CODEVALANCHE_DESKTOP_NATURAL_VOICE_SOURCE,
  CODEVALANCHE_DESKTOP_TAURI_RESOURCE_MAP,
} from "../../scripts/codevalanche-desktop-tauri-payload.mjs"
import { codevalancheDesktopTauriPayloadPreparerCommands } from "../../scripts/codevalanche-desktop-tauri-build-steps.mjs"

const ROOT = path.resolve(import.meta.dirname, "..", "..")
const read = (relative: string) => fs.readFileSync(path.join(ROOT, relative), "utf8")
const catalog = JSON.parse(read(CODEVALANCHE_NATURAL_VOICE_CATALOG))
const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex")

test("the catalog's bundle, the engine's pins and the folder's name describe one voice", () => {
  const bundle = readCodevalancheNaturalVoiceBundle(catalog)
  const folder = /pub const BUNDLE: &str = "([^"]+)";/u.exec(read("desktop/native/rust/codevalanche-conversations/src/voice/catalog.rs"))?.[1]
  assert.equal(bundle.id, folder, "the folder the build writes is the folder the host reads")
  assert.equal(bundle.files.length, 13)
  assert.equal(bundle.files.reduce((total, file) => total + file.bytes, 0), 218_090_375, "the installer grows by 218 MB")
  // The download's files in the download's order (the host builds its receipt from this list), then what only
  // ships: the speaker model voice mode tells the person's voice with, and its licence note.
  assert.deepEqual(bundle.files.map(file => file.relativePath),
    [...catalog.assets.map((asset: { relativePath: string }) => asset.relativePath), "speaker/campplus.onnx", "SPEAKER-LICENSE.txt"])
  // The engine loads exactly the speaker file the catalog pins, from the place the listener looks in.
  const speaker = read("desktop/native/rust/codevalanche-voice/src/speaker.rs")
  const model = bundle.files.find(file => file.relativePath === "speaker/campplus.onnx")!
  assert.equal(Number(/const MODEL_SIZE: u64 = ([\d_]+);/u.exec(speaker)?.[1]?.replaceAll("_", "")), model.bytes)
  assert.equal(/const MODEL_SHA256: &str = "([0-9a-f]{64})";/u.exec(speaker)?.[1], model.sha256)
  assert.match(read("desktop/native/rust/codevalanche-conversations/src/voice/neural.rs"), /pub const SPEAKER_MODEL: &str = "speaker\/campplus\.onnx";/u)
  // Its licence note is the app's own notice text, byte for byte (with Unix line ends, whatever the checkout's).
  const note = read("public/licenses/wespeaker-campplus.txt").replaceAll("\r\n", "\n")
  assert.deepEqual({ bytes: Buffer.byteLength(note), sha256: sha256(note) },
    { bytes: bundle.files.at(-1)!.bytes, sha256: bundle.files.at(-1)!.sha256 }, "public/licenses/wespeaker-campplus.txt changed: remake SPEAKER-LICENSE.txt and its pin")

  const synthesis = read("desktop/native/rust/codevalanche-voice/src/synthesis.rs")
  const table = synthesis.slice(synthesis.indexOf("const PINS_BUNDLED"), synthesis.indexOf("fn model_pins"))
  const pins = [...table.matchAll(/"([^"]+)",\s*(\d+),\s*"([0-9a-f]{64})"/gu)].map(match => ({ relativePath: match[1]!, bytes: Number(match[2]), sha256: match[3]! }))
  assert.equal(pins.length, 8, "the engine pins the eight files it loads")
  for (const pin of pins) {
    assert.deepEqual(bundle.files.find(file => file.relativePath === pin.relativePath), pin, `${pin.relativePath}: the engine and the catalog pin different bytes`)
  }
})

test("the installer carries the staged voice where the host looks for it, and every build stages it", () => {
  assert.equal(CODEVALANCHE_DESKTOP_TAURI_RESOURCE_MAP[CODEVALANCHE_DESKTOP_NATURAL_VOICE_SOURCE], CODEVALANCHE_DESKTOP_NATURAL_VOICE_DESTINATION)
  assert.equal(CODEVALANCHE_DESKTOP_NATURAL_VOICE_SOURCE, `../../${CODEVALANCHE_NATURAL_VOICE_PACKAGE_STAGE}/`)
  // resources/voice/natural/<bundle id>/ is `bundled_root(resources)` in voice/catalog.rs.
  assert.equal(CODEVALANCHE_DESKTOP_NATURAL_VOICE_DESTINATION, "resources/voice/natural/")
  assert.match(read("desktop/native/rust/codevalanche-conversations/src/voice/catalog.rs"), /resources\.join\("voice"\)\.join\("natural"\)\.join\(BUNDLE\)/u)
  assert.match(read("desktop/src-tauri/src/native_fn4_standalone.rs"), /voice = voice\.with_bundled_natural_voice\(&resources\)/u, "the shell takes the bundled voice")
  // Both builds run the shared preparer table (scripts/codevalanche-desktop-tauri-build-steps.mjs).
  for (const platform of ["win32", "linux"]) {
    assert.ok(codevalancheDesktopTauriPayloadPreparerCommands(platform).some(([script, ...args]) => (
      script === "scripts/prepare-codevalanche-natural-voice-package.mjs" && args.length === 0
    )), `${platform} stages the voice`)
  }
  assert.match(read("scripts/build-codevalanche-desktop-tauri-windows.mjs"), /for \(const preparer of codevalancheDesktopTauriPayloadPreparerCommands\("win32"\)\) \{\r?\n\s*runNode\(preparer, baseBuildEnv\)/u)
})

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cv-natural-voice-"))
  const files = [
    { relativePath: "onnx/model.onnx", content: "sixteen-bit model" },
    { relativePath: "voice_styles/F1.json", content: "{\"style\":1}" },
    { relativePath: "MODEL-LICENSE.txt", content: "licence" },
  ]
  const sourceDir = path.join(root, "source")
  for (const file of files) {
    const target = path.join(sourceDir, ...file.relativePath.split("/"))
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, file.content)
  }
  const bundle = readCodevalancheNaturalVoiceBundle({
    revision: "rev-1",
    bundle: { id: "test-voice-1", assets: files.map(file => ({ relativePath: file.relativePath, sha256: sha256(file.content), bytes: Buffer.byteLength(file.content) })) },
  })
  return { root, sourceDir, outputRoot: path.join(root, "package"), bundle, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) }
}

test("a complete, untouched bundle is staged with the receipt the voice host expects", async () => {
  const f = fixture()
  try {
    // What an earlier build left behind is replaced, not merged with.
    fs.mkdirSync(path.join(f.outputRoot, "older-voice"), { recursive: true })
    const result = await stageCodevalancheNaturalVoicePackage(f)
    assert.deepEqual({ status: result.status, bundle: result.bundle, files: result.files, bytes: result.bytes },
      { status: "ADMIT", bundle: "test-voice-1", files: 3, bytes: 17 + 11 + 7 })
    const folder = path.join(f.outputRoot, "test-voice-1")
    assert.equal(fs.existsSync(path.join(f.outputRoot, "older-voice")), false)
    assert.equal(fs.readFileSync(path.join(folder, "onnx", "model.onnx"), "utf8"), "sixteen-bit model")
    // Byte for byte what natural.rs builds from its catalog: revision, then files as relativePath, sha256, bytes.
    assert.equal(fs.readFileSync(path.join(folder, "receipt.json"), "utf8"), JSON.stringify({
      revision: "rev-1",
      files: f.bundle.files.map(file => ({ relativePath: file.relativePath, sha256: file.sha256, bytes: file.bytes })),
    }))
  } finally { f.cleanup() }
})

test("a missing, shortened or altered file stops the build, and nothing is staged", async () => {
  const cases: Array<[string, (f: ReturnType<typeof fixture>) => void, RegExp]> = [
    ["no source folder", f => fs.rmSync(f.sourceDir, { recursive: true }), /source_missing .*make-natural-voice-bundle\.py/u],
    ["a file is absent", f => fs.rmSync(path.join(f.sourceDir, "voice_styles", "F1.json")), /file_missing \(voice_styles\/F1\.json\)/u],
    ["a file is shorter", f => fs.writeFileSync(path.join(f.sourceDir, "onnx", "model.onnx"), "short"), /file_size_mismatch \(onnx\/model\.onnx\)/u],
    ["a file has other bytes of the same length", f => fs.writeFileSync(path.join(f.sourceDir, "onnx", "model.onnx"), "sixteen-bit MODEL"), /file_digest_mismatch \(onnx\/model\.onnx\)/u],
  ]
  for (const [name, damage, refusal] of cases) {
    const f = fixture()
    try {
      damage(f)
      await assert.rejects(stageCodevalancheNaturalVoicePackage(f), refusal, name)
      assert.equal(fs.existsSync(f.outputRoot), false, `${name}: something was staged`)
    } finally { f.cleanup() }
  }
})

test("a catalog that names an unsafe path, a short digest or no files is refused", () => {
  const ok = { relativePath: "onnx/a.onnx", sha256: "a".repeat(64), bytes: 1 }
  for (const bundle of [
    { id: "v", assets: [] },
    { id: "v", assets: [{ ...ok, relativePath: "../a.onnx" }] },
    { id: "v", assets: [{ ...ok, relativePath: "C:\\a.onnx" }] },
    { id: "v", assets: [{ ...ok, sha256: "abc" }] },
    { id: "v", assets: [{ ...ok, bytes: 0 }] },
    { id: "../v", assets: [ok] },
  ]) assert.throws(() => readCodevalancheNaturalVoiceBundle({ revision: "r", bundle }), /catalog_invalid/u, JSON.stringify(bundle))
})
