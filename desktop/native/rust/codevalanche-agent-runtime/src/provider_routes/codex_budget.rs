//! L5h: the context budget of one Codex turn on a Codevalanche-served local
//! model, ported from `codexCliLocalContextBudget.ts`.
//!
//! Two answers, both pure:
//! - [`describe_refusal`]: BEFORE the spawn, the estimate for this prompt
//!   against the window the engine actually loaded, refused with both numbers
//!   when it cannot fit (only on the Codex version it was measured on, see
//!   [`is_calibrated_for`]);
//! - [`describe_exhaustion`]: AFTER a terminal transport failure, a 502 or a
//!   typed overflow mapped to a sentence that names how much of the window the
//!   turn had reached.
use regex::Regex;
use std::sync::OnceLock;

/// `CODEX_LOCAL_HARNESS_PROMPT_OVERHEAD_TOKENS`: Codex's own prompt overhead.
pub const HARNESS_PROMPT_OVERHEAD_TOKENS: u64 = 9_340;
/// `CODEX_LOCAL_HARNESS_PROMPT_OVERHEAD_PROVENANCE.cliVersion`.
pub const CALIBRATED_CLI_VERSION: &str = "0.154.0";
/// `CODEX_LOCAL_ANSWER_HEADROOM_TOKENS`: room the turn keeps for the answer.
pub const ANSWER_HEADROOM_TOKENS: u64 = 3_372;
/// `CODEX_LOCAL_MINIMUM_CONTEXT_TOKENS`.
pub const MINIMUM_CONTEXT_TOKENS: u64 = HARNESS_PROMPT_OVERHEAD_TOKENS + ANSWER_HEADROOM_TOKENS;
const ESTIMATE_CHARS_PER_TOKEN: u64 = 4;
/// How full the window must have been for a 502 to read as a filled window.
const EXHAUSTION_RATIO: f64 = 0.75;

/// `CodexLocalContextVerdict`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Verdict {
    pub code: String,
    pub message: String,
}

/// `CodexLocalTransportFailure`: the transport failure the CLI reported last.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TransportFailure {
    pub status: Option<u64>,
    pub code: Option<String>,
    pub reason: String,
}

fn parse_semver(version: &str) -> Option<(u64, u64, u64)> {
    let trimmed = codevalanche_ai_connections::trim_ecma(version);
    let core = trimmed
        .strip_prefix('v')
        .unwrap_or(trimmed)
        .split(['-', '+'])
        .next()?;
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

/// `isCodexLocalContextBudgetCalibratedFor` (F4): applies to the calibrated
/// Codex baseline (`0.154.0`) and newer semver releases (`0.156.1`, `0.162.1`,
/// etc.) rather than turning off silently on every CLI upgrade.
pub fn is_calibrated_for(cli_version: Option<&str>) -> bool {
    let Some(min_version) = parse_semver(CALIBRATED_CLI_VERSION) else {
        return false;
    };
    cli_version
        .and_then(parse_semver)
        .is_some_and(|version| version >= min_version)
}

/// `text.length` in UTF-16 code units, as JS counts them.
fn js_length(text: &str) -> u64 {
    text.encode_utf16().count() as u64
}

/// `estimateCodexLocalUserPromptTokens`.
pub fn estimate_user_prompt_tokens(display_prompt: &str) -> u64 {
    js_length(display_prompt).div_ceil(ESTIMATE_CHARS_PER_TOKEN)
}

/// `estimateCodexLocalPromptTokens`: overhead plus the prompt.
pub fn estimate_prompt_tokens(display_prompt: &str, injected_instructions: &str, dynamic_tool_definitions: &str) -> u64 {
    HARNESS_PROMPT_OVERHEAD_TOKENS
        + estimate_user_prompt_tokens(display_prompt)
        + estimate_user_prompt_tokens(injected_instructions)
        + estimate_user_prompt_tokens(dynamic_tool_definitions)
}

/// `formatTokens`: `toLocaleString("en-US")` of a whole number.
fn format_tokens(value: u64) -> String {
    let digits = value.to_string();
    let mut out = String::new();
    for (index, digit) in digits.chars().enumerate() {
        if index > 0 && (digits.len() - index) % 3 == 0 {
            out.push(',');
        }
        out.push(digit);
    }
    out
}

/// `positive`: a safe, positive integer, else unknown.
fn positive(value: Option<u64>) -> Option<u64> {
    value.filter(|n| *n > 0 && *n <= 9_007_199_254_740_991)
}

/// `describeCodexLocalContextRefusal` input.
#[derive(Clone, Copy, Debug)]
pub struct RefusalInput<'a> {
    pub effective_window_tokens: Option<u64>,
    pub max_window_tokens: Option<u64>,
    pub display_prompt: &'a str,
    /// Text Codevalanche adds to the turn input itself; counted as overhead.
    pub injected_instructions: &'a str,
    /// Additional host tool definitions, beyond the baseline native toolset.
    pub dynamic_tool_definitions: &'a str,
    pub model_label: &'a str,
}

/// `describeCodexLocalContextRefusal`: refuse before the spawn when the
/// estimated first request plus room to answer does not fit the effective
/// window. `None` when the window is unknown or the prompt fits.
pub fn describe_refusal(input: &RefusalInput<'_>) -> Option<Verdict> {
    let effective = positive(input.effective_window_tokens)?;
    let prompt_tokens = estimate_user_prompt_tokens(input.display_prompt);
    let overhead = HARNESS_PROMPT_OVERHEAD_TOKENS
        + estimate_user_prompt_tokens(input.injected_instructions)
        + estimate_user_prompt_tokens(input.dynamic_tool_definitions);
    let estimated = overhead + prompt_tokens;
    let required = estimated + ANSWER_HEADROOM_TOKENS;
    if effective >= required {
        return None;
    }
    let label = input.model_label;
    let capped_by_build = positive(input.max_window_tokens).filter(|max| *max < required);
    let remedy = match capped_by_build {
        Some(max) => format!(" {label} tops out at {} tokens on this build, so shorten the prompt or pick a smaller model.", format_tokens(max)),
        None => " Shorten the prompt, or raise the default context for local models in Settings > Local Models > Runtime.".to_owned(),
    };
    Some(Verdict {
        code: "local_engine_context_too_small_for_codex".into(),
        message: format!(
            "Codex needs about {} tokens of context for this prompt (an estimated {}: the harness's own {} plus about {} for your prompt, and {} to answer), but {label} is loaded with {} on this PC.{remedy}",
            format_tokens(required),
            format_tokens(estimated),
            format_tokens(overhead),
            format_tokens(prompt_tokens),
            format_tokens(ANSWER_HEADROOM_TOKENS),
            format_tokens(effective),
        ),
    })
}

/// `describeCodexLocalContextExhaustion` input.
#[derive(Clone, Copy, Debug)]
pub struct ExhaustionInput<'a> {
    pub failure: Option<&'a TransportFailure>,
    pub active_context_tokens: Option<u64>,
    pub effective_window_tokens: Option<u64>,
    pub model_label: &'a str,
}

fn word_char(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}
/// `/\bcontext_window_exceeded\b/u`.
fn names_context_window_exceeded(reason: &str) -> bool {
    const NEEDLE: &str = "context_window_exceeded";
    let bytes = reason.as_bytes();
    reason.match_indices(NEEDLE).any(|(at, _)| {
        let before = at == 0 || !word_char(bytes[at - 1]);
        let after = at + NEEDLE.len() >= bytes.len() || !word_char(bytes[at + NEEDLE.len()]);
        before && after
    })
}
fn bad_gateway_pattern() -> &'static Regex {
    static PATTERN: OnceLock<Regex> = OnceLock::new();
    PATTERN.get_or_init(|| Regex::new(r"(?i)(?-u:\b)502(?-u:\b)|bad gateway").expect("the pattern compiles"))
}
fn fit_sentence_pattern() -> &'static Regex {
    static PATTERN: OnceLock<Regex> = OnceLock::new();
    PATTERN.get_or_init(|| {
        Regex::new(r#"The prompt (?:is [0-9]+ tokens, which )?does not fit this model's effective context window[^"}\n]*"#).expect("the pattern compiles")
    })
}

/// `describeCodexLocalContextExhaustion`: a terminal local-route failure that
/// is really the window. The typed overflow keeps the engine's own sentence
/// (or the bare code, which the run reads as the localized class sentence);
/// the anonymous `502 Bad Gateway` takes its numbers from the last retained
/// context reading. `None` when the failure is neither, when no reading
/// arrived, or when the window is unknown: a genuine infrastructure fault is
/// never relabelled as a full window.
pub fn describe_exhaustion(input: &ExhaustionInput<'_>) -> Option<Verdict> {
    let failure = input.failure?;
    let reason = codevalanche_ai_connections::trim_ecma(&failure.reason);
    if failure.code.as_deref() == Some("context_window_exceeded") || names_context_window_exceeded(reason) {
        let sentence = fit_sentence_pattern().find(reason).map(|found| codevalanche_ai_connections::trim_ecma(found.as_str())).filter(|s| !s.is_empty());
        return Some(Verdict { code: "context_window_exceeded".into(), message: sentence.unwrap_or("context_window_exceeded").to_owned() });
    }
    let bad_gateway = failure.status == Some(502) || bad_gateway_pattern().is_match(reason);
    if !bad_gateway {
        return None;
    }
    let window = positive(input.effective_window_tokens)?;
    let reached = positive(input.active_context_tokens)?;
    let held = format!(
        "about {} of the {}-token context window {} is loaded with on this PC",
        format_tokens(reached),
        format_tokens(window),
        input.model_label
    );
    if reached as f64 / window as f64 >= EXHAUSTION_RATIO {
        return Some(Verdict {
            code: "local_engine_context_window_filled".into(),
            message: format!("The local engine stopped answering (502 Bad Gateway) after this run filled {held}. Start a new conversation or shorten the prompt; to keep more history in one run, load the model with a larger context under Settings > Local Models > Runtime."),
        });
    }
    Some(Verdict {
        code: "local_engine_upstream_failed".into(),
        message: format!("The local engine stopped answering (502 Bad Gateway) while this run held {held}; the window was not full, so the cause is the engine itself. Try again; if it repeats, restart the local engine from Settings > Local Models."),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn is_calibrated_for_accepts_0_154_0_and_newer_codex_versions() {
        for ok in ["0.154.0", "0.156.1", "0.162.1", "0.170.0-beta.1", "1.0.0"] {
            assert!(is_calibrated_for(Some(ok)), "{ok} must be calibrated");
        }
        for bad in [None, Some(""), Some("0.153.9"), Some("0.100.0"), Some("unknown")] {
            assert!(!is_calibrated_for(bad), "{bad:?} must not be calibrated");
        }
    }
}
