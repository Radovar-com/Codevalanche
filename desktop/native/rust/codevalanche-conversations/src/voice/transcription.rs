use super::{
    engine::EngineHost, text, transport::NativeTransport, TargetResolution, VoiceOwners,
};
use crate::{
    http::{Request, Response},
    Context, Error, Result,
};
use base64::Engine;
use codevalanche_voice::transcription::{self, Decoding, Request as AudioRequest};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use super::replies::{Availability, Available, Cold, Flag, Refused, TimedText, Transcript, TranscribeGet, TranscribePost, Unavailable, Warm};
static ACTIVE: AtomicUsize = AtomicUsize::new(0);
struct Admission;
impl Drop for Admission {
    fn drop(&mut self) {
        ACTIVE.fetch_sub(1, Ordering::AcqRel);
    }
}
fn fail(message: &str, reason: Option<&str>, status: u16) -> Result<Response> {
    TranscribePost::Failed(Refused { ok: Flag, error: message.into(), reason: reason.map(str::to_owned) }).send(status)
}
fn selection(body: &Value) -> Value {
    let route = text(body, "route").trim();
    let model = text(body, "modelId").trim();
    if !route.is_empty() {
        let route = match route {
            "local" | "groq" | "openai" => route,
            "provider" => "openai",
            _ => "local",
        };
        let fallback = match body.get("fallback") {
            Some(Value::Bool(v)) => *v,
            Some(Value::String(v)) if v == "1" || v == "true" => true,
            _ => false,
        };
        json!({"route":route,"cloudFallback":fallback,"cloudFallbackTo":super::engine::cloud_recipient(&body["fallbackTo"]),"modelId":model})
    } else {
        let pref = text(body, "preference").trim();
        json!({"preference":if ["local","provider","auto"].contains(&pref){pref}else{"auto"},"modelId":model})
    }
}
fn availability(resolved: TargetResolution) -> Availability {
    match resolved {
        TargetResolution::Available {
            target,
            engine,
            provider_id,
        } => {
            let destination = if engine == "local" {
                Some("local")
            } else {
                provider_id
                    .as_deref()
                    .filter(|p| ["groq", "openai"].contains(p))
            };
            Availability::Yes(Available {
                ok: Flag, available: Flag, engine, destination: destination.map(str::to_owned),
                provider_id, label: target.label, starts_on_demand: false, raw_wav: None,
            })
        }
        TargetResolution::Unavailable {
            starts_on_demand: Some((_, label)),
            ..
        } => {
            Availability::Yes(Available {
                ok: Flag, available: Flag, engine: "local".into(), provider_id: None,
                label, destination: Some("local".into()), starts_on_demand: true, raw_wav: None,
            })
        }
        TargetResolution::Unavailable { message, code, .. } => {
            Availability::No(Unavailable {
                ok: Flag, available: Flag, engine: (), label: (), destination: (), reason: message, reason_code: code,
            })
        }
    }
}
fn decode(source: &str) -> Option<Vec<u8>> {
    if source.is_empty() || source.len() > 1_281_000 {
        return None;
    }
    let padding = source.bytes().rev().take_while(|b| *b == b'=').count();
    if padding > 2
        || !source[..source.len() - padding]
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/')
    {
        return None;
    }
    let decoder = base64::engine::GeneralPurpose::new(
        &base64::alphabet::STANDARD,
        base64::engine::GeneralPurposeConfig::new()
            .with_decode_allow_trailing_bits(true)
            .with_decode_padding_mode(base64::engine::DecodePaddingMode::Indifferent),
    );
    let mut source = source.trim_end_matches('=');
    if source.len() % 4 == 1 {
        source = &source[..source.len() - 1]
    }
    decoder.decode(source).ok()
}
/// The jargon seeded into every request (`CODEVALANCHE_VOICE_DEFAULT_VOCABULARY_HINT`).
const VOCABULARY_HINT: &str = "Codevalanche, commit, pull request, merge, deploy, staging, endpoint, repository, branch, TypeScript, API, workspace, refactor";

/// What the page asks of one clip beyond "transcribe it" (`codevalancheVoiceLiveTranscribeRequest.ts`).
///
/// THE LINK THAT WAS MISSING (11 Nov 2026). The page has sent these fields
/// since live dictation shipped, and the route that read them was the Node one,
/// deleted when transcription moved here. This route then built every request
/// with no decoding options and the fixed vocabulary: a preview paid the full
/// encoder and whisper's silent re-decodes, the words already dictated never
/// reached the decoder as context, and nobody could ask which language was
/// heard, because the plain reply the engine was always asked for names none
/// (measured on whisper-server 1.9.2: `json` returns the text and nothing
/// else; `verbose_json` returns the language and its probability, for one more
/// encoder pass). Anything unrecognised is absent, so a malformed field
/// degrades to a batch decode.
struct Live {
    purpose: Option<&'static str>,
    reduced_context: bool,
    detect_language: bool,
    full_quality: bool,
    context_prompt: Option<String>,
}
impl Live {
    fn read(body: &Value) -> Self {
        let field = |name: &str| body[name].as_str().unwrap_or("").trim_matches(super::contract::js_space);
        Self {
            purpose: match field("purpose") {
                "interim" => Some("interim"),
                "final" => Some("final"),
                _ => None,
            },
            reduced_context: field("reducedContext") == "1",
            detect_language: field("detectLanguage") == "1",
            full_quality: field("decode") == "full",
            context_prompt: context_prompt(body["contextPrompt"].as_str()),
        }
    }
    /// The decoder knobs for this clip; only the engine on this computer ever
    /// receives them (`prepare` enforces that). `None` for a batch clip that
    /// asks for nothing, so its request is byte for byte the one built before.
    /// A batch clip may still ask which language it heard: that alone makes
    /// the reply verbose, and changes nothing else about the decode.
    fn decoding(&self, duration_ms: f64) -> Option<Decoding> {
        let format = |verbose: bool| Some(if verbose { "verbose_json" } else { "json" }.to_owned());
        if self.purpose.is_none() {
            return self.detect_language.then(|| Decoding {
                response_format: format(true),
                audio_ctx: None,
                temperature_increment: None,
            });
        }
        Some(Decoding {
            response_format: format(self.detect_language),
            audio_ctx: (self.reduced_context && !self.full_quality)
                .then(|| live_audio_ctx(duration_ms))
                .flatten(),
            temperature_increment: (!self.full_quality).then_some(0.),
        })
    }
    /// Vocabulary first, then the person's own last words, which whisper reads as "what came before".
    /// The vocabulary always closes with a full stop: whisper copies the prompt's punctuation, and
    /// a bare list taught it to leave finished sentences unclosed, so voice mode waited the longer
    /// hesitation pause after every turn (27 Nov 2026: a finished turn went out at 1.2 s, with the
    /// full stop at 0.7 s; `codevalancheVoiceTurnEnd.ts`).
    fn prompt(&self) -> String {
        match &self.context_prompt {
            Some(context) => format!("{VOCABULARY_HINT}. {context}"),
            None => format!("{VOCABULARY_HINT}."),
        }
    }
}
/// The words already dictated, as decoder context: control characters out,
/// whitespace collapsed, and only the tail kept (400 UTF-16 units, as the page
/// counts them): the end of what was said is what the next phrase continues.
fn context_prompt(raw: Option<&str>) -> Option<String> {
    let mut flat = String::new();
    let mut gap = false;
    for c in raw?.chars() {
        if matches!(c, '\u{0}'..='\u{1f}' | '\u{7f}'..='\u{9f}') || super::contract::js_space(c) {
            gap = true;
            continue;
        }
        if gap && !flat.is_empty() {
            flat.push(' ');
        }
        gap = false;
        flat.push(c);
    }
    if flat.is_empty() {
        return None;
    }
    let units: Vec<u16> = flat.encode_utf16().collect();
    if units.len() <= 400 {
        return Some(flat);
    }
    Some(
        String::from_utf16_lossy(&units[units.len() - 400..])
            .trim_start_matches(super::contract::js_space)
            .to_owned(),
    )
}
/// The clip-sized encoder context in 20 ms positions, or `None` when the full
/// window must be used: under 3.5 s a shortened encoder is unstable, it never
/// gets fewer than 500 positions, and from 1,500 on it is the full window.
fn live_audio_ctx(duration_ms: f64) -> Option<f64> {
    if !duration_ms.is_finite() || duration_ms < 3500. {
        return None;
    }
    let positions = ((duration_ms / 20.).ceil() + 64.).max(500.);
    (positions < 1500.).then_some(positions)
}
// An absent list is "unknown" to the page, never "no words".
fn timed_texts(found: Vec<transcription::TimedText>) -> Option<Vec<TimedText>> {
    (!found.is_empty()).then(|| found.into_iter()
        .map(|t| TimedText { start_ms: t.start_ms, end_ms: t.end_ms, text: t.text }).collect())
}
// Count PCM frames in this upload, not the duration of the entire project.
fn pcm_duration_ms(wav: &[u8]) -> Option<u32> {
    let mut chunks = wav.get(12..)?;
    let mut format = None;
    while chunks.len() >= 8 {
        let size = u32::from_le_bytes(chunks[4..8].try_into().ok()?) as usize;
        let data = chunks.get(8..)?.get(..size)?;
        match &chunks[..4] {
            b"fmt " if size >= 16 => {
                let channels = u16::from_le_bytes(data[2..4].try_into().ok()?);
                let rate = u32::from_le_bytes(data[4..8].try_into().ok()?);
                if data[..2] != [1, 0] || data[14..16] != [16, 0] || channels == 0 || rate == 0 {
                    return None;
                }
                format = Some((u64::from(rate), u64::from(channels) * 2));
            }
            b"data" => {
                let (rate, stride) = format?;
                let frames = size as u64 / stride;
                return u32::try_from((frames * 1000 + rate / 2) / rate).ok();
            }
            _ => {}
        }
        chunks = chunks.get(8 + size + size % 2..)?;
    }
    None
}

fn local_timing_route(body: &Value) -> bool {
    body["route"] == "local"
        && (body.get("fallback").is_none() || body["fallback"] == false || body["fallback"] == "0")
}

// Only the canonical mono 16 kHz PCM16 WAV emitted by Studio. No metadata from
// the caller may select a provider, relax the duration limit or change models.
fn raw_clip_ms(wav: &[u8]) -> Option<u32> {
    let bytes = wav.len().checked_sub(44)?;
    if !(9_600..=960_000).contains(&bytes) || bytes % 2 != 0
        || &wav[..4] != b"RIFF" || wav[4..8] != ((bytes + 36) as u32).to_le_bytes()
        || &wav[8..16] != b"WAVEfmt " || wav[16..20] != 16u32.to_le_bytes()
        || wav[20..24] != [1, 0, 1, 0] || wav[24..28] != 16_000u32.to_le_bytes()
        || wav[28..32] != 32_000u32.to_le_bytes() || wav[32..36] != [2, 0, 16, 0]
        || &wav[36..40] != b"data" || wav[40..44] != (bytes as u32).to_le_bytes()
    {
        return None;
    }
    pcm_duration_ms(wav)
}

pub fn handle(
    engine: &EngineHost,
    ctx: &Context,
    request: &Request<'_>,
    cancelled: &AtomicBool,
    owners: &VoiceOwners<'_>,
) -> Result<Response> {
    let mut query = json!({});
    for (k, v) in request.query {
        query[k] = json!(v)
    }
    if request.method == "GET" {
        let target = engine.resolve(ctx, &selection(&query), false, cancelled, owners)?;
        return TranscribeGet::Probe(availability(target)).send(200);
    }
    if request.method != "POST" {
        return Err(Error::new(405, "", "Method not allowed."));
    }
    if cancelled.load(Ordering::Acquire) {
        return fail("Cancelled.", Some("cancelled"), 499);
    }
    let raw = request.header("content-type").is_some_and(|s| s.eq_ignore_ascii_case("audio/wav"));
    if !raw && !request
        .header("content-type")
        .is_some_and(|s| s.contains("application/json"))
    {
        let essence = request
            .header("content-type")
            .unwrap_or("")
            .split(';')
            .next()
            .unwrap_or("")
            .trim();
        if essence.eq_ignore_ascii_case("application/x-www-form-urlencoded") {
            return fail("Missing the audio part.", None, 400);
        }
        if !essence.eq_ignore_ascii_case("multipart/form-data") {
            return fail("Expected a multipart form with an audio part.", None, 400);
        }
        return Err(Error::new(415,"voice_multipart_ingress_required","Multipart voice remains on its declared legacy ingress until the native 10 MiB + 64 KiB envelope is bound."));
    }
    if request.body.len() > 2 * 1024 * 1024 {
        return fail("Recording too large.", None, 413);
    }
    let body = if raw {
        if query != json!({"route":"local","fallback":"0","timestamps":"1"}) {
            return fail("voice_local_wav_required", Some("local-only"), 400);
        }
        let Some(ms) = raw_clip_ms(request.body) else {
            return fail("voice_wav_16k_required", Some("invalid-metadata"), 400);
        };
        json!({"action":"transcribe","route":"local","fallback":false,"modelId":"",
               "timestamps":true,"purpose":"final","decode":"full","detectLanguage":"1","durationMs":ms})
    } else {
        match serde_json::from_slice::<Value>(request.body) {
            Ok(v) => v,
            Err(_) => return fail("Expected a multipart form with an audio part.", None, 400),
        }
    };
    let route = body["route"]
        .as_str()
        .filter(|s| ["local", "groq", "openai"].contains(s));
    let pref = body["preference"]
        .as_str()
        .filter(|s| ["local", "auto", "provider"].contains(s));
    if (route.is_none() && pref.is_none())
        || body["modelId"]
            .as_str()
            .is_none_or(|s| s.encode_utf16().count() > 256)
    {
        return fail("Expected a multipart form with an audio part.", None, 400);
    }
    let timed = body["timestamps"] == true;
    if timed && !local_timing_route(&body) {
        return fail("voice_timestamps_local_only", Some("local-only"), 400);
    }
    let mut selected = json!({"modelId":body["modelId"]});
    if let Some(route) = route {
        selected["route"] = json!(route);
        selected["cloudFallback"] = json!(body["fallback"] == true || body["fallback"] == "1");
        selected["cloudFallbackTo"] = json!(super::engine::cloud_recipient(&body["fallbackTo"]))
    } else {
        selected["preference"] = json!(pref.unwrap())
    }
    if body["action"] == "probe" {
        let mut found = availability(engine.resolve(ctx, &selected, false, cancelled, owners)?);
        if let Availability::Yes(here) = &mut found {
            here.raw_wav = (timed && here.destination.as_deref() == Some("local")).then_some(true);
        }
        return TranscribePost::Probe(found).send(200);
    }
    if body["action"] == "warm" {
        let _lease = engine.lease();
        return match engine.resolve(ctx, &selected, true, cancelled, owners)? {
            TargetResolution::Available { engine, .. } => {
                TranscribePost::Warm(Warm { ok: Flag, warm: Flag, engine }).send(200)
            }
            TargetResolution::Unavailable { message, .. } => TranscribePost::Cold(Cold {
                ok: Flag, warm: Flag, error: message, reason: "no-engine".into(),
            }).send(503),
        };
    }
    let duration = body["durationMs"].as_f64();
    if body["action"] != "transcribe"
        || duration.is_none_or(|n| !n.is_finite() || !(300.0..=30_000.0).contains(&n))
    {
        return fail("Expected a multipart form with an audio part.", None, 400);
    }
    let bytes = if raw {
        request.body.to_vec()
    } else if let Some(decoded) = body["contentBase64"].as_str().and_then(decode) {
        decoded
    } else {
        return fail("Expected a multipart form with an audio part.", None, 400);
    };
    if cancelled.load(Ordering::Acquire) {
        return fail("Cancelled.", Some("cancelled"), 499);
    }
    let _lease = engine.lease();
    let resolved = engine.resolve(ctx, &selected, true, cancelled, owners)?;
    if cancelled.load(Ordering::Acquire) {
        return fail("Cancelled.", Some("cancelled"), 499);
    }
    let target = match resolved {
        TargetResolution::Available { ref target, ref engine, .. }
            if timed && (engine != "local" || !transcription::is_loopback(&target.base_url)) =>
        {
            return fail("voice_timestamps_engine_required", Some("local-only"), 409);
        }
        TargetResolution::Available { target, .. } => target,
        TargetResolution::Unavailable { message, .. } => {
            return fail(&message, Some("no-engine"), 503)
        }
    };
    // Interim previews exist only on this computer's engine: a hosted route
    // bills every request, so it is never asked for one, whatever a caller sends.
    let live = Live::read(&body);
    if live.purpose == Some("interim") && !transcription::is_loopback(&target.base_url) {
        return fail(
            "Live previews are offered only by the engine on this computer.",
            Some("interim-not-offered"),
            409,
        );
    }
    if bytes.is_empty() {
        return fail(
            "Voice upload metadata is invalid.",
            Some("invalid-metadata"),
            400,
        );
    }
    if ACTIVE
        .fetch_update(Ordering::AcqRel, Ordering::Acquire, |n| {
            (n < 2).then_some(n + 1)
        })
        .is_err()
    {
        return fail(
            "Too many voice uploads are already in progress. Try again shortly.",
            Some("at-capacity"),
            429,
        );
    }
    let _admission = Admission;
    if bytes.len() < 44 || !bytes.starts_with(b"RIFF") || bytes.get(8..12) != Some(b"WAVE") {
        return fail(
            "That recording was not in the expected format.",
            Some("rejected"),
            502,
        );
    }
    let language = body["languageTag"]
        .as_str()
        .map(str::trim)
        .filter(|s| {
            regex::Regex::new(r"^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})?$")
                .unwrap()
                .is_match(s)
        })
        .map(String::from);
    let audio = AudioRequest {
        wav: bytes,
        language_tag: language,
        vocabulary_hint: Some(live.prompt()),
        decoding: live.decoding(duration.unwrap_or(0.)),
    };
    let started = std::time::Instant::now();
    let outcome = if timed {
        let Some(ms) = pcm_duration_ms(&audio.wav).filter(|ms| (1..=30_000).contains(ms)) else {
            return fail("voice_wav_required", Some("invalid-metadata"), 400);
        };
        transcription::transcribe_local_timed(&mut NativeTransport, &target, &audio, cancelled, ms)
    } else {
        transcription::transcribe(&mut NativeTransport, &target, &audio, cancelled)
            .map(|text| (text, transcription::Timings::default()))
    };
    let processing_ms = started.elapsed().as_millis() as u64;
    if cancelled.load(Ordering::Acquire) {
        return fail("Cancelled.", Some("cancelled"), 499);
    }
    match outcome {
        Ok((transcript, timings)) => TranscribePost::Words(Transcript {
            ok: Flag, text: transcript.text, detected_language: transcript.detected_language, engine: transcript.engine,
            confidence: transcript.detected_language_confidence,
            no_speech: transcript.no_speech_probability, avg_logprob: transcript.avg_logprob,
            segments: timed_texts(timings.segments), words: timed_texts(timings.words),
            processing_ms: live.purpose.is_some().then_some(processing_ms),
        }).send(200),
        Err(_) if cancelled.load(Ordering::Acquire) => fail("Cancelled.", Some("cancelled"), 499),
        // A live phrase that held no words is an empty phrase, not a failed
        // dictation: the speaker breathed, or the preview caught a pause.
        Err(error) if live.purpose.is_some() && error.kind == "empty" => TranscribePost::Words(Transcript {
            ok: Flag, text: String::new(), detected_language: None, engine: target.label,
            confidence: None, no_speech: None, avg_logprob: None, processing_ms: Some(processing_ms), segments: None, words: None,
        }).send(200),
        Err(error) => fail(&error.message, Some(&error.kind), 502),
    }
}

#[cfg(test)]
mod live_tests {
    //! The page's own rules (`codevalancheVoiceLiveTranscribeRequest.ts`, and its
    //! test `codevalanche-voice-live-transcribe-request.test.mts`), number for number.
    use super::{context_prompt, live_audio_ctx, Live, VOCABULARY_HINT};
    use serde_json::json;

    #[test]
    fn raw_wav_accepts_only_complete_studio_clips_within_the_bounds() {
        for bytes in [9_598usize, 9_600, 32_000, 32_001, 768_000, 960_000, 960_002] {
            let mut wav = b"RIFF".to_vec();
            wav.extend_from_slice(&((bytes + 36) as u32).to_le_bytes());
            wav.extend_from_slice(b"WAVEfmt \x10\0\0\0\x01\0\x01\0");
            wav.extend_from_slice(&16000u32.to_le_bytes());
            wav.extend_from_slice(&32000u32.to_le_bytes());
            wav.extend_from_slice(b"\x02\0\x10\0data");
            wav.extend_from_slice(&(bytes as u32).to_le_bytes());
            wav.resize(44 + bytes, 0);
            let expected = ((9_600..=960_000).contains(&bytes) && bytes % 2 == 0)
                .then_some((bytes / 32) as u32);
            assert_eq!(super::raw_clip_ms(&wav), expected);
            for index in [0, 4, 8, 16, 20, 22, 24, 28, 32, 34, 36, 40] {
                wav[index] ^= 1;
                assert!(super::raw_clip_ms(&wav).is_none());
                wav[index] ^= 1;
            }
        }
        assert_eq!(super::raw_clip_ms(&[]), None);
    }

    #[test]
    fn timing_requests_require_explicit_local_route_without_fallback() {
        use super::local_timing_route;
        assert!(local_timing_route(&json!({"route":"local","fallback":false})));
        assert!(!local_timing_route(&json!({"route":"local","fallback":true})));
        assert!(!local_timing_route(&json!({"route":"local","fallback":"1"})));
        assert!(!local_timing_route(&json!({"preference":"auto"})));
        assert!(!local_timing_route(&json!({"route":"openai","fallback":false})));
    }

    #[test]
    fn clip_duration_comes_from_pcm_frames_even_with_extra_chunks() {
        let mut wav = b"RIFF\0\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0".to_vec();
        wav.extend_from_slice(&16000u32.to_le_bytes());
        wav.extend_from_slice(&32000u32.to_le_bytes());
        wav.extend_from_slice(b"\x02\0\x10\0JUNK\x01\0\0\0x\0data");
        wav.extend_from_slice(&16000u32.to_le_bytes());
        wav.resize(wav.len() + 16000, 0);
        assert_eq!(super::pcm_duration_ms(&wav), Some(500));
        wav.pop();
        assert_eq!(super::pcm_duration_ms(&wav), None);
    }

    fn knobs(live: &Live, duration_ms: f64) -> Option<(Option<f64>, Option<f64>, String)> {
        live.decoding(duration_ms)
            .map(|d| (d.audio_ctx, d.temperature_increment, d.response_format.unwrap()))
    }

    #[test]
    fn a_clip_without_a_purpose_is_a_batch_clip_with_no_knobs() {
        let batch = Live::read(&json!({}));
        assert!(batch.purpose.is_none() && !batch.reduced_context && !batch.detect_language && !batch.full_quality);
        assert!(batch.context_prompt.is_none());
        assert!(batch.decoding(8_000.).is_none());
        assert!(Live::read(&json!({"purpose":"everything"})).purpose.is_none());
        assert!(Live::read(&json!({"purpose":7,"reducedContext":true})).decoding(8_000.).is_none());
        assert_eq!(batch.prompt(), format!("{VOCABULARY_HINT}."));
    }

    #[test]
    fn the_shortened_encoder_starts_at_three_and_a_half_seconds_and_never_reaches_the_full_window() {
        assert_eq!(live_audio_ctx(3_499.), None);
        assert_eq!(live_audio_ctx(3_500.), Some(500.));
        assert_eq!(live_audio_ctx(7_800.), Some(500.));
        assert_eq!(live_audio_ctx(12_000.), Some(664.));
        assert_eq!(live_audio_ctx(29_100.), None);
        assert_eq!(live_audio_ctx(f64::NAN), None);
    }

    #[test]
    fn a_fast_preview_a_settled_phrase_and_verbose_only_to_detect() {
        let interim = Live::read(&json!({"purpose":"interim","reducedContext":"1"}));
        assert_eq!(knobs(&interim, 5_000.), Some((Some(500.), Some(0.), "json".into())));
        assert_eq!(knobs(&interim, 2_000.), Some((None, Some(0.), "json".into())));
        let settled = Live::read(&json!({"purpose":" final ","reducedContext":"1","decode":"full"}));
        assert_eq!(knobs(&settled, 5_000.), Some((None, None, "json".into())));
        let detect = Live::read(&json!({"purpose":"final","detectLanguage":"1","decode":"full"}));
        assert_eq!(knobs(&detect, 5_000.), Some((None, None, "verbose_json".into())));
        // A batch clip (hands-free, the phone) may ask which language it heard, and nothing else changes.
        let batch = Live::read(&json!({"detectLanguage":"1"}));
        assert_eq!(knobs(&batch, 5_000.), Some((None, None, "verbose_json".into())));
    }

    #[test]
    fn the_context_prompt_keeps_the_tail_of_what_was_said_after_the_vocabulary() {
        assert_eq!(context_prompt(Some("  salut\n\u{7}lume  ")).as_deref(), Some("salut lume"));
        assert_eq!(context_prompt(Some(" \t\u{a0} ")), None);
        assert_eq!(context_prompt(None), None);
        assert!(Live::read(&json!({"contextPrompt":42})).context_prompt.is_none());
        let long = format!("{} final words", "a".repeat(390));
        let tail = context_prompt(Some(&long)).unwrap();
        assert!(tail.encode_utf16().count() <= 400 && tail.ends_with("final words"));
        // The cut is counted as the page counts it (UTF-16), and never leaves half a character.
        let wide = format!("{} gata", "\u{1F600}".repeat(300));
        let tail = context_prompt(Some(&wide)).unwrap();
        assert!(tail.encode_utf16().count() <= 400 && tail.ends_with(" gata"));
        let said = Live::read(&json!({"purpose":"final","contextPrompt":"am spus deja"}));
        assert_eq!(said.prompt(), format!("{VOCABULARY_HINT}. am spus deja"));
    }
}
