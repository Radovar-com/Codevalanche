//! Coalesced, metadata-only Codex quota observations under exact native identity.
use super::*;
use crate::{
    accounts::{
        metadata_home::PreparedMetadataHome,
        process,
        profiles::{self, Provider},
    },
    codex_metadata,
};
use std::{
    collections::VecDeque,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Condvar, Mutex, OnceLock,
    },
};

struct Flight {
    result: Mutex<Option<bool>>,
    complete: Condvar,
}
struct Job {
    ctx: Context,
    key: String,
    home: PathBuf,
    connection: Option<String>,
    default: bool,
    credential: String,
    usage_fingerprint: String,
    executable: PathBuf,
    executable_fingerprint: String,
    flight: Arc<Flight>,
}
#[derive(Default)]
struct Meta {
    in_flight: BTreeMap<String, Arc<Flight>>,
    failures: BTreeMap<String, i64>,
    failure_order: VecDeque<String>,
}
#[derive(Default)]
struct State {
    meta: Mutex<Meta>,
    queue: Mutex<VecDeque<Job>>,
    available: Condvar,
    started: AtomicBool,
}
#[derive(Clone)]
pub struct CodexProbe {
    state: Arc<State>,
}
impl Default for CodexProbe {
    fn default() -> Self {
        Self::new()
    }
}
fn executable_fingerprint(path: &Path) -> Option<String> {
    let tuple = crate::accounts::claude::fingerprint(path)?;
    let fields = tuple.split(':').collect::<Vec<_>>();
    if fields.len() != 6 {
        return None;
    }
    let material = format!(
        "codevalanche.desktop.codex_quota/executable/v1\0{}\0{}",
        path.display(),
        [fields[0], fields[1], fields[2], fields[4], fields[5]].join("\0")
    );
    Some(format!("{:x}", Sha256::digest(material.as_bytes()))[..32].into())
}
impl CodexProbe {
    pub fn new() -> Self {
        static STATE: OnceLock<Arc<State>> = OnceLock::new();
        Self {
            state: STATE.get_or_init(|| Arc::new(State::default())).clone(),
        }
    }
    fn start(&self) {
        if self.state.started.swap(true, Ordering::AcqRel) {
            return;
        }
        for _ in 0..3 {
            let state = self.state.clone();
            std::thread::spawn(move || loop {
                let job = {
                    let mut queue = state
                        .queue
                        .lock()
                        .unwrap_or_else(|error| error.into_inner());
                    while queue.is_empty() {
                        queue = state
                            .available
                            .wait(queue)
                            .unwrap_or_else(|error| error.into_inner());
                    }
                    queue.pop_front().expect("queued quota observation")
                };
                let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| run(&job)))
                    .unwrap_or(false);
                {
                    let mut meta = state.meta.lock().unwrap_or_else(|error| error.into_inner());
                    meta.in_flight.remove(&job.key);
                    if result {
                        meta.failures.remove(&job.key);
                        meta.failure_order.retain(|key| key != &job.key);
                    } else {
                        if !meta.failures.contains_key(&job.key) {
                            if meta.failures.len() >= 256 {
                                if let Some(old) = meta.failure_order.pop_front() {
                                    meta.failures.remove(&old);
                                }
                            }
                            meta.failure_order.push_back(job.key.clone());
                        }
                        meta.failures.insert(job.key.clone(), job.ctx.now_ms + 5000);
                    }
                }
                *job.flight
                    .result
                    .lock()
                    .unwrap_or_else(|error| error.into_inner()) = Some(result);
                job.flight.complete.notify_all();
            });
        }
    }
    pub fn refresh(&self, ctx: &Context, wait: bool) -> bool {
        self.refresh_within(ctx, wait.then_some(None))
    }
    /// `refresh`, waiting for the observations it started at most `limit`
    /// (`Some(None)`: until they finish; `None`: not at all). A wait that runs
    /// out leaves them running; they file their reading when they finish.
    pub fn refresh_within(&self, ctx: &Context, limit: Option<Option<std::time::Duration>>) -> bool {
        self.observe(ctx, limit, false)
    }
    /// Uses one saved reset of the default Codex account, the one whose limits
    /// and resets the page shows, then reads its limits again at once. Only a
    /// reset the last reading listed for this exact sign-in can be used.
    pub fn consume_reset_credit(
        &self,
        ctx: &Context,
        credit_id: &str,
        idempotency_key: &str,
    ) -> Result<&'static str, ResetCreditRefusal> {
        let lease = process::owned_executable(ctx, Provider::Codex).ok_or(ResetCreditRefusal::Unavailable)?;
        let home = Provider::Codex.home(ctx).ok_or(ResetCreditRefusal::Unavailable)?;
        let credential = codex_credential_fingerprint(&home).ok_or(ResetCreditRefusal::Unavailable)?;
        let usage_fingerprint = credential_fingerprint(&credential).ok_or(ResetCreditRefusal::Unavailable)?;
        let listed = super::stored_credits(ctx, Some(&usage_fingerprint));
        if !listed["credits"]
            .as_array()
            .is_some_and(|credits| credits.iter().any(|credit| credit["id"] == credit_id))
        {
            return Err(ResetCreditRefusal::Unknown);
        }
        let prepared = PreparedMetadataHome::prepare_from_home(ctx, &home)
            .map_err(|_| ResetCreditRefusal::Unavailable)?;
        if prepared.assert_current().is_err()
            || codex_credential_fingerprint(&home).as_deref() != Some(credential.as_str())
        {
            return Err(ResetCreditRefusal::Unavailable);
        }
        let result = codex_metadata::consume_reset_credit(
            &prepared.context,
            &lease.path,
            &prepared.home,
            credit_id,
            idempotency_key,
            20_000,
        )
        .map_err(|_| ResetCreditRefusal::Failed)?;
        let outcome = match result["outcome"].as_str() {
            Some("reset") => "reset",
            Some("nothingToReset") => "nothingToReset",
            Some("noCredit") => "noCredit",
            Some("alreadyRedeemed") => "alreadyRedeemed",
            _ => return Err(ResetCreditRefusal::Failed),
        };
        drop(prepared);
        drop(lease);
        // The page reads the limits right after; this makes that reading the new one.
        self.observe(ctx, Some(Some(std::time::Duration::from_secs(15))), true);
        Ok(outcome)
    }
    fn observe(&self, ctx: &Context, limit: Option<Option<std::time::Duration>>, force: bool) -> bool {
        let wait = limit.is_some();
        let deadline = limit.flatten().map(|limit| std::time::Instant::now() + limit);
        let default_home = Provider::Codex.home(ctx);
        let mut accounts = vec![];
        let mut seen = std::collections::BTreeSet::new();
        if let Some(home) = default_home {
            if let Some(identity) = profiles::codex_identity(&home, ctx.now_ms)
                .filter(|identity| identity["renewable"] != true)
            {
                let connection = identity["accountRef"]
                    .as_str()
                    .map(|account| profiles::connection_id("codex", account));
                if let Some(id) = &connection {
                    seen.insert(id.clone());
                }
                accounts.push((home, connection, true));
            }
        }
        for profile in profiles::list(ctx, Provider::Codex) {
            if let (Some(connection), Some(id)) = (
                profile["connectionId"].as_str(),
                profile["profileId"].as_str(),
            ) {
                if seen.insert(connection.into()) {
                    let home = Provider::Codex.root(ctx).join(id);
                    if profiles::codex_identity(&home, ctx.now_ms)
                        .is_some_and(|identity| identity["renewable"] != true)
                    {
                        accounts.push((home, Some(connection.into()), false));
                    }
                }
            }
        }
        // A signed-out display has no quota to read. Resolving the trusted
        // runtime here can otherwise hash the entire pack for an empty list.
        if accounts.is_empty() {
            return false;
        }
        let Some(executable) = process::executable(ctx, Provider::Codex) else {
            return false;
        };
        let Some(binary) = executable_fingerprint(&executable) else {
            return false;
        };
        let snapshot = read_snapshot(ctx);
        let supplements = super::store::read_supplements(ctx);
        let mut flights = vec![];
        let mut healthy = true;
        for (home, connection, default) in accounts {
            let Some(credential) = codex_credential_fingerprint(&home) else {
                healthy = false;
                continue;
            };
            let Some(usage_fingerprint) = credential_fingerprint(&credential) else {
                healthy = false;
                continue;
            };
            let row_key = if default {
                "codex".into()
            } else {
                format!("codex@{}", connection.as_deref().unwrap_or(""))
            };
            let row = &snapshot[&row_key];
            let fresh = |stamp: &Value| stamp.as_i64().is_some_and(|at| at <= ctx.now_ms && ctx.now_ms.saturating_sub(at) < 300_000);
            let fresh_windows = row["rateLimitExecutableFingerprint"] == binary
                && fresh(&row["rateLimitObservedAt"])
                && row["rateLimitWindows"]
                    .as_array()
                    .is_some_and(|windows| !windows.is_empty());
            let supplemental = &supplements[&row_key];
            let fresh_credits = supplemental["credentialFingerprint"] == usage_fingerprint
                && supplemental["executableFingerprint"] == binary
                && fresh(&supplemental["reading"]["observedAt"]);
            if !force && row["credentialFingerprint"] == usage_fingerprint && (fresh_windows || fresh_credits)
            {
                continue;
            }
            let key = format!(
                "{}\0{}\0{}\0{}\0{}",
                store_path(ctx).display(),
                home.display(),
                connection.as_deref().unwrap_or(""),
                credential,
                binary
            );
            let mut meta = self
                .state
                .meta
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            meta.failures.retain(|_, until| *until > ctx.now_ms);
            let live: std::collections::BTreeSet<_> = meta.failures.keys().cloned().collect();
            meta.failure_order.retain(|key| live.contains(key));
            if let Some(flight) = meta.in_flight.get(&key) {
                flights.push(flight.clone());
                continue;
            }
            if meta
                .failures
                .get(&key)
                .is_some_and(|until| *until > ctx.now_ms)
            {
                healthy = false;
                continue;
            }
            let flight = Arc::new(Flight {
                result: Mutex::new(None),
                complete: Condvar::new(),
            });
            meta.in_flight.insert(key.clone(), flight.clone());
            flights.push(flight.clone());
            drop(meta);
            self.start();
            self.state
                .queue
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .push_back(Job {
                    ctx: ctx.clone(),
                    key,
                    home,
                    connection,
                    default,
                    credential,
                    usage_fingerprint,
                    executable: executable.clone(),
                    executable_fingerprint: binary.clone(),
                    flight,
                });
            self.state.available.notify_one();
        }
        if wait {
            for flight in flights {
                let mut result = flight
                    .result
                    .lock()
                    .unwrap_or_else(|error| error.into_inner());
                while result.is_none() {
                    result = match deadline {
                        None => flight
                            .complete
                            .wait(result)
                            .unwrap_or_else(|error| error.into_inner()),
                        Some(deadline) => {
                            let left = deadline.saturating_duration_since(std::time::Instant::now());
                            if left.is_zero() {
                                break;
                            }
                            flight
                                .complete
                                .wait_timeout(result, left)
                                .unwrap_or_else(|error| error.into_inner())
                                .0
                        }
                    };
                }
                healthy &= result.unwrap_or(false);
            }
        }
        healthy
    }
}
/// Why a saved reset was not used. The page words each one; no code reaches it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ResetCreditRefusal {
    /// Codex is not installed, not signed in, or its sign-in changed.
    Unavailable,
    /// The last reading of this sign-in did not list this reset.
    Unknown,
    /// Codex did not answer, or answered something else.
    Failed,
}
fn run(job: &Job) -> bool {
    let Some(executable_lease) = process::owned_executable(&job.ctx, Provider::Codex) else {
        return false;
    };
    if executable_lease.path != job.executable {
        return false;
    }
    let current = || {
        job.ctx.secret_authority_current()
            && codex_credential_fingerprint(&job.home).as_deref() == Some(job.credential.as_str())
            && process::executable(&job.ctx, Provider::Codex).as_ref() == Some(&job.executable)
            && executable_fingerprint(&job.executable).as_deref()
                == Some(job.executable_fingerprint.as_str())
            && if job.default {
                Provider::Codex.home(&job.ctx).as_ref() == Some(&job.home)
            } else {
                profiles::list(&job.ctx, Provider::Codex)
                    .iter()
                    .any(|profile| {
                        profile["connectionId"].as_str() == job.connection.as_deref()
                            && profile["profileId"].as_str().is_some_and(|id| {
                                Provider::Codex.root(&job.ctx).join(id) == job.home
                            })
                    })
            }
    };
    if !current() {
        return false;
    }
    let Ok(prepared) = PreparedMetadataHome::prepare_from_home(&job.ctx, &job.home) else {
        return false;
    };
    if !current() || prepared.assert_current().is_err() {
        return false;
    }
    let Ok(result) = codex_metadata::request(
        &prepared.context,
        &job.executable,
        &prepared.home,
        "account/rateLimits/read",
        json!({}),
        15_000,
    ) else {
        return false;
    };
    let windows = read_codex_windows(&result, job.ctx.now_ms);
    let credits = super::windows::read_codex_credits(&result, job.ctx.now_ms);
    let has_windows = windows.as_array().is_some_and(|windows| !windows.is_empty());
    if (!has_windows && credits.is_null()) || !current() || prepared.assert_current().is_err() {
        return false;
    }
    let clear = has_windows && windows.as_array().unwrap().iter().all(|window| {
        window["usedPercent"]
            .as_f64()
            .is_some_and(|used| used < 100.0)
    });
    let mut patch = json!({"rateLimitCredits":credits,"supplementExecutableFingerprint":job.executable_fingerprint,
        "credentialFingerprint":job.usage_fingerprint,"connectionId":job.connection});
    if has_windows {
        patch["rateLimitWindows"] = windows;
        patch["rateLimitObservedAt"] = json!(job.ctx.now_ms);
        patch["rateLimitBucketId"] = json!(result["rateLimits"]["limitId"].as_str());
        patch["rateLimitExecutableFingerprint"] = json!(job.executable_fingerprint);
    }
    if let Some(plan) = result["rateLimits"]["planType"]
        .as_str()
        .map(crate::trim_ecma)
        .filter(|plan| !plan.is_empty())
    {
        patch["planTier"] = json!(plan);
    }
    let written = super::store::write_guarded(
        &job.ctx,
        "codex",
        &patch,
        WriteOptions {
            connection_row_only: !job.default,
            clear_provider_connection_id: job.default,
            clear_limit_status: clear,
            ..Default::default()
        },
        &current,
    );
    if written && job.default && current() {
        let credits = super::read_reset_credits(&result)
            .map(|mut credits| {
                credits["observedAt"] = json!(job.ctx.now_ms);
                credits["credentialFingerprint"] = json!(job.usage_fingerprint);
                credits
            })
            .unwrap_or(Value::Null);
        if let Some(parent) = store_path(&job.ctx).parent() {
            let _ = storage::write_json_atomic(
                &parent.join("codex-reset-credits.json"),
                &json!({"version":1,"codex":credits}),
            );
        }
    }
    written
}
#[cfg(test)]
mod tests {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/limits/fn2-usage-probe.rs"
    ));
}
