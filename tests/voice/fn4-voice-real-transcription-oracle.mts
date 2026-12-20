/** Test-only oracle: the unchanged product transcriber uses its real HTTP client. */
import { createInterface } from "node:readline"
import { readFile } from "node:fs/promises"
import { performance } from "node:perf_hooks"
import path from "node:path"

const root = process.env.FN4_TEST_ROOT
if (!root || !path.isAbsolute(root)) throw new Error("Set FN4_TEST_ROOT to generated profiles")
process.env.NODE_ENV = "test"
process.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR = path.join(root, "real-transcription-reference-profile")
process.env.CODEVALANCHE_WORKSPACE_ROOT = path.join(root, "real-transcription-reference-workspaces")
process.env.CODEVALANCHE_DESKTOP_USAGE_STORE_PATH = path.join(root, "real-transcription-reference-usage.json")
const { transcribeWithCodevalancheVoiceOpenAiCompatible, CodevalancheVoiceTranscriptionError } =
  await import("../../lib/codevalanche/voice/codevalancheVoiceOpenAiCompatibleTranscriber.ts")
const { CODEVALANCHE_VOICE_DEFAULT_VOCABULARY_HINT } =
  await import("../../lib/codevalanche/voice/codevalancheVoiceTranscriptionContract.ts")
const { buildCodevalancheVoiceLiveDecoding, readCodevalancheVoiceLiveTranscribeRequest, composeCodevalancheVoiceDecoderPrompt } =
  await import("../../lib/codevalanche/voice/codevalancheVoiceLiveTranscribeRequest.ts")

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  try {
    const input = JSON.parse(line)
    if (input.op === "close") {
      process.stdout.write('{"ok":true}\n')
      break
    }
    if (input.op === "defaults") {
      const live = readCodevalancheVoiceLiveTranscribeRequest(() => null)
      process.stdout.write(JSON.stringify({ ok: true, live,
        decoding: buildCodevalancheVoiceLiveDecoding(live, 3840) ?? null,
        vocabularyHint: composeCodevalancheVoiceDecoderPrompt(CODEVALANCHE_VOICE_DEFAULT_VOCABULARY_HINT, live.contextPrompt),
      }) + "\n")
      continue
    }
    if (input.op !== "transcribe" || !path.isAbsolute(input.wav)) throw new Error("Explicit WAV required")
    const wav = new Uint8Array(await readFile(input.wav))
    const started = performance.now()
    let status: number, body: unknown
    try {
      const transcript = await transcribeWithCodevalancheVoiceOpenAiCompatible(input.target, {
        clip: { wav, sampleRate: 16_000, durationMs: input.durationMs },
        languageTag: input.languageTag,
        vocabularyHint: input.vocabularyHint,
      })
      status = 200
      body = { ok: true, ...transcript }
    } catch (error) {
      if (!(error instanceof CodevalancheVoiceTranscriptionError)) throw error
      status = 502
      body = { ok: false, error: error.message, reason: error.kind }
    }
    process.stdout.write(JSON.stringify({ ok: true, status, body, elapsedMs: performance.now() - started }) + "\n")
  } catch (error) {
    // No private target URL, raw transcript, path or stack in the error channel.
    process.stdout.write(JSON.stringify({ ok: false, errorKind: (error as Error).name }) + "\n")
  }
}
