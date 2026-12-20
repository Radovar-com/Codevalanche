use super::{
    engine::EngineHost, response, text, transport::NativeTransport, TargetResolution, VoiceOwners,
};
use crate::{
    http::{Request, Response},
    Context, Error, Result,
};
use base64::Engine;
use codevalanche_voice::transcription::{self, Decoding, Request as AudioRequest};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
const CACHE: &str = "no-store, max-age=0";
static ACTIVE: AtomicUsize = AtomicUsize::new(0);
struct Admission;
impl Drop for Admission {
    fn drop(&mut self) {
        ACTIVE.fetch_sub(1, Ordering::AcqRel);
    }
}
fn fail(message: &str, reason: Option<&str>, status: u16) -> Result<Response> {
    let mut body = json!({"ok":false,"error":message});
    if let Some(reason) = reason {
        body["reason"] = json!(reason)
    }
    response(&body, status, CACHE)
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
fn availability(resolved: TargetResolution) -> Value {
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
            json!({"ok":true,"available":true,"engine":engine,"providerId":provider_id,"label":target.label,"destination":destination,"startsOnDemand":false})
        }
        TargetResolution::Unavailable {
            starts_on_demand: Some((_, label)),
            ..
        } => {
            json!({"ok":true,"available":true,"engine":"local","providerId":null,"label":label,"destination":"local","startsOnDemand":true})
        }
        TargetResolution::Unavailable { message, code, .. } => {
            json!({"ok":true,"available":false,"engine":null,"label":null,"destination":null,"reason":message,"reasonCode":code})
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
        return response(&availability(target), 200, CACHE);
    }
    if request.method != "POST" {
        return Err(Error::new(405, "", "Method not allowed."));
    }
    if !request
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
    let body = match serde_json::from_slice::<Value>(request.body) {
        Ok(v) => v,
        Err(_) => return fail("Expected a multipart form with an audio part.", None, 400),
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
    let mut selected = json!({"modelId":body["modelId"]});
    if let Some(route) = route {
        selected["route"] = json!(route);
        selected["cloudFallback"] = json!(body["fallback"] == true || body["fallback"] == "1");
        selected["cloudFallbackTo"] = json!(super::engine::cloud_recipient(&body["fallbackTo"]))
    } else {
        selected["preference"] = json!(pref.unwrap())
    }
    if body["action"] == "probe" {
        return response(
            &availability(engine.resolve(ctx, &selected, false, cancelled, owners)?),
            200,
            CACHE,
        );
    }
    if body["action"] == "warm" {
        let _lease = engine.lease();
        return match engine.resolve(ctx, &selected, true, cancelled, owners)? {
            TargetResolution::Available { engine, .. } => {
                response(&json!({"ok":true,"warm":true,"engine":engine}), 200, CACHE)
            }
            TargetResolution::Unavailable { message, .. } => response(
                &json!({"ok":false,"warm":false,"error":message,"reason":"no-engine"}),
                503,
                CACHE,
            ),
        };
    }
    let duration = body["durationMs"].as_f64();
    if body["action"] != "transcribe"
        || duration.is_none_or(|n| !n.is_finite() || !(300.0..=30_000.0).contains(&n))
    {
        return fail("Expected a multipart form with an audio part.", None, 400);
    }
    let Some(bytes) = body["contentBase64"].as_str().and_then(decode) else {
        return fail("Expected a multipart form with an audio part.", None, 400);
    };
    let _lease = engine.lease();
    let resolved = engine.resolve(ctx, &selected, true, cancelled, owners)?;
    if cancelled.load(Ordering::Acquire) {
        return fail("Cancelled.", Some("cancelled"), 499);
    }
    let target = match resolved {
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
    let outcome = transcription::transcribe(&mut NativeTransport, &target, &audio, cancelled);
    let processing_ms = started.elapsed().as_millis() as u64;
    match outcome {
        Ok(transcript) => {
            let mut value = json!({"ok":true,"text":transcript.text,"detectedLanguage":transcript.detected_language,"engine":transcript.engine});
            // How sure the engine is of that language, only when it said: absent is "unknown" to the page.
            if let Some(confidence) = transcript.detected_language_confidence {
                value["detectedLanguageConfidence"] = json!(confidence);
            }
            if let Some(no_speech) = transcript.no_speech_probability {
                value["noSpeechProbability"] = json!(no_speech);
            }
            if let Some(avg_logprob) = transcript.avg_logprob {
                value["avgLogprob"] = json!(avg_logprob);
            }
            if live.purpose.is_some() {
                value["processingMs"] = json!(processing_ms);
            }
            response(&value, 200, CACHE)
        }
        Err(_) if cancelled.load(Ordering::Acquire) => fail("Cancelled.", Some("cancelled"), 499),
        // A live phrase that held no words is an empty phrase, not a failed
        // dictation: the speaker breathed, or the preview caught a pause.
        Err(error) if live.purpose.is_some() && error.kind == "empty" => response(
            &json!({"ok":true,"text":"","detectedLanguage":null,"engine":target.label,"processingMs":processing_ms}),
            200,
            CACHE,
        ),
        Err(error) => fail(&error.message, Some(&error.kind), 502),
    }
}

#[cfg(test)]
mod live_tests {
    //! The page's own rules (`codevalancheVoiceLiveTranscribeRequest.ts`, and its
    //! test `codevalanche-voice-live-transcribe-request.test.mts`), number for number.
    use super::{context_prompt, live_audio_ctx, Live, VOCABULARY_HINT};
    use serde_json::json;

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
