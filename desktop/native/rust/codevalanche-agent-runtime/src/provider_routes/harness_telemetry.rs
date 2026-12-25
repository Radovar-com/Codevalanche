//! L5h: the harness telemetry lines a managed local Codex run puts on the
//! run's stdout stream (`codevalancheAgentHarnessTelemetry.ts`), the loading
//! notice's throttle (`createManagedLocalPreparation`'s `onProgress`) and the
//! generation-progress poller's decisions (`codexCliLocalGenerationProgress.ts`).
//! Every line is descriptive: nothing here decides a run's outcome.
use super::engine::{acquire::Progress, StatusRead};
use serde_json::{json, Value};

pub const WAITING_FORMAT: &str = "codevalanche.harness_waiting.v1";
pub const GENERATION_SPEED_FORMAT: &str = "codevalanche.harness_generation_speed.v1";
const MAX_SAFE: u64 = 9_007_199_254_740_991;
const MAX_MODEL_LABEL_LENGTH: usize = 120;

fn stringify(value: &Value) -> String {
    codevalanche_projects::fs::json_stringify(value, false)
}
/// `Number.isSafeInteger(value) && value >= 0`.
fn safe_integer(value: &Value) -> Option<u64> {
    if let Some(n) = value.as_u64() {
        return (n <= MAX_SAFE).then_some(n);
    }
    value.as_f64().filter(|f| f.fract() == 0.0 && *f >= 0.0 && *f <= MAX_SAFE as f64).map(|f| f as u64)
}

/// `buildCodevalancheHarnessWaitingEnvelope`: the prefill wait. An unknown
/// prompt size is ABSENT (null), never zero.
pub fn waiting_envelope(source: &str, prompt_tokens: Option<u64>, elapsed_ms: u64) -> String {
    stringify(&json!({
        "format": WAITING_FORMAT,
        "source": source,
        "phase": "prefill",
        "promptTokens": prompt_tokens.filter(|n| *n > 0 && *n <= MAX_SAFE),
        "elapsedMs": if elapsed_ms <= MAX_SAFE { elapsed_ms } else { 0 },
    }))
}

/// `readModelLabel`: one line, bounded; anything else is "not said".
fn model_label(label: Option<&str>) -> Option<String> {
    let collapsed = label?.split(js_whitespace).filter(|part| !part.is_empty()).collect::<Vec<_>>().join(" ");
    let trimmed = codevalanche_ai_connections::trim_ecma(&collapsed);
    if trimmed.is_empty() {
        return None;
    }
    let units: Vec<u16> = trimmed.encode_utf16().take(MAX_MODEL_LABEL_LENGTH).collect();
    Some(String::from_utf16_lossy(&units))
}
/// JS `\s`: Unicode White_Space without NEL (U+0085), plus the byte order mark.
fn js_whitespace(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

/// `buildCodevalancheHarnessModelLoadingEnvelope`: the load that happens BEFORE
/// the harness exists, in the same format as the prefill wait.
pub fn loading_envelope(source: &str, label: Option<&str>, elapsed_ms: u64) -> String {
    stringify(&json!({
        "format": WAITING_FORMAT,
        "source": source,
        "phase": "loading",
        "modelLabel": model_label(label),
        "elapsedMs": if elapsed_ms <= MAX_SAFE { elapsed_ms } else { 0 },
    }))
}

/// `readCodevalancheEngineUsageExtension`: `usage.codevalanche` with ALL FOUR
/// numbers (`promptTokens`, `promptMs`, `predictedTokens`, `predictedMs`), safe
/// non-negative integers, the two `predicted*` above zero. Half a measurement
/// is no measurement.
pub fn engine_usage_extension(usage: &Value) -> Option<[u64; 4]> {
    let extension = usage.get("codevalanche").filter(|v| v.is_object())?;
    let prompt_tokens = safe_integer(&extension["promptTokens"])?;
    let prompt_ms = safe_integer(&extension["promptMs"])?;
    let predicted_tokens = safe_integer(&extension["predictedTokens"]).filter(|n| *n > 0)?;
    let predicted_ms = safe_integer(&extension["predictedMs"]).filter(|n| *n > 0)?;
    Some([prompt_tokens, prompt_ms, predicted_tokens, predicted_ms])
}

/// `buildCodevalancheHarnessGenerationSpeedEnvelope`.
pub fn generation_speed_envelope(source: &str, usage: &Value) -> Option<String> {
    let [prompt_tokens, prompt_ms, predicted_tokens, predicted_ms] = engine_usage_extension(usage)?;
    Some(stringify(&json!({
        "format": GENERATION_SPEED_FORMAT,
        "source": source,
        "promptTokens": prompt_tokens,
        "promptMs": prompt_ms,
        "predictedTokens": predicted_tokens,
        "predictedMs": predicted_ms,
    })))
}

/// Check of 1.1.58: the run waits for another model's turn to finish before
/// its own model can be loaded; the line says so instead of an error.
pub fn queued_envelope(source: &str, label: Option<&str>, elapsed_ms: u64) -> String {
    stringify(&json!({
        "format": WAITING_FORMAT,
        "source": source,
        "phase": "queued",
        "modelLabel": model_label(label),
        "elapsedMs": if elapsed_ms <= MAX_SAFE { elapsed_ms } else { 0 },
    }))
}

/// Check of 1.1.58: another conversation's turn on the same model has the
/// engine (it answers one request at a time); this run answers after it.
pub fn turn_envelope(source: &str, label: Option<&str>, elapsed_ms: u64) -> String {
    stringify(&json!({
        "format": WAITING_FORMAT,
        "source": source,
        "phase": "turn",
        "modelLabel": model_label(label),
        "elapsedMs": if elapsed_ms <= MAX_SAFE { elapsed_ms } else { 0 },
    }))
}

/// The owner's answer was received; another automation works in the project, and this
/// run goes on after it ends (`runtime/answer_turn.rs`).
pub fn automation_envelope() -> String {
    stringify(&json!({"format": WAITING_FORMAT, "source": "claude_cli", "phase": "automation", "elapsedMs": 0}))
}

/// How often the model-loading notice may speak (`now() - lastLoading >= 5000`).
pub const LOADING_BEAT_MS: u64 = 5_000;

/// The loading notice's decision (`createManagedLocalPreparation`'s
/// `onProgress`): the run's own model being brought up (a status read the
/// engine answered, naming this tag, as `starting`) speaks at once and then at
/// most once per beat, with the acquisition's elapsed time.
pub struct LoadingNotice {
    model_tag: String,
    last_ms: Option<u64>,
}
impl LoadingNotice {
    pub fn new(model_tag: &str) -> Self {
        Self { model_tag: model_tag.to_owned(), last_ms: None }
    }
    /// The elapsed time to announce, if this progress is owed a notice at `now_ms`.
    pub fn observe(&mut self, now_ms: u64, progress: &Progress) -> Option<u64> {
        if progress.status_read != StatusRead::Answered || progress.tag.as_deref() != Some(self.model_tag.as_str()) || progress.status != "starting" {
            return None;
        }
        if self.last_ms.is_some_and(|last| now_ms.saturating_sub(last) < LOADING_BEAT_MS) {
            return None;
        }
        self.last_ms = Some(now_ms);
        Some(progress.elapsed_ms)
    }
    /// The elapsed time to announce while another model's turn holds the
    /// engine and this run waits for it, on the same beat as the loading line.
    pub fn observe_queued(&mut self, now_ms: u64, progress: &Progress) -> Option<u64> {
        let other = progress.tag.as_deref().is_some_and(|loaded| loaded != self.model_tag);
        if progress.status_read != StatusRead::Answered || !other || progress.active_rounds == 0 {
            return None;
        }
        if self.last_ms.is_some_and(|last| now_ms.saturating_sub(last) < LOADING_BEAT_MS) {
            return None;
        }
        self.last_ms = Some(now_ms);
        Some(progress.elapsed_ms)
    }
}

pub const PROGRESS_FETCH_TIMEOUT_MS: u64 = 2_000;
pub const PROGRESS_MAX_BACKOFF_MS: u64 = 15_000;
/// Progress never owns the run verdict: an engine that keeps not answering
/// ends the POLLER, not the run.
pub const PROGRESS_MAX_CONSECUTIVE_FAILURES: u32 = 6;
pub const PROGRESS_INTERVAL_MS: u64 = 1_000;

/// What the poller does after one poll.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Next {
    /// Poll again after this many milliseconds.
    After(u64),
    Stop,
}

/// `startManagedLocalGenerationProgress`'s loop: a changed measurement is
/// announced once; failures back off and end the poller after six in a row.
pub struct GenerationProgress {
    interval_ms: u64,
    last: String,
    failures: u32,
}
impl GenerationProgress {
    pub fn new(interval_ms: u64) -> Self {
        Self { interval_ms, last: String::new(), failures: 0 }
    }
    /// One poll's answer: the parsed body of a successful response, or `None`
    /// for anything else. Returns the line to announce (with its newline) and
    /// what to do next.
    pub fn after_poll(&mut self, body: Option<&Value>) -> (Option<String>, Next) {
        let mut announce = None;
        if let Some(body) = body {
            if let Some(line) = generation_speed_envelope("codex_cli", body) {
                if line != self.last {
                    self.last = line.clone();
                    announce = Some(format!("{line}\n"));
                }
            }
        }
        self.failures = if body.is_some() { 0 } else { self.failures + 1 };
        if self.failures >= PROGRESS_MAX_CONSECUTIVE_FAILURES {
            return (announce, Next::Stop);
        }
        let delay = if self.failures == 0 {
            self.interval_ms
        } else {
            PROGRESS_MAX_BACKOFF_MS.min(self.interval_ms.saturating_mul(1u64 << self.failures))
        };
        (announce, Next::After(delay))
    }
}
