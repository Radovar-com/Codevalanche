//! The protocol facades' STRUCTURED PHASE JOURNAL — redacted by construction.
//!
//! WHY IT EXISTS. On 2026-09-13 a local Codex turn (`run_421_857b1fe2`) spent
//! ten minutes producing one correct `shell` call, seven of them in two Codex
//! reconnects, and NOTHING on this side of the wire could say what happened:
//! `/v1/responses` wrote no line anywhere. The product's own event log records
//! what Codex reported; the engine host records what llama-server did; between
//! them sat this facade, silent. A frontier you cannot name is a frontier you
//! cannot fix, so the facade now records its own phases.
//!
//! REDACTED BY CONSTRUCTION, NOT BY CARE. The recorded event is a STRUCT with
//! named, typed fields — there is no free-form value channel — and no field
//! carries prompt or completion TEXT. Sizes, counts, identifiers, tool NAMES,
//! finish reasons, durations and typed error codes only. A future field that
//! wanted to carry content would have to be added here, in the open, rather
//! than smuggled through a `serde_json::Value` bag.
//!
//! WHERE IT GOES. `CODEVALANCHE_ENGINE_CONTROL_FACADE_LOG_PATH`, an absolute
//! path the parent (the TypeScript sidecar that spawns this process) computes
//! inside the profile's `logs/` directory. Unset means OFF: a control plane
//! nobody pointed at a file writes nothing and costs nothing, which is what a
//! standalone `codevalanche-engine-control` should do.
//!
//! SIZE IS BOUNDED. One rotation at
//! `CODEVALANCHE_ENGINE_CONTROL_FACADE_LOG_MAX_BYTES` (default 4 MiB): the
//! current file becomes `<path>.1`, replacing the previous `.1`. The same
//! one-generation convention the desktop's own `main.log`/`main.log.1` uses,
//! so a profile cannot grow an unbounded journal from a chatty facade.

use std::io::Write as _;
use std::sync::Mutex;
use std::sync::OnceLock;

use codevalanche_engine_control::diagnostic::redact_long_secret_runs;
use codevalanche_fs_journal::atomic;
use serde_json::{json, Map, Value};

/// The environment variable that names the journal file. Absent = disabled.
pub(crate) const FACADE_LOG_PATH_ENV: &str = "CODEVALANCHE_ENGINE_CONTROL_FACADE_LOG_PATH";
/// The rotation threshold, in bytes. Absent/malformed = the default below.
pub(crate) const FACADE_LOG_MAX_BYTES_ENV: &str = "CODEVALANCHE_ENGINE_CONTROL_FACADE_LOG_MAX_BYTES";

const DEFAULT_MAX_BYTES: u64 = 4 * 1024 * 1024;

/// The ONE size-to-tokens approximation this journal uses, stated once: four
/// bytes of UTF-8 JSON per token. It is an ESTIMATE and is recorded under a
/// name that says so (`estimatedPromptTokens`) beside the exact byte count, so
/// a reader can always recompute it or ignore it. The engine's own measured
/// `prompt_tokens` is recorded separately when the upstream reports it.
pub(crate) fn estimate_tokens(bytes: usize) -> usize {
    bytes.div_ceil(4)
}

/// One phase of one facade request. Every field is a size, a count, an
/// identifier, a name or a typed code — never prompt or completion text.
#[derive(Default)]
pub(crate) struct FacadePhase<'a> {
    pub run_id: Option<&'a str>,
    pub plan_id: Option<&'a str>,
    pub prompt_ms: Option<f64>,
    pub prompt_evaluated_tokens: Option<u64>,
    pub predicted_ms: Option<f64>,
    pub predicted_tokens: Option<u64>,
    pub cached_input_tokens: Option<u64>,
    pub requested_cap_reached: Option<bool>,
    pub capacity_reached: Option<bool>,
    pub exact_prompt_tokens: Option<u64>,
    pub max_output_tokens: Option<u64>,
    pub budget_margin: Option<u64>,
    /// The id this control plane minted for the upstream call (`req_…`), the
    /// same one `/cancel` names, so a journal line joins to the engine host's.
    pub request_id: &'a str,
    /// `/v1/responses` or `/v1/messages`.
    pub route: &'a str,
    /// `request.received`, `upstream.first_byte`, `stream.first_token`,
    /// `stream.keepalive`, `tool_call`, `response.completed`,
    /// `response.failed`, `stream.closed`, `error`.
    pub phase: &'a str,
    /// The catalog tag the request named, byte-exact.
    pub model: &'a str,
    pub stream: Option<bool>,
    /// Milliseconds since this request entered the facade.
    pub elapsed_ms: Option<u64>,
    /// Bytes of the request body as received on the socket.
    pub request_bytes: Option<usize>,
    pub estimated_prompt_tokens: Option<usize>,
    /// How many callable tools the request declared (namespaced children
    /// counted individually) — a COUNT, never the schemas.
    pub tool_count: Option<usize>,
    /// The tool a model asked for, by name only.
    pub tool_name: Option<&'a str>,
    /// How long its JSON arguments were. The arguments themselves are the
    /// model's answer and are never recorded.
    pub tool_arguments_bytes: Option<usize>,
    pub finish_reason: Option<&'a str>,
    /// The engine's own measured counts, when the upstream reported them.
    pub prompt_tokens: Option<u64>,
    pub completion_tokens: Option<u64>,
    /// The window the loaded model was started with, recorded on a turn that
    /// filled it (14 Oct 2026): beside the two counts above it shows why a
    /// `length` stop was closed as failed rather than completed.
    pub context_window_tokens: Option<u64>,
    /// How many progress heartbeats this stream had sent so far.
    pub keepalives: Option<u64>,
    /// `client`, `upstream`, `facade` — who ended the stream.
    pub closed_by: Option<&'a str>,
    pub error_code: Option<&'a str>,
    /// A TRANSPORT/ENGINE diagnostic (`upstream stream read: …`), capped. It is
    /// this process's or llama-server's own message about a socket, never a
    /// rendering of the conversation.
    pub error_detail: Option<&'a str>,
    /// The HTTP status the backing engine answered with, when it answered at
    /// all. Absent for a transport failure, which has no status by definition.
    pub upstream_status: Option<u16>,
    /// What the backing engine SAID when it refused, bounded and redacted.
    ///
    /// Without this an upstream refusal is journaled as `upstream_error` and
    /// nothing else, which is the same blindness `Stdio::null()` caused one
    /// layer down: on 2026-09-20 four `/v1/responses` turns died in 6 ms each
    /// and the only recorded fact was that something upstream failed. The
    /// engine's own sentence is usually the whole diagnosis.
    ///
    /// The TYPE is the guarantee. This is not a `&str` a caller may fill with
    /// whatever it has: `UpstreamErrorExcerpt` has exactly one constructor, and
    /// that constructor demands the request the excerpt will be scrubbed
    /// against. See its own documentation for what survives.
    pub upstream_body_excerpt: Option<UpstreamErrorExcerpt>,
    /// Where the translated request that was refused was kept, when it was.
    /// A PATH, not a body: the journal still carries no conversation text.
    pub refused_request_path: Option<&'a str>,
}

impl<'a> FacadePhase<'a> {
    // The facade supplies its route, correlation fields and request-scrubbed excerpt.
    // Cancellation before an upstream reply can leave no failure to inspect.
    pub(crate) fn with_stream_refusal(
        mut self,
        failure: Option<&'a crate::runtime::UpstreamFailure>,
        kept: Option<&'a std::path::Path>,
    ) -> Self {
        self.error_code = Some("upstream_error");
        self.error_detail = failure.map(|error| error.detail.as_str());
        self.upstream_status = failure.and_then(|error| error.status);
        self.refused_request_path = kept.and_then(std::path::Path::to_str);
        self.closed_by = Some("upstream");
        self
    }

    fn to_line(&self, now_ms: u64) -> Value {
        let mut map = Map::new();
        map.insert("ts".to_string(), json!(now_ms));
        map.insert("requestId".to_string(), json!(self.request_id));
        map.insert("route".to_string(), json!(self.route));
        map.insert("phase".to_string(), json!(self.phase));
        map.insert("model".to_string(), json!(self.model));
        let mut put = |key: &str, value: Option<Value>| {
            if let Some(value) = value {
                map.insert(key.to_string(), value);
            }
        };
        put("stream", self.stream.map(Value::from));
        put("runId", self.run_id.map(Value::from));
        put("planId", self.plan_id.map(Value::from));
        put("promptMs", self.prompt_ms.map(Value::from));
        put("promptEvaluatedTokens", self.prompt_evaluated_tokens.map(Value::from));
        put("predictedMs", self.predicted_ms.map(Value::from));
        put("predictedTokens", self.predicted_tokens.map(Value::from));
        put("cachedInputTokens", self.cached_input_tokens.map(Value::from));
        put("requestedCapReached", self.requested_cap_reached.map(Value::from));
        put("capacityReached", self.capacity_reached.map(Value::from));
        put("exactPromptTokens", self.exact_prompt_tokens.map(Value::from));
        put("maxOutputTokens", self.max_output_tokens.map(Value::from));
        put("budgetMargin", self.budget_margin.map(Value::from));
        put("elapsedMs", self.elapsed_ms.map(Value::from));
        put("requestBytes", self.request_bytes.map(Value::from));
        put("estimatedPromptTokens", self.estimated_prompt_tokens.map(Value::from));
        put("toolCount", self.tool_count.map(Value::from));
        put("toolName", self.tool_name.map(Value::from));
        put("toolArgumentsBytes", self.tool_arguments_bytes.map(Value::from));
        put("finishReason", self.finish_reason.map(Value::from));
        put("promptTokens", self.prompt_tokens.map(Value::from));
        put("completionTokens", self.completion_tokens.map(Value::from));
        put("contextWindowTokens", self.context_window_tokens.map(Value::from));
        put("keepalives", self.keepalives.map(Value::from));
        put("closedBy", self.closed_by.map(Value::from));
        put("errorCode", self.error_code.map(Value::from));
        put(
            "errorDetail",
            self.error_detail.map(|detail| Value::from(clamp_detail(detail))),
        );
        put("upstreamStatus", self.upstream_status.map(Value::from));
        put(
            "upstreamBody",
            self.upstream_body_excerpt
                .as_ref()
                .map(UpstreamErrorExcerpt::as_str)
                .filter(|body| !body.is_empty())
                .map(Value::from),
        );
        put("refusedRequestPath", self.refused_request_path.map(Value::from));
        Value::Object(map)
    }
}

/// Diagnostics are bounded so one pathological upstream message cannot fill a
/// rotation by itself. Cut on a character boundary, never mid-code-point.
fn clamp_detail(detail: &str) -> String {
    const MAX: usize = 240;
    if detail.len() <= MAX {
        return detail.to_string();
    }
    let mut end = MAX;
    while end > 0 && !detail.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &detail[..end])
}

/// The upstream's own error document, bounded to 2 KiB and stripped of
/// anything credential-shaped.
///
/// Larger than `clamp_detail`'s 240 bytes on purpose: a template or
/// schema-validation refusal names the offending field a long way into the
/// message, and cutting at 240 bytes reliably removed the part worth reading.
/// Still bounded, because a pathological engine must not be able to fill a
/// rotation with one answer.
pub(crate) fn clamp_upstream_body(body: &str) -> String {
    const MAX: usize = 2048;
    let redacted = redact_long_secret_runs(body);
    if redacted.len() <= MAX {
        return redacted;
    }
    let mut end = MAX;
    while end > 0 && !redacted.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &redacted[..end])
}

/// A run of request content long enough to be worth removing from a
/// diagnostic. Sixteen characters: short enough that no echoed sentence,
/// filename, path or identifier from the conversation survives, long enough
/// that an engine's own vocabulary ("context", "tool schema", "not callable")
/// is not shredded by coincidence.
const ECHO_WINDOW_CHARS: usize = 16;
/// A whole content string shorter than the window is removed verbatim instead,
/// down to this length. Below it a "match" is a common English word, not an
/// echo, and redacting it would only make the diagnostic unreadable.
const ECHO_SHORT_CONTENT_CHARS: usize = 8;
/// What replaces an echoed run, so a reader can tell redaction from truncation.
const ECHO_MARKER: &str = "[redacted-echo]";
/// JSON keys under which a request keeps what a PERSON or the MODEL wrote.
/// Everything else in a translated request — ids, model tags, tool names,
/// counts, flags — is exactly what a diagnostic needs to stay readable.
const REQUEST_CONTENT_KEYS: &[&str] = &[
    "content",
    "text",
    "arguments",
    "prompt",
    "system",
    "instructions",
    "input",
    "output_text",
    "reasoning",
];

/// THE ONLY WAY AN UPSTREAM ERROR BODY REACHES THE JOURNAL.
///
/// `UpstreamFailure.body` is the body of a NON-2XX answer from the backing
/// server on loopback, and nothing else: it is built at exactly one place
/// (`runtime::openai_chat_upstream`, the `ureq::Error::Status` arm), and a
/// transport failure carries an empty one. Completion deltas therefore cannot
/// reach it — they arrive on a 200 stream, which is not a failure at all.
///
/// A request's own text CAN reach it, though, and that is why this type exists.
/// The shipped engine's template refusals do not quote the prompt, but the
/// backing server is not always the shipped engine: `/api/chat` behind
/// `CODEVALANCHE_ENGINE_CONTROL_BACKING_EXE`, or any OpenAI-compatible server a
/// power user points the endpoint at, may name the offending value in its error
/// document — and an OpenAI-shaped error is allowed to quote its input. A
/// journal is durable, is rotated to disk beside the profile, and is collected
/// for support; the conversation may not be in it.
///
/// So the excerpt is, in order: credential-shaped runs removed, the request's
/// own content scrubbed out of it, then capped at 2 KiB on a character
/// boundary. What survives is the engine's own vocabulary — the sentence the
/// field was added for — and never the conversation's.
pub(crate) struct UpstreamErrorExcerpt(String);

impl UpstreamErrorExcerpt {
    /// Build the excerpt for `body`, scrubbed against `request` — the exact
    /// document this facade sent upstream. There is no constructor that does
    /// not take the request: journaling an engine's answer without the question
    /// it answered is the mistake this type exists to make unrepresentable.
    ///
    /// `None` for an empty body, which is what a transport failure has.
    pub(crate) fn of(body: &str, request: &Value) -> Option<Self> {
        if body.is_empty() {
            return None;
        }
        let bounded = clamp_upstream_body(body);
        Some(Self(scrub_request_echo(&bounded, request)))
    }

    pub(crate) fn as_str(&self) -> &str {
        &self.0
    }
}

/// Remove from `excerpt` every run it shares with the request's own content.
///
/// Character-indexed so a multi-byte prompt cannot be cut mid-code-point, and
/// deliberately over-eager in the same way `redact_long_secret_runs` is: a
/// diagnostic that lost a phrase is a nuisance, a journal that kept a prompt is
/// a breach.
///
/// The excerpt is capped BEFORE it gets here, so the scan is at most ~2 000
/// windows over the request's content however large the request was. It runs
/// only on an upstream refusal, never on a healthy turn.
fn scrub_request_echo(excerpt: &str, request: &Value) -> String {
    let (haystack, short) = request_content(request);
    if haystack.is_empty() && short.is_empty() {
        return excerpt.to_string();
    }
    let chars: Vec<char> = excerpt.chars().collect();
    let mut echoed = vec![false; chars.len()];

    if chars.len() >= ECHO_WINDOW_CHARS && !haystack.is_empty() {
        for start in 0..=(chars.len() - ECHO_WINDOW_CHARS) {
            let window: String = chars[start..start + ECHO_WINDOW_CHARS].iter().collect();
            if haystack.contains(&window) {
                echoed[start..start + ECHO_WINDOW_CHARS].fill(true);
            }
        }
    }
    // A content string shorter than the window has no window to match on, so it
    // is matched whole. This is what protects a one-line prompt.
    for content in &short {
        let needle: Vec<char> = content.chars().collect();
        if needle.len() > chars.len() {
            continue;
        }
        for start in 0..=(chars.len() - needle.len()) {
            if chars[start..start + needle.len()] == needle[..] {
                echoed[start..start + needle.len()].fill(true);
            }
        }
    }

    let mut out = String::with_capacity(excerpt.len());
    let mut index = 0;
    while index < chars.len() {
        if echoed[index] {
            out.push_str(ECHO_MARKER);
            while index < chars.len() && echoed[index] {
                index += 1;
            }
        } else {
            out.push(chars[index]);
            index += 1;
        }
    }
    out
}

/// Everything a request carries that a person or the model wrote: the long
/// strings joined into one haystack (NUL-separated so no match can straddle
/// two of them), and the short ones kept apart to be matched whole.
///
/// A previous turn's assistant message is collected like any other: yesterday's
/// completion is today's prompt, and the rule does not distinguish them.
fn request_content(request: &Value) -> (String, Vec<String>) {
    let mut long = String::new();
    let mut short = Vec::new();
    collect_request_content(request, false, &mut long, &mut short);
    (long, short)
}

fn collect_request_content(value: &Value, inside: bool, long: &mut String, short: &mut Vec<String>) {
    match value {
        Value::String(text) if inside => {
            let trimmed = text.trim();
            if trimmed.chars().count() >= ECHO_WINDOW_CHARS {
                if !long.is_empty() {
                    long.push('\u{0}');
                }
                long.push_str(trimmed);
            } else if trimmed.chars().count() >= ECHO_SHORT_CONTENT_CHARS {
                short.push(trimmed.to_string());
            }
        }
        Value::Array(items) => {
            for item in items {
                collect_request_content(item, inside, long, short);
            }
        }
        Value::Object(fields) => {
            for (key, field) in fields {
                let content = inside || REQUEST_CONTENT_KEYS.contains(&key.as_str());
                collect_request_content(field, content, long, short);
            }
        }
        _ => {}
    }
}

struct Journal {
    path: std::path::PathBuf,
    max_bytes: u64,
    written: u64,
}

fn journal() -> Option<&'static Mutex<Journal>> {
    static JOURNAL: OnceLock<Option<Mutex<Journal>>> = OnceLock::new();
    JOURNAL
        .get_or_init(|| {
            let raw = std::env::var(FACADE_LOG_PATH_ENV).ok()?;
            let path = std::path::PathBuf::from(raw.trim());
            if !path.is_absolute() {
                return None;
            }
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent).ok()?;
            }
            let max_bytes = std::env::var(FACADE_LOG_MAX_BYTES_ENV)
                .ok()
                .and_then(|raw| raw.trim().parse::<u64>().ok())
                .filter(|value| *value >= 4096)
                .unwrap_or(DEFAULT_MAX_BYTES);
            let written = std::fs::metadata(&path).map(|meta| meta.len()).unwrap_or(0);
            Some(Mutex::new(Journal { path, max_bytes, written }))
        })
        .as_ref()
}

/// Append one phase. Never panics, never blocks a request on a filesystem
/// problem: a journal that cannot be written is a journal that is not written,
/// and the turn it was describing still completes.
pub(crate) fn record(phase: &FacadePhase<'_>) {
    let Some(journal) = journal() else { return };
    let Ok(mut journal) = journal.lock() else { return };
    let line = format!("{}\n", phase.to_line(crate::now_ms().unwrap_or(0)));
    if journal.written + line.len() as u64 > journal.max_bytes {
        let rotated = journal.path.with_extension("jsonl.1");
        let _ = std::fs::remove_file(&rotated);
        if atomic::move_entry(&journal.path, &rotated).is_ok() {
            journal.written = 0;
        }
    }
    let opened = atomic::open_append(&journal.path);
    if let Ok(mut file) = opened {
        if file.write_all(line.as_bytes()).is_ok() {
            journal.written += line.len() as u64;
        }
    }
}

/// The single file the last upstream-refused request is kept in, beside the
/// journal.
const REFUSED_REQUEST_FILE_NAME: &str = "engine-control-facade-last-refused-request.json";

/// Bound for that file. 64 KiB holds a whole Codex turn — the failing one on
/// 2026-09-20 was 64,479 bytes on the wire — and a truncated body is still the
/// shape, the tool list and the message sequence, which is what a reproduction
/// needs.
const REFUSED_REQUEST_MAX_BYTES: usize = 64 * 1024;

/// Keep the TRANSLATED body of a request the engine refused, so the next
/// failure is reproducible without reconstruction.
///
/// WHY IT IS WORTH THE EXCEPTION. Everything else in this module is a size, a
/// count or a typed code, deliberately. This file is not: it is the request
/// itself. On 2026-09-20 ninety turns were refused and not one of their bodies
/// survived anywhere: the journal knew the byte count and the tool count, the
/// engine host had dropped the engine's sentence, and the body had to be
/// reconstructed from the HARNESS's own rollout file before it could be
/// replayed once.
///
/// The exception is bounded in every direction:
///   - it is written ONLY on an upstream refusal, never on a healthy turn;
///   - ONE file, overwritten, so a failing loop cannot grow a corpus (the
///     failing turn repeated ninety times in fourteen minutes);
///   - capped at 64 KiB and passed through the same credential-shaped
///     redaction the journal's upstream bodies use;
///   - OFF whenever the journal is off, because it lives beside it and the
///     journal's env var is the only switch there is.
///
/// Returns the path it wrote, for the journal line to name. Best effort: a
/// refusal that cannot be saved is still a refusal that is answered.
pub(crate) fn persist_refused_request(body: &Value) -> Option<std::path::PathBuf> {
    let journal = journal()?;
    let path = {
        let journal = journal.lock().ok()?;
        journal.path.parent()?.join(REFUSED_REQUEST_FILE_NAME)
    };
    atomic::write_scratch_file(&path, refused_request_payload(body).as_bytes()).ok()?;
    Some(path)
}

/// The exact bytes `persist_refused_request` writes: redacted, then clamped on
/// a character boundary. Pure, so the bound and the redaction are testable
/// without a filesystem or an environment.
pub(crate) fn refused_request_payload(body: &Value) -> String {
    let serialized = redact_long_secret_runs(&body.to_string());
    if serialized.len() <= REFUSED_REQUEST_MAX_BYTES {
        return serialized;
    }
    let mut end = REFUSED_REQUEST_MAX_BYTES;
    while end > 0 && !serialized.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &serialized[..end])
}

/// How many callable tools a Responses request declares. Namespaced groups
/// (`{"type":"namespace","tools":[…]}`) are counted by their CHILDREN, because
/// that is what the model is offered and what the prompt pays for.
pub(crate) fn count_responses_tools(body: &Value) -> usize {
    body.get("tools")
        .and_then(Value::as_array)
        .map(|tools| {
            tools
                .iter()
                .map(|tool| match tool.get("type").and_then(Value::as_str) {
                    Some("namespace") => tool
                        .get("tools")
                        .and_then(Value::as_array)
                        .map(|children| children.len())
                        .unwrap_or(0),
                    _ => 1,
                })
                .sum()
        })
        .unwrap_or(0)
}

/// How many tools an Anthropic Messages request declares.
pub(crate) fn count_messages_tools(body: &Value) -> usize {
    body.get("tools").and_then(Value::as_array).map(Vec::len).unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stream_refusal_preserves_route_and_only_reports_observed_fields() {
        let failure = crate::runtime::UpstreamFailure {
            status: Some(429),
            body: "unfiltered request echo".into(),
            detail: "ă".repeat(150),
        };
        let line = FacadePhase {
            route: "/v1/responses", phase: "error", run_id: Some("run"), plan_id: Some("plan"),
            ..FacadePhase::default()
        }
        .with_stream_refusal(Some(&failure), Some(std::path::Path::new("synthetic.json")))
        .to_line(1);
        assert_eq!(line["route"], "/v1/responses");
        assert_eq!(line["runId"], "run");
        assert_eq!(line["planId"], "plan");
        assert_eq!(line["upstreamStatus"], 429);
        assert_eq!(line["errorDetail"], format!("{}…", "ă".repeat(120)));
        assert_eq!(line["refusedRequestPath"], "synthetic.json");
        assert!(line.get("upstreamBody").is_none());
        let cancelled = FacadePhase {
            route: "/v1/messages", phase: "error", ..FacadePhase::default()
        }.with_stream_refusal(None, None).to_line(2);
        assert_eq!(cancelled["route"], "/v1/messages");
        assert_eq!(cancelled["errorCode"], "upstream_error");
        assert_eq!(cancelled["closedBy"], "upstream");
        for key in ["upstreamStatus", "errorDetail", "upstreamBody", "refusedRequestPath", "runId", "planId"] {
            assert!(cancelled.get(key).is_none());
        }
    }

    #[test]
    fn a_phase_line_carries_no_free_form_value_channel() {
        // The whole redaction argument in one assertion: the recorded document
        // is built from named fields, so a caller cannot attach conversation
        // text even by accident.
        let phase = FacadePhase {
            request_id: "req_1",
            route: "/v1/responses",
            phase: "request.received",
            model: "tiny-a:1b",
            stream: Some(true),
            request_bytes: Some(42_385),
            estimated_prompt_tokens: Some(estimate_tokens(42_385)),
            tool_count: Some(7),
            ..FacadePhase::default()
        };
        let line = phase.to_line(1234);
        assert_eq!(line["requestBytes"], json!(42_385));
        assert_eq!(line["estimatedPromptTokens"], json!(10_597));
        assert_eq!(line["toolCount"], json!(7));
        assert!(line.get("toolName").is_none(), "absent fields stay absent: {line}");
        assert!(line.get("contextWindowTokens").is_none(), "absent fields stay absent: {line}");
    }

    /// 14 Oct 2026: a `length` stop that filled the loaded window is closed as
    /// failed, and its line says so — the phase, the stop, the typed code and
    /// the window beside the two counts that filled it.
    #[test]
    fn a_filled_window_close_carries_the_window_beside_the_counts() {
        let line = FacadePhase {
            request_id: "req_1",
            route: "/v1/responses",
            phase: "response.failed",
            model: "gemma4:26b-a4b",
            finish_reason: Some("length"),
            prompt_tokens: Some(16_693),
            completion_tokens: Some(16_075),
            context_window_tokens: Some(32_768),
            error_code: Some("context_window_exceeded"),
            closed_by: Some("facade"),
            ..FacadePhase::default()
        }
        .to_line(1234);
        assert_eq!(line["phase"], json!("response.failed"));
        assert_eq!(line["finishReason"], json!("length"));
        assert_eq!(line["contextWindowTokens"], json!(32_768));
        assert_eq!(line["promptTokens"], json!(16_693));
        assert_eq!(line["completionTokens"], json!(16_075));
        assert_eq!(line["errorCode"], json!("context_window_exceeded"));
    }

    #[test]
    fn a_long_diagnostic_is_clamped_on_a_character_boundary() {
        let detail = "ă".repeat(400);
        let clamped = clamp_detail(&detail);
        assert!(clamped.len() <= 243, "clamped: {}", clamped.len());
        assert!(clamped.ends_with('…'));
    }

    /// THE JOURNAL NEVER CARRIES PROMPT OR COMPLETION TEXT — INCLUDING WHEN THE
    /// BACKING SERVER QUOTES IT BACK.
    ///
    /// `upstreamBody` was added on 2026-09-21 so an upstream refusal stops being
    /// an anonymous `upstream_error`. It is the body of a non-2xx answer from a
    /// loopback server — but "a loopback server" is not always the shipped
    /// engine, and an OpenAI-compatible one is entitled to name the offending
    /// value in its error document. Whatever it quotes back from the request
    /// does not reach the file.
    #[test]
    fn an_upstream_error_excerpt_drops_request_content_the_engine_quoted_back() {
        let request = json!({
            "model": "tiny-a:1b",
            "messages": [
                { "role": "system", "content": "You are a careful assistant." },
                {
                    "role": "user",
                    "content": "Rotate the production signing key for acme-invoices before Friday",
                },
            ],
        });
        // An OpenAI-shaped refusal that echoes the offending input, as vLLM and
        // several compatible servers do on a validation or window failure.
        let body = r#"{"error":{"message":"This model's maximum context length is 4096 tokens, however you requested 5210. Offending input: Rotate the production signing key for acme-invoices before Friday","type":"invalid_request_error","param":"messages[1].content","code":"context_length_exceeded"}}"#;

        let excerpt = UpstreamErrorExcerpt::of(body, &request).expect("a non-empty body");
        let line = FacadePhase {
            request_id: "req_1",
            route: "/v1/responses",
            phase: "error",
            model: "tiny-a:1b",
            error_code: Some("upstream_error"),
            upstream_status: Some(400),
            upstream_body_excerpt: Some(excerpt),
            ..FacadePhase::default()
        }
        .to_line(1234);
        let written = line.to_string();

        assert!(
            !written.contains("production signing key"),
            "the request's own words reached the journal: {written}",
        );
        assert!(
            !written.contains("acme-invoices"),
            "the request's own words reached the journal: {written}",
        );
        assert!(written.contains(ECHO_MARKER), "the cut is visible to a reader: {written}");
        // The diagnosis — which is the whole reason the field exists — survives.
        assert!(written.contains("maximum context length"), "{written}");
        assert!(written.contains("context_length_exceeded"), "{written}");
        assert!(written.contains("messages[1].content"), "{written}");
        assert_eq!(line["upstreamStatus"], json!(400));
    }

    /// A previous turn's COMPLETION is a previous turn's content: the model's
    /// own answer and its tool arguments travel back up in `messages`, and a
    /// grammar or schema refusal is exactly the kind that quotes them.
    #[test]
    fn an_upstream_error_excerpt_drops_completion_text_and_tool_arguments() {
        let request = json!({
            "messages": [
                { "role": "user", "content": "list the repositories" },
                {
                    "role": "assistant",
                    "content": "I will call the shell tool to enumerate them now.",
                    "tool_calls": [{
                        "function": {
                            "name": "shell",
                            "arguments": "{\"command\":\"ls /home/ana/private-notes\"}",
                        },
                    }],
                },
            ],
        });
        let body = r#"{"error":{"message":"grammar rejected the generated call {\"command\":\"ls /home/ana/private-notes\"} — I will call the shell tool to enumerate them now.","type":"server_error"}}"#;

        let excerpt = UpstreamErrorExcerpt::of(body, &request).expect("a non-empty body");
        let written = excerpt.as_str();
        assert!(!written.contains("private-notes"), "tool arguments reached the journal: {written}");
        assert!(
            !written.contains("enumerate them now"),
            "the model's own sentence reached the journal: {written}",
        );
        assert!(written.contains("grammar rejected"), "the diagnosis survives: {written}");
    }

    /// The shipped engine's template refusal quotes no conversation, so it must
    /// come through whole: an over-eager scrub that ate this would have cost
    /// the field its reason to exist.
    #[test]
    fn an_upstream_error_excerpt_keeps_a_diagnostic_that_quotes_nothing() {
        let request = json!({ "messages": [{ "role": "user", "content": "hello there, engine" }] });
        let body = r#"{"error":{"code":500,"message":"Value is not callable: null at row 40, column 75:\n{%- for tool in tools %}","type":"server_error"}}"#;
        let excerpt = UpstreamErrorExcerpt::of(body, &request).expect("a non-empty body");
        assert_eq!(excerpt.as_str(), body, "an honest diagnostic is untouched");
    }

    /// The bound survives the scrub: credential-shaped runs still go, the 2 KiB
    /// cap still holds, and a transport failure still journals no body at all.
    #[test]
    fn an_upstream_error_excerpt_stays_bounded_and_credential_free() {
        let request = json!({ "messages": [] });
        let secret = "0123456789abcdef0123456789abcdef";
        let redacted =
            UpstreamErrorExcerpt::of(&format!(r#"{{"error":"unauthorized","key":"{secret}"}}"#), &request)
                .expect("a non-empty body");
        assert!(!redacted.as_str().contains(secret), "{}", redacted.as_str());
        assert!(redacted.as_str().contains("unauthorized"));

        let long = UpstreamErrorExcerpt::of(&"x".repeat(4096), &request).expect("a non-empty body");
        assert!(long.as_str().len() <= 2048 + 4, "bounded, got {}", long.as_str().len());

        assert!(UpstreamErrorExcerpt::of("", &request).is_none(), "a transport failure has no body");
        let line = FacadePhase {
            upstream_body_excerpt: None,
            ..FacadePhase::default()
        }
        .to_line(1);
        assert!(line.get("upstreamBody").is_none(), "absent stays absent: {line}");
    }

    /// A short prompt has no 16-character window to match on, and is matched
    /// whole instead — otherwise the one case a person is most likely to test
    /// by hand would be the one case that leaked.
    #[test]
    fn a_short_prompt_is_matched_whole() {
        let request = json!({ "messages": [{ "role": "user", "content": "ana@example.com" }] });
        let excerpt = UpstreamErrorExcerpt::of(
            r#"{"error":{"message":"bad input: ana@example.com"}}"#,
            &request,
        )
        .expect("a non-empty body");
        assert!(!excerpt.as_str().contains("ana@example.com"), "{}", excerpt.as_str());
        assert!(excerpt.as_str().contains("bad input"), "{}", excerpt.as_str());
    }

    #[test]
    fn namespaced_tool_groups_are_counted_by_their_children() {
        let body = json!({
            "tools": [
                { "type": "function", "name": "shell" },
                { "type": "namespace", "name": "mcp", "tools": [
                    { "type": "function", "name": "a" },
                    { "type": "function", "name": "b" },
                ]},
            ]
        });
        assert_eq!(count_responses_tools(&body), 3);
    }
}
