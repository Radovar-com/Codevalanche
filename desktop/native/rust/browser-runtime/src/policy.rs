//! Browser settings meet agent operations here. Profile IO and consent stay in
//! Rust; neither model-provided settings nor Node callbacks authorize effects.
use crate::{BrowserAnswer, BrowserAuthority, BrowserCancellation, BrowserRequest};
use chrono::{SecondsFormat, Utc};
use codevalanche_browser_consent::{
    browser_directory_json, normalize_browser_settings, normalize_browser_settings_json,
    normalize_site_origin, resolve_site_consent, ConsentAnswer, ConsentStore, ConsentTicket,
    RequestInput,
};
use codevalanche_browser_data::Utf16String;
use codevalanche_settings_domain::SettingsReadError;
use serde_json::{json, Value};
use std::{
    fs::{self, File},
    io,
    path::{Path, PathBuf},
    sync::Arc,
    thread,
    time::{Duration, Instant},
};
use uuid::Uuid;

#[derive(Clone)]
pub(crate) struct PendingOpen {
    ticket: Arc<ConsentTicket>,
    tenant: String,
    user: String,
    workspace: String,
    session: String,
    run: String,
    origin: String,
    grant_key: String,
    asked_at: Instant,
    timeout_ms: Value,
    run_cancel: BrowserCancellation,
    pub(crate) producer: Option<String>,
}
impl PendingOpen {
    pub(crate) fn matches(
        &self,
        tenant: &str,
        user: Option<&str>,
        preview: Option<&str>,
        artifact: Option<&str>,
        run: Option<&str>,
    ) -> bool {
        self.tenant == tenant
            && user.is_none_or(|v| self.user == v)
            && artifact.is_none_or(|v| self.workspace == v)
            && run.is_none_or(|v| self.run == v || (self.run.is_empty() && v == "default"))
            && preview.is_none_or(|v| {
                session_workspace(&self.session).is_some_and(|workspace| workspace == v)
            })
    }
    pub(crate) fn cancel(&self) {
        self.ticket.cancel();
    }
    pub(crate) fn id(&self) -> &str {
        &self.ticket.request.id
    }
    pub(crate) fn waiting_event(&self) -> Value {
        json!({"step":"browser.consent_waiting","details":{"kind":"open_website","origin":self.origin,"requestId":self.ticket.request.id,"timeoutMs":self.timeout_ms}})
    }
    pub(crate) fn cancelled_event(&self) -> Option<Value> {
        let answer = self.ticket.try_answer()?;
        if answer.answered_by != "aborted" || answer.decision != "block_once" {
            return None;
        }
        Some(
            json!({"step":"browser.consent_refused","details":{"kind":"open_website","origin":self.origin,"requestId":self.ticket.request.id,"answeredBy":answer.answered_by,"decision":answer.decision,"waitedMs":self.asked_at.elapsed().as_millis().min(u64::MAX as u128)as u64}}),
        )
    }
}
pub(crate) fn session_workspace(session: &str) -> Option<String> {
    if let Some(rest) = session.strip_prefix("native:") {
        let (workspace, run) = rest.split_once(':')?;
        (!workspace.is_empty() && !run.is_empty()).then(|| format!("native:{workspace}"))
    } else {
        let (workspace, run) = session.split_once(':')?;
        (!workspace.is_empty() && !run.is_empty()).then(|| workspace.into())
    }
}
fn text<'a>(input: &'a Value, key: &str) -> &'a str {
    input[key].as_str().unwrap_or("")
}
fn trim(value: &str) -> &str {
    value.trim_matches(|c:char|matches!(c,'\u{0009}'..='\u{000d}'|'\u{0020}'|'\u{00a0}'|'\u{1680}'|'\u{2000}'..='\u{200a}'|'\u{2028}'|'\u{2029}'|'\u{202f}'|'\u{205f}'|'\u{3000}'|'\u{feff}'))
}
pub(crate) fn run_token_key(request: &BrowserRequest, input: &Value) -> String {
    let mut parts = vec![
        request.subject.tenant_id.clone(),
        request.subject.user_id.clone(),
        text(input, "workspaceId").into(),
        if text(input, "runKey").is_empty() {
            "default".into()
        } else {
            text(input, "runKey").into()
        },
    ];
    if let Ok(Some(owner)) = BrowserAuthority::producer_generation(request) {
        parts.push(owner);
    }
    serde_json::to_string(&parts).expect("run scope tuple")
}
pub(crate) struct RunTokenScope {
    pub tenant: String,
    pub user: String,
    pub workspace: String,
    pub run: String,
    pub producer: Option<String>,
}
pub(crate) fn parse_run_token_key(key: &str) -> Option<RunTokenScope> {
    let parts = serde_json::from_str::<Vec<String>>(key).ok()?;
    let (tenant, user, workspace, run, producer) = match parts.as_slice() {
        [tenant, user, workspace, run] => (tenant, user, workspace, run, None),
        [tenant, user, workspace, run, producer] => {
            (tenant, user, workspace, run, Some(producer.clone()))
        }
        _ => return None,
    };
    Some(RunTokenScope {
        tenant: tenant.clone(),
        user: user.clone(),
        workspace: workspace.clone(),
        run: run.clone(),
        producer,
    })
}
fn grant_key(request: &BrowserRequest, input: &Value) -> String {
    let mut parts = vec![
        request.subject.tenant_id.clone(),
        request.subject.user_id.clone(),
        text(input, "sessionKey").into(),
    ];
    if let Ok(Some(owner)) = BrowserAuthority::producer_generation(request) {
        parts.push(owner);
    }
    serde_json::to_string(&parts).expect("scope tuple")
}
fn refusal(message: String, events: Vec<Value>) -> BrowserAnswer {
    BrowserAnswer::json(
        403,
        json!({"ok":false,"error":message,"code":"browser_open_site_blocked","consentEvents":events}),
    )
}
pub(crate) fn describe_open_refusal(origin: &str, by: &str) -> String {
    match by {
    "user"=>format!("The person at the screen did not allow the agent's browser to open {origin}."),
    "timeout"=>format!("The request to open {origin} expired before the person answered, so the site stays closed. Ask again if you still need it."),
    "aborted"=>format!("The run was stopped while the request to open {origin} was waiting, so the site stays closed."),
    _=>format!("Too many browser requests were waiting at once, so {origin} was not asked about and stays closed. Ask again in a moment."),
}
}
fn allowed(answer: &ConsentAnswer) -> bool {
    matches!(answer.decision.as_str(), "allow_once" | "allow_always")
}
fn consent_timeout(input: &Value) -> Option<f64> {
    input["consentTimeoutMs"]
        .as_f64()
        .filter(|value| value.is_finite() && *value > 0.0)
        .or(if input["runBoundLifetime"] == true {
            None
        } else {
            Some(120_000.0)
        })
}
impl BrowserAuthority {
    pub(crate) fn browser_settings(&self) -> Value {
        let read = self.read_raw_browser_settings();
        normalize_browser_settings(
            &self
                .settings
                .website_choice(read.map(|raw| normalize_browser_settings_json(&raw))),
        )
    }
    fn raw_browser_settings(&self) -> Option<String> {
        self.read_raw_browser_settings().ok()
    }
    fn read_raw_browser_settings(&self) -> Result<String, SettingsReadError> {
        let text = self.settings.browser_policy_document()?;
        let fields = codevalanche_browser_data::parse_fields(text.trim_start_matches('\u{feff}'))
            .ok_or(SettingsReadError::Corrupt)?;
        if codevalanche_browser_data::field_utf(&fields, "schemaVersion")
            .and_then(|value| value.to_unicode())
            .as_deref()
            != Some("1.0.0")
            || !fields
                .get("providers")
                .is_some_and(|raw| raw.get().starts_with('['))
        {
            return Err(SettingsReadError::Corrupt);
        }
        Ok(fields
            .get("browser")
            .map(|raw| raw.get())
            .unwrap_or("null")
            .to_owned())
    }
    pub(crate) fn persistent_run_cancel(
        &self,
        request: &BrowserRequest,
        input: &Value,
    ) -> BrowserCancellation {
        self.register_run_token(
            request,
            run_token_key(request, input),
            input["runBoundLifetime"] == true,
            input,
        )
    }
    pub(crate) fn may_open(
        &self,
        request: &BrowserRequest,
        input: &Value,
        cancel: &BrowserCancellation,
    ) -> Result<Value, BrowserAnswer> {
        self.may_open_url(request, input, cancel, None)
    }
    pub(crate) fn may_open_for_preview(
        &self,
        request: &BrowserRequest,
        input: &Value,
        cancel: &BrowserCancellation,
    ) -> Result<Value, BrowserAnswer> {
        let result = self.may_open(request, input, cancel)?;
        if result["pending"] == true {
            let mut pending = result;
            pending["workspaceId"] = input["workspaceId"].clone();
            pending["sessionKey"] = input["sessionKey"].clone();
            pending["runKey"] = input["runKey"].clone();
            return Err(BrowserAnswer::json(
                202,
                json!({"ok":true,"result":pending}),
            ));
        }
        Ok(result)
    }
    pub(crate) fn may_open_url(
        &self,
        request: &BrowserRequest,
        input: &Value,
        cancel: &BrowserCancellation,
        raw_url: Option<&Utf16String>,
    ) -> Result<Value, BrowserAnswer> {
        let cancelled = || {
            BrowserAnswer::json(
                500,
                json!({"ok":false,"error":"BrowserActionCancelled","code":"BrowserActionCancelled"}),
            )
        };
        self.producer_commit(request, cancel, || ())
            .map_err(|_| cancelled())?;
        if cancel.consent.is_cancelled() {
            return Err(cancelled());
        }
        let origin = normalize_site_origin(text(input, "url"));
        if let Some(id) = input["requestId"].as_str() {
            if input["prepareOnly"] == true {
                return self.finish_open_page(
                    request,
                    input,
                    origin.as_deref(),
                    id,
                    cancel,
                    Duration::ZERO,
                );
            }
            return self.finish_open(request, input, origin.as_deref(), id, cancel);
        }
        let Some(origin) = origin else {
            return Ok(json!({"origin":null,"grantedBy":"no origin to decide"}));
        };
        let settings = self.browser_settings();
        let mode = resolve_site_consent(&settings, "openWebsites", Some(&origin));
        if mode == "block" {
            return Err(refusal(format!("Opening {origin} is blocked by Settings > Browser (Opening websites: Block, or a remembered answer for this site)."),vec![json!({"step":"browser.consent_refused","details":{"kind":"open_website","origin":origin,"answeredBy":"settings","decision":"block","waitedMs":0}})]));
        }
        let token = self.persistent_run_cancel(request, input);
        if token.consent.is_cancelled() {
            return Err(cancelled());
        }
        let grant_key = grant_key(request, input);
        if self
            .granted_origins
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(&grant_key)
            .is_some_and(|grants| grants.contains(&origin))
        {
            return Ok(json!({"origin":origin,"grantedBy":"granted earlier in this run"}));
        }
        if mode == "allow" {
            self.producer_commit(request, cancel, || {
                self.granted_origins
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .entry(grant_key)
                    .or_default()
                    .insert(origin.clone())
            })
            .map_err(|_| cancelled())?;
            return Ok(json!({"origin":origin,"grantedBy":"settings: opening websites = allow"}));
        }
        let mut prompt = RequestInput::new(
            "open_website",
            text(input, "workspaceId"),
            &origin,
            text(input, "url"),
        );
        prompt.url_utf16 = raw_url.cloned();
        prompt.run_key = input["runKey"].as_str().map(str::to_owned);
        prompt.cancel = Some(token.consent.clone());
        prompt.timeout_ms_f64 = consent_timeout(input);
        let timeout = prompt
            .timeout_ms_f64
            .map(|value| json!(value.trunc() as u64))
            .unwrap_or(Value::Null);
        let (id, was_never_pending) = self
            .producer_commit(request, cancel, || {
                let ticket = Arc::new(self.consents.request(prompt));
                let id = ticket.request.id.clone();
                let was_never_pending =
                    ticket.try_answer().is_some() && self.consents.late_reason(&id).is_none();
                let pending = PendingOpen {
                    ticket,
                    tenant: request.subject.tenant_id.clone(),
                    user: request.subject.user_id.clone(),
                    workspace: text(input, "workspaceId").into(),
                    session: text(input, "sessionKey").into(),
                    run: text(input, "runKey").into(),
                    origin: origin.clone(),
                    grant_key,
                    asked_at: Instant::now(),
                    timeout_ms: timeout.clone(),
                    run_cancel: token,
                    producer: BrowserAuthority::producer_generation(request)
                        .ok()
                        .flatten(),
                };
                let mut questions = self.open_requests.lock().unwrap_or_else(|p| p.into_inner());
                // Keep completed handshakes long enough for the response that follows
                // prepare, while matching the consent registry's bounded late history.
                while questions.len() >= 64 {
                    let oldest = questions
                        .iter()
                        .filter(|(_, p)| p.ticket.try_answer().is_some())
                        .min_by_key(|(_, p)| p.asked_at)
                        .map(|(id, _)| id.clone());
                    if let Some(oldest) = oldest {
                        questions.remove(&oldest);
                    } else {
                        break;
                    }
                }
                questions.insert(id.clone(), pending);
                drop(questions);
                (id, was_never_pending)
            })
            .map_err(|_| cancelled())?;
        if cancel.consent.is_cancelled() {
            self.consents.cancel(&id);
            self.open_requests
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .remove(&id);
            return Err(cancelled());
        }
        if input["prepareOnly"] == true && !was_never_pending {
            return Ok(json!({"pending":true,"origin":origin,"requestId":id,"timeoutMs":timeout}));
        }
        self.finish_open(request, input, Some(&origin), &id, cancel)
    }
    fn finish_open(
        &self,
        request: &BrowserRequest,
        input: &Value,
        origin: Option<&str>,
        id: &str,
        cancel: &BrowserCancellation,
    ) -> Result<Value, BrowserAnswer> {
        self.finish_open_page(request, input, origin, id, cancel, Duration::from_secs(50))
    }
    pub(crate) fn finish_open_page(
        &self,
        request: &BrowserRequest,
        input: &Value,
        origin: Option<&str>,
        id: &str,
        cancel: &BrowserCancellation,
        page_budget: Duration,
    ) -> Result<Value, BrowserAnswer> {
        let pending=self.open_requests.lock().unwrap_or_else(|p|p.into_inner()).get(id).cloned().filter(|p|p.tenant==request.subject.tenant_id&&p.user==request.subject.user_id&&p.workspace==text(input,"workspaceId")&&p.session==text(input,"sessionKey")&&p.run==text(input,"runKey")&&Some(p.origin.as_str())==origin).ok_or_else(||refusal("The browser consent question does not belong to this session or is no longer waiting.".into(),vec![]))?;
        let page_started = Instant::now();
        let mut answer = loop {
            if cancel.consent.is_cancelled() {
                self.consents.cancel(id);
            }
            if let Some(answer) = pending.ticket.try_answer() {
                break answer;
            }
            if page_started.elapsed() >= page_budget {
                return Ok(
                    json!({"pending":true,"origin":pending.origin,"requestId":id,"timeoutMs":null}),
                );
            }
            thread::sleep(Duration::from_millis(5));
        };
        self.open_requests
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(id);
        let mut grants = self
            .granted_origins
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        // Retirement cancels the run before clearing grants. Holding the grant
        // lock while checking that token prevents a late answer republishing a
        // grant that account replacement just withdrew.
        if allowed(&answer) && pending.run_cancel.consent.is_cancelled() {
            answer = ConsentAnswer {
                decision: "block_once".into(),
                save_directory: None,
                answered_by: "aborted".into(),
            };
        }
        let events = vec![
            json!({"step":if answer.answered_by=="timeout"{"browser.consent_timed_out"}else if allowed(&answer){"browser.consent_answered"}else{"browser.consent_refused"},"details":{"kind":"open_website","origin":pending.origin,"requestId":id,"answeredBy":answer.answered_by,"decision":answer.decision,"waitedMs":pending.asked_at.elapsed().as_millis().min(u64::MAX as u128) as u64}}),
        ];
        if !allowed(&answer) {
            return Err(refusal(
                describe_open_refusal(&pending.origin, &answer.answered_by),
                events,
            ));
        }
        grants
            .entry(pending.grant_key)
            .or_default()
            .insert(pending.origin.clone());
        Ok(
            json!({"origin":pending.origin,"grantedBy":if answer.decision=="allow_always"{"remembered answer: always allow"}else{"prompt: allowed once"},"consentEvents":events}),
        )
    }
    pub(crate) fn queue_download_save_with_lease(
        &self,
        input: &Value,
        download: &Value,
        run: BrowserCancellation,
        source_lease: Option<Arc<dyn Send + Sync>>,
    ) {
        let outcome = match download["state"].as_str() {
            Some("completed") => {
                DownloadOutcome::Completed(PathBuf::from(text(download, "filePath")))
            }
            Some("canceled") if download["allowed"] == true => DownloadOutcome::Interrupted,
            _ => return,
        };
        let settings = self.browser_settings();
        let origin = normalize_site_origin(text(input, "origin"))
            .or_else(|| normalize_site_origin(text(input, "url")))
            .or_else(|| normalize_site_origin(text(download, "url")))
            .unwrap_or_default();
        let mode = resolve_site_consent(&settings, "downloads", Some(&origin));
        if mode == "block" {
            return;
        }
        let Some(profile) = self.profile_directory() else {
            return;
        };
        let home = self
            .environment
            .get("USERPROFILE")
            .or_else(|| self.environment.get("HOME"))
            .cloned();
        let logical_directory = self
            .raw_browser_settings()
            .as_deref()
            .and_then(browser_directory_json)
            .or_else(|| {
                home.map(|home| {
                    Utf16String::from_unicode(
                        &PathBuf::from(home).join("Downloads").to_string_lossy(),
                    )
                })
            });
        let default_directory = logical_directory
            .as_ref()
            .map(|directory| PathBuf::from(directory.to_node_fs_input()));
        let context = SaveContext {
            store: self.consents.clone(),
            profile,
            workspace: text(input, "workspaceId").into(),
            origin,
            url: text(download, "url").into(),
            filename: sanitize_filename(text(download, "suggestedFilename")),
            outcome,
            run_key: input["runKey"].as_str().map(str::to_owned),
            cancel: run,
            ask: mode == "ask",
            ask_where: settings["askWhereToSaveDownloads"] == true,
            logical_directory,
            directory: default_directory,
            working_directory: self
                .environment
                .get(crate::BROWSER_WORKING_DIRECTORY_ENV)
                .map(PathBuf::from)
                .or_else(|| std::env::current_dir().ok()),
            timeout_ms: consent_timeout(input),
            _source_lease: source_lease,
        };
        thread::spawn(move || save_download(context));
    }
}

fn truncate_utf16(text: &str, limit: usize) -> String {
    let mut used = 0;
    let mut result = String::new();
    for c in text.chars() {
        if used + c.len_utf16() > limit {
            break;
        }
        result.push(c);
        used += c.len_utf16();
    }
    result
}
pub(crate) fn sanitize_filename(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|c| (*c as u32) >= 0x20 && *c != '\u{7f}')
        .map(|c| if "\\/:*?\"<>|".contains(c) { '_' } else { c })
        .collect();
    let cleaned = trim(cleaned.trim_start_matches('.'));
    if cleaned.is_empty() {
        return "download".into();
    }
    if cleaned.encode_utf16().count() <= 180 {
        return cleaned.into();
    }
    let extension = cleaned
        .rfind('.')
        .filter(|index| *index > 0)
        .map(|index| &cleaned[index..])
        .unwrap_or("");
    if extension.is_empty() || extension.encode_utf16().count() > 32 {
        return truncate_utf16(cleaned, 180);
    }
    truncate_utf16(
        &cleaned[..cleaned.len() - extension.len()],
        180 - extension.encode_utf16().count(),
    ) + extension
}
enum DownloadOutcome {
    Completed(PathBuf),
    Interrupted,
}
struct SaveContext {
    store: ConsentStore,
    profile: PathBuf,
    workspace: String,
    origin: String,
    url: String,
    filename: String,
    outcome: DownloadOutcome,
    run_key: Option<String>,
    cancel: BrowserCancellation,
    ask: bool,
    ask_where: bool,
    directory: Option<PathBuf>,
    logical_directory: Option<Utf16String>,
    working_directory: Option<PathBuf>,
    timeout_ms: Option<f64>,
    _source_lease: Option<Arc<dyn Send + Sync>>,
}
fn stamp() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}
fn save_download(mut c: SaveContext) {
    let url = if c.url.is_empty() {
        if c.origin.is_empty() {
            "about:blank".into()
        } else {
            c.origin.clone()
        }
    } else {
        c.url.clone()
    };
    let mut row = json!({"id":Uuid::new_v4().to_string(),"workspaceId":c.workspace,"origin":c.origin,"url":url,"filename":c.filename,"bytes":null,"startedAt":stamp(),"savedPath":"","status":"failed","grantedBy":"settings: downloads = allow","completedAt":null,"error":null});
    if c.ask {
        let mut prompt = RequestInput::new(
            "download",
            &c.workspace,
            if c.origin.is_empty() {
                "about:blank"
            } else {
                &c.origin
            },
            &url,
        );
        prompt.filename = Some(c.filename.clone());
        prompt.ask_where_to_save = c.ask_where;
        prompt.default_directory = c.directory.as_ref().map(|p| p.display().to_string());
        prompt.default_directory_utf16 = c.logical_directory.clone();
        prompt.run_key = c.run_key.clone();
        prompt.cancel = Some(c.cancel.consent.clone());
        prompt.timeout_ms_f64 = c.timeout_ms;
        let answer = c.store.request(prompt).wait();
        if !allowed(&answer) {
            row["status"] = json!("cancelled");
            row["grantedBy"] = json!(format!(
                "prompt: {}",
                if answer.answered_by == "user" {
                    "blocked"
                } else {
                    &answer.answered_by
                }
            ));
            row["completedAt"] = json!(stamp());
            codevalanche_browser_data::record_download(&c.profile, &row);
            return;
        }
        row["grantedBy"] = json!(if answer.decision == "allow_always" {
            "remembered answer: always allow"
        } else {
            "prompt: allowed once"
        });
        if let Some(directory) = answer.save_directory {
            c.directory = Some(PathBuf::from(directory.to_node_fs_input()));
            c.logical_directory = Some(directory);
        }
    }
    if c.cancel.consent.is_cancelled() {
        row["status"] = json!("cancelled");
        row["grantedBy"] = json!("prompt: aborted");
        row["completedAt"] = json!(stamp());
        codevalanche_browser_data::record_download(&c.profile, &row);
        return;
    }
    let result = (|| -> io::Result<(PathBuf, u64)> {
        let directory = c
            .directory
            .as_ref()
            .ok_or_else(|| io::Error::other("Browser download directory is unavailable."))?;
        let directory = if directory.is_absolute() {
            directory.clone()
        } else {
            c.working_directory
                .as_ref()
                .ok_or_else(|| {
                    io::Error::other("Browser download working directory is unavailable.")
                })?
                .join(directory)
        };
        fs::create_dir_all(&directory)?;
        match &c.outcome {
            DownloadOutcome::Completed(source) => copy_unique(source, &directory, &c.filename),
            DownloadOutcome::Interrupted => Err(io::Error::other("download.saveAs: canceled")),
        }
    })();
    let mut logical_saved = None;
    match result {
        Ok((target, bytes)) => {
            row["status"] = json!("saved");
            row["savedPath"] = json!(target.display().to_string());
            row["bytes"] = json!(bytes);
            if let (Some(directory), Some(filename)) = (
                c.logical_directory.as_ref(),
                target.file_name().and_then(|name| name.to_str()),
            ) {
                logical_saved = Some(logical_download_path(
                    directory,
                    &Utf16String::from_unicode(filename),
                ));
            }
        }
        Err(error) => {
            row["error"] = json!(error.to_string());
        }
    }
    row["completedAt"] = json!(stamp());
    if let Some(saved) = logical_saved {
        let mut fields = codevalanche_browser_data::parse_fields(
            &serde_json::to_string(&row).expect("download row"),
        )
        .expect("object row");
        fields.insert(
            "savedPath".into(),
            serde_json::value::RawValue::from_string(saved.json_text()).expect("UTF-16 JSON"),
        );
        codevalanche_browser_data::record_download_json(
            &c.profile,
            &serde_json::to_string(&fields).expect("raw row"),
        );
    } else {
        codevalanche_browser_data::record_download(&c.profile, &row);
    }
}
pub(crate) fn logical_download_path(
    directory: &Utf16String,
    filename: &Utf16String,
) -> Utf16String {
    fn view(text: &Utf16String) -> String {
        text.as_units()
            .iter()
            .map(|unit| {
                char::from_u32(if *unit < 128 {
                    *unit as u32
                } else {
                    0xf0000 + *unit as u32
                })
                .unwrap()
            })
            .collect()
    }
    let joined = PathBuf::from(view(directory)).join(view(filename));
    let mut normalized = PathBuf::new();
    for component in joined.components() {
        match component {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                if normalized.file_name().is_some_and(|part| part != "..") {
                    normalized.pop();
                } else if !normalized.has_root() {
                    normalized.push("..");
                }
            }
            component => normalized.push(component.as_os_str()),
        }
    }
    let units = normalized
        .to_str()
        .expect("mapped path is Unicode")
        .chars()
        .map(|character| {
            let scalar = character as u32;
            if (0xf0000..=0xfffff).contains(&scalar) {
                (scalar - 0xf0000) as u16
            } else {
                scalar as u16
            }
        })
        .collect();
    Utf16String::from_units(units)
}
fn copy_unique(source: &Path, directory: &Path, filename: &str) -> io::Result<(PathBuf, u64)> {
    let extension = filename
        .rfind('.')
        .filter(|index| *index > 0)
        .map(|i| &filename[i..])
        .unwrap_or("");
    let name = &filename[..filename.len() - extension.len()];
    for attempt in 0..=1000 {
        let target = directory.join(if attempt == 0 {
            filename.into()
        } else if attempt < 1000 {
            format!("{name} ({attempt}){extension}")
        } else {
            format!("{name}-{}{extension}", Uuid::new_v4())
        });
        let mut target_file = match codevalanche_fs_atomic::atomic::create_new_handle(&target) {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error),
        };
        let result = (|| {
            let mut source = File::open(source)?;
            if !source.metadata()?.is_file() {
                return Err(io::Error::other("Browser download source is not a file."));
            }
            let bytes = io::copy(&mut source, &mut target_file)?;
            target_file.sync_all()?;
            Ok(bytes)
        })();
        drop(target_file);
        return match result {
            Ok(bytes) => Ok((target, bytes)),
            Err(error) => {
                let _ = fs::remove_file(&target);
                Err(error)
            }
        };
    }
    Err(io::Error::other(
        "Browser download filename could not be reserved.",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[test]
    fn browser_policy_reads_only_the_selected_settings_document() {
        let root = tempfile::tempdir().unwrap();
        let explicit = root.path().join("selected.json");
        let implicit = root.path().join("settings.json");
        let browser =
            r#"{"openWebsites":"block","downloads":"ask","downloadDirectory":"C:\\work\\\ud800"}"#;
        fs::write(
            &explicit,
            format!("\u{feff}\u{feff}{{\"schemaVersion\":\"1.0.0\",\"providers\":[],\"browser\":{browser}}}"),
        )
        .unwrap();
        fs::write(
            &implicit,
            r#"{"schemaVersion":"1.0.0","providers":[],"browser":{"downloads":"allow"}}"#,
        )
        .unwrap();

        let mut environment = HashMap::from([
            (
                "CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(),
                root.path().to_str().unwrap().into(),
            ),
            (
                "CODEVALANCHE_DESKTOP_SETTINGS_PATH".into(),
                explicit.to_str().unwrap().into(),
            ),
        ]);
        let selected = BrowserAuthority::from_values(&environment).unwrap();
        assert_eq!(
            selected.profile.settings_path.as_deref(),
            Some(explicit.as_path())
        );
        assert_eq!(selected.raw_browser_settings().as_deref(), Some(browser));
        let directory = browser_directory_json(browser).unwrap();
        assert_eq!(directory.as_units().last(), Some(&0xd800));
        assert_eq!(selected.browser_settings()["openWebsites"], "block");

        for invalid in [
            r#"{"schemaVersion":"1.0.1","providers":[],"browser":{"downloads":"ask"}}"#,
            r#"{"schemaVersion":"1.0.0","providers":{},"browser":{"downloads":"ask"}}"#,
            r#"{"schemaVersion":"1.0.0","browser":{"downloads":"ask"}}"#,
        ] {
            fs::write(&explicit, invalid).unwrap();
            assert!(selected.raw_browser_settings().is_none());
            assert_eq!(selected.browser_settings()["downloads"], "block");
        }

        environment.remove("CODEVALANCHE_DESKTOP_SETTINGS_PATH");
        let profile = BrowserAuthority::from_values(&environment).unwrap();
        assert_eq!(
            profile.profile.settings_path.as_deref(),
            Some(implicit.as_path())
        );
        assert_eq!(profile.browser_settings()["downloads"], "allow");

        environment.insert("CODEVALANCHE_DESKTOP_SETTINGS_PATH".into(), "relative.json".into());
        let invalid = BrowserAuthority::from_values(&environment).unwrap();
        assert!(invalid.profile.settings_path.is_none());
        assert!(invalid.raw_browser_settings().is_none());
    }

    fn website_mode(contents: &[&[u8]]) -> Vec<String> {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("settings.json");
        let environment = HashMap::from([(
            "CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(),
            root.path().to_str().unwrap().to_owned(),
        )]);
        let authority = BrowserAuthority::from_values(&environment).unwrap();
        let mode = || {
            let settings = authority.browser_settings();
            resolve_site_consent(&settings, "openWebsites", Some("https://a.example"))
        };
        let mut seen = vec![mode()];
        for bytes in contents {
            fs::write(&path, bytes).unwrap();
            seen.push(mode());
        }
        seen
    }
    const DAMAGED: [&[u8]; 6] = [
        br#"{"schemaVersion":"1.0.0","providers":[],"browser":{"openWeb"#,
        b"",
        b"\xff\xfe{}",
        b"[]",
        b"\"text\"",
        br#"{"schemaVersion":"2.0.0","providers":[],"browser":{"openWebsites":"allow"}}"#,
    ];

    #[test]
    fn a_missing_settings_file_opens_websites_and_saved_choices_are_followed() {
        let saved = |mode: &str| {
            format!(r#"{{"schemaVersion":"1.0.0","providers":[],"browser":{{"openWebsites":"{mode}"}}}}"#)
        };
        let (allow, ask, block) = (saved("allow"), saved("ask"), saved("block"));
        assert_eq!(
            website_mode(&[
                br#"{"schemaVersion":"1.0.0","providers":[]}"#,
                allow.as_bytes(),
                ask.as_bytes(),
                block.as_bytes(),
            ]),
            ["allow", "allow", "allow", "ask", "block"]
        );
    }

    /// The damaged file may hold Block or Ask, so the person is asked.
    #[test]
    fn a_settings_file_that_cannot_be_read_never_allows_a_website() {
        for damaged in DAMAGED {
            let shown = String::from_utf8_lossy(damaged);
            assert_eq!(website_mode(&[damaged]), ["allow", "ask"], "{shown}");
        }
        for unknown in [r#""BLOCK""#, r#""""#, "null", "false", "{}"] {
            let saved = format!(
                r#"{{"schemaVersion":"1.0.0","providers":[],"browser":{{"openWebsites":{unknown}}}}}"#
            );
            assert_eq!(website_mode(&[saved.as_bytes()]), ["allow", "ask"], "{unknown}");
        }
    }

    #[test]
    fn a_block_read_earlier_is_kept_when_the_settings_file_is_damaged() {
        let block = br#"{"schemaVersion":"1.0.0","providers":[],"browser":{"openWebsites":"block"}}"#;
        let site = br#"{"schemaVersion":"1.0.0","providers":[],"browser":{"siteOverrides":[{"origin":"https://a.example","openWebsites":"block"}]}}"#;
        let ask = br#"{"schemaVersion":"1.0.0","providers":[],"browser":{"openWebsites":"ask"}}"#;
        for damaged in DAMAGED {
            let shown = String::from_utf8_lossy(damaged);
            assert_eq!(website_mode(&[block, damaged]), ["allow", "block", "block"], "{shown}");
            assert_eq!(website_mode(&[site, damaged]), ["allow", "block", "block"], "{shown}");
            assert_eq!(website_mode(&[ask, damaged]), ["allow", "ask", "ask"], "{shown}");
        }
    }
}
