//! Runtime inventory observations and their presentation cache.
use super::{evidence, ModelsService};
use crate::{storage, Context, Request, Response};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    path::PathBuf,
    sync::{atomic::Ordering, Condvar, Mutex},
};
#[path = "inventory/display.rs"]
mod display;
#[path = "inventory/freshness.rs"]
mod freshness;
use freshness::update_in_progress;
// The second component belongs only to the same in-process observation.
// Some(empty) means we did read an empty list. None conveys no such proof.
pub(super) type Reading = (Value, Option<Vec<Value>>);
#[derive(Clone)]
struct Retry {
    attempt: usize,
    due: i64,
    providers: Vec<String>,
    clis: Vec<String>,
}
#[derive(Clone)]
struct Parts {
    machine: String,
    credentials: BTreeMap<String, String>,
}
#[derive(Clone)]
struct Entry {
    inventory: Value,
    plan_rows: Option<Vec<Value>>,
    key: String,
    epoch: u64,
    live: bool,
    landed: i64,
    source: &'static str,
    full_at: i64,
    retry: Option<Retry>,
    parts: Option<Parts>,
}
#[derive(Default)]
struct Cell {
    entry: Option<Entry>,
    flight: bool,
}
#[derive(Default)]
pub struct Cache {
    cells: Mutex<BTreeMap<PathBuf, Cell>>,
    settled: Condvar,
}
impl Cache {
    pub(super) fn binary_paths(&self, ctx: &Context) -> Vec<PathBuf> {
        self.cells
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&ctx.user_data)
            .and_then(|cell| cell.entry.as_ref())
            .filter(|entry| entry.live)
            .and_then(|entry| entry.inventory["providers"].as_array())
            .into_iter()
            .flatten()
            .filter_map(|row| row["cli"]["executablePath"].as_str().map(PathBuf::from))
            .collect()
    }
    /// The held observation while it is unexpired; never starts one. A
    /// retired generation, a changed credential authority or an answer older
    /// than the presentation TTL is no evidence (Node's
    /// `peekCodevalancheDesktopRuntimeInventory`).
    pub(super) fn peek(&self, service: &ModelsService, ctx: &Context) -> Option<Value> {
        if !ctx.secret_authority_current() {
            return None;
        }
        let epoch = service.generation.load(Ordering::Acquire);
        let cells = self.cells.lock().unwrap_or_else(|e| e.into_inner());
        let entry = cells.get(&ctx.user_data)?.entry.as_ref()?;
        if !entry.live
            || entry.epoch != epoch
            || ctx.now_ms < entry.landed
            || ctx.now_ms - entry.landed >= 60_000
        {
            return None;
        }
        Some(mark(entry, ctx.now_ms, "cache"))
    }
    /// A strictly current, live Claude qualification from the existing observation.
    /// This read never publishes, refreshes or starts inventory observation.
    #[cfg(feature = "qualification")]
    pub(super) fn current_claude_qualification(
        &self, ctx: &Context, epoch: u64, generation: &str,
    ) -> Option<Value> {
        let cells = self.cells.lock().unwrap_or_else(|e| e.into_inner());
        let entry = cells.get(&ctx.user_data)?.entry.as_ref()?;
        let row = entry.reusable_claude_qualification(
            ctx.secret_authority_current(), epoch, generation, ctx.now_ms,
            || parts(ctx, Some(&entry.inventory)),
        )?;
        ctx.secret_authority_current().then(|| row.clone())
    }
    pub fn resolve(&self, service: &ModelsService, ctx: &Context, request: &Request) -> Response {
        let mut steps = Vec::new();
        let response = match self.resolve_inner(service, ctx, request, true, &mut steps) {
            Ok((inventory, _)) => display::reply(inventory),
            Err(error) => error,
        };
        with_steps(response, &steps, true)
    }
    pub(super) fn authority(
        &self,
        service: &ModelsService,
        ctx: &Context,
        fresh: bool,
    ) -> Option<Reading> {
        let mut request = Request::new(
            "GET",
            "/api/codevalanche-desktop/providers/inventory",
            Value::Null,
        );
        if fresh {
            request.query.insert("fresh".into(), "1".into());
        }
        self.resolve_inner(service, ctx, &request, false, &mut Vec::new()).ok()
    }
    fn resolve_inner(
        &self,
        service: &ModelsService,
        ctx: &Context,
        request: &Request,
        presentation: bool,
        steps: &mut Vec<(&'static str, u64)>,
    ) -> Result<Reading, Response> {
        let fresh = request.query.get("fresh").is_some_and(|v| v == "1");
        let mut joined = false;
        // DRUM-ZI-28n: the slow-answer line names which way a slow reading
        // went (it waited for another reading, rechecked a changed account,
        // or read everything); before, it said only the total.
        let lap = |steps: &mut Vec<(&'static str, u64)>, name: &'static str, since: std::time::Instant| {
            steps.push((name, since.elapsed().as_millis() as u64));
        };
        loop {
            let mut partial: Option<(Entry, Vec<String>, Vec<String>)> = None;
            let epoch = service.generation.load(Ordering::Acquire);
            let mut cells = self.cells.lock().unwrap_or_else(|e| e.into_inner());
            let cell = cells.entry(ctx.user_data.clone()).or_default();
            if !fresh && ctx.secret_authority_current() {
                if let Some(entry) = cell.entry.clone().filter(|e| e.epoch == epoch) {
                    if !entry.live && presentation {
                        if !cell.flight {
                            cell.flight = true;
                            self.background(service, ctx, request, epoch, None);
                        }
                        return Ok((mark(&entry, ctx.now_ms, "startup_cache"), None));
                    }
                    if entry.live
                        && presentation
                        && ctx.now_ms >= entry.landed
                        && ctx.now_ms - entry.landed < 2000
                    {
                        return Ok((mark(&entry, ctx.now_ms, entry.source), None));
                    }
                    if entry.live && presentation && update_in_progress(ctx) {
                        return Ok((mark(&entry, ctx.now_ms, "cache"), None));
                    }
                    let retry_due = entry.retry_due(ctx.now_ms);
                    let current_parts = parts(ctx, Some(&entry.inventory));
                    if entry.matches_parts(&current_parts) && !retry_due {
                        // A passive display can use the same presentation it would
                        // return while requalifying. Leave BOTH timestamps untouched
                        // so the next foreground or authority read still does the work.
                        if presentation && entry.live && entry.full_refresh_due(ctx.now_ms)
                            && request.headers.get("x-codevalanche-demand").is_some_and(|v| v == "background")
                        {
                            return Ok((mark(&entry, ctx.now_ms, "cache"), None));
                        }
                        let mut next = entry.clone();
                        next.landed = ctx.now_ms;
                        next.source = "cache";
                        cell.entry = Some(next);
                        if entry.full_refresh_due(ctx.now_ms) && !cell.flight {
                            cell.flight = true;
                            self.background(service, ctx, request, epoch, None);
                        }
                        return Ok((mark(&entry, ctx.now_ms, "cache"), entry.current_plan(ctx.now_ms, epoch)));
                    }
                    if entry
                        .parts
                        .as_ref()
                        .is_some_and(|old| old.machine == current_parts.machine)
                        && !entry.full_refresh_due(ctx.now_ms)
                    {
                        let changed = entry
                            .parts
                            .as_ref()
                            .map(|old| {
                                current_parts
                                    .credentials
                                    .iter()
                                    .filter(|(id, value)| old.credentials.get(*id) != Some(*value))
                                    .map(|(id, _)| id.clone())
                                    .collect::<Vec<_>>()
                            })
                            .unwrap_or_default();
                        let mut providers = Vec::new();
                        let mut clis = changed.clone();
                        for id in &changed {
                            if let Some(provider) = provider_for_cli(id) {
                                providers.push(provider.to_string());
                            }
                        }
                        if retry_due {
                            if let Some(retry) = &entry.retry {
                                providers.extend(retry.providers.clone());
                                clis.extend(retry.clis.clone());
                            }
                        }
                        providers.sort();
                        providers.dedup();
                        clis.sort();
                        clis.dedup();
                        if !providers.is_empty() || !clis.is_empty() {
                            partial = Some((entry, providers, clis));
                        }
                    }
                } else if presentation && epoch == 0 && cell.entry.is_none() {
                    if let Some(inventory) = read_snapshot(ctx) {
                        let entry = Entry {
                            plan_rows: None,
                            inventory,
                            key: String::new(),
                            epoch,
                            live: false,
                            landed: ctx.now_ms,
                            source: "startup_cache",
                            full_at: ctx.now_ms,
                            retry: None,
                            parts: None,
                        };
                        let response = mark(&entry, ctx.now_ms, "startup_cache");
                        cell.entry = Some(entry);
                        if !cell.flight {
                            cell.flight = true;
                            self.background(service, ctx, request, epoch, None);
                        }
                        return Ok((response, None));
                    }
                }
            }
            if cell.flight {
                let waited = std::time::Instant::now();
                let guard = self.settled.wait(cells).unwrap_or_else(|e| e.into_inner());
                drop(guard);
                lap(steps, "wait_other_reading", waited);
                joined = true;
                continue;
            }
            if joined {
                if let Some(entry) = cell.entry.as_ref().filter(|e| e.live && e.epoch == epoch) {
                    return Ok((mark(entry, ctx.now_ms, "observed"), entry.current_plan(ctx.now_ms, epoch)));
                }
            }
            let previous_retry = cell
                .entry
                .as_ref()
                .and_then(|e| e.retry.as_ref())
                .filter(|r| ctx.now_ms >= r.due)
                .cloned();
            cell.flight = true;
            drop(cells);
            let key = evidence::generation(ctx);
            let mut full_override = None;
            let mut prior = previous_retry;
            let computing = std::time::Instant::now();
            let rechecked = partial.is_some();
            let inventory = if let Some((previous, providers, clis)) = partial {
                full_override = Some(previous.full_at);
                if previous.key != key {
                    prior = None;
                }
                service
                    .recheck_inventory(
                        ctx, &previous.inventory, &providers, &clis,
                        previous.current_plan(ctx.now_ms, epoch),
                    )
                    .map(Ok)
                    .unwrap_or_else(|| {
                        full_override = None;
                        service.compute_inventory(ctx, request)
                    })
            } else {
                service.compute_inventory(ctx, request)
            };
            lap(steps, if rechecked && full_override.is_some() { "recheck_changed" } else { "read_all" }, computing);
            self.finish(
                service,
                ctx,
                epoch,
                key,
                inventory.as_ref().ok().cloned(),
                prior,
                full_override,
            );
            return inventory;
        }
    }
    fn background(
        &self,
        service: &ModelsService,
        ctx: &Context,
        request: &Request,
        epoch: u64,
        previous: Option<Retry>,
    ) {
        let service = service.clone();
        let context = ctx.clone();
        let request = Request {
            method: request.method.clone(),
            path: request.path.clone(),
            query: request.query.clone(),
            headers: request.headers.clone(),
            body: request.body.clone(),
        };
        std::thread::spawn(move || {
            let key = evidence::generation(&context);
            let inventory = service.compute_inventory(&context, &request).ok();
            service
                .inventory_cache
                .finish(&service, &context, epoch, key, inventory, previous, None);
        });
    }
    fn finish(
        &self,
        service: &ModelsService,
        ctx: &Context,
        epoch: u64,
        key: String,
        inventory: Option<Reading>,
        previous: Option<Retry>,
        full_override: Option<i64>,
    ) {
        let current = epoch == service.generation.load(Ordering::Acquire)
            && key == evidence::generation(ctx)
            && ctx.secret_authority_current();
        let mut cells = self.cells.lock().unwrap_or_else(|e| e.into_inner());
        let cell = cells.entry(ctx.user_data.clone()).or_default();
        if current {
            if let Some((mut inventory, plan_rows)) = inventory {
                sanitize(&mut inventory);
                let retry = plan(&inventory, ctx.now_ms, previous);
                persist(ctx, &inventory);
                let input_parts = parts(ctx, Some(&inventory));
                cell.entry = Some(Entry {
                    plan_rows,
                    inventory,
                    key,
                    epoch,
                    live: true,
                    landed: ctx.now_ms,
                    source: "observed",
                    full_at: full_override.unwrap_or(ctx.now_ms),
                    retry,
                    parts: Some(input_parts),
                });
            }
        }
        cell.flight = false;
        self.settled.notify_all();
    }
}
/// The shell's step header (`codevalanche_projects::answer_steps::STEPS_HEADER`,
/// same name): the shell writes it into a slow answer's line and removes it.
pub const STEPS_HEADER: &str = "x-codevalanche-steps";
/// Step names are fixed words; only the screen's own readings carry them.
fn with_steps(mut response: Response, steps: &[(&'static str, u64)], presentation: bool) -> Response {
    if presentation && !steps.is_empty() {
        let line = steps.iter().map(|(name, ms)| format!("{name}:{ms}")).collect::<Vec<_>>().join(",");
        response.headers.insert(STEPS_HEADER.into(), line);
    }
    response
}
fn mark(entry: &Entry, now: i64, source: &str) -> Value {
    let mut inventory = entry.inventory.clone();
    let observed = inventory["observedAt"]
        .as_str()
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        .map(|d| d.timestamp_millis())
        .unwrap_or(now);
    inventory["freshness"] =
        json!({"source":source,"ageMs":now.saturating_sub(observed).max(0),"ttlMs":60_000});
    inventory
}
fn plan(inventory: &Value, now: i64, previous: Option<Retry>) -> Option<Retry> {
    let mut providers = Vec::new();
    let mut clis = Vec::new();
    if let Some(rows) = inventory["providers"].as_array() {
        for r in rows {
            let id = r["providerId"].as_str().unwrap_or("");
            let conn = &r["runtime"]["connection"];
            if ["codex", "anthropic-cli", "zai-plan"].contains(&id)
                && (conn["kind"] == "checking"
                    || conn["kind"] == "unavailable"
                        && matches!(
                            conn["error"]["code"].as_str(),
                            Some(
                                "auth_probe_error"
                                    | "protocol_probe_failed"
                                    | "auth_file_unreadable"
                            )
                        ))
            {
                providers.push(id.to_string());
            }
            if r["cli"]["state"] == "installed" && r["cli"]["readiness"]["kind"] == "none" {
                if let Some(id) = r["cli"]["cliId"].as_str() {
                    clis.push(id.to_string());
                }
            }
        }
    }
    if providers.is_empty() && clis.is_empty() {
        return None;
    }
    let attempt = previous.map(|r| r.attempt + 1).unwrap_or(0);
    let delay = [10_000, 30_000, 60_000].get(attempt)?;
    Some(Retry {
        attempt,
        due: now + delay,
        providers,
        clis,
    })
}
fn provider_for_cli(id: &str) -> Option<&'static str> {
    match id {
        "codex" => Some("codex"),
        "claude" => Some("anthropic-cli"),
        "zcode" => Some("zai-plan"),
        _ => None,
    }
}
fn parts(ctx: &Context, inventory: Option<&Value>) -> Parts {
    use crate::accounts::{self, profiles::Provider};
    use sha2::{Digest, Sha256};
    use std::collections::BTreeSet;
    let mut machine = Sha256::new();
    machine.update(serde_json::to_vec(&ctx.env).unwrap_or_default());
    match crate::settings_document::read(ctx) {
        Ok(snapshot) if snapshot.is_from_file() => {
            machine.update(serde_json::to_vec(&snapshot.value()).unwrap_or_default());
        }
        Ok(_) | Err(crate::settings_document::ReadError::Missing) => {
            machine.update(b"settings_missing");
        }
        Err(_) => machine.update(b"settings_unavailable"),
    }
    let mut paths = BTreeSet::new();
    for key in [
        "CODEVALANCHE_CLAUDE_CLI_PATH",
        "CODEVALANCHE_GEMINI_CLI_PATH",
        "CODEVALANCHE_KIMI_CLI_PATH",
    ] {
        if let Some(path) = ctx.env(key) {
            paths.insert(PathBuf::from(path));
        }
    }
    if let Some(rows) = inventory.and_then(|v| v["providers"].as_array()) {
        for row in rows {
            if let Some(path) = row["cli"]["executablePath"].as_str() {
                paths.insert(PathBuf::from(path));
            }
        }
    }
    let mut credentials = BTreeMap::new();
    for (provider, id) in [(Provider::Codex, "codex"), (Provider::Claude, "claude")] {
        let mut state = Sha256::new();
        if let Some(home) = provider.home(ctx) {
            let path = home.join(if provider == Provider::Codex {
                "auth.json"
            } else {
                ".credentials.json"
            });
            let proof = accounts::claude::fingerprint(&path);
            machine.update(format!("{id}:{}", proof.is_some()));
            state.update(proof.unwrap_or_default());
            if provider == Provider::Claude {
                let status = accounts::claude::detect(ctx, &home);
                state.update(status.state);
                state.update(status.plan.unwrap_or_default());
            } else {
                state.update(if accounts::codex::run_refused(ctx, &home) {
                    b"refused" as &[u8]
                } else {
                    b"not_refused"
                });
            }
        }
        credentials.insert(id.to_string(), format!("{:x}", state.finalize()));
    }
    let home = ctx
        .env("USERPROFILE")
        .or_else(|| ctx.env("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|| ctx.user_data.join("cli-home"));
    for (id, key, folder, files) in [
        (
            "gemini",
            "GEMINI_CLI_HOME",
            ".gemini",
            vec!["settings.json", "oauth_creds.json"],
        ),
        (
            "kimi",
            "KIMI_CODE_HOME",
            ".kimi",
            vec!["config.toml", "credentials/kimi-code.json"],
        ),
    ] {
        let root = ctx
            .env(key)
            .map(PathBuf::from)
            .unwrap_or_else(|| home.clone());
        let root = if id == "gemini" {
            root.join(folder)
        } else if ctx.env(key).is_some() {
            root
        } else {
            root.join(folder)
        };
        let mut state = Sha256::new();
        for file in files {
            let proof = accounts::claude::fingerprint(&root.join(file));
            machine.update(format!("{id}:{file}:{}", proof.is_some()));
            state.update(proof.unwrap_or_default());
        }
        credentials.insert(id.to_string(), format!("{:x}", state.finalize()));
    }
    let zcode = accounts::zcode::installation(ctx);
    if let Some(path) = zcode["bundlePath"].as_str() {
        paths.insert(PathBuf::from(path));
    }
    let mut state = Sha256::new();
    if let Some(path) = zcode["providerConfigPath"].as_str() {
        let proof = accounts::claude::fingerprint(std::path::Path::new(path));
        machine.update(format!("zcode:{}", proof.is_some()));
        state.update(proof.unwrap_or_default());
        // A newer list from ZCode is a new world: the models are asked for again.
        if let Some(bundle) = zcode["bundlePath"].as_str() {
            paths.extend(super::zcode::newest_list(ctx, std::path::Path::new(bundle), std::path::Path::new(path)));
        }
    }
    credentials.insert("zcode".into(), format!("{:x}", state.finalize()));
    if let Some(resources) = ctx.env("CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH") {
        paths.insert(PathBuf::from(resources).join(codevalanche_engine_control::windows_packs::CODEX_BUNDLED_ENTRY));
    }
    for file in [
        codevalanche_engine_control::windows_packs::CODEX_POINTER,
        codevalanche_engine_control::windows_packs::LLAMA_POINTER,
        "harness-manifest/accepted.json",
        "harness-manifest/accepted.sig",
    ] {
        if let Ok(Some(bytes)) = storage::read_bytes(&ctx.user_data.join(file), 1024 * 1024) {
            machine.update(file);
            machine.update(bytes);
        }
    }
    for path in paths {
        machine.update(path.to_string_lossy().as_bytes());
        machine.update(accounts::claude::fingerprint(&path).unwrap_or_default());
    }
    Parts {
        machine: format!("{:x}", machine.finalize()),
        credentials,
    }
}
fn sanitize(value: &mut Value) {
    match value {
        Value::Object(object) => {
            object.retain(|key, _| {
                !matches!(
                    key.to_ascii_lowercase().as_str(),
                    "apikey"
                        | "accesstoken"
                        | "refreshtoken"
                        | "token"
                        | "secret"
                        | "secretref"
                        | "credential"
                        | "access_token"
                        | "refresh_token"
                )
            });
            for value in object.values_mut() {
                sanitize(value);
            }
        }
        Value::Array(rows) => {
            for value in rows {
                sanitize(value)
            }
        }
        _ => {}
    }
}
fn read_snapshot(ctx: &Context) -> Option<Value> {
    let mut value = storage::read_json(&ctx.user_data.join("runtime-inventory-cache.json"))
        .ok()
        .flatten()?;
    let legacy = matches!(
        value["schema"].as_str(),
        Some("creator.desktop.runtime-inventory@1" | "codevalanche.desktop.runtime-inventory@1")
    );
    if !legacy && value["schema"] != "codevalanche.desktop.runtime-inventory@2"
        || !value["freshness"].is_object()
        || !value["settings"].is_object()
        || value["observedAt"]
            .as_str()
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .is_none()
    {
        return None;
    }
    for row in value["providers"].as_array_mut()? {
        if !row["providerId"].is_string() || !row["label"].is_string() {
            return None;
        }
        if row["cli"].is_null() {
            continue;
        }
        #[cfg(feature = "qualification")]
        {
            let cli = row["cli"]["cliId"].as_str()?.to_string();
            if !["codex", "claude", "zcode", "gemini", "kimi"].contains(&cli.as_str()) {
                return None;
            }
            if legacy {
                row["cli"]["updateRoute"] = crate::qualification::unavailable_update_route(
                    &cli,
                    row["cli"]["executablePath"].as_str(),
                    row["cli"]["detectedVersion"].as_str(),
                    "legacy_unverified",
                    "Legacy runtime inventory did not carry canonical update ownership evidence.",
                );
                row["cli"]["installableNewer"] = json!(false);
                row["cli"]["updateRunnable"] = json!(false);
            } else if !crate::qualification::verify_update_route(&row["cli"]["updateRoute"]) {
                return None;
            }
        }
        #[cfg(not(feature = "qualification"))]
        return None;
    }
    value["schema"] = json!("codevalanche.desktop.runtime-inventory@2");
    sanitize(&mut value);
    Some(value)
}
fn persist(ctx: &Context, inventory: &Value) {
    let path = ctx.user_data.join("runtime-inventory-cache.json");
    match storage::read_json(&path) {
        Ok(None) => {}
        Ok(Some(v))
            if matches!(
                v["schema"].as_str(),
                Some(
                    "codevalanche.desktop.runtime-inventory@2"
                        | "creator.desktop.runtime-inventory@1"
                        | "codevalanche.desktop.runtime-inventory@1"
                )
            ) =>
        {
            if v["observedAt"] == inventory["observedAt"] {
                return;
            }
        }
        _ => return,
    }
    let _ = storage::write_json_atomic(&path, inventory);
}
#[cfg(test)]
mod peek_tests {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/adapters/fn2-inventory-peek.rs"
    ));
}

#[cfg(test)]
mod inventory_measure {
    struct NoTransport;
    impl crate::HttpTransport for NoTransport {
        fn execute(&self, _: crate::HttpRequest) -> Result<crate::HttpResponse, crate::TransportError> {
            Err(crate::TransportError::Upstream)
        }
    }
    struct NoCustody;
    impl crate::SecretCustody for NoCustody {
        fn available(&self) -> bool { false }
        fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> { Err("none".into()) }
        fn decrypt(&self, _: &[u8]) -> Result<String, String> { Err("none".into()) }
    }

    /// A measurement, not a check (without the variable it returns at once): run by hand with
    /// `CODEVALANCHE_MEASURE_PROFILE=<the app's user-data folder>` and
    /// `--nocapture`. It reads only: the presentation cache's cheap
    /// path (`parts`) and the CLI lookups it makes on every poll.
    #[test]
    fn measure_the_inventory_poll_on_a_real_profile() {
        let Some(profile) = std::env::var_os("CODEVALANCHE_MEASURE_PROFILE") else { return };
        let ctx = crate::Context::new(
            std::path::PathBuf::from(profile),
            std::env::vars().collect(),
            chrono::Utc::now().timestamp_millis(),
            std::sync::Arc::new(NoTransport),
            std::sync::Arc::new(NoCustody),
        )
        .unwrap();
        use crate::accounts::{self, profiles::Provider};
        for round in 1..=3 {
            let t = std::time::Instant::now();
            let claude_home = Provider::Claude.home(&ctx);
            let detect = claude_home.as_ref().map(|home| { let _ = accounts::claude::detect(&ctx, home); t.elapsed().as_millis() });
            let t = std::time::Instant::now();
            let refused = Provider::Codex.home(&ctx).map(|home| { let _ = accounts::codex::run_refused(&ctx, &home); t.elapsed().as_millis() });
            println!("round {round}: claude detect {detect:?} ms · codex run_refused {refused:?} ms");
            let t = std::time::Instant::now();
            let _ = super::parts(&ctx, None);
            let parts = t.elapsed().as_millis();
            let t = std::time::Instant::now();
            let _ = accounts::process::executable(&ctx, Provider::Claude);
            let claude = t.elapsed().as_millis();
            let t = std::time::Instant::now();
            let _ = accounts::process::executable(&ctx, Provider::Codex);
            let codex = t.elapsed().as_millis();
            let t = std::time::Instant::now();
            let _ = accounts::zcode::installation(&ctx);
            let zcode = t.elapsed().as_millis();
            println!("round {round}: parts {parts} ms · claude lookup {claude} ms · codex lookup {codex} ms · zcode {zcode} ms");
        }
    }
}

/// DRUM-ZI-28n: a slow inventory reading names which way it went.
#[cfg(test)]
mod inventory_steps {
    use super::super::ModelsService;
    use crate::{Context, Request};
    use serde_json::Value;
    use std::collections::BTreeMap;

    const CACHE_INVENTORY_PATH: &str = "/api/codevalanche-desktop/providers/inventory";

    struct Offline;
    impl crate::HttpTransport for Offline {
        fn execute(&self, _: crate::HttpRequest) -> Result<crate::HttpResponse, crate::TransportError> {
            Err(crate::TransportError::Upstream)
        }
    }
    impl crate::SecretCustody for Offline {
        fn available(&self) -> bool { false }
        fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> { Err("none".into()) }
        fn decrypt(&self, _: &[u8]) -> Result<String, String> { Err("none".into()) }
    }

    #[cfg(feature = "qualification")]
    #[test]
    fn scoped_claude_cache_reuses_only_current_live_qualification() {
        use super::{Entry, Parts, Retry};
        use serde_json::json;

        let now = 7_000;
        let stable = Parts {
            machine: "machine".into(),
            credentials: BTreeMap::from([("claude".into(), "current".into())]),
        };
        let mut entry = Entry {
            plan_rows: None,
            inventory: json!({"providers":[
                {"providerId":"codex","cli":{"cliId":"codex","state":"ready"}},
                {"providerId":"anthropic-cli","cli":{"cliId":"claude","state":"unsupported"}},
            ]}),
            key: "catalog".into(),
            epoch: 3,
            live: true,
            landed: now,
            source: "observed",
            full_at: 1_000,
            retry: None,
            parts: Some(stable.clone()),
        };
        let read = |entry: &Entry, authority, epoch, generation, at| {
            entry.reusable_claude_qualification(authority, epoch, generation, at, || stable.clone()).cloned()
        };
        let row = read(&entry, true, 3, "catalog", now).expect("current negative row");
        assert_eq!(row["state"], "unsupported", "a current refusal must not trigger a retry");
        assert!(read(&entry, true, 3, "catalog", 600_999).is_some());
        assert!(read(&entry, true, 3, "catalog", 601_000).is_none());
        assert!(read(&entry, true, 3, "catalog", now - 1).is_none());
        assert!(read(&entry, false, 3, "catalog", now).is_none());
        assert!(read(&entry, true, 4, "catalog", now).is_none());
        assert!(read(&entry, true, 3, "new-catalog", now).is_none());
        assert!(entry.reusable_claude_qualification(true, 3, "catalog", now, || {
            Parts { machine: "new-machine".into(), ..stable.clone() }
        }).is_none());
        assert!(entry.reusable_claude_qualification(true, 3, "catalog", now, || {
            Parts { credentials: BTreeMap::new(), ..stable.clone() }
        }).is_none());

        entry.retry = Some(Retry { attempt: 0, due: now + 1, providers: Vec::new(), clis: Vec::new() });
        assert!(read(&entry, true, 3, "catalog", now).is_some());
        assert!(read(&entry, true, 3, "catalog", now + 1).is_none());
        entry.retry = None;
        entry.live = false;
        assert!(read(&entry, true, 3, "catalog", now).is_none());
        entry.live = true;
        entry.parts = None;
        assert!(read(&entry, true, 3, "catalog", now).is_none());
        entry.parts = Some(stable.clone());
        entry.inventory["providers"][1]["cli"]["cliId"] = json!("gemini");
        assert!(read(&entry, true, 3, "catalog", now).is_none());
    }

    include!("inventory/update_lease_tests.rs");

    #[test]
    fn idle_subscription_does_not_requalify_an_unchanged_inventory() {
        use super::{Cell, Entry};
        let root = tempfile::tempdir().unwrap();
        let home = root.path().join("home");
        let data = root.path().join("data");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::create_dir_all(&data).unwrap();
        let env = BTreeMap::from([
            ("HOME".into(), home.display().to_string()),
            ("USERPROFILE".into(), home.display().to_string()),
            ("PATH".into(), String::new()),
        ]);
        let ctx = Context::new(data, env, 1_800_000_000_000, std::sync::Arc::new(Offline), std::sync::Arc::new(Offline)).unwrap();
        let service = ModelsService::new();
        let cache = &service.inventory_cache;
        let prior = ctx.now_ms - 601_000;
        let inventory = serde_json::json!({"providers":[]});
        let entry = Entry {
            plan_rows: None,
            parts: Some(super::parts(&ctx, Some(&inventory))),
            inventory,
            key: super::evidence::generation(&ctx),
            epoch: service.generation.load(super::Ordering::Acquire),
            live: true,
            landed: prior,
            full_at: prior,
            source: "observed",
            retry: None,
        };
        cache.cells.lock().unwrap().insert(ctx.user_data.clone(), Cell { entry: Some(entry), flight: false });
        let mut request = Request::new("GET", CACHE_INVENTORY_PATH, Value::Null);
        request.headers.insert("x-codevalanche-demand".into(), "background".into());
        assert_eq!(cache.resolve(&service, &ctx, &request).status, 200);
        {
            let cells = cache.cells.lock().unwrap();
            let cell = &cells[&ctx.user_data];
            assert!(!cell.flight, "background display triggered full verification");
            let entry = cell.entry.as_ref().unwrap();
            assert_eq!(entry.full_at, prior);
            assert_eq!(entry.landed, prior, "must not suppress an immediate foreground check");
        }
        request.headers.clear();
        assert_eq!(cache.resolve(&service, &ctx, &request).status, 200);
        let cells = cache.cells.lock().unwrap();
        let (cells, elapsed) = cache.settled.wait_timeout_while(cells, std::time::Duration::from_secs(30), |cells| {
            cells[&ctx.user_data].flight
        }).unwrap();
        assert!(!elapsed.timed_out());
        assert_eq!(cells[&ctx.user_data].entry.as_ref().unwrap().full_at, ctx.now_ms);
    }

    #[test]
    fn a_reading_that_reads_everything_says_so_and_the_authority_read_carries_nothing() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path().join("home");
        let data = root.path().join("data");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::create_dir_all(&data).unwrap();
        // No CLI on this machine: nothing real is started.
        let env = BTreeMap::from([
            ("HOME".to_string(), home.display().to_string()),
            ("USERPROFILE".to_string(), home.display().to_string()),
            ("PATH".to_string(), String::new()),
            ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_string(), data.display().to_string()),
        ]);
        let ctx = Context::new(data, env, 1_800_000_000_000, std::sync::Arc::new(Offline), std::sync::Arc::new(Offline)).unwrap();
        let service = ModelsService::new();
        let request = Request::new("GET", "/api/codevalanche-desktop/providers/inventory", Value::Null);
        let first = service.handle(&ctx, &request).unwrap();
        assert_eq!(first.status, 200);
        let steps = first.headers.get(super::STEPS_HEADER).expect("the way the reading went");
        assert!(steps.starts_with("read_all:") && steps["read_all:".len()..].parse::<u64>().is_ok(), "{steps}");
        assert_eq!(super::STEPS_HEADER, "x-codevalanche-steps", "the shell reads the Projects header of the same name");
        let plain = super::with_steps(crate::Response::json(200, Value::Null), &[("read_all", 1)], false);
        assert!(plain.headers.get(super::STEPS_HEADER).is_none(), "a read for the engine itself carries no steps");
        let none = super::with_steps(crate::Response::json(200, Value::Null), &[], true);
        assert!(none.headers.get(super::STEPS_HEADER).is_none(), "a reading from memory adds nothing");
    }
}

#[cfg(test)]
#[test]
fn coding_plan_private_rows_follow_the_live_inventory_but_are_not_in_its_json() {
    let now = 7001;
    let rows = vec![json!({"id":"zai-plan:glm-99.712","label":"GLM-99.712 (Coding Plan)"})];
    let mut entry = Entry {
        inventory: json!({"providers":[{"providerId":"zai-plan"}]}),
        plan_rows: Some(rows.clone()),
        key: "synthetic".into(),
        epoch: 5,
        live: true,
        landed: now - 1,
        source: "observed",
        full_at: now - 1,
        retry: None,
        parts: None,
    };
    assert_eq!(entry.current_plan(now, 5), Some(rows));
    let public = mark(&entry, now, "cache");
    assert_eq!(public["providers"], entry.inventory["providers"]);
    assert!(!public.to_string().contains("99.712"));
    assert!(entry.current_plan(now, 6).is_none());
    assert!(entry.current_plan(now - 2, 5).is_none());
    assert!(entry.current_plan(now + 600_000, 5).is_none());
    entry.plan_rows = Some(Vec::new());
    assert_eq!(entry.current_plan(now, 5), Some(vec![]));
    entry.live = false;
    assert!(entry.current_plan(now, 5).is_none());
}
