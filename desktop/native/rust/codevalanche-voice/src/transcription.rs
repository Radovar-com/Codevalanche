//! Whisper/OpenAI-compatible protocol. The host owns network I/O, credentials,
//! deadlines and process orchestration. This module never discovers a service.
use crate::{error, js_space, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::atomic::{AtomicBool, Ordering};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Target {
    pub base_url: String,
    pub model: String,
    pub api_key: Option<String>,
    pub label: String,
    pub timeout_ms: Option<u64>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Decoding {
    pub response_format: Option<String>,
    pub audio_ctx: Option<f64>,
    pub temperature_increment: Option<f64>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    pub wav: Vec<u8>,
    pub language_tag: Option<String>,
    pub vocabulary_hint: Option<String>,
    pub decoding: Option<Decoding>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Part {
    pub name: String,
    pub filename: Option<String>,
    pub content_type: Option<String>,
    pub data: Vec<u8>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedRequest {
    pub url: String,
    pub method: String,
    pub headers: Vec<(String, String)>,
    pub parts: Vec<Part>,
    pub timeout_ms: u64,
    pub follow_redirects: bool,
    pub verbose: bool,
}
impl PreparedRequest {
    pub fn field(&self, name: &str) -> Option<&str> {
        self.parts
            .iter()
            .find(|part| part.name == name && part.filename.is_none())
            .and_then(|part| std::str::from_utf8(&part.data).ok())
    }
    /// Canonical undici-compatible multipart bytes. The caller supplies a fresh
    /// boundary; media bytes are preserved, text fields use form-data CRLF.
    pub fn encode_multipart(&self, boundary: &str) -> Result<Vec<u8>> {
        if boundary.is_empty()
            || boundary.len() > 70
            || !boundary
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        {
            return Err(error("Invalid voice multipart boundary"));
        }
        let mut bytes = vec![];
        for part in &self.parts {
            bytes.extend_from_slice(
                format!(
                    "--{boundary}\r\nContent-Disposition: form-data; name=\"{}\"",
                    part.name
                )
                .as_bytes(),
            );
            if let Some(filename) = &part.filename {
                bytes.extend_from_slice(
                    format!(
                        "; filename=\"{filename}\"\r\nContent-Type: {}",
                        part.content_type
                            .as_deref()
                            .unwrap_or("application/octet-stream")
                    )
                    .as_bytes(),
                );
            }
            bytes.extend_from_slice(b"\r\n\r\n");
            if part.filename.is_some() {
                bytes.extend_from_slice(&part.data)
            } else {
                let text = std::str::from_utf8(&part.data)
                    .map_err(|_| error("Invalid voice multipart text"))?;
                bytes.extend_from_slice(
                    text.replace("\r\n", "\n")
                        .replace('\r', "\n")
                        .replace('\n', "\r\n")
                        .as_bytes(),
                );
            }
            bytes.extend_from_slice(b"\r\n");
        }
        bytes.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());
        Ok(bytes)
    }
}
pub fn is_loopback(base_url: &str) -> bool {
    url::Url::parse(base_url)
        .ok()
        .and_then(|url| url.host_str().map(str::to_owned))
        .is_some_and(|host| matches!(host.as_str(), "127.0.0.1" | "localhost" | "[::1]" | "::1"))
}
fn number(value: f64) -> String {
    if value == 0. {
        "0".into()
    } else {
        ryu_js::Buffer::new().format_finite(value).to_owned()
    }
}
pub fn prepare(target: &Target, request: &Request) -> PreparedRequest {
    prepare_request(target, request, false)
}

fn prepare_request(target: &Target, request: &Request, timed: bool) -> PreparedRequest {
    let mut parts = vec![Part {
        name: "file".into(),
        filename: Some("codevalanche-voice.wav".into()),
        content_type: Some("audio/wav".into()),
        data: request.wav.clone(),
    }];
    let mut field = |name: &str, value: &str| {
        parts.push(Part {
            name: name.into(),
            filename: None,
            content_type: None,
            data: value.as_bytes().to_vec(),
        })
    };
    field("model", &target.model);
    let loopback = is_loopback(&target.base_url);
    let decoding = if loopback {
        request.decoding.as_ref()
    } else {
        None
    };
    let verbose = timed
        || decoding.and_then(|value| value.response_format.as_deref()) == Some("verbose_json");
    field(
        "response_format",
        if verbose { "verbose_json" } else { "json" },
    );
    if timed {
        field("no_timestamps", "false");
        field("token_timestamps", "true");
    }
    if let Some(decoding) = decoding {
        if let Some(value) = decoding.audio_ctx.filter(|value| {
            value.is_finite() && value.fract() == 0. && *value > 0. && *value < 1500.
        }) {
            field("audio_ctx", &number(value));
        }
        if let Some(value) = decoding
            .temperature_increment
            .filter(|value| value.is_finite() && *value >= 0.)
        {
            field("temperature", "0");
            field("temperature_inc", &number(value));
        }
    }
    if let Some(language) = request
        .language_tag
        .as_ref()
        .filter(|value| !value.is_empty())
    {
        field("language", language.split('-').next().unwrap_or(language));
    } else if loopback {
        field("language", "auto");
    }
    if let Some(prompt) = request
        .vocabulary_hint
        .as_ref()
        .filter(|value| !value.is_empty())
    {
        field("prompt", prompt);
    }
    PreparedRequest {
        url: format!("{}/audio/transcriptions", target.base_url),
        method: "POST".into(),
        headers: target
            .api_key
            .as_ref()
            .filter(|value| !value.is_empty())
            .map(|key| vec![("Authorization".into(), format!("Bearer {key}"))])
            .unwrap_or_default(),
        parts,
        timeout_ms: target.timeout_ms.unwrap_or(90000),
        follow_redirects: !timed,
        verbose,
    }
}

#[derive(Clone, Debug)]
pub struct HttpResponse {
    pub status: u16,
    pub body: Vec<u8>,
}
#[derive(Clone, Copy, Debug)]
pub enum TransportFailure {
    Aborted,
    Unavailable,
}
/// `post` must honor `timeout_ms` through the full response-body lifetime and
/// observe cancellation while uploading and reading. The voice library checks
/// cancellation again before publishing a successful transcript.
pub trait Transport {
    fn post(
        &mut self,
        request: &PreparedRequest,
        cancelled: &AtomicBool,
    ) -> std::result::Result<HttpResponse, TransportFailure>;
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Transcript {
    pub text: String,
    pub detected_language: Option<String>,
    /// How sure the engine is of `detected_language` (0 to 1), when a verbose
    /// reply carried its language probabilities. `None` (written as `null`,
    /// as the page's own transcriber writes it) means unknown, which is never
    /// the same as sure.
    #[serde(default)]
    pub detected_language_confidence: Option<f64>,
    /// Mean segment `no_speech_prob` (0 to 1) when whisper returned segment scores.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub no_speech_probability: Option<f64>,
    /// Mean segment `avg_logprob` when whisper returned segment scores.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avg_logprob: Option<f64>,
    pub engine: String,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct TranscriptionError {
    pub kind: String,
    pub status: Option<u16>,
    pub message: String,
}
impl std::fmt::Display for TranscriptionError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.message.fmt(formatter)
    }
}
impl std::error::Error for TranscriptionError {}
fn failure(kind: &str, message: String, status: Option<u16>) -> TranscriptionError {
    TranscriptionError {
        kind: kind.into(),
        status,
        message,
    }
}
pub fn most_probable_language(value: &Value) -> Option<String> {
    let mut best = None;
    let mut probability = -1.;
    if let Some(object) = value.as_object() {
        for (code, value) in object {
            if !(2..=3).contains(&code.len()) || !code.bytes().all(|b| b.is_ascii_lowercase()) {
                continue;
            }
            if let Some(value) = value.as_f64().filter(|v| v.is_finite()) {
                if value > probability {
                    probability = value;
                    best = Some(code.clone());
                }
            }
        }
    }
    best
}

// Consume the object through serde's standard RawValue reader. Unknown keys,
// lone UTF-16 surrogates in ignored metadata and deeply nested ignored values
// are never materialized as Rust strings/Value trees. Raw keys also let us
// ignore an unrepresentable metadata key without losing a valid transcript.
struct RawObject<'a>(
    Vec<(
        &'a serde_json::value::RawValue,
        &'a serde_json::value::RawValue,
    )>,
);
impl<'de> Deserialize<'de> for RawObject<'de> {
    fn deserialize<D: serde::Deserializer<'de>>(
        deserializer: D,
    ) -> std::result::Result<Self, D::Error> {
        struct ObjectVisitor;
        impl<'de> serde::de::Visitor<'de> for ObjectVisitor {
            type Value = RawObject<'de>;
            fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                formatter.write_str("a response object")
            }
            fn visit_map<M: serde::de::MapAccess<'de>>(
                self,
                mut map: M,
            ) -> std::result::Result<Self::Value, M::Error> {
                let mut entries = vec![];
                while let Some(entry) = map.next_entry()? {
                    entries.push(entry);
                }
                Ok(RawObject(entries))
            }
        }
        deserializer.deserialize_map(ObjectVisitor)
    }
}
#[derive(Default)]
struct DecodedPayload {
    text: Option<String>,
    language: Option<String>,
    detected: Option<String>,
    confidence: Option<f64>,
    no_speech_probability: Option<f64>,
    avg_logprob: Option<f64>,
}
fn parse_segment_scores(raw: &str) -> (Option<f64>, Option<f64>) {
    let Ok(Value::Array(segments)) = serde_json::from_str::<Value>(raw) else {
        return (None, None);
    };
    let mut no_speech_sum = 0.0_f64;
    let mut no_speech_count = 0_usize;
    let mut logprob_sum = 0.0_f64;
    let mut logprob_count = 0_usize;
    for segment in segments {
        if let Some(prob) = segment
            .get("no_speech_prob")
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite() && (0.0..=1.0).contains(v))
        {
            no_speech_sum += prob;
            no_speech_count += 1;
        }
        if let Some(lp) = segment
            .get("avg_logprob")
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite())
        {
            logprob_sum += lp;
            logprob_count += 1;
        }
    }
    (
        (no_speech_count > 0).then_some(no_speech_sum / no_speech_count as f64),
        (logprob_count > 0).then_some(logprob_sum / logprob_count as f64),
    )
}
fn decode_payload(source: &str, verbose: bool) -> DecodedPayload {
    let Ok(RawObject(entries)) = serde_json::from_str::<RawObject<'_>>(source) else {
        return DecodedPayload::default();
    };
    let mut payload = DecodedPayload::default();
    let mut probabilities = None;
    let mut segments = None;
    for (key, value) in entries {
        let Ok(key) = serde_json::from_str::<String>(key.get()) else {
            continue;
        };
        match key.as_str() {
            "text" => payload.text = serde_json::from_str::<String>(value.get()).ok(),
            "language" => payload.language = serde_json::from_str::<String>(value.get()).ok(),
            "language_probabilities" => probabilities = Some(value),
            "segments" => segments = Some(value),
            "no_speech_prob" => {
                payload.no_speech_probability = value
                    .get()
                    .parse::<f64>()
                    .ok()
                    .filter(|v| v.is_finite() && (0.0..=1.0).contains(v));
            }
            "avg_logprob" => {
                payload.avg_logprob = value.get().parse::<f64>().ok().filter(|v| v.is_finite());
            }
            _ => {}
        }
    }
    if let Some(raw) = segments {
        let (no_speech, logprob) = parse_segment_scores(raw.get());
        if no_speech.is_some() {
            payload.no_speech_probability = no_speech;
        }
        if logprob.is_some() {
            payload.avg_logprob = logprob;
        }
    }
    if verbose {
        if let Some(raw) = probabilities {
            if let Ok(RawObject(entries)) = serde_json::from_str::<RawObject<'_>>(raw.get()) {
                let mut ordered: Vec<(String, Option<f64>)> = vec![];
                for (key, value) in entries {
                    let Ok(code) = serde_json::from_str::<String>(key.get()) else {
                        continue;
                    };
                    if !(2..=3).contains(&code.len())
                        || !code.bytes().all(|b| b.is_ascii_lowercase())
                    {
                        continue;
                    }
                    let probability = value
                        .get()
                        .parse::<f64>()
                        .ok()
                        .filter(|value| value.is_finite());
                    if let Some(entry) = ordered.iter_mut().find(|entry| entry.0 == code) {
                        entry.1 = probability;
                    } else {
                        ordered.push((code, probability));
                    }
                }
                let mut best = -1.;
                for (code, value) in ordered {
                    if let Some(value) = value {
                        if value > best {
                            best = value;
                            payload.detected = Some(code);
                            payload.confidence = Some(value);
                        }
                    }
                }
            }
        }
    }
    payload
}
#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TimedText {
    pub start_ms: u32,
    pub end_ms: u32,
    pub text: String,
}

#[derive(Debug, Default)]
pub struct Timings {
    pub segments: Vec<TimedText>,
    /// Sparse, matched by time rather than by index in the transcript.
    pub words: Vec<TimedText>,
}

fn time_ms(value: &Value, limit: u32) -> Option<u32> {
    let seconds = value.as_f64()?;
    (seconds.is_finite() && seconds >= 0.)
        .then(|| ((seconds * 1000.).round() as u32).min(limit))
}

// whisper.cpp 1.9.2 returns token fragments in segments[].words. Use the
// segment's spelling to group them, never interpolate an absent boundary.
fn align_words(segment: &TimedText, tokens: &[Value], words: &mut Vec<TimedText>) {
    let mut tokens = tokens.iter();
    let mut previous = segment.start_ms;
    for word in segment.text.split_whitespace() {
        let mut rest = word;
        let mut start = None;
        let mut end = previous;
        let mut valid = true;
        while !rest.is_empty() {
            let Some(token) = tokens.next() else { return };
            let Some(fragment) = token["word"].as_str() else { return };
            let fragment = fragment.trim();
            if fragment.is_empty() {
                continue;
            }
            let Some(tail) = rest.strip_prefix(fragment) else { return };
            rest = tail;
            // Consume the entire spelling even if this word has no usable times.
            let (Some(from), Some(to)) = (
                time_ms(&token["start"], segment.end_ms),
                time_ms(&token["end"], segment.end_ms),
            ) else {
                valid = false;
                continue;
            };
            let from = from.max(segment.start_ms);
            valid &= from >= end && to >= from;
            start.get_or_insert(from);
            end = to;
        }
        if let Some(start_ms) = start.filter(|&ms| valid && ms < end) {
            words.push(TimedText { start_ms, end_ms: end, text: word.into() });
            previous = end;
        }
    }
}

fn read_timings(source: &str, limit: u32) -> Timings {
    let mut result = Timings::default();
    #[derive(Deserialize)]
    struct Response {
        segments: Vec<Value>,
    }
    let Ok(data) = serde_json::from_str::<Response>(source) else {
        return result;
    };
    for raw in data.segments {
        let Some(text) = raw["text"].as_str().map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        let (Some(start_ms), Some(end_ms)) =
            (time_ms(&raw["start"], limit), time_ms(&raw["end"], limit))
        else {
            continue;
        };
        if start_ms >= end_ms || result.segments.last().is_some_and(|s| start_ms < s.end_ms) {
            continue;
        }
        let segment = TimedText { start_ms, end_ms, text: text.into() };
        if let Some(tokens) = raw["words"].as_array() {
            align_words(&segment, tokens, &mut result.words);
        }
        result.segments.push(segment);
    }
    result
}

pub fn transcribe(
    transport: &mut impl Transport,
    target: &Target,
    request: &Request,
    cancelled: &AtomicBool,
) -> std::result::Result<Transcript, TranscriptionError> {
    transcribe_inner(transport, target, request, cancelled, None).map(|(text, _)| text)
}

pub fn transcribe_local_timed(
    transport: &mut impl Transport,
    target: &Target,
    request: &Request,
    cancelled: &AtomicBool,
    duration_ms: u32,
) -> std::result::Result<(Transcript, Timings), TranscriptionError> {
    if !is_loopback(&target.base_url) || !(1..=30_000).contains(&duration_ms) {
        return Err(failure("rejected", "voice_local_clip_required".into(), None));
    }
    transcribe_inner(transport, target, request, cancelled, Some(duration_ms))
}

fn transcribe_inner(
    transport: &mut impl Transport,
    target: &Target,
    request: &Request,
    cancelled: &AtomicBool,
    duration_ms: Option<u32>,
) -> std::result::Result<(Transcript, Timings), TranscriptionError> {
    if cancelled.load(Ordering::Relaxed) {
        return Err(failure(
            "unavailable",
            "Transcription timed out.".into(),
            None,
        ));
    }
    let prepared = prepare_request(target, request, duration_ms.is_some());
    let response = transport.post(&prepared, cancelled).map_err(|error| {
        failure(
            "unavailable",
            match error {
                TransportFailure::Aborted => "Transcription timed out.".into(),
                TransportFailure::Unavailable => format!("Could not reach {}.", target.label),
            },
            None,
        )
    })?;
    if !(200..300).contains(&response.status) {
        let (kind, message) = match response.status {
            401 | 403 => (
                "unauthorized",
                format!(
                    "{} rejected the credential. Check the API key in Settings.",
                    target.label
                ),
            ),
            429 => (
                "rate-limited",
                format!("{} is rate limited. Try again in a moment.", target.label),
            ),
            500..=u16::MAX => (
                "unavailable",
                format!("{} is unavailable right now.", target.label),
            ),
            _ => (
                "rejected",
                format!("{} refused that recording.", target.label),
            ),
        };
        return Err(failure(kind, message, Some(response.status)));
    }
    // Fetch's Response.json() decodes UTF-8 with replacement and strips its
    // leading BOM before JSON.parse. Preserve that boundary in the Rust host.
    let decoded = String::from_utf8_lossy(&response.body);
    let source = decoded.strip_prefix('\u{feff}').unwrap_or(&decoded);
    let payload = decode_payload(source, prepared.verbose);
    let timings = duration_ms.map(|ms| read_timings(source, ms)).unwrap_or_default();
    if cancelled.load(Ordering::Relaxed) {
        return Err(failure(
            "unavailable",
            "Transcription timed out.".into(),
            None,
        ));
    }
    let text = payload.text.as_deref().unwrap_or("").trim_matches(js_space);
    if text.is_empty() {
        return Err(failure(
            "empty",
            "No speech was recognised in that recording.".into(),
            None,
        ));
    }
    let confidence = payload.detected.as_ref().and(payload.confidence);
    let language = payload.detected.or(payload.language);
    let transcript = Transcript {
        text: text.into(),
        detected_language: language,
        detected_language_confidence: confidence,
        no_speech_probability: payload.no_speech_probability,
        avg_logprob: payload.avg_logprob,
        engine: target.label.clone(),
    };
    Ok((transcript, timings))
}

#[cfg(test)]
mod timing_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn whisper_tokens_follow_the_original_words_and_clip_end() {
        let reply = json!({"segments":[
            {"start":0.12,"end":1.5,"text":" Bună ziua!", "words":[
                {"word":" Bun","start":0.12,"end":0.3},
                {"word":"ă","start":0.3,"end":0.42},
                {"word":" ziua","start":0.56,"end":1.2},
                {"word":"!","start":1.2,"end":1.2}
            ]}
        ]});
        let times = read_timings(&reply.to_string(), 1100);
        assert_eq!(json!(times.segments), json!([
            {"startMs":120,"endMs":1100,"text":"Bună ziua!"}
        ]));
        assert_eq!(json!(times.words), json!([
            {"startMs":120,"endMs":420,"text":"Bună"},
            {"startMs":560,"endMs":1100,"text":"ziua!"}
        ]));
    }

    #[test]
    fn zero_length_words_do_not_erase_other_words_or_segments() {
        let reply = json!({"segments":[
            {"start":0,"end":1,"text":"Prima.", "words":[
                {"word":" Prima.","start":0.1,"end":0.7}
            ]},
            {"start":1,"end":2,"text":"Fără timpi."},
            {"start":2,"end":4,"text":"Aici nu apare tot.","words":[
                {"word":" Aici","start":2,"end":2.2},
                {"word":" nu","start":2.2,"end":2.2},
                {"word":" apa","start":2.3},
                {"word":"re","start":2.5,"end":2.7},
                {"word":" tot.","start":3,"end":3.6}
            ]}
        ]});
        let times = read_timings(&reply.to_string(), 4000);
        assert_eq!(times.segments.len(), 3);
        assert_eq!(times.segments[2].text, "Aici nu apare tot.");
        assert_eq!(json!(times.words), json!([
            {"startMs":100,"endMs":700,"text":"Prima."},
            {"startMs":2000,"endMs":2200,"text":"Aici"},
            {"startMs":3000,"endMs":3600,"text":"tot."}
        ]));
    }

    #[test]
    fn no_invented_times_for_missing_or_invalid_alignment() {
        for tokens in [
            json!(null),
            json!([{"word":"A","start":0.1}]),
            json!([{"word":"B","start":0.1,"end":0.8}]),
            json!([{"word":"A","start":0.8,"end":0.1}]),
        ] {
            let reply = json!({"segments":[{"text":"A","start":0,"end":1,"words":tokens}]});
            let times = read_timings(&reply.to_string(), 1000);
            assert_eq!(times.segments.len(), 1);
            assert!(times.words.is_empty());
        }
        let bad = r#"{"segments":[{"start":-1,"end":1,"text":"A"}]}"#;
        assert!(read_timings(bad, 1000).segments.is_empty());
    }

    #[test]
    fn timed_post_is_loopback_only_and_does_not_change_default_requests() {
        struct Local(usize);
        impl Transport for Local {
            fn post(&mut self, r: &PreparedRequest, _: &AtomicBool)
                -> std::result::Result<HttpResponse, TransportFailure>
            {
                self.0 += 1;
                assert!(!r.follow_redirects);
                assert_eq!(r.field("response_format"), Some("verbose_json"));
                assert_eq!(r.field("no_timestamps"), Some("false"));
                assert_eq!(r.field("token_timestamps"), Some("true"));
                Ok(HttpResponse { status: 200, body: br#"{"text":"Hi"}"#.to_vec() })
            }
        }
        let mut target = Target {
            base_url: "https://example.invalid".into(), model: "fixture".into(),
            api_key: None, label: "fixture".into(), timeout_ms: None,
        };
        let audio = Request {
            wav: vec![], language_tag: None, vocabulary_hint: None, decoding: None,
        };
        let mut transport = Local(0);
        let cancel = AtomicBool::new(false);
        assert!(transcribe_local_timed(&mut transport, &target, &audio, &cancel, 1000).is_err());
        assert_eq!(transport.0, 0);
        target.base_url = "http://127.0.0.1:1234/v1".into();
        let normal = prepare(&target, &audio);
        assert_eq!(normal.field("response_format"), Some("json"));
        assert_eq!(normal.field("token_timestamps"), None);
        assert!(normal.follow_redirects);
        let (reply, times) = transcribe_local_timed(&mut transport, &target, &audio, &cancel, 1000).unwrap();
        assert_eq!(transport.0, 1);
        assert_eq!(reply.text, "Hi");
        assert!(times.words.is_empty() && times.segments.is_empty());
    }
}

#[cfg(test)]
mod segment_score_tests {
    use super::decode_payload;

    #[test]
    fn verbose_segments_expose_mean_no_speech_prob_and_avg_logprob() {
        let body = r#"{"text":"Vă mulțumim.","language":"ro","segments":[{"no_speech_prob":0.90,"avg_logprob":-1.1},{"no_speech_prob":0.80,"avg_logprob":-0.9}]}"#;
        let payload = decode_payload(body, true);
        assert_eq!(payload.text.as_deref(), Some("Vă mulțumim."));
        assert!((payload.no_speech_probability.unwrap() - 0.85).abs() < 1e-9);
        assert!((payload.avg_logprob.unwrap() - (-1.0)).abs() < 1e-9);
    }

    #[test]
    fn plain_reply_without_segments_leaves_scores_absent() {
        let body = r#"{"text":"Rulează testele."}"#;
        let payload = decode_payload(body, false);
        assert_eq!(payload.no_speech_probability, None);
        assert_eq!(payload.avg_logprob, None);
    }
}
