//! Native provider usage, credential binding and metadata-only quota refresh.
use crate::{storage, Context, Request, Response};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};
pub mod history;
pub mod claude_probe;
pub mod antigravity_probe;
pub mod probe;
mod refresh;
mod reset_credit_receipt;
pub mod startup;
mod store;
mod windows;
mod usage_reply;
pub use store::{normalize_snapshot, read_snapshot, write_provider_usage, WriteOptions};
pub use windows::read_codex_windows;

pub fn store_path(ctx: &Context) -> PathBuf {
    ctx.env("CODEVALANCHE_DESKTOP_USAGE_STORE_PATH")
        .map(crate::trim_ecma)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .map(|path| {
            if path.is_absolute() {
                path
            } else {
                std::env::current_dir()
                    .unwrap_or_else(|_| ctx.user_data.clone())
                    .join(path)
            }
        })
        .unwrap_or_else(|| ctx.user_data.join("usage.json"))
}
pub fn credential_fingerprint(material: &str) -> Option<String> {
    let material = material.trim();
    if material.is_empty() {
        return None;
    }
    Some(
        format!(
            "{:x}",
            Sha256::digest(
                format!("codevalanche.desktop.usage_store/credential/v1\0{material}").as_bytes()
            )
        )[..32]
            .into(),
    )
}
pub fn codex_credential_fingerprint(home: &Path) -> Option<String> {
    crate::accounts::codex::credential_fingerprint(home)
}
#[derive(PartialEq, Eq)]
struct WindowSource {
    home: PathBuf,
    fingerprint: String,
    since_ms: i64,
}

/// Rollouts have no account identifier. Require a matching named login and
/// ignore samples from before the later of the two credential writes.
fn window_sources(ctx: &Context) -> Vec<WindowSource> {
    use crate::accounts::{codex_home, profiles::Provider};
    let login = |home: &Path| {
        let fingerprint = codex_credential_fingerprint(home)?;
        let account = codex_home::sign_in(Some(home)).account_id?;
        let modified = std::fs::symlink_metadata(home.join("auth.json")).ok()?.modified().ok()?;
        let since = modified.duration_since(std::time::UNIX_EPOCH).ok()?.as_millis() as i64;
        (codex_credential_fingerprint(home)? == fingerprint).then_some((account, fingerprint, since))
    };
    let Some(primary) = Provider::Codex.home(ctx) else { return Vec::new() };
    let Some((account, _, since)) = login(&primary) else { return Vec::new() };
    let mut homes = history::codex_homes(ctx);
    if !homes.contains(&primary) && !codex_home::is_qa_profile(ctx) {
        homes.push(primary);
    }
    homes.into_iter().filter_map(|home| {
        let (candidate, fingerprint, at) = login(&home)?;
        (candidate == account).then_some(WindowSource { home, fingerprint, since_ms: at.max(since) })
    }).collect()
}

/// Whose Claude quota a usage row describes: the account signed in at the
/// Claude home (`oauthAccount.emailAddress` of its `.claude.json`), as a digest.
///
/// Never the credential file's own metadata: Claude Code rewrites
/// `.credentials.json` every time it refreshes its login, and a row bound to
/// the file was hidden from the page (and then wiped by the next write) after
/// every refresh. Owner, 9 Nov 2026: "usage de claude in continuare nu se afiseaza".
/// `None` while no credential is present or the account cannot be named.
pub fn claude_account_fingerprint(ctx: &Context) -> Option<String> {
    use crate::accounts::profiles::{self, Provider};
    let home = Provider::Claude.home(ctx)?;
    crate::accounts::claude::credential_fingerprint(ctx, &home)?;
    let named = ctx
        .env("CLAUDE_CONFIG_DIR")
        .map(crate::trim_ecma)
        .is_some_and(|value| !value.is_empty());
    // A named config folder keeps `.claude.json` inside it; the default one
    // beside it (`~/.claude.json`). Both are tried, the expected one first.
    let parent = home.parent().map(Path::to_path_buf);
    let candidates = if named {
        [Some(home.clone()), parent]
    } else {
        [parent, Some(home.clone())]
    };
    let account = candidates.into_iter().flatten().find_map(|folder| {
        let record = profiles::read(&folder.join(".claude.json"))?;
        profiles::text(&record["oauthAccount"]["emailAddress"]).map(|email| email.to_lowercase())
    })?;
    credential_fingerprint(&format!("claude-account\0{account}"))
}
pub fn current_fingerprints(ctx: &Context) -> BTreeMap<String, Option<String>> {
    use crate::accounts::profiles::{list, Provider};
    let mut expected = BTreeMap::new();
    expected.insert("anthropic-cli".into(), claude_account_fingerprint(ctx));
    let codex = Provider::Codex
        .home(ctx)
        .and_then(|home| codex_credential_fingerprint(&home))
        .and_then(|raw| credential_fingerprint(&raw));
    expected.insert("codex".into(), codex.clone());
    if let Some(home) = Provider::Codex.home(ctx) {
        if let Some(account) = crate::accounts::profiles::codex_identity(&home, ctx.now_ms) {
            if let Some(account) = account["accountRef"].as_str() {
                let id = crate::accounts::profiles::connection_id("codex", account);
                expected.insert(format!("codex@{id}"), codex);
            }
        }
    }
    for profile in list(ctx, Provider::Codex) {
        if let (Some(id), Some(profile_id)) = (
            profile["connectionId"].as_str(),
            profile["profileId"].as_str(),
        ) {
            let key = format!("codex@{id}");
            expected.entry(key).or_insert_with(|| {
                codex_credential_fingerprint(&Provider::Codex.root(ctx).join(profile_id))
                    .and_then(|raw| credential_fingerprint(&raw))
            });
        }
    }
    expected
}
pub fn read_bound_snapshot(ctx: &Context) -> Value {
    let expected = current_fingerprints(ctx);
    let mut snapshot = read_snapshot(ctx);
    let supplements = store::read_supplements(ctx);
    if let Some(rows) = snapshot.as_object_mut() {
        rows.retain(|key, row| {
            let current = expected.get(key).and_then(|value| value.as_deref());
            let stored = row["credentialFingerprint"]
                .as_str()
                .filter(|value| !value.is_empty());
            let retain = if key == "codex" || key.starts_with("codex@") {
                current.is_some()
                    && stored == current
                    && if key == "codex" {
                        row["connectionId"].is_null()
                    } else {
                        row["connectionId"].as_str() == key.strip_prefix("codex@")
                    }
            } else {
                !matches!((current,stored),(Some(left),Some(right))if left!=right)
            };
            if retain && current.is_some() && current == stored {
                store::attach_supplement(key, row, &supplements);
            }
            retain
        });
    }
    snapshot
}
pub fn read_reset_credits(result: &Value) -> Option<Value> {
    fn find(value: &Value, depth: usize) -> Option<&Value> {
        let object = value.as_object()?;
        if depth > 3 {
            return None;
        }
        if let Some(direct) = object
            .get("rateLimitResetCredits")
            .or_else(|| object.get("rate_limit_reset_credits"))
            .filter(|value| value.is_object())
        {
            return Some(direct);
        }
        object.values().find_map(|value| find(value, depth + 1))
    }
    let container = find(result, 0)?;
    let count = container
        .get("availableCount")
        .or_else(|| container.get("available_count"))
        .unwrap_or(&Value::Null);
    let count = if count
        .as_f64()
        .is_some_and(|value| value >= 0.0 && value.fract() == 0.0)
    {
        count.clone()
    } else {
        Value::Null
    };
    let mut expires = vec![];
    let mut rows = vec![];
    for credit in container["credits"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|credit| credit.is_object())
    {
        let raw = credit
            .get("expiresAt")
            .or_else(|| credit.get("expires_at"))
            .unwrap_or(&Value::Null);
        let expiry = unix_seconds(raw);
        if let Some(row) = reset_credit_row(credit, &expiry) {
            rows.push(row);
        }
        expires.push(expiry);
    }
    if count.is_null() && expires.is_empty() {
        return None;
    }
    Some(json!({"availableCount":count,"expiresAt":expires,"credits":rows}))
}
/// A moment Codex sent in seconds or milliseconds, as whole seconds; null when absent.
fn unix_seconds(raw: &Value) -> Value {
    match raw.as_f64() {
        Some(value) if value > 10_000_000_000.0 => {
            let seconds = (value / 1000.0).floor();
            if seconds < i64::MAX as f64 {
                json!(seconds as i64)
            } else {
                json!(seconds)
            }
        }
        Some(value) if value > 0.0 => raw.clone(),
        _ => Value::Null,
    }
}
/// One saved reset a person can use: its id, kind, title, when it was
/// granted and when it expires (two resets of the same kind are told apart by
/// their dates; owner, 8 Nov 2026). Only
/// resets Codex reports as available are kept; one being redeemed, already
/// redeemed or of an unknown state has no Use button.
fn reset_credit_row(credit: &Value, expiry: &Value) -> Option<Value> {
    let id = credit
        .get("id")
        .and_then(Value::as_str)
        .map(crate::trim_ecma)
        .filter(|id| !id.is_empty() && id.len() <= 200 && !id.chars().any(char::is_control))?;
    if credit.get("status").and_then(Value::as_str) != Some("available") {
        return None;
    }
    let reset_type = match credit
        .get("resetType")
        .or_else(|| credit.get("reset_type"))
        .and_then(Value::as_str)
    {
        Some("codexRateLimits") => "codexRateLimits",
        _ => "unknown",
    };
    let title = credit
        .get("title")
        .and_then(Value::as_str)
        .map(crate::trim_ecma)
        .filter(|title| !title.is_empty() && title.chars().count() <= 120 && !title.chars().any(char::is_control))
        .map_or(Value::Null, |title| json!(title));
    let granted = unix_seconds(credit.get("grantedAt").or_else(|| credit.get("granted_at")).unwrap_or(&Value::Null));
    Some(json!({"id":id,"resetType":reset_type,"status":"available","title":title,"grantedAt":granted,"expiresAt":expiry}))
}
fn stored_credits(ctx: &Context, fingerprint: Option<&str>) -> Value {
    let Some(fingerprint) = fingerprint else {
        return Value::Null;
    };
    let path = store_path(ctx)
        .parent()
        .map(|parent| parent.join("codex-reset-credits.json"));
    let Some(value) = path.and_then(|path| storage::read_json(&path).ok().flatten()) else {
        return Value::Null;
    };
    if value["version"] != 1
        || value["codex"]["credentialFingerprint"] != fingerprint
        || !value["codex"]["observedAt"].is_number()
    {
        return Value::Null;
    }
    let credits = &value["codex"];
    let values = credits["expiresAt"]
        .as_array()
        .map(|values| {
            values
                .iter()
                .map(|value| json!({"expiresAt":value}))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let Some(mut parsed) = read_reset_credits(
        &json!({"rateLimitResetCredits":{"availableCount":credits["availableCount"],"credits":values}}),
    ) else {
        return Value::Null;
    };
    // A file written before resets kept their ids (1.1.36 and older) has no
    // rows: the page then shows the count without Use buttons until the next reading.
    parsed["credits"] = json!(credits["credits"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|credit| reset_credit_row(credit, &credit["expiresAt"]))
        .collect::<Vec<_>>());
    parsed["observedAt"] = credits["observedAt"].clone();
    parsed
}
/// The two native default sources whose stored usage rows carry no connection id.
const DEFAULT_SOURCES: [(&str, &str); 2] = [("codex", "codex-primary"), ("anthropic-cli", "claude-primary")];

/// Private, read-only capture of one native default source
/// (`captureCodevalancheDesktopUsageDefaultSources`). No file, token, digest,
/// subject or locator from it reaches the answer: only the two connection ids,
/// the descriptive generation and whether the stored row belongs to it.
#[derive(Clone, Debug, PartialEq, Eq)]
struct DefaultSource {
    configured_connection_id: String,
    legacy_connection_id: String,
    authentication_generation: String,
    usage_credential: Option<String>,
    /// Every private fact of the source and its home, compared between the two captures.
    private: (String, Option<String>, Option<String>, bool, String, u64, u64, bool, PathBuf),
}

fn capture_default_source(ctx: &Context, provider: &'static str, slot: &'static str, usage_credentials: &mut Option<BTreeMap<String, Option<String>>>) -> Option<DefaultSource> {
    use crate::configured::{
        authentication::{describe, resolve_source, Source, Target},
        identity::{read_slot, Env},
    };
    let env = Env::new(ctx.env("CODEVALANCHE_DESKTOP_USER_DATA_DIR"));
    let configured_connection_id = read_slot(&env, slot)?;
    let target = Target::Slot { slot, connection_id: configured_connection_id.clone() };
    let resolved = resolve_source(ctx, &target)?;
    let source = &resolved.source;
    let subject = source.subject.as_deref().filter(|subject| !crate::trim_ecma(subject).is_empty())?;
    if source.connection_id != configured_connection_id
        || source.provider_id != provider
        || source.source_key != format!("slot:{slot}")
        || source.detached
        || !source.credential_present
        || source.fingerprint.as_deref().is_none_or(str::is_empty)
    {
        return None;
    }
    let private = |current: &Source, home: &Path| {
        (
            current.source_key.clone(),
            current.fingerprint.clone(),
            current.subject.clone(),
            current.credential_present,
            current.environment_id.clone(),
            current.managed_revision,
            current.policy_revision,
            current.detached,
            home.to_path_buf(),
        )
    };
    let usage_credential = usage_credentials
        .get_or_insert_with(|| current_fingerprints(ctx))
        .get(provider)
        .cloned()
        .flatten();
    // A verified authentication receipt of this source is bound to exactly this
    // descriptor (`Observer::evidence` reads the catalog at `describe` of the
    // current source), so its `authorityGeneration` is this value. Telemetry
    // belongs to this unchanged native source even before a manual Verify; the
    // generation is descriptive and grants no authentication or run admission.
    let authentication_generation = describe(&target, Some(source))
        .map(|binding| binding.authority_generation)
        .unwrap_or_else(|| {
            let material = json!([
                source.connection_id,
                source.source_key,
                source.environment_id,
                source.subject,
                source.fingerprint,
                source.policy_revision
            ]);
            format!("{:x}", Sha256::digest(material.to_string().as_bytes()))
        });
    let after = resolve_source(ctx, &target)?;
    if after.source.connection_id != source.connection_id
        || after.source.provider_id != source.provider_id
        || private(&after.source, &after.home) != private(source, &resolved.home)
    {
        return None;
    }
    Some(DefaultSource {
        legacy_connection_id: crate::accounts::profiles::connection_id(provider, subject),
        configured_connection_id,
        authentication_generation,
        usage_credential,
        private: private(source, &resolved.home),
    })
}

fn capture_default_sources(ctx: &Context) -> Vec<(&'static str, Option<DefaultSource>)> {
    let mut usage_credentials = None;
    DEFAULT_SOURCES
        .iter()
        .map(|&(provider, slot)| (provider, capture_default_source(ctx, provider, slot, &mut usage_credentials)))
        .collect()
}

/// `bindCodevalancheDesktopUsageDefaultSources`: a persisted default row is
/// labelled with the current source only when its own writer stamp agrees. A
/// source that changed between the two captures invalidates that provider.
fn bind_default_sources(
    before: &[(&'static str, Option<DefaultSource>)],
    after: &[(&'static str, Option<DefaultSource>)],
    snapshot: &Value,
) -> (Map<String, Value>, Vec<&'static str>) {
    let mut bindings = Map::new();
    let mut invalidated = Vec::new();
    for ((provider, first), (_, last)) in before.iter().zip(after) {
        bindings.insert((*provider).to_owned(), Value::Null);
        if first != last {
            invalidated.push(*provider);
            continue;
        }
        let Some(source) = first else { continue };
        let row = &snapshot[*provider];
        let bound = source.usage_credential.as_deref().is_some_and(|credential| {
            row.is_object()
                && row["providerId"] == *provider
                && row["connectionId"].is_null()
                && row["credentialFingerprint"].as_str() == Some(credential)
        });
        bindings.insert(
            (*provider).to_owned(),
            json!({
                "configuredConnectionId": source.configured_connection_id,
                "legacyConnectionId": source.legacy_connection_id,
                "authenticationGeneration": source.authentication_generation,
                "storedUsageBound": bound,
            }),
        );
    }
    (bindings, invalidated)
}

#[derive(Default)]
pub struct UsageService {
    probe: probe::CodexProbe,
    claude: claude_probe::ClaudeProbe,
    antigravity: antigravity_probe::AntigravityProbe,
    history: history::History,
}
impl UsageService {
    pub fn new() -> Self {
        Self::default()
    }
    /// `POST usage/reset-credits/consume {creditId, idempotencyKey}`: a
    /// person's own click on Use. The app never spends a reset by itself.
    fn consume_reset_credit(&self, ctx: &Context, request: &Request) -> Response {
        if request.method != "POST" {
            return Response::error(405, "method_not_allowed");
        }
        let credit = request.body["creditId"]
            .as_str()
            .filter(|id| !id.is_empty() && id.len() <= 200 && *id == crate::trim_ecma(id) && !id.chars().any(char::is_control));
        let key = request.body["idempotencyKey"]
            .as_str()
            .filter(|key| key.len() == 36 && uuid::Uuid::parse_str(key).is_ok());
        let (Some(credit), Some(key)) = (credit, key) else {
            return Response::error(400, "reset_credit_request_invalid");
        };
        match self.probe.consume_reset_credit(ctx, credit, key) {
            Ok(outcome) => Response::json(200, json!(reset_credit_receipt::ResetCreditReceipt { ok: true, outcome })),
            Err(probe::ResetCreditRefusal::Unknown) => Response::error(404, "reset_credit_unknown"),
            Err(probe::ResetCreditRefusal::Unavailable) => Response::error(409, "reset_credit_codex_unavailable"),
            Err(probe::ResetCreditRefusal::Failed) => Response::error(502, "reset_credit_failed"),
        }
    }
    /// `codex_only`: Codex's own card asked, so Claude is refreshed beside it
    /// but never waited for.
    fn presentation(&self, ctx: &Context, codex_only: bool) -> Value {
        let stored = read_bound_snapshot(ctx);
        let empty = |key: &str| {
            stored[key]["rateLimitWindows"]
                .as_array()
                .is_none_or(|windows| windows.is_empty())
        };
        let wait = empty("codex") && stored["codex"]["rateLimitCredits"].is_null();
        let claude_wait = !codex_only && empty("anthropic-cli") && stored["anthropic-cli"]["extraUsage"].is_null();
        let limit = std::time::Duration::from_secs(3);
        // The page waits a moment for a first reading, never the whole
        // request: every other card on it was held behind it. A reading
        // still running files itself for the page's next refresh. Claude is
        // asked through its own CLI's `get_usage` (no prompt, no quota),
        // beside Codex rather than after it.
        std::thread::scope(|scope| {
            scope.spawn(|| {
                self.claude
                    .refresh_within(ctx, &stored["anthropic-cli"], claude_wait.then_some(limit))
            });
            self.probe.refresh_within(ctx, wait.then_some(Some(limit)));
        });
        if wait || claude_wait {
            read_bound_snapshot(ctx)
        } else {
            stored
        }
    }
    pub fn handle(&self, ctx: &Context, request: &Request) -> Option<Response> {
        if crate::routes::lookup(&request.path)?.owner != "usage" {
            return None;
        }
        if request.path.ends_with("/usage/reset-credits/consume") {
            return Some(self.consume_reset_credit(ctx, request));
        }
        if request.method != "GET" {
            return Some(Response::error(405, "method_not_allowed"));
        }
        // `1` adds both histories, for the page that shows both; `codex` reads
        // only Codex's own, so its card never waits for Claude's transcripts.
        let local = request.query.get("local").map(String::as_str);
        let codex_only = local == Some("codex");
        let wants_local = codex_only || local == Some("1");
        // f94: Antigravity's quota is asked for only by its own card, and
        // only while Google's consumer-terms switch allows it.
        let antigravity_readable = crate::antigravity_policy::antigravity_limits_readable();
        if antigravity_readable && request.query.get("antigravity").is_some_and(|value| value == "1") {
            let stored = read_bound_snapshot(ctx);
            let empty = stored["antigravity"]["rateLimitWindows"].as_array().is_none_or(|w| w.is_empty());
            self.antigravity.refresh_within(ctx, &stored["antigravity"], empty.then_some(std::time::Duration::from_secs(3)));
        }
        let sources_before = capture_default_sources(ctx);
        let (snapshot, local) = if wants_local {
            std::thread::scope(|scope| {
                let claude = (!codex_only).then(|| scope.spawn(|| self.history.claude_totals(ctx)));
                let codex = scope.spawn(|| self.history.codex_windows(ctx));
                let snapshot = self.presentation(ctx, codex_only);
                (
                    snapshot,
                    Some((
                        claude.and_then(|totals| totals.join().unwrap_or(None)),
                        codex.join().unwrap_or_else(|_| json!([])),
                    )),
                )
            })
        } else {
            (self.presentation(ctx, false), None)
        };
        let (default_source_bindings, invalidated) =
            bind_default_sources(&sources_before, &capture_default_sources(ctx), &snapshot);
        let mut providers = Map::new();
        let mut connections = Map::new();
        let credits = if invalidated.contains(&"codex") { Value::Null }
            else { stored_credits(ctx, snapshot["codex"]["credentialFingerprint"].as_str()) };
        if let Some(rows) = snapshot.as_object() {
            for (key, row) in rows {
                let mut row = row.clone();
                if let Some(object) = row.as_object_mut() {
                    object.remove("credentialFingerprint");
                }
                if key.contains('@') {
                    if let (Some(provider), Some(connection)) = (
                        row["providerId"].as_str().map(str::to_owned),
                        row["connectionId"].as_str().map(str::to_owned),
                    ) {
                        connections.entry(provider).or_insert_with(|| json!({}))[&connection] = row;
                    }
                } else if key == "antigravity" && !antigravity_readable {
                    // 23 Nov 2026: a reading an earlier version filed is not shown either.
                } else if !invalidated.iter().any(|provider| provider == key) {
                    providers.insert(key.clone(), row);
                }
            }
        }
        let codex_stored_unbound = default_source_bindings["codex"]["storedUsageBound"] == false;
        let mut answer = usage_reply::DesktopUsage {
            ok: true,
            providers,
            connections,
            codex_reset_credits: credits,
            default_source_bindings,
            local: None,
        };
        if let Some((claude, codex)) = local {
            let claude = claude
                .filter(|_| !invalidated.contains(&"anthropic-cli"))
                .map(|value| usage_reply::ClaudeUsage {
                    day: value["day"].clone(),
                    week: value["week"].clone(),
                    month: value["month"].clone(),
                    computed_at: value["computedAt"].clone(),
                    partial: value["truncated"].clone(),
                });
            let stored_windows = if codex_stored_unbound { &Value::Null } else { &snapshot["codex"]["rateLimitWindows"] };
            let codex = if !invalidated.contains(&"codex") && codex.as_array().is_some_and(|windows| !windows.is_empty()) {
                Some(usage_reply::CodexUsageCard {
                    rate_limit_windows: history::merge_windows(stored_windows, &codex),
                })
            } else {
                None
            };
            answer.local = Some(usage_reply::LocalUsage { anthropic_cli: claude, codex });
        }
        Some(Response::json(200, json!(answer)))
    }
}
#[cfg(test)]
mod tests {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/limits/fn2-usage.rs"
    ));
}
