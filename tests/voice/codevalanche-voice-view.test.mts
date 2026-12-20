import assert from "node:assert/strict"
import test from "node:test"
import { buildSync } from "esbuild"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { CODEVALANCHE_VOICE_CONVERSATION_IDLE_STATE as idle, CODEVALANCHE_VOICE_MAX_PENDING_TRANSCRIPTIONS as limit } from "../../lib/codevalanche/voice/codevalancheVoiceConversation.ts"
import { CODEVALANCHE_VOICE_MODEL_VARIANTS, type CodevalancheVoiceStatusPayload } from "../../lib/codevalanche/voice/codevalancheVoiceModelCatalog.ts"
import { selectVoiceModeView } from "../../app/studio/_components/useCodevalancheVoiceModeView.ts"
import {
  buildCodevalancheVoiceEngineView, describeCodevalancheVoiceStatusLine, summarizeCodevalancheVoiceInstalledEngines,
} from "../../app/studio/settings/_components/codevalancheDesktopSettingsVoiceSectionModel.ts"

test("reading voice preferences does not pull in the conversation reducer or live decoder", () => {
  const { metafile } = buildSync({
    entryPoints: ["app/studio/_components/codevalancheVoiceModePreferences.ts"],
    bundle: true, write: false, metafile: true, platform: "browser", packages: "external",
  })
  const inputs = Object.keys(metafile.inputs).map(path => path.split("/").at(-1))
  assert.ok(inputs.includes("codevalancheVoiceConversationOptions.ts"))
  assert.ok(!inputs.includes("codevalancheVoiceConversation.ts"))
  assert.ok(!inputs.includes("codevalancheVoiceLiveDictation.ts"))
})

test("one catalog projection supplies both the installed engines and the ready line", () => {
  const variant = CODEVALANCHE_VOICE_MODEL_VARIANTS[0]!
  let reads = 0
  const status: CodevalancheVoiceStatusPayload = {
    ok: true, available: true, engineLabel: null, engineKind: "local", unavailableReason: null,
    variants: [{ ...variant, get summary() { reads++; return variant.summary } }],
    activeModelId: variant.id, providerRouteAvailable: false, jobs: [],
    installed: [variant.id, "withdrawn"].map(modelId => ({ modelId, sizeBytes: 120, installedAt: "2026-03-02" })),
  }
  const view = buildCodevalancheVoiceEngineView(status, "local")
  assert.equal(reads, 1)
  assert.deepEqual(view.installedSummary, summarizeCodevalancheVoiceInstalledEngines(status))
  assert.deepEqual(view.statusLine, describeCodevalancheVoiceStatusLine({ status, route: "local" }))
  assert.equal(view.installedSummary.rows[0]?.label, view.rows[0]?.variant.label)
  assert.equal(view.installedSummary.rows[1]?.label, "withdrawn")
  assert.equal(buildCodevalancheVoiceEngineView(null, "local").statusLine, null)
})

test("only visible transitions replace a voice snapshot, including interruption, preview, refusal and backlog", () => {
  const state = { ...idle, phase: "speaking" as const }
  const speaking = selectVoiceModeView(state)
  for (let loudFrames = 0; loudFrames < 50; loudFrames++) {
    assert.equal(selectVoiceModeView({ ...state, loudFrames }, speaking), speaking)
  }
  const active = { ...state, playbackStarted: true }
  const playing = selectVoiceModeView(active, speaking)
  assert.equal(playing.playbackStarted, true)
  assert.equal(selectVoiceModeView({ ...active, ducked: true }, playing).ducked, true)
  assert.equal(selectVoiceModeView({ ...active, cue: "playing" }, playing).cuePlaying, true)
  assert.equal(selectVoiceModeView({ ...active, lastRefusal: "transcription-failed" }, playing).refusal, "transcription-failed")
  assert.equal(selectVoiceModeView({ ...active, pendingTranscriptions: limit }, playing).transcriptionBacklog, true)
  const listening = { ...active, phase: "listening" as const }
  const heard = selectVoiceModeView(listening, playing)
  assert.equal(heard.playbackStarted, false)
  const utterance = { frames: [], speechFrames: 1, trimTo: null }
  const hearing = selectVoiceModeView({ ...listening, utterance }, heard)
  assert.equal(hearing.hearing, true)
  const preview = { ...utterance, pausePreview: "pause", partialText: "partial", liveText: "live" }
  assert.equal(selectVoiceModeView({ ...listening, utterance: preview }, hearing).partialTranscript, "live")
  assert.equal(selectVoiceModeView({ ...idle, phase: "transcribing" }, hearing).hearing, true)
})

test("the mounted voice view expires only the submitted words and keeps the pending utterance", async t => {
  const script = await buildCodevalancheChromiumBundle({ entry: `
    import React from "react"
    import {createRoot} from "react-dom/client"
    import {useCodevalancheVoiceModeView} from "@/app/studio/_components/useCodevalancheVoiceModeView"
    import {CODEVALANCHE_VOICE_MODE_HANDED_HOLD_MS} from "@/app/studio/_components/codevalancheVoiceModeContract"
    function App() {
      const {setSubmissions, submissions, pendingUtterances} = useCodevalancheVoiceModeView()
      window.submit = () => {
        setSubmissions([{text:"first", handedAt:Date.now()}, {text:"second", handedAt:null}])
        return CODEVALANCHE_VOICE_MODE_HANDED_HOLD_MS
      }
      window.__ready = true
      return <output>{submissions.length + "/" + pendingUtterances.join(",")}</output>
    }
    createRoot(document.getElementById("root")).render(<App/>)
  ` })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, { fakeClock: true })
  const delay = await page.evaluate<number>("window.submit()")
  await page.getByText("2/second").waitFor({ timeout: 4000 })
  await page.clock.runFor(delay)
  await page.getByText("1/second").waitFor({ timeout: 4000 })
  assert.deepEqual(errors, [])
})
