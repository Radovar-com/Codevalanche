/**
 * The FN-4a audio corpus for fn4a-voice-differential.rs (put back 11 Nov 2026:
 * the first generator went with the Node voice runtime in 515141478).
 * No microphone, no user data: deterministic signals, plus the Windows voices
 * when the machine has any (tests/voice/fn4a-voice-windows-corpus.ps1).
 *
 *   node tests/voice/fn4a-voice-generate-corpus.mts
 */
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { resolveCodevalancheWindowsSystemExecutable } from "../../lib/desktop/codevalancheWindowsExecutablePaths.ts"

const out = path.resolve(process.env.FN4A_CORPUS_OUT || "scratchpad/fn4a-voice-corpus")
mkdirSync(out, { recursive: true })
const RATE = 16000

function wav(samples: Float32Array): Buffer {
  const data = Buffer.alloc(samples.length * 2)
  samples.forEach((value, index) => data.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(value * 32767))), index * 2))
  const header = Buffer.alloc(44)
  header.write("RIFF", 0, "ascii"); header.writeUInt32LE(36 + data.length, 4); header.write("WAVE", 8, "ascii")
  header.write("fmt ", 12, "ascii"); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22)
  header.writeUInt32LE(RATE, 24); header.writeUInt32LE(RATE * 2, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34)
  header.write("data", 36, "ascii"); header.writeUInt32LE(data.length, 40)
  return Buffer.concat([header, data])
}

function noise(seed: number) {
  let state = seed
  return () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 4294967296 * 2 - 1 }
}

/** Syllable-like voiced bursts over a quiet floor: speech the detector should keep. */
function voiced(seed: number, syllables: number, pitch: number): Float32Array {
  const random = noise(seed)
  const samples = new Float32Array(RATE * 3)
  for (let i = 0; i < samples.length; i++) samples[i] = random() * 0.004
  const start = Math.round(RATE * 0.6)
  for (let s = 0; s < syllables; s++) {
    const from = start + s * Math.round(RATE * 0.22), length = Math.round(RATE * 0.16)
    for (let i = 0; i < length && from + i < samples.length; i++) {
      const t = i / RATE, envelope = Math.sin(Math.PI * i / length)
      const f0 = pitch * (1 + 0.05 * Math.sin(2 * Math.PI * 3 * t + s))
      let value = 0
      for (let h = 1; h <= 6; h++) value += Math.sin(2 * Math.PI * f0 * h * t) / h
      samples[from + i] += 0.25 * envelope * value
    }
  }
  return samples
}

const manifest: Record<string, unknown>[] = []
const add = (name: string, samples: Float32Array, extra: Record<string, unknown>) => {
  const file = path.join(out, `${name}.wav`)
  writeFileSync(file, wav(samples))
  manifest.push({ name, wav: file, sampleRate: RATE, ...extra })
}
add("voiced-short", voiced(7, 4, 120), { language: "auto", engine: "deterministic-signal" })
add("voiced-long", voiced(11, 9, 210), { language: "auto", engine: "deterministic-signal" })
add("silence", new Float32Array(RATE * 3), { language: "auto", engine: "deterministic-signal" })
const random = noise(99)
add("noise", Float32Array.from({ length: RATE * 3 }, () => random() * 0.04), { language: "auto", engine: "deterministic-signal" })

if (process.platform === "win32") {
  const source = readFileSync("tests/voice/fn4a-voice-windows-corpus.ps1", "utf8")
  const encoded = Buffer.from(source, "utf16le").toString("base64")
  const windows = JSON.parse(execFileSync(resolveCodevalancheWindowsSystemExecutable("powershell.exe"), ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], { env: { ...process.env, FN4A_CORPUS_OUT: out }, encoding: "utf8" }))
  manifest.push(...(Array.isArray(windows) ? windows : [windows]))
}
for (const clip of manifest) clip.sha256 = createHash("sha256").update(readFileSync(clip.wav as string)).digest("hex")
writeFileSync(path.join(out, "manifest.json"), JSON.stringify(manifest, null, 2))
console.log(JSON.stringify({ out, clips: manifest.length }))
