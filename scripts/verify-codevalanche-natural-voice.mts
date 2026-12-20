import { getEnvironment } from '../lib/config/environment.ts'
/** Native, cross-platform CPU proof. Downloads pinned test assets only with --download. */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { mkdir, open, rename, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { CODEVALANCHE_NATURAL_VOICE_ASSETS } from "../lib/codevalanche/voice/codevalancheNaturalVoiceCatalog.ts"
import { createCodevalancheNaturalVoiceRuntime } from "../lib/codevalanche/voice/codevalancheNaturalVoiceRuntime.ts"

const args = process.argv.slice(2)
if (args.some(arg => arg !== "--download")) throw new Error("Only --download is accepted; configure asset/output paths through the documented environment variables.")
const assetsRoot = path.resolve(getEnvironment().CODEVALANCHE_NATURAL_VOICE_TEST_ASSETS || ".creator/natural-voice-proof/assets")
const outputRoot = path.resolve(getEnvironment().CODEVALANCHE_NATURAL_VOICE_PROOF_OUTPUT || ".creator/natural-voice-proof")
async function verify(file: string, bytes: number, digest: string): Promise<boolean> {
  try {
    if ((await stat(file)).size !== bytes) return false
    const hash = createHash("sha256")
    for await (const chunk of createReadStream(file)) hash.update(chunk)
    return hash.digest("hex") === digest
  } catch { return false }
}
for (const asset of CODEVALANCHE_NATURAL_VOICE_ASSETS) {
  const file = path.join(assetsRoot, ...asset.relativePath.split("/"))
  if (await verify(file, asset.bytes, asset.sha256)) continue
  if (!args.includes("--download")) throw new Error(`Missing or invalid pinned proof asset: ${asset.relativePath}`)
  await mkdir(path.dirname(file), { recursive: true })
  const temporary = `${file}.part`
  const response = await fetch(asset.url, { signal: AbortSignal.timeout(600_000) })
  if (!response.ok || !response.body) throw new Error(`Proof asset download failed: ${asset.relativePath}`)
  const handle = await open(temporary, "w")
  let bytes = 0
  try {
    for await (const chunk of response.body) {
      bytes += chunk.byteLength
      if (bytes > asset.bytes) throw new Error(`Oversized proof asset: ${asset.relativePath}`)
      await handle.writeFile(chunk)
    }
  } finally { await handle.close() }
  assert.ok(await verify(temporary, asset.bytes, asset.sha256), `Proof asset hash: ${asset.relativePath}`)
  await rename(temporary, file)
}
await mkdir(outputRoot, { recursive: true })
const started = performance.now()
const runtime = await createCodevalancheNaturalVoiceRuntime({ assetsRoot, threads: 4 })
const loadMs = performance.now() - started
const voices: Record<string, unknown>[] = []
try {
  for (const voiceId of ["F1", "M1"] as const) {
    const start = performance.now()
    const wav = Buffer.from(await runtime.synthesize({ text: "Sure. Let's take this one step at a time.", voiceId, rate: 1 }))
    assert.equal(wav.toString("ascii", 0, 4), "RIFF")
    assert.equal(wav.readUInt32LE(4), wav.length - 8)
    assert.equal(wav.readUInt32LE(24), 44_100)
    assert.equal(wav.readUInt16LE(22), 1)
    assert.equal(wav.readUInt16LE(34), 16)
    assert.ok(wav.subarray(44).some(byte => byte !== 0))
    const row = { voiceId, generationMs: Math.round(performance.now() - start), audioMs: Math.round((wav.length - 44) / 88_200 * 1000) }
    voices.push(row)
    await writeFile(path.join(outputRoot, `${voiceId}.wav`), wav)
  }
} finally { await runtime.dispose() }
const result = { platform: process.platform, arch: process.arch, node: process.version, loadMs: Math.round(loadMs), provider: "CPUExecutionProvider", voices, verdict: "PASS", limits: "Inference proof only; live microphone conversation and perceived naturalness are separate checks." }
await writeFile(path.join(outputRoot, "result.json"), JSON.stringify(result, null, 2))
console.log(JSON.stringify(result))
