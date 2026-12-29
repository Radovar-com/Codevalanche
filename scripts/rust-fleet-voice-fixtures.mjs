// The voice and speech-to-text tests run the real models, which are too large for the repository.
// A hosted part of the fleet downloads the ones its own test programs ask for. Every download is a public
// file at a fixed address, and its size and SHA-256 are checked by the script that fetches it.
import { spawnSync } from "node:child_process"
import path from "node:path"

const NATURAL_VOICE = ["tests/voice/fn4a-voice-download.mts"]
const SPEAKER_MODEL = ["tests/voice/fn4-voice-speaker-model.mts"]
const RECORDINGS = ["tests/voice/fn4a-voice-generate-corpus.mts"]

/** What each test program needs, by its name. */
const STEPS = {
  "fn4-voice-host": [NATURAL_VOICE, SPEAKER_MODEL],
  "fn4-voice-real-transcription": [["tests/voice/fn4-prepare-runtime-assets.ps1", "-WhisperOnly"]],
  "fn4a-voice-differential": [RECORDINGS],
  "fn4a-voice-native": [NATURAL_VOICE],
  "fn4a-voice-whisper": [RECORDINGS, ["tests/voice/fn4a-voice-download-whisper.mts"]],
}

/** The preparation steps for these test programs, each one once. */
export function rustFleetVoiceSteps(programs) {
  return [...new Set(programs.flatMap(name => STEPS[name] ?? []))]
}

/** Where the tests find what the steps left. */
export function rustFleetVoiceEnvironment(repoRoot) {
  return {
    CODEVALANCHE_NATURAL_VOICE_TEST_ASSETS: path.join(repoRoot, "scratchpad/fn4a-voice-assets"),
    FN4_ORT_LIBRARY: path.join(repoRoot, "node_modules/onnxruntime-node/bin/napi-v6/win32/x64/onnxruntime.dll"),
    FN4_SPEAKER_MODEL: path.join(repoRoot, "scratchpad/fn4-speaker-model/campplus.onnx"),
    FN4_VOICE_ASSETS: path.join(repoRoot, "scratchpad/fn4a-voice-assets"),
    FN4_WHISPER_TEST_RECEIPT: path.join(repoRoot, ".fn4-tools/whisper-test-receipt.json"),
  }
}

/** The public servers answer "503" now and then: a step that fails goes again after these pauses. */
const PAUSES_MS = [15_000, 60_000]
const pauseFor = ms => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) }

/**
 * Runs the steps. A file already there and checked is not fetched again, so a repeat costs only what is missing.
 * One that goes on failing is reported and leaves its tests to fail by name, never to be skipped.
 */
export function prepareRustFleetVoiceFixtures({ programs, repoRoot, env, node = process.execPath, spawn = spawnSync, pause = pauseFor }) {
  for (const [script, ...args] of rustFleetVoiceSteps(programs)) {
    const [command, commandArgs] = script.endsWith(".ps1")
      ? ["powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, ...args]]
      : [node, [script, ...args]]
    // Windows PowerShell finds its own modules; the list a newer PowerShell leaves here hides them.
    const own = Object.fromEntries(Object.entries(env).filter(([name]) => name.toLowerCase() !== "psmodulepath"))
    for (const wait of [...PAUSES_MS, null]) {
      const result = spawn(command, commandArgs, {
        cwd: repoRoot, encoding: "utf8", env: own, windowsHide: true, timeout: 20 * 60_000, maxBuffer: 16 * 1024 * 1024,
      })
      const detail = result.status === 0 ? "ready" : `FAILED\n${result.stderr || result.error}`
      console.error(`rust-fleet-gate: voice fixture ${script}: ${detail}`)
      // A step stopped by its time limit already had its twenty minutes.
      if (result.status === 0 || result.status === null || wait === null) break
      pause(wait)
    }
  }
}
