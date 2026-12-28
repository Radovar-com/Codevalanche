import { readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"

const output = "lib/generated/contracts/workspace-routes/neural-replies.ts"
const root = "desktop/native/rust/codevalanche-conversations/src/"

function extract(source, pattern) {
  const match = pattern.exec(source)
  if (!match) throw Error("voiceprint contract changed: " + pattern)
  return match.slice(1).map(value => Number(value.replaceAll("_", "")))
}

function renderVoiceReadings(read, neural) {
  const natural = read(root + "voice/natural.rs")
  extract(read(root + "routes.rs"), /RouteId::VoiceSynthesis,path:"\/api\/codevalanche-desktop\/voice\/synthesis",methods:&\["GET", "POST"\]/)
  extract(read(root + "voice/replies.rs"), /Failure \{ ok: Flag<false> => "ok", error: String => "error"/)
  extract(natural, /if request\.method == "GET" \{\s*return self\s*\.status\(\)/)
  extract(natural, /downloaded: u64,/)
  extract(natural, /fn total\(&self\) -> u64/)
  extract(natural, /\(completed \+ bytes\.min\(asset\.bytes\)\)\.min\(self\.total\(\)\)/)
  extract(natural, /downloaded_bytes: if state\.phase == "ready" \{ self\.total\(\) \} else if state\.phase == "missing" \{ 0 \} else \{ state\.downloaded \},\s*total_bytes: self\.total\(\),\s*error: if state\.phase == "failed" \{ state\.error\.clone\(\) \} else \{ None \},\s*voices: if state\.phase == "ready" \{ serde_json::from_value\(catalog::voices\(\)\)\? \} else \{ vec!\[\] \}/)
  const phases = [...new Set([...natural.matchAll(/state\.phase\s*=\s*"([^"]+)"/g)].map(m => m[1]))].sort()
  if (phases.join() !== "downloading,failed,missing,ready") throw Error("changed natural voice states")
  const catalog = read(root + "voice/catalog.rs")
  const found = /pub fn voices\(\) -> Value \{\s*serde_json::json!\((\[[^\n]+\])\)/.exec(catalog)
  if (!found) throw Error("missing natural voices")
  const ids = JSON.parse(found[1]).map(row => {
    if (![row.id, row.displayName, row.language].every(s => typeof s === "string" && s.trim())) throw Error("changed voice descriptor")
    return row.id
  })
  if (!ids.length || new Set(ids).size !== ids.length) throw Error("invalid natural voice ids")
  extract(neural, /let sequence = request\["sequence"\]\s*\.as_u64\(\)/)
  extract(neural, /Activity::Analyze\(Score \{ ok: Flag, sequence, probability \}\)/)
  const score = read("desktop/native/rust/codevalanche-voice/src/neural.rs")
  extract(score, /let mut probability: Option<f64> = None;/)
  const [floor, ceiling] = extract(score, /score\.clamp\(([\d.]+), ([\d.]+)\)/)
  if (!Number.isFinite(floor) || !Number.isFinite(ceiling) || floor >= ceiling) throw Error("changed neural probability range")
  return `function voiceReply(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return (proto === null || proto === Object.prototype) && Object.values(Object.getOwnPropertyDescriptors(value))
    .every(field => field.enumerable && "value" in field)
}

const naturalVoiceIds: readonly string[] = ${JSON.stringify(ids)}
const naturalVoiceStates = ${JSON.stringify(phases)} as const

export function readNaturalVoiceStatus(value: unknown): (Status & { readonly state: typeof naturalVoiceStates[number] }) | null {
  if (!voiceReply(value) || value.ok !== true || "errorCode" in value || "reason" in value || "code" in value) return null
  const { downloadedBytes, totalBytes, error, voices } = value
  const state = naturalVoiceStates.find(phase => value.state === phase)
  if (!state || typeof downloadedBytes !== "number" || !Number.isSafeInteger(downloadedBytes) || downloadedBytes < 0
    || typeof totalBytes !== "number" || !Number.isSafeInteger(totalBytes) || downloadedBytes > totalBytes
    || (state === "missing" && downloadedBytes !== 0) || (state === "ready" && downloadedBytes !== totalBytes)
    || !(error === null || typeof error === "string")
    || (state === "failed" ? !error?.trim() : error !== null)
    || !Array.isArray(voices) || voices.length !== (state === "ready" ? naturalVoiceIds.length : 0)) return null
  const remaining = new Set(naturalVoiceIds)
  const rows: Status["voices"][number][] = []
  for (const voice of voices) {
    if (!voiceReply(voice)) return null
    const { id, displayName, language } = voice
    if (typeof id !== "string" || !remaining.delete(id) || typeof displayName !== "string" || !displayName.trim()
      || typeof language !== "string" || !language.trim()) return null
    rows.push({ id, displayName, language })
  }
  return { ok: true, state, downloadedBytes, totalBytes, error, voices: rows } as const satisfies Status
}

export function readNaturalVoiceFailure(value: unknown) {
  if (!voiceReply(value) || value.ok !== false || "state" in value || "voices" in value ||
      ("errorCode" in value && typeof value.errorCode !== "string")) return undefined
  return typeof value.error === "string" ? value.error : undefined
}

export function readMediaFocus(value: unknown): Extract<VoiceReplies["Activity"], { supported: boolean }>["supported"] | null {
  // Older hosts can report support without an ok member.
  return voiceReply(value) && typeof value.supported === "boolean" ? value.supported : null
}

export function readNeuralActivity(value: unknown, sentSequence: Score["sequence"]): Pick<Score, "probability"> | null {
  if (!voiceReply(value) || value.ok !== true || "error" in value || "errorCode" in value || "reason" in value || "code" in value
    || !Number.isSafeInteger(sentSequence) || sentSequence < 0 || value.sequence !== sentSequence) return null
  const { probability } = value
  // A batch can end before the first full model window.
  if (probability === null) return { probability }
  if (typeof probability !== "number" || !Number.isFinite(probability) || probability < ${floor} || probability > ${ceiling}) return null
  return { probability }
}
`
}

function renderDictationReplies(transcription) {
  extract(transcription, /pub fn handle\(\s*engine: &EngineHost,\s*ctx: &Context,\s*request: &Request<'_>,\s*cancelled: &AtomicBool,\s*owners: &VoiceOwners<'_>,\s*\) -> Result<Response> \{/)
  const availability = /fn availability\(resolved: TargetResolution\) -> Availability \{([\s\S]*?)\n\}/.exec(transcription)?.[1]
  if (!availability) throw Error("missing voice availability")
  extract(availability, /let destination = if engine == "local" \{\s*Some\("local"\)/)
  const list = /provider_id\s*\.as_deref\(\)\s*\.filter\(\|p\| (\[[^\]]+\])\.contains\(p\)\)/.exec(availability)
  if (!list) throw Error("missing transcription recipients")
  const recipients = JSON.parse(list[1])
  if (!recipients.length || recipients.some(id => typeof id !== "string" || !id.trim() || id === "local")
    || new Set(recipients).size !== recipients.length) throw Error("invalid transcription recipients")
  extract(availability, /ok: Flag, available: Flag, engine, destination: destination\.map\(str::to_owned\),\s*provider_id, label: target\.label, starts_on_demand: false/)
  extract(availability, /engine: "local"\.into\(\), provider_id: None,\s*label, destination: Some\("local"\.into\(\)\), starts_on_demand: true/)
  extract(availability, /engine: \(\), label: \(\), destination: \(\), reason: message, reason_code: code/)
  extract(transcription, /fn fail\(message: &str, reason: Option<&str>, status: u16\) -> Result<Response> \{\s*TranscribePost::Failed\(Refused \{ ok: Flag, error: message\.into\(\), reason: reason\.map\(str::to_owned\) \}\)\.send\(status\)/)
  const [success] = extract(transcription, /if request\.method == "GET" \{\s*let target = engine\.resolve\(ctx, &selection\(&query\), false, cancelled, owners\)\?;\s*return TranscribeGet::Probe\(availability\(target\)\)\.send\((\d+)\);/)
  extract(transcription, /if request\.method != "POST" \{\s*return Err\(Error::new\(405,/)
  extract(transcription, /if body\["action"\] != "transcribe"/)
  const [words] = extract(transcription, /processing_ms: live\.purpose\.is_some\(\)\.then_some\(processing_ms\),\s*\}\)\.send\((\d+)\)/)
  const [silent] = extract(transcription, /if live\.purpose\.is_some\(\) && error\.kind == "empty" => TranscribePost::Words\(Transcript \{\s*ok: Flag, text: String::new\(\), detected_language: None, engine: target\.label,\s*confidence: None, no_speech: None, avg_logprob: None, processing_ms: Some\(processing_ms\), segments: None, words: None,\s*\}\)\.send\((\d+)\)/)
  const [legacyEmpty] = extract(transcription, /Err\(error\) => fail\(&error\.message, Some\(&error\.kind\), (\d+)\)/)
  if (success !== 200 || words !== success || silent !== success || legacyEmpty !== 502) throw Error("changed transcription HTTP status")
  return `const transcriptionRecipients = ${JSON.stringify(recipients)} as const

export type TranscriptionRecipient = typeof transcriptionRecipients[number]
export function isTranscriptionRecipient(value: unknown): value is TranscriptionRecipient {
  return transcriptionRecipients.some(recipient => recipient === value)
}

type TranscriptionHttp = { readonly ok: boolean; readonly status: number }
export function isTranscriptionSuccess(response: TranscriptionHttp) {
  return response.ok === true && response.status === ${success}
}

export function readDictationRefusal(response: TranscriptionHttp, value: unknown) {
  if (!voiceReply(value) || ("ok" in value && value.ok !== false) || "text" in value || "warm" in value
    || "available" in value || ("reason" in value && typeof value.reason !== "string")
    || ("error" in value && typeof value.error !== "string") || ("code" in value && typeof value.code !== "string")
    || ("errorCode" in value && typeof value.errorCode !== "string")) return null
  const { error, reason, code, errorCode } = value
  // Only the legacy decoder failure can mean silence. Other failures must stay visible.
  if (reason === "empty" && (response.ok !== false || response.status !== ${legacyEmpty}
    || code !== undefined || errorCode !== undefined)) return null
  return {
    ...(typeof error === "string" ? { error } : {}),
    ...(typeof reason === "string" ? { reason } : {}),
    ...(typeof code === "string" ? { code } : {}),
    ...(typeof errorCode === "string" ? { errorCode } : {}),
  }
}

export function readTranscriptionAvailability(value: unknown) {
  if (!voiceReply(value) || ("ok" in value && value.ok !== true) || "text" in value || "warm" in value
    || "error" in value || "code" in value || "errorCode" in value) return null
  const { available, engine, providerId, label, destination, startsOnDemand, reason, reasonCode } = value
  if (available === true) {
    if ("reason" in value || "reasonCode" in value || (label != null && typeof label !== "string")
      || (startsOnDemand !== undefined && typeof startsOnDemand !== "boolean")) return null
    const name: Probe["label"] | null = typeof label === "string" ? label : null
    if (engine === "local" && providerId == null && (destination === undefined || destination === "local")) {
      return { available: true, engine, providerId: null, label: name } as const
    }
    if (engine !== "provider" || !isTranscriptionRecipient(providerId)
      || (destination !== undefined && destination !== providerId) || startsOnDemand === true) return null
    return { available: true, engine, providerId, label: name } as const
  }
  if (available !== false || engine != null || providerId != null || destination != null || label != null
    || startsOnDemand !== undefined || (reason != null && typeof reason !== "string")
    || (reasonCode != null && typeof reasonCode !== "string")) return null
  return { available: false, reason: typeof reason === "string" ? reason : null,
    reasonCode: typeof reasonCode === "string" ? reasonCode : null } as const
}
`
}

export function renderNeuralReplies(read) {
  extract(read(root + "http.rs"), /value\["errorCode"\] = serde_json::Value::String\(error\.code\)/)
  const transcription = read(root + "voice/transcription.rs")
  extract(read(root + "routes.rs"), /RouteId::VoiceTranscribe,path:"\/api\/codevalanche-desktop\/voice\/transcribe",methods:&\["GET", "POST"\]/)
  extract(transcription, /ok: Flag, text: transcript\.text, detected_language: transcript\.detected_language, engine: transcript\.engine,/)
  extract(transcription, /confidence: transcript\.detected_language_confidence,\s*no_speech: transcript\.no_speech_probability, avg_logprob: transcript\.avg_logprob,/)
  const sources = read("desktop/native/rust/codevalanche-voice/src/transcription.rs")
  const [low, high] = extract(sources, /payload\.no_speech_probability = value[^;]*?\(([0-9.]+)\.\.=([0-9.]+)\)\.contains\(v\)/)
  const contract = read(root + "voice/contract.rs")
  const speaker = read("desktop/native/rust/codevalanche-voice/src/speaker.rs")
  const neural = read(root + "voice/neural.rs")
  extract(read(root + "routes.rs"), /RouteId::VoiceActivity,path:"\/api\/codevalanche-desktop\/voice\/activity",methods:&\["POST"\]/)
  const [min, max] = extract(contract, /if value\["action"\] == "voiceprint" \{\s+return match value\["milliseconds"\]\s+\.as_f64\(\)\s+\.filter\(\|n\| n\.fract\(\) == 0\. && \(([\d_]+)\.0\.\.=([\d_]+)\.0\)\.contains\(n\)\)/)
  extract(contract, /"action":"voiceprint","sessionId":id,"milliseconds":milliseconds as u64/)
  extract(neural, /Print \{ ok: Flag, speech_ms: print\.speech_ms, level: print\.level, embedding: print\.embedding \}/)
  extract(neural, /Silent \{ ok: Flag, speech_ms: 0, embedding: \(\) \}/)
  const [size] = extract(speaker, /const SPEAKER_DIMENSIONS: usize = ([\d_]+);/)
  const [seconds] = extract(speaker, /const SPEAKER_MAX_SAMPLES: usize = ([\d_]+) \* SPEAKER_RATE;/)
  const [fraction] = extract(speaker, /const SPEAKER_MIN_SPEECH_SAMPLES: usize = SPEAKER_RATE \/ ([\d_]+);/)
  const [rate] = extract(speaker, /const SPEAKER_RATE: usize = ([\d_]+);/)
  const [samplesPerMs] = extract(neural, /request\["milliseconds"\].*as usize \* (\d+);/)
  if (samplesPerMs * 1000 !== rate || !fraction || !size || min > max) throw Error("voiceprint units")
  extract(speaker, /speech_ms: \(speech\.len\(\) \* 1000 \/ SPEAKER_RATE\) as u32/)
  extract(speaker, /embedding: raw\.iter\(\)\.map\(\|v\| \(\*v as f64 \/ norm\) as f32\)/)
  return `// Generated by scripts/contracts/generate-neural-replies.mjs. Do not edit.
import type { VoiceReplies } from "../native-voice.ts"
export { voiceWavType } from "../native-voice.ts"

type Words = Extract<VoiceReplies["TranscribePost"], { text: string }>
type Score = Extract<VoiceReplies["Activity"], { sequence: number }>
type Status = Extract<VoiceReplies["SynthesisGet"] | VoiceReplies["SynthesisPost"], { state: string }>
type Probe = Extract<VoiceReplies["TranscribeGet"] | VoiceReplies["TranscribePost"], { available: true }>

export function voiceprintRequest(sessionId: string, milliseconds: number) {
  return { action: "voiceprint", sessionId, milliseconds: Math.min(${max}, Math.max(${min}, Math.round(milliseconds))) }
}

export function readVoiceprint(body: unknown, requestedMs: number) {
  if (!body || typeof body !== "object" || Array.isArray(body) || !("ok" in body) || body.ok !== true
    || "error" in body || "code" in body || "errorCode" in body || !("embedding" in body) || !("speechMs" in body)) return null
  const { embedding, speechMs } = body
  const level = "level" in body ? body.level : null
  if (typeof speechMs !== "number" || !Number.isInteger(speechMs) || speechMs < ${Math.floor(1000 / fraction)}
    || !Number.isInteger(requestedMs) || speechMs > Math.min(${1000 * seconds}, requestedMs)) return null
  if (level != null && (typeof level !== "number" || !Number.isFinite(level) || level < 0 || level > 1)) return null
  if (!Array.isArray(embedding) || embedding.length !== ${size}
    || !embedding.every((x: unknown): x is number => typeof x === "number" && Number.isFinite(x))) return null
  // The speaker normalizes in f64 and rounds each component to f32.
  const normSquared = embedding.reduce((sum, x) => sum + x * x, 0)
  if (Math.abs(normSquared - 1) > 1e-5) return null
  return { embedding, speechMs, level: level ?? null } satisfies
    Pick<Extract<VoiceReplies["Activity"], { level: number }>, "embedding" | "speechMs"> & { level: number | null }
}
function finite(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

export function readTranscript(value: unknown): (Pick<Words, "ok" | "text" | "detectedLanguage"> & {
  [K in "detectedLanguageConfidence" | "noSpeechProbability" | "avgLogprob"]: NonNullable<Words[K]> | null
} & { engine: Words["engine"] | undefined }) | null {
  if (!voiceReply(value) || value.ok !== true || "available" in value || "warm" in value
    || "error" in value || "code" in value || "errorCode" in value || "reason" in value || !("text" in value) || typeof value.text !== "string") return null
  const language = "detectedLanguage" in value && typeof value.detectedLanguage === "string" ? value.detectedLanguage : null
  const silence = "noSpeechProbability" in value ? finite(value.noSpeechProbability) : null
  return {
    ok: true as const, text: value.text, detectedLanguage: language,
    detectedLanguageConfidence: language && "detectedLanguageConfidence" in value ? finite(value.detectedLanguageConfidence) : null,
    noSpeechProbability: silence !== null && silence >= ${low} && silence <= ${high} ? silence : null,
    avgLogprob: "avgLogprob" in value ? finite(value.avgLogprob) : null,
    engine: "engine" in value && typeof value.engine === "string" ? value.engine : undefined,
  }
}

export function isEmptyTranscript(value: unknown) {
  return voiceReply(value) && (!("ok" in value) || value.ok === false)
    && "reason" in value && value.reason === "empty" && !("text" in value)
}

${renderVoiceReadings(read, neural)}
${renderDictationReplies(transcription)}`
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const read = path => readFileSync(new URL("../../" + path, import.meta.url), "utf8").replaceAll("\r", "")
  const rendered = renderNeuralReplies(read)
  if (!process.argv.includes("--check")) writeFileSync(new URL("../../" + output, import.meta.url), rendered)
  else if (read(output) !== rendered) throw Error("stale " + output)
}
