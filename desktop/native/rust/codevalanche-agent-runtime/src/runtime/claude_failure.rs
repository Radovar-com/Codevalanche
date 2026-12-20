//! How a failed Claude CLI turn is filed, exactly as the incumbent files it
//! (`claudeCliRunHelperUtils.ts` `classifyClaudeCliErrorCode`,
//! `claudeCliChildFailure.ts`, `claudeCliProviderRefusalEnding.ts` and the
//! settled-child branch of `claudeCliExternalAgentProvider.ts`).
//!
//! The code decides what the Studio says and which button it draws: a
//! refused sign-in (`claude_cli_not_signed_in`, recorded against the
//! credential so AI Providers stops saying "Connected"), the transient OAuth
//! lock another Claude Code holds, a 429, a CLI too old for the model, a CLI
//! that could not be started, the lost session of a resumed turn (N1-02), the
//! #152 cold start ("Claude was still starting"), and the CLI's own words
//! (F3/F4 `claude_cli_error_result`) whenever it explained the failure.
//! Replayed against `claude-failure-node.json` (`scripts/fn3/claude-failure-oracle.mts`).
use codevalanche_agent_process::redaction;
use regex::Regex;
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

pub const STILL_STARTING_CODE: &str = "claude_cli_still_starting";
pub const ERROR_RESULT_CODE: &str = "claude_cli_error_result";
pub const SESSION_NOT_FOUND_CODE: &str = "claude_cli_session_not_found";
pub const LOCAL_ENGINE_UNAVAILABLE_CODE: &str = "local_engine_unavailable";
/// `CLAUDE_CLI_COLD_START_WINDOW_MS`.
pub const COLD_START_WINDOW_MS: u64 = 30 * 60_000;
const TAIL_MARKER: &str = "\n\nstderr tail:\n";

/// The run's credential route (`ClaudeCliCredentialRoute`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CredentialRoute {
    Subscription,
    AnthropicApiKey,
    LocalEngine,
    LocalServer,
    VendorApiGateway,
}
impl CredentialRoute {
    pub fn parse(value: &str) -> Option<Self> {
        Some(match value {
            "subscription" => Self::Subscription,
            "anthropic_api_key" => Self::AnthropicApiKey,
            "local_engine" => Self::LocalEngine,
            "local_server" => Self::LocalServer,
            "vendor_api_gateway" => Self::VendorApiGateway,
            _ => return None,
        })
    }
    /// Every Claude Code driver the native runtime plans: the subscription,
    /// the Anthropic key, the managed engine (L5b), and the L5a routes (a
    /// vendor's API-key gateway, the person's own loopback server).
    pub fn for_driver(driver_id: &str) -> Option<Self> {
        match driver_id {
            "anthropic-cli" => Some(Self::Subscription),
            "anthropic" => Some(Self::AnthropicApiKey),
            // L5b: Claude Code over the managed engine.
            crate::provider_routes::engine::DRIVER_ID => Some(Self::LocalEngine),
            // L5a: the external local servers.
            "lmstudio" | "openai-compatible-local" => Some(Self::LocalServer),
            // L5a: a vendor gateway, only on the harness it is pointed at.
            _ => crate::provider_routes::gateways::gateway(driver_id)
                .filter(|gateway| gateway.harness_id == "claude-code")
                .map(|_| Self::VendorApiGateway),
        }
    }
    /// `claudeCliRunCredentialBinding.ts` `providerLabel` (a gateway names its vendor).
    fn provider_label(self) -> Option<&'static str> {
        matches!(self, Self::Subscription | Self::AnthropicApiKey).then_some("Anthropic")
    }
}

/// The route a settled Claude Code run of `driver_id` is filed under, with
/// the provider the Q83 ending names.
pub fn filing_route(driver_id: &str) -> Option<(CredentialRoute, Option<&'static str>)> {
    let route = CredentialRoute::for_driver(driver_id)?;
    let label = match route {
        // A gateway names its vendor.
        CredentialRoute::VendorApiGateway => crate::provider_routes::gateways::gateway(driver_id).map(|gateway| gateway.vendor_label),
        _ => route.provider_label(),
    };
    Some((route, label))
}

fn re(cell: &'static OnceLock<Regex>, pattern: &str) -> &'static Regex {
    cell.get_or_init(|| Regex::new(pattern).expect("static pattern"))
}
// JS `\D` is `[^0-9]` and an un-flagged `\b` is the ASCII word boundary.
fn status(code: &str) -> String {
    format!("(?:^|[^0-9]){code}(?:[^0-9]|$)")
}

fn failure_part(normalized: &str) -> &str {
    normalized.find(TAIL_MARKER).map_or(normalized, |at| &normalized[..at])
}

/// `isClaudeCliCredentialShapedRefusal`.
fn credential_shaped(normalized: &str) -> bool {
    static API401: OnceLock<Regex> = OnceLock::new();
    static S401: OnceLock<Regex> = OnceLock::new();
    let failure = failure_part(normalized);
    [
        "failed to authenticate",
        "oauth session expired",
        "oauth token has expired",
        "oauth token is expired",
        "authentication_error",
        "not logged in",
        "not authenticated",
        "login required",
        "authentication_failed",
        "invalid authentication credentials",
        "invalid api key",
        "please run /login",
    ]
    .iter()
    .any(|phrase| normalized.contains(phrase))
        || re(&API401, r"(?:^|[^A-Za-z0-9_])api error:?\s*401(?:[^A-Za-z0-9_]|$)")
            .is_match(normalized)
        || re(&S401, &status("401")).is_match(failure)
        || failure.contains("/login")
        || failure.contains("unauthorized")
}

/// `isClaudeCliLocalEngineModelNotFound`.
fn local_model_not_found(normalized: &str) -> bool {
    static S404: OnceLock<Regex> = OnceLock::new();
    let failure = failure_part(normalized);
    (re(&S404, &status("404")).is_match(failure)
        && (failure.contains("model not found") || failure.contains("model_not_found")))
        || (failure.contains("issue with the selected model") && failure.contains("may not exist"))
}

/// `isClaudeCliLocalEngineTransportFailure`.
fn local_transport_failure(normalized: &str) -> bool {
    static GATEWAY: OnceLock<Regex> = OnceLock::new();
    [
        "econnrefused",
        "econnreset",
        "econnaborted",
        "enotfound",
        "epipe",
        "connection refused",
        "connection error",
        "connection closed",
        "socket hang up",
        "fetch failed",
        "network error",
        "upstream_error",
    ]
    .iter()
    .any(|signature| normalized.contains(signature))
        || re(&GATEWAY, &status("50[234]")).is_match(normalized)
}

/// `classifyClaudeCliErrorCode`: the verdict read from the shape of a failure.
pub fn classify_error_code(message: &str, aborted: bool, route: Option<CredentialRoute>) -> &'static str {
    static RATE: OnceLock<Regex> = OnceLock::new();
    static SPAWN: OnceLock<Regex> = OnceLock::new();
    let normalized = message.to_lowercase();
    let normalized = normalized.as_str();
    if aborted || normalized.contains("claude_cli_aborted") || normalized.contains("claude_cli_timeout_after_") {
        return "claude_cli_turn_cancelled_or_timed_out";
    }
    if route == Some(CredentialRoute::LocalServer)
        && (local_transport_failure(normalized) || credential_shaped(normalized))
    {
        return "claude_cli_local_server_unavailable";
    }
    if route == Some(CredentialRoute::LocalEngine) {
        if local_model_not_found(normalized) {
            return "unknown_local_model";
        }
        if local_transport_failure(normalized) || credential_shaped(normalized) {
            return LOCAL_ENGINE_UNAVAILABLE_CODE;
        }
    }
    if normalized.contains("failed to refresh oauth token") {
        return "claude_cli_oauth_refresh_busy";
    }
    if credential_shaped(normalized) {
        return "claude_cli_not_signed_in";
    }
    if normalized.contains("rate limit")
        || normalized.contains("rate_limit_error")
        || normalized.contains("too many requests")
        || re(
            &RATE,
            r#"(?:api error|http|status(?:[ _]?code)?|error_status)["']?\s*[:=]?\s*429(?:[^A-Za-z0-9_]|$)"#,
        )
        .is_match(normalized)
    {
        return "claude_cli_rate_limited";
    }
    if re(
        &SPAWN,
        r#"(?:^|[\s;:'"])spawn\s[^\n]*?\s(?:enoent|eacces|eperm|einval)(?:[^A-Za-z0-9_]|$)"#,
    )
    .is_match(normalized)
        || normalized.contains("command not found")
        || normalized.contains("is not recognized as an internal or external command")
    {
        return "claude_cli_not_installed";
    }
    if normalized.contains("does not support this model") && normalized.contains("or newer is required") {
        return "claude_cli_too_old_for_model";
    }
    "claude_cli_external_agent_failed"
}

/// `isClaudeCliMissingConversationSessionError`.
pub fn is_missing_session(message: &str) -> bool {
    static MISSING: OnceLock<Regex> = OnceLock::new();
    re(
        &MISSING,
        r"(?i)(?:^|[^A-Za-z0-9_])no conversation found with session id(?:[^A-Za-z0-9_]|$)",
    )
    .is_match(message)
}

/// #152 (`createClaudeCliColdStartSignIn`): the app's one tracker. One
/// subscription sign-in refusal per app start is excused as "still
/// starting" while no Claude turn has run to its end and the app started
/// less than [`COLD_START_WINDOW_MS`] ago.
pub struct ColdStart {
    state: Mutex<(bool, bool)>,
    started: Instant,
    fixed_uptime_ms: Option<u64>,
}
impl Default for ColdStart {
    fn default() -> Self {
        Self::new()
    }
}
impl ColdStart {
    /// Uptime is measured from now: the runtime composes once, at app start.
    pub fn new() -> Self {
        Self { state: Mutex::new((false, false)), started: Instant::now(), fixed_uptime_ms: None }
    }
    /// A tracker whose app started `uptime_ms` ago (tests, the oracle replay).
    pub fn with_uptime(uptime_ms: u64, ran: bool) -> Self {
        Self { state: Mutex::new((ran, false)), started: Instant::now(), fixed_uptime_ms: Some(uptime_ms) }
    }
    fn uptime_ms(&self) -> u64 {
        self.fixed_uptime_ms
            .unwrap_or_else(|| self.started.elapsed().as_millis().min(u64::MAX as u128) as u64)
    }
    /// True at most once: whether THIS refusal is the one a cold start excuses.
    pub fn excuse_refusal(&self) -> bool {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let (ran, excused) = *state;
        if ran || excused || self.uptime_ms() >= COLD_START_WINDOW_MS {
            return false;
        }
        state.1 = true;
        true
    }
    /// A Claude turn ran to its end, so no later refusal is excused.
    pub fn note_turn_ran(&self) {
        self.state.lock().unwrap_or_else(|e| e.into_inner()).0 = true;
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Classified {
    pub code: String,
    pub message: String,
    /// Q53: the CLI refused the subscription credential this run started with.
    pub sign_in_refused: bool,
}

/// `classifyClaudeCliChildFailure`.
pub fn classify_child_failure(
    message: &str,
    aborted: bool,
    route: CredentialRoute,
    cold_start: Option<&ColdStart>,
    account_verified: bool,
) -> Classified {
    let code = if message.starts_with("claude_cli_process_tree_termination_failed") {
        "claude_cli_process_tree_termination_failed"
    } else {
        classify_error_code(message, aborted, Some(route))
    };
    if code == "claude_cli_not_signed_in"
        && route == CredentialRoute::Subscription
        && account_verified
        && cold_start.is_some_and(ColdStart::excuse_refusal)
    {
        return Classified { code: STILL_STARTING_CODE.into(), message: message.into(), sign_in_refused: false };
    }
    Classified {
        code: code.into(),
        message: if code == LOCAL_ENGINE_UNAVAILABLE_CODE {
            format!("The Codevalanche Local AI Engine stopped answering while this run was executing, so Claude Code could not continue. Engine reason: {message}")
        } else {
            message.into()
        },
        sign_in_refused: code == "claude_cli_not_signed_in" && route == CredentialRoute::Subscription,
    }
}

/// `fileClaudeCliFailureCode`: a failure in the CLI's own words never takes a
/// code whose Studio copy would be shown instead of those words.
pub fn file_failure_code(classified: &str, failure_in_cli_words: bool) -> String {
    if failure_in_cli_words
        && matches!(
            classified,
            "claude_cli_external_agent_failed"
                | "claude_cli_rate_limited"
                | "claude_cli_too_old_for_model"
                | "claude_cli_not_installed"
        )
    {
        ERROR_RESULT_CODE.into()
    } else {
        classified.into()
    }
}

/// `fileClaudeCliSessionGone` (N1-02).
pub fn file_session_gone(
    identity_failure: Option<&(String, String)>,
    resumed: bool,
    exit_code: i32,
    stream_bound: bool,
    stderr_tail: &str,
) -> Option<(String, String)> {
    let failure = identity_failure?;
    if failure.0 != "claude_cli_stream_identity_required" || !resumed || exit_code == 0 || stream_bound {
        return Some(failure.clone());
    }
    match stderr_tail.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).find(|l| is_missing_session(l)) {
        Some(line) => Some((SESSION_NOT_FOUND_CODE.into(), redaction::trim_ecma(line).into())),
        None => Some(failure.clone()),
    }
}

/// `describeClaudeCliProviderRefusalEnding` (Q83), with the Studio bundle's English bytes.
pub fn provider_refusal_ending(provider_label: Option<&str>, code: &str, message: &str) -> Option<(String, String)> {
    static NO_CREDIT: OnceLock<Regex> = OnceLock::new();
    static API_ERROR: OnceLock<Regex> = OnceLock::new();
    static S402: OnceLock<Regex> = OnceLock::new();
    let provider = redaction::trim_ecma(provider_label?);
    if provider.is_empty() {
        return None;
    }
    let answered = code == "claude_cli_rate_limited"
        || re(&API_ERROR, r"(?i)(?:^|[^A-Za-z0-9_])api error(?:[^A-Za-z0-9_]|$)").is_match(message)
        || re(&S402, r"(?:^|[^A-Za-z0-9_])402(?:[^A-Za-z0-9_]|$)").is_match(message);
    if answered
        && re(
            &NO_CREDIT,
            r"(?i)insufficient[\s_-]*(?:balance|quota|funds|credits?)|no resource package|recharge|out of credits?|credit balance is too low|payment required|余额不足|餘額不足",
        )
        .is_match(message)
    {
        return Some((
            "claude_cli_provider_no_credit".into(),
            format!("{provider} refused the request because the account has no credit left. Add credit to that account, or choose another model."),
        ));
    }
    (code == "claude_cli_rate_limited").then(|| {
        (
            "claude_cli_provider_rate_limited".into(),
            format!("{provider} is limiting requests, so the run stopped. Wait a minute and try again, or choose another model."),
        )
    })
}

/// `appendExternalAgentDiagnosticTail`.
pub fn append_diagnostic_tail(message: &str, stderr_tail: &str) -> String {
    let safe = redaction::diagnostic(message);
    let tail = redaction::diagnostic(stderr_tail);
    let tail = redaction::trim_ecma(&tail);
    if tail.is_empty() {
        safe
    } else {
        format!("{safe}{TAIL_MARKER}{tail}")
    }
}

/// What the Claude actor knows once its child settled; nothing in it is a
/// credential (the texts are the collector's redacted ones).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ChildReport {
    /// The collector's identity refusal (`getStreamIdentityFailure()`), code and message.
    pub identity_failure: Option<(String, String)>,
    /// The turn resumed or forked a native session.
    pub resumed: bool,
    /// The native exit code; a child that ended without one counts as 1.
    pub exit_code: i32,
    /// The stream named a session or a model before it ended.
    pub stream_bound: bool,
    pub stderr_tail: String,
    pub collector_failure: Option<String>,
    pub failure_in_cli_words: bool,
    /// The CLI wrote a successful terminal result.
    pub has_terminal_result: bool,
    pub pending_background_tasks: usize,
}

/// The settled-child branch of `claudeCliExternalAgentProvider.ts`: an
/// identity refusal, the N1-02 lost session, then the failed turn with its
/// Q83 provider ending and F3/F4 words.
pub fn file_settled_child(
    report: &ChildReport,
    route: CredentialRoute,
    cold_start: Option<&ColdStart>,
    account_verified: bool,
) -> Classified {
    file_settled_child_labelled(report, route, route.provider_label(), cold_start, account_verified)
}

/// [`file_settled_child`] with the provider the run's credential belongs to
/// (`claudeCliRunCredentialBinding.ts` `providerLabel`: a gateway names its vendor).
pub fn file_settled_child_labelled(
    report: &ChildReport,
    route: CredentialRoute,
    provider_label: Option<&str>,
    cold_start: Option<&ColdStart>,
    account_verified: bool,
) -> Classified {
    let plain = |code: String, message: String| Classified { code, message, sign_in_refused: false };
    if let Some((code, message)) = report
        .identity_failure
        .as_ref()
        .filter(|(code, _)| code != "claude_cli_stream_identity_required")
    {
        return plain(code.clone(), message.clone());
    }
    if let Some((code, message)) = file_session_gone(
        report.identity_failure.as_ref(),
        report.resumed,
        report.exit_code,
        report.stream_bound,
        &report.stderr_tail,
    ) {
        return plain(code, message);
    }
    if report.collector_failure.is_none() && !report.has_terminal_result && report.pending_background_tasks > 0 {
        return plain(
            "claude_cli_background_task_interrupted".into(),
            "Claude exited while its native background work was still pending; the task did not complete.".into(),
        );
    }
    let message = append_diagnostic_tail(
        &report.collector_failure.clone().unwrap_or_else(|| {
            if report.exit_code != 0 {
                format!("claude exited with code {}.", report.exit_code)
            } else {
                "claude exited without a successful terminal result.".into()
            }
        }),
        &report.stderr_tail,
    );
    let classified = classify_child_failure(&message, false, route, cold_start, account_verified);
    let ending = matches!(route, CredentialRoute::VendorApiGateway | CredentialRoute::AnthropicApiKey)
        .then(|| provider_refusal_ending(provider_label, &classified.code, &message))
        .flatten();
    if let Some((code, message)) = ending {
        return Classified { code, message, sign_in_refused: classified.sign_in_refused };
    }
    let code = file_failure_code(
        &classified.code,
        report.collector_failure.is_some() && report.failure_in_cli_words,
    );
    let message = match (&report.collector_failure, code == ERROR_RESULT_CODE) {
        (Some(words), true) => words.clone(),
        _ => classified.message,
    };
    Classified { code, message, sign_in_refused: classified.sign_in_refused }
}
