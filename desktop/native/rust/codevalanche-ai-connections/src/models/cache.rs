use super::{evidence, ModelsService};
use crate::{storage, Context, Request, Response};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Condvar, Mutex,
    },
};
#[derive(Clone)]
struct Entry {
    key: String,
    epoch: u64,
    ordinal: u64,
    stored: i64,
    payload: Arc<Value>,
    snapshot: bool,
    // Partial results may only answer the same selection, never a presentation.
    selection: Option<String>,
    // A list of an earlier session starts a run only while every sign-in is the one it was read with.
    admits: bool,
    authority: String,
    binary_paths: Vec<PathBuf>,
}
// Labels belong to the presentation, never to the shared catalog. A metadata
// reader can inspect connections without copying or encoding the model list.
pub(super) struct Answer {
    pub(super) payload: Arc<Value>,
    presentation: Option<(&'static str, u64, u64)>,
}
impl Answer {
    pub(super) fn into_value(self) -> Value {
        let mut payload = Arc::unwrap_or_clone(self.payload);
        if let Some((source, ordinal, epoch)) = self.presentation {
            if source.starts_with("stale-") {
                withdrawn_plan(&mut payload);
            }
            payload["servedFrom"] = json!(source);
            payload["revalidating"] = json!(source.starts_with("stale-") || payload["revalidating"] == true);
            payload["catalogGeneration"] = json!(format!("{ordinal}:{epoch}"));
        }
        payload
    }
}

// Stale rows can still explain an earlier choice. They cannot establish
// permission, a model window or a runnable tool in this presentation.
fn withdrawn_plan(payload: &mut Value) {
    let offered = payload["models"].as_array().is_some_and(|rows| {
        rows.iter().any(|row| row["provider"] == "zai-plan")
    });
    let selected = payload["selectedModelChoice"]["driverId"] == "zai-plan"
        || payload["defaultModelId"].as_str().is_some_and(|id| id.starts_with("zai-plan:"));
    if let Some(rows) = payload.get_mut("models").and_then(Value::as_array_mut) {
        rows.retain(|row| row["provider"] != "zai-plan");
    }
    for field in ["catalogModels", "storedOnlyModels"] {
        let Some(rows) = payload.get_mut(field).and_then(Value::as_array_mut) else { continue };
        for row in rows.iter_mut().filter(|row| row["provider"] == "zai-plan") {
            if let Some(object) = row.as_object_mut() {
                object.remove("modelChoice");
                object.remove("capabilities");
            }
            row["source"] = json!("static-snapshot");
            row["providerStatus"] = json!("degraded");
            row["isDefault"] = json!(false);
            if let Some(tools) = row.get_mut("harnessAvailability").and_then(Value::as_array_mut) {
                for tool in tools.iter_mut().filter(|tool| tool.is_object()) {
                    tool["executable"] = json!(false);
                    tool["reason"] = json!("not_executable");
                }
            }
        }
    }
    if offered || selected {
        if let Some(entries) = payload.get_mut("connections").and_then(Value::as_array_mut) {
            for entry in entries.iter_mut().filter(|v| {
                v["driverId"] == "zai-plan" && v["status"]["kind"] == "runnable"
            }) {
                entry["status"] = json!({"providerId":"zai-plan","kind":"checking","reason":"no-evidence"});
            }
        }
        if let Some(windows) = payload.get_mut("localEngineContextWindows").and_then(Value::as_array_mut) {
            windows.retain(|w| !w["selectedModelId"].as_str().is_some_and(|id| id.starts_with("zai-plan:")));
        }
    }
    if selected {
        payload["defaultModelId"] = json!("");
        payload["selectedModelChoice"] = Value::Null;
    }
}

#[derive(Default)]
struct Cell {
    entry: Option<Entry>,
    flight: bool,
    parked: bool,
    ticket: u64,
}
#[derive(Default)]
pub struct Cache {
    cells: Mutex<BTreeMap<PathBuf, Cell>>,
    settled: Condvar,
    ordinal: AtomicU64,
    worlds: Mutex<BTreeMap<String, u64>>,
}
impl Cache {
    fn world(&self, ctx: &Context, key: &str, epoch: u64) -> u64 {
        let key = serde_json::to_string(&(ctx.user_data.as_path(), key, epoch))
            .expect("native world key");
        let mut worlds = self.worlds.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(ordinal) = worlds.get(&key) {
            return *ordinal;
        }
        if worlds.len() >= 256 {
            worlds.clear();
        }
        let ordinal = self.ordinal.fetch_add(1, Ordering::AcqRel) + 1;
        worlds.insert(key, ordinal);
        ordinal
    }
    pub(super) fn resolve(
        &self,
        service: &ModelsService,
        ctx: &Context,
        request: &Request,
        presentation: bool,
        selection: Option<super::Selection<'_>>,
    ) -> Result<Answer, Response> {
        let driver = selection.map(|s| s.driver);
        let mut local = selection.filter(|s| s.local_claude.is_some());
        let run = selection.and_then(|s| s.run);
        if !ctx.secret_authority_current() {
            return service.compute(ctx, request).map(|payload| Answer {
                payload: Arc::new(payload),
                presentation: None,
            });
        }
        let fresh = request.query.get("fresh").is_some_and(|v| v == "1");
        loop {
            let key = evidence::generation(ctx);
            let epoch = service.generation.load(Ordering::Acquire);
            let mut cells = self.cells.lock().unwrap_or_else(|e| e.into_inner());
            let cell = cells.entry(ctx.user_data.clone()).or_default();
            if !fresh {
                if let Some(entry) = &cell.entry {
                    if (entry.selection.is_none() || entry.selection.as_deref() == driver)
                        && entry.epoch == epoch
                        && entry.authority == authority(ctx, &entry.binary_paths)
                    {
                        let age = ctx.now_ms.saturating_sub(entry.stored);
                        // A list read without the app's own engine is shown, and read again behind.
                        if entry.key == key && !entry.snapshot && entry.payload["revalidating"] != true
                            && (0..30_000).contains(&age)
                        {
                            return Ok(mark(entry, "memory"));
                        }
                        // A stale catalog can populate a screen, never validate a selection...
                        // except to start a run (Maintainer, 23 Dec 2026: 9 and 15 s before a message
                        // reached its agent): the person picked from this very list, its accounts
                        // and programs are the current ones (the authority above), and the run
                        // checks the provider and the login again. The list is read again behind it.
                        // One that says the choice cannot run is not believed: it may be ready by now.
                        if run.is_some_and(|run| entry.admits && run.starts_from(ctx, &entry.payload)) {
                            let held = mark(entry, "stale-memory");
                            if !cell.flight {
                                cell.flight = true;
                                cell.parked = false;
                                cell.ticket += 1;
                                self.background(service, ctx, request, key.clone(), epoch, cell.ticket, false);
                            }
                            return Ok(held);
                        }
                        if presentation && entry.selection.is_none() {
                            let mut presented = entry.clone();
                            presented.ordinal = self.world(ctx, &key, epoch);
                            let response = mark(&presented, "stale-memory");
                            if !cell.flight && !cell.parked {
                                let defer = !service.boot.interactive()
                                    && super::boot::holds(&entry.payload, request);
                                cell.parked = defer;
                                cell.flight = !defer;
                                cell.ticket += 1;
                                self.background(service, ctx, request, key, epoch, cell.ticket, defer);
                            }
                            return Ok(response);
                        }
                    }
                } else if (presentation || run.is_some()) && epoch == 0 {
                    if let Some(snapshot) = read_snapshot(ctx) {
                        let entry = Entry {
                            key: snapshot["key"].as_str().unwrap().into(),
                            epoch,
                            ordinal: self.world(ctx, &key, epoch),
                            stored: snapshot["storedAtMs"].as_i64().unwrap(),
                            payload: Arc::new(snapshot["payload"].clone()),
                            snapshot: true,
                            selection: None,
                            admits: snapshot["logins"] == logins(ctx).as_str(),
                            authority: authority(ctx, &context_paths(ctx)),
                            binary_paths: context_paths(ctx),
                        };
                        let response = mark(&entry, "stale-snapshot");
                        // Kept only when it can answer the run: the branch above then does.
                        if run.is_some_and(|run| entry.admits && run.starts_from(ctx, &entry.payload)) {
                            cell.entry = Some(entry);
                            continue;
                        }
                        if presentation {
                            let defer = !service.boot.interactive()
                                && super::boot::holds(&entry.payload, request);
                            cell.entry = Some(entry);
                            if !cell.flight && !cell.parked {
                                cell.parked = defer;
                                cell.flight = !defer;
                                cell.ticket += 1;
                                self.background(service, ctx, request, key, epoch, cell.ticket, defer);
                            }
                            return Ok(response);
                        }
                    }
                }
            }
            if cell.flight {
                if let Some(selected) = local.take() {
                    // The owner retains its ticket. A miss rejoins the ordinary
                    // path, rechecking the cell in case the owner just finished.
                    drop(cells);
                    if let Some(payload) = service.local_claude_selection(ctx, selected, epoch, &key) {
                        return Ok(Answer { payload: Arc::new(payload), presentation: None });
                    }
                    continue;
                }
                let _guard = self.settled.wait(cells).unwrap_or_else(|e| e.into_inner());
                continue;
            }
            cell.flight = true;
            cell.parked = false;
            cell.ticket += 1;
            let ticket = cell.ticket;
            drop(cells);
            service.boot.wake();
            let accounts = accounts(ctx);
            let result = service.compute_for(ctx, request, driver)
                .map(|(payload, selection)| (Arc::new(payload), selection));
            // Even a refused query must release the flight and wake its waiters.
            let ordinal = self.finish(service, ctx, key, epoch, result.as_ref().ok().cloned(), ticket, &accounts);
            return result.map(|(payload, _)| Answer {
                payload,
                presentation: Some(("compute", ordinal, epoch)),
            });
        }
    }
    fn background(
        &self,
        service: &ModelsService,
        ctx: &Context,
        request: &Request,
        key: String,
        epoch: u64,
        ticket: u64,
        defer: bool,
    ) {
        let service = service.clone();
        let ctx = ctx.clone();
        let request = Request {
            method: request.method.clone(),
            path: request.path.clone(),
            query: request.query.clone(),
            headers: request.headers.clone(),
            body: request.body.clone(),
        };
        std::thread::spawn(move || {
            if defer {
                let valid = service.boot.wait(|| {
                    service.generation.load(Ordering::Acquire) == epoch
                        && service
                            .cache
                            .cells
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .get(&ctx.user_data)
                            .is_some_and(|cell| cell.ticket == ticket && cell.parked)
                });
                if !valid {
                    return;
                }
                let mut cells = service
                    .cache
                    .cells
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                let Some(cell) = cells
                    .get_mut(&ctx.user_data)
                    .filter(|cell| cell.ticket == ticket)
                else {
                    return;
                };
                cell.parked = false;
                cell.flight = true;
                drop(cells);
            }
            let accounts = accounts(&ctx);
            let payload = service.compute(&ctx, &request).ok().map(|value| (Arc::new(value), None));
            service
                .cache
                .finish(&service, &ctx, key, epoch, payload, ticket, &accounts);
        });
    }
    fn finish(
        &self,
        service: &ModelsService,
        ctx: &Context,
        key: String,
        epoch: u64,
        payload: Option<(Arc<Value>, Option<String>)>,
        ticket: u64,
        accounts: &Accounts,
    ) -> u64 {
        let current = epoch == service.generation.load(Ordering::Acquire)
            && key == evidence::generation(ctx)
            && ctx.secret_authority_current();
        let mut cells = self.cells.lock().unwrap_or_else(|e| e.into_inner());
        let cell = cells.entry(ctx.user_data.clone()).or_default();
        if cell.ticket != ticket {
            return self.ordinal.fetch_add(1, Ordering::AcqRel) + 1;
        }
        let ordinal = self.world(ctx, &key, epoch);
        if current {
            let kept = payload.and_then(|(payload, selection)| {
                if payload["revalidating"] != true {
                    return Some((payload, selection));
                }
                // One engine that fails must not hold back the list of the others.
                (selection.is_none() && super::lacks_only_own_local_engine(&payload)).then(|| {
                    let mut payload = Arc::unwrap_or_clone(payload);
                    if let Some(previous) = read_snapshot(ctx) {
                        let own = evidence::Settings::load(ctx).config("creator-local");
                        keep_own_engine(&previous["payload"], &mut payload, &own["hiddenModelIds"]);
                    }
                    (Arc::new(payload), None)
                })
            });
            if let Some((payload, selection)) = kept {
                let binary_paths = service.inventory_cache.binary_paths(ctx);
                let entry = Entry {
                    key: key.clone(),
                    epoch,
                    ordinal,
                    stored: ctx.now_ms,
                    authority: programs(ctx, &binary_paths, &read_with(ctx, accounts, &payload)),
                    payload,
                    snapshot: false,
                    selection,
                    admits: true,
                    binary_paths,
                };
                if entry.selection.is_none() {
                    persist(ctx, &entry);
                }
                cell.entry = Some(entry);
            }
        }
        cell.flight = false;
        self.settled.notify_all();
        ordinal
    }
}
fn mark(entry: &Entry, source: &'static str) -> Answer {
    Answer {
        payload: Arc::clone(&entry.payload),
        presentation: Some((source, entry.ordinal, entry.epoch)),
    }
}
fn context_paths(ctx: &Context) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    for key in [
        "CODEVALANCHE_CLAUDE_CLI_PATH",
        "CODEVALANCHE_GEMINI_CLI_PATH",
        "CODEVALANCHE_KIMI_CLI_PATH",
    ] {
        if let Some(path) = ctx.env(key) {
            paths.push(PathBuf::from(path));
        }
    }
    if let Some(resources) = ctx.env("CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH") {
        paths.push(PathBuf::from(resources).join(codevalanche_engine_control::windows_packs::CODEX_BUNDLED_ENTRY));
    }
    paths
}
fn authority(ctx: &Context, binary_paths: &[PathBuf]) -> String {
    programs(ctx, binary_paths, &accounts(ctx).digest())
}
struct Accounts {
    sign_ins: String,
    /// What the last check of each Claude sign-in said, the person's own home first.
    checks: Vec<&'static str>,
}
impl Accounts {
    fn digest(&self) -> String {
        format!("{}:{}", self.sign_ins, self.checks.join(","))
    }
}
/// The accounts a finished list speaks for: those it began with, except that the reading itself
/// checks the person's Claude sign-in. After Claude Code renews its login file (29 Dec 2026) the list
/// began unverified and verified it, so the next message took it for another account's and waited
/// 5.7 s for a second reading. Only a list that found that sign-in ready speaks for the check.
fn read_with(ctx: &Context, before: &Accounts, payload: &Value) -> String {
    let after = accounts(ctx);
    let checked_here = before.sign_ins == after.sign_ins
        && before.checks.first() == Some(&"unverified") && after.checks.first() == Some(&"verified")
        && before.checks[1..] == after.checks[1..]
        && payload["connections"].as_array().is_some_and(|rows| {
            rows.iter().any(|row| row["driverId"] == "anthropic-cli" && row["status"]["kind"] == "runnable")
        });
    if checked_here { after.digest() } else { before.digest() }
}
/// The accounts a list is read with. Taken before the reading: one that changes under it is read again.
fn accounts(ctx: &Context) -> Accounts {
    // A sign-in check renewed after a request began is still the check of the same sign-in.
    const RENEWED_MEANWHILE_MS: i64 = 10 * 60 * 1000;
    use crate::accounts::{
        self,
        profiles::{self, Provider},
    };
    use sha2::{Digest, Sha256};
    let mut hash = Sha256::new();
    let mut checks = Vec::new();
    if let Some(executable) = accounts::process::owned_executable(ctx, Provider::Claude) {
        hash.update(executable.identity());
    }
    for key in [
        "CODEVALANCHE_DESKTOP_SECRET_AUTHORITY_EPOCH",
        "CODEVALANCHE_DESKTOP_SECRET_AUTHORITY_PATH",
        "OPENAI_API_KEY",
        "ANTHROPIC_API_KEY",
        "GEMINI_API_KEY",
        "DEEPSEEK_API_KEY",
        "XAI_API_KEY",
        "ZAI_API_KEY",
        "MOONSHOT_API_KEY",
        "META_API_KEY",
    ] {
        hash.update(key);
        hash.update(ctx.env(key).unwrap_or(""));
    }
    for provider in [Provider::Claude, Provider::Codex] {
        let mut homes = provider.home(ctx).into_iter().collect::<Vec<_>>();
        homes.extend(profiles::list(ctx, provider).iter().filter_map(|r| {
            r["profileId"]
                .as_str()
                .map(|id| provider.root(ctx).join(id))
        }));
        for home in homes {
            hash.update(home.to_string_lossy().as_bytes());
            hash.update(
                accounts::claude::fingerprint(&home.join(if provider == Provider::Claude {
                    ".credentials.json"
                } else {
                    "auth.json"
                }))
                .unwrap_or_default(),
            );
            if provider == Provider::Claude {
                checks.push(accounts::claude::detect_within(ctx, &home, RENEWED_MEANWHILE_MS).state);
            } else {
                hash.update(if accounts::codex::run_refused(ctx, &home) {
                    "refused"
                } else {
                    "not_refused"
                });
            }
        }
    }
    let zcode = accounts::zcode::installation(ctx);
    for key in ["bundlePath", "providerConfigPath"] {
        if let Some(path) = zcode[key].as_str() {
            hash.update(
                accounts::claude::fingerprint(std::path::Path::new(path)).unwrap_or_default(),
            );
        }
    }
    Accounts { sign_ins: format!("{:x}", hash.finalize()), checks }
}
fn programs(ctx: &Context, binary_paths: &[PathBuf], accounts: &str) -> String {
    use crate::accounts::claude::fingerprint;
    use sha2::{Digest, Sha256};
    let mut hash = Sha256::new();
    hash.update(accounts);
    let mut paths = context_paths(ctx);
    paths.extend_from_slice(binary_paths);
    paths.sort();
    paths.dedup();
    for path in paths {
        hash.update(path.to_string_lossy().as_bytes());
        hash.update(fingerprint(&path).unwrap_or_default());
    }
    for file in [
        "remote-kill-switch.json",
        codevalanche_engine_control::windows_packs::CODEX_POINTER,
        codevalanche_engine_control::windows_packs::LLAMA_POINTER,
    ] {
        if let Ok(Some(bytes)) = storage::read_bytes(&ctx.user_data.join(file), 1024 * 1024) {
            hash.update(file);
            hash.update(bytes);
        }
    }
    format!("{:x}", hash.finalize())
}
/// The sign-ins a list was read with: which homes, and the login file of each.
pub(super) fn logins(ctx: &Context) -> String {
    use crate::accounts::{claude::fingerprint, profiles::{self, Provider}};
    use sha2::{Digest, Sha256};
    let mut hash = Sha256::new();
    for provider in [Provider::Claude, Provider::Codex] {
        let rows = profiles::list(ctx, provider);
        let homes = provider.home(ctx).into_iter()
            .chain(rows.iter().filter_map(|row| row["profileId"].as_str().map(|id| provider.root(ctx).join(id))));
        for home in homes {
            let file = home.join(if provider == Provider::Claude { ".credentials.json" } else { "auth.json" });
            hash.update(file.to_string_lossy().as_bytes());
            hash.update(fingerprint(&file).unwrap_or_default());
        }
    }
    format!("{:x}", hash.finalize())
}
fn read_snapshot(ctx: &Context) -> Option<Value> {
    let mut value = storage::read_json(&ctx.user_data.join("models-route-snapshot.json"))
        .ok()
        .flatten()?;
    // Previous versions listed unobserved accounts on every Codex row.
    // Keep them known for identity checks, but never offer another account's models.
    let payload = value.get_mut("payload")?;
    let mut connections = payload["connections"].as_array().cloned().unwrap_or_default();
    for field in ["models", "catalogModels", "storedOnlyModels"] {
        let Some(rows) = payload.get_mut(field).and_then(Value::as_array_mut) else { continue };
        for row in rows.iter_mut().filter(|row| row["provider"] == "codex") {
            let Some(peers) = row.get_mut("connections").and_then(Value::as_array_mut) else { continue };
            peers.retain(|peer| {
                if peer["catalogState"] != "unread" { return true; }
                if let Some(id) = peer["connectionId"].as_str() {
                    if !connections.iter().any(|c| c["connectionId"] == id) {
                        connections.push(json!({"connectionId":id,"driverId":"codex","profileId":peer["profileId"]}));
                    }
                }
                false
            });
        }
    }
    if !connections.is_empty() {
        payload["connections"] = json!(connections);
    }
    (value["schema"] == "codevalanche.desktop.models-route-snapshot@1"
        && value["key"].is_string()
        && value["storedAtMs"].is_i64()
        && value["payload"]["models"].is_array())
    .then_some(value)
}
fn persist(ctx: &Context, entry: &Entry) {
    let path = ctx.user_data.join("models-route-snapshot.json");
    let previous = match storage::read_json(&path) {
        Ok(None) => None,
        Ok(Some(v))
            if v["schema"] == "codevalanche.desktop.models-route-snapshot@1"
                && v["payload"]["models"].is_array() =>
        {
            Some(v)
        }
        _ => return,
    };
    let mut payload = (*entry.payload).clone();
    if let Some(previous) = previous {
        retain(&previous["payload"], &mut payload);
    }
    let document = json!({"schema":"codevalanche.desktop.models-route-snapshot@1","key":entry.key,"storedAtMs":entry.stored,"logins":logins(ctx),"payload":payload});
    if let Ok(bytes) = serde_json::to_vec(&document) {
        let _ = storage::write_bytes_atomic(&path, &bytes);
    }
}
/// The app's own engine failed this read: its models last known stay listed, beside its error.
fn keep_own_engine(previous: &Value, next: &mut Value, hidden: &Value) {
    let own = |field: &str, key: &str| {
        previous[field].as_array().into_iter().flatten()
            .filter(|row| row[key].as_str().is_some_and(|id| id.split(':').next() == Some("creator-local")))
            .cloned().collect::<Vec<_>>()
    };
    let mut known = own("models", "provider");
    known.retain(|row| !hidden.as_array().is_some_and(|ids| ids.contains(&row["id"])));
    if known.is_empty() {
        return;
    }
    // The saved default is offered again only as the exact model it names.
    let requested = next["defaultModelSubstitution"]["requestedModelId"].clone();
    for row in &mut known {
        row["isDefault"] = json!(row["id"] == requested);
        if row["id"] == requested {
            next["defaultModelId"] = requested.clone();
            next["selectedModelChoice"] = row["modelChoice"].clone();
            next["defaultModelSubstitution"] = Value::Null;
        }
    }
    let mut windows = own("localEngineContextWindows", "selectedModelId");
    windows.retain(|window| known.iter().any(|row| row["id"] == window["selectedModelId"]));
    for (field, rows) in [("models", known), ("catalogModels", own("catalogModels", "provider")), ("localEngineContextWindows", windows)] {
        if let Some(list) = next[field].as_array_mut() {
            list.retain(|row| row["provider"] != "creator-local");
            list.extend(rows);
        }
    }
    if next["source"] == "fallback" {
        next["source"] = json!("mixed");
        next["fallbackReason"] = json!("live_discovery_failed");
    }
}
fn retain(previous: &Value, next: &mut Value) {
    let rows = |v: &Value, key: &str| v[key].as_array().cloned().unwrap_or_default();
    let answered = rows(next, "models")
        .iter()
        .filter_map(|v| v["provider"].as_str().map(str::to_string))
        .collect::<Vec<_>>();
    let hidden = rows(next, "catalogModels")
        .iter()
        .filter_map(|v| v["provider"].as_str().map(str::to_string))
        .collect::<Vec<_>>();
    let disabled = rows(next, "connections")
        .iter()
        .filter(|v| {
            v["status"]["kind"] == "disabled"
                // A valid but empty list or a definite refusal supersedes
                // the previous session. Transient errors retain its history.
                || v["driverId"] == "zai-plan" && (
                    matches!(v["status"]["kind"].as_str(), Some("runnable" | "needs-scope" | "needs-auth" | "not-installed"))
                        || v["status"]["error"]["code"] == "provider_config_invalid"
                )
        })
        .filter_map(|v| v["driverId"].as_str().map(str::to_string))
        .collect::<Vec<_>>();
    // A provider whose catalog was read just now has answered, with or without
    // models: the rows it had before (a local model since removed) are gone.
    let read = rows(next, "providerCatalogs")
        .iter()
        .filter(|v| v["state"] == "fresh")
        .filter_map(|v| v["providerId"].as_str().map(str::to_string))
        .collect::<Vec<_>>();
    let mut retained = Vec::new();
    for row in rows(previous, "models") {
        if let Some(id) = row["provider"].as_str() {
            if !answered
                .iter()
                .chain(hidden.iter())
                .chain(disabled.iter())
                .chain(read.iter())
                .any(|v| v == id)
                && !retained.iter().any(|v| v == id)
            {
                retained.push(id.to_string());
            }
        }
    }
    for (key, idkey, replace) in [
        ("models", "provider", false),
        ("catalogModels", "provider", false),
        ("connections", "driverId", true),
        ("providerCatalogs", "providerId", true),
    ] {
        let mut merged = rows(next, key);
        if replace {
            merged.retain(|v| !retained.iter().any(|id| v[idkey] == *id));
        }
        merged.extend(
            rows(previous, key)
                .into_iter()
                .filter(|v| retained.iter().any(|id| v[idkey] == *id)),
        );
        next[key] = json!(merged);
    }
    if retained.iter().any(|id| id == "codex") && next.get("codexModelDiscovery").is_none() {
        if let Some(value) = previous.get("codexModelDiscovery") {
            next["codexModelDiscovery"] = value.clone();
        }
    }
}

#[cfg(all(test, feature = "connections"))]
pub(super) fn coding_plan_cache_test(
    previous: &Value,
    mut next: Value,
    source: &'static str,
) -> (Arc<Value>, Value) {
    retain(previous, &mut next);
    let held = Arc::new(next);
    let shown = Answer {
        payload: Arc::clone(&held),
        presentation: Some((source, 7, 3)),
    }.into_value();
    (held, shown)
}

#[cfg(all(test, feature = "connections"))]
#[path = "cache_sign_in_tests.rs"]
mod sign_in_tests;
