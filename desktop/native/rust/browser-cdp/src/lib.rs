//! Direct CDP browser ownership. No driver process, Node bridge, or user profile.
mod connection;
mod dom;
mod downloads;
mod frames;
mod launch;
mod policy;
mod process;
mod protocol;
mod screenshot;
pub use policy::*;
mod websocket;
pub use codevalanche_browser_data::Utf16String;
pub use process::process_is_alive;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, VecDeque},
    path::PathBuf,
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    thread,
    time::{Duration, Instant},
};

#[derive(Debug, Clone)]
pub struct Error {
    pub code: String,
}
impl Error {
    pub fn new(code: impl Into<String>) -> Self {
        Self { code: code.into() }
    }
}
impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.code)
    }
}
impl std::error::Error for Error {}
impl From<std::io::Error> for Error {
    fn from(_: std::io::Error) -> Self {
        Self::new("browser_io_failed")
    }
}
impl From<serde_json::Error> for Error {
    fn from(_: serde_json::Error) -> Self {
        Self::new("browser_protocol_invalid")
    }
}
pub type Result<T> = std::result::Result<T, Error>;
#[derive(Clone, Default)]
pub struct Cancellation(Arc<AtomicBool>, Option<Arc<dyn Fn() -> bool + Send + Sync>>);
impl Cancellation {
    pub fn with_check(check: Arc<dyn Fn() -> bool + Send + Sync>) -> Self {
        Self(Arc::new(AtomicBool::new(false)), Some(check))
    }
    pub fn cancel(&self) {
        self.0.store(true, Ordering::Release)
    }
    pub fn is_cancelled(&self) -> bool {
        self.0.load(Ordering::Acquire) || self.1.as_ref().is_some_and(|check| check())
    }
    pub fn check(&self) -> Result<()> {
        if self.is_cancelled() {
            Err(Error::new("BrowserActionCancelled"))
        } else {
            Ok(())
        }
    }
}

pub struct LaunchOptions {
    pub executable: PathBuf,
    pub profile_dir: PathBuf,
    pub headless: bool,
    pub width: u32,
    pub height: u32,
    pub allowed_origin: Option<String>,
    pub download_dir: Option<PathBuf>,
}
/// Only the page checker opts into the restricted launch profile.
pub struct LaunchRequest {
    options: LaunchOptions,
    page_check: bool,
}
impl From<LaunchOptions> for LaunchRequest {
    fn from(options: LaunchOptions) -> Self {
        Self { options, page_check: false }
    }
}

pub struct Browser {
    process: process::OwnedProcess,
    cdp: Connection,
    session: String,
    target: String,
    width: u32,
    height: u32,
    window_insets: Option<(u32, u32)>,
    utility_context: Option<u64>,
    action_timeout: Duration,
    frame_deadline: Option<Instant>,
    context_id: String,
    allowed_origin: Option<String>,
    download_dir: Option<PathBuf>,
    closed: bool,
}
struct ChildTarget {
    target: String,
    approved: bool,
    decided: bool,
}
struct Connection {
    main_session: String,
    browser_context_id: String,
    current_url: String,
    main_loader: String,
    response_loader: Option<String>,
    dom_loaded: bool,
    load_loaded: bool,
    context_viewport: (u32, u32),
    children: HashMap<String, ChildTarget>,
    frame_sessions: HashMap<String, String>,
    frame_session_parents: HashMap<String, String>,
    setup_requests: HashMap<u64, (String, u8)>,
    pending_popups: VecDeque<Value>,
    popup_policy: Box<serde_json::value::RawValue>,
    download_authorization: Option<Box<serde_json::value::RawValue>>,
    policy_decisions: Vec<Value>,
    raw_policy_decisions: Vec<Box<serde_json::value::RawValue>>,
    download_ledger: downloads::DownloadLedger,
    console_errors: Vec<Utf16String>,
    network_failures: Vec<Utf16String>,
    request_diagnostics: HashMap<String, (String, String)>,
    drag_data: Option<Value>,
    dialog_budget_active: bool,
    dialog_opened: usize,
    dialog_limit_raised: bool,
    socket: websocket::WebSocket,
    next: u64,
    events: VecDeque<Value>,
    dialogs: Vec<Value>,
    raw_dialogs: Vec<Box<serde_json::value::RawValue>>,
    allowed_origin: Option<String>,
    main_target: String,
    main_frame: String,
    document_generation: u64,
    navigation_in_flight: bool,
    network: HashMap<String, Instant>,
    last_network: Instant,
    download: Option<Value>,
}

impl Browser {
    fn call(&mut self, method: &str, params: Value, cancel: &Cancellation) -> Result<Value> {
        let answer = self.cdp.call(
            method,
            params,
            Some(&self.session),
            cancel,
            if method.starts_with("Input.") {
                self.action_timeout
            } else {
                Duration::from_secs(15)
            },
        );
        if answer.as_ref().is_err_and(|e| {
            matches!(
                e.code.as_str(),
                "BrowserActionCancelled" | "browser_timeout"
            )
        }) {
            self.interrupt_owned_runtimes();
        }
        answer.map_err(|error| {
            if method.starts_with("Input.") && error.code == "browser_timeout" {
                Error::new("BrowserActionTimeout")
            } else {
                error
            }
        })
    }
    pub fn process_id(&self) -> u32 {
        self.process.child.id()
    }
    pub fn target_id(&self) -> &str {
        &self.target
    }
    pub fn document_generation(&self) -> u64 {
        self.cdp.document_generation
    }
    pub fn navigation_in_flight(&self) -> bool {
        self.cdp.navigation_in_flight
    }
    pub fn pump_events(&mut self, duration: Duration, cancel: &Cancellation) -> Result<()> {
        self.cdp.pump(duration, cancel)
    }
    pub fn dialogs(&self) -> &[Value] {
        &self.cdp.dialogs
    }
    pub fn begin_command(&mut self) {
        self.cdp.dialog_budget_active = true;
        self.cdp.dialogs.clear();
        self.cdp.raw_dialogs.clear();
        self.cdp.dialog_opened = 0;
        self.cdp.dialog_limit_raised = false;
        self.cdp.policy_decisions.clear();
        self.cdp.raw_policy_decisions.clear();
        self.cdp.download = None;
    }
    fn evaluate_internal(&mut self, expression: &str, cancel: &Cancellation) -> Result<Value> {
        // DOM mechanics run in a separate JavaScript world, like Playwright's
        // utility world. Page scripts cannot replace the methods used to resolve
        // targets, inspect visibility or focus/insert trusted browser input.
        let world=self.call("Page.createIsolatedWorld",json!({"frameId":self.cdp.main_frame,"worldName":"codevalanche-browser-internal","grantUniveralAccess":false}),cancel)?;
        let context = world["executionContextId"]
            .as_u64()
            .ok_or_else(|| Error::new("BrowserNavigationChanged"))?;
        if self.utility_context != Some(context) {
            let utility = format!(
                r#"(()=>{{const module={{}};{};globalThis.__codevalancheSelectors=new (module.exports.InjectedScript())(globalThis,{{isUnderTest:false,sdkLanguage:'javascript',frameSeq:0,testIdAttributeName:'data-testid',stableRafCount:1,browserName:'chromium',shouldPrependErrorPrefix:false,isUtilityWorld:true,customEngines:[]}});return true;}})()"#,
                include_str!("../vendor/playwright-injected/injected-script.js")
            );
            let initialized = self.call(
                "Runtime.evaluate",
                json!({"expression":utility,"contextId":context,"returnByValue":true}),
                cancel,
            )?;
            if initialized.get("exceptionDetails").is_some() {
                return Err(Error::new("browser_selector_utility_failed"));
            }
            self.utility_context = Some(context);
        }
        let answer=self.call("Runtime.evaluate",json!({"expression":expression,"contextId":context,"returnByValue":true,"awaitPromise":true,"userGesture":true}),cancel)?;
        if answer.get("exceptionDetails").is_some() {
            return Err(Error::new("BrowserUnknownFailure"));
        }
        Ok(answer["result"]
            .get("value")
            .cloned()
            .unwrap_or(Value::Null))
    }
    pub fn evaluate(&mut self, expression: &str, cancel: &Cancellation) -> Result<Value> {
        let answer=self.call("Runtime.evaluate",json!({"expression":expression,"returnByValue":true,"awaitPromise":true,"userGesture":true}),cancel)?;
        if answer.get("exceptionDetails").is_some() {
            return Err(Error::new("browser_evaluation_failed"));
        }
        Ok(answer["result"]
            .get("value")
            .cloned()
            .unwrap_or(Value::Null))
    }
    pub fn navigate(&mut self, url: &str, cancel: &Cancellation) -> Result<()> {
        if !request_allowed(self.allowed_origin.as_deref(), url) {
            return Err(Error::new(
                "Preview browser agent is restricted to the active workspace preview origin.",
            ));
        }
        cancel.check()?;
        let deadline = Instant::now() + Duration::from_secs(15);
        let generation_before = self.cdp.document_generation;
        self.cdp.events.clear();
        self.cdp.navigation_in_flight = true;
        let outcome = (|| -> Result<()> {
            let response = self.call("Page.navigate", json!({"url":url}), cancel)?;
            if let Some(error) = response["errorText"].as_str() {
                return Err(Error::new(format!("browser_navigation_failed: {error}")));
            }
            if let Some(loader) = response["loaderId"].as_str() {
                self.wait_lifecycle(loader, "DOMContentLoaded", deadline, cancel)?;
            } else {
                // A same-document navigation has no loaderId. Its response is
                // only an acknowledgement: await the committed URL/generation
                // event before a caller can collect fresh evidence.
                while self.cdp.document_generation == generation_before {
                    cancel.check()?;
                    self.cdp.next_message(deadline, cancel)?;
                }
            }
            Ok(())
        })();
        if outcome.is_err() {
            self.cdp.navigation_in_flight = false;
            let _ = self
                .cdp
                .send("Page.stopLoading", json!({}), Some(&self.session));
        }
        outcome
    }
    fn wait_lifecycle(
        &mut self,
        loader: &str,
        name: &str,
        deadline: Instant,
        cancel: &Cancellation,
    ) -> Result<()> {
        loop {
            if self.cdp.events.iter().any(|e| {
                e["method"] == "Page.lifecycleEvent"
                    && e["params"]["loaderId"] == loader
                    && e["params"]["name"] == name
            }) {
                return self.cdp.finish_dialog_budget();
            }
            self.cdp.next_message(deadline, cancel)?;
        }
    }
    pub fn wait_network_idle(&mut self, cancel: &Cancellation) -> Result<()> {
        let deadline = Instant::now() + Duration::from_secs(15);
        loop {
            cancel.check()?;
            if self.cdp.network.is_empty()
                && self.cdp.last_network.elapsed() >= Duration::from_millis(500)
            {
                return Ok(());
            }
            if Instant::now() >= deadline {
                return Err(Error::new("browser_timeout"));
            }
            self.cdp.pump(Duration::from_millis(50), cancel)?;
        }
    }
    pub fn screenshot(&mut self, full_page: bool, cancel: &Cancellation) -> Result<Vec<u8>> {
        self.capture_screenshot(full_page, cancel)
    }
    pub fn accessibility(&mut self, cancel: &Cancellation) -> Result<Value> {
        Ok(self.call("Accessibility.getFullAXTree", json!({}), cancel)?["nodes"].clone())
    }
    pub fn history(&mut self, direction: &str, cancel: &Cancellation) -> Result<bool> {
        self.history_with_wait(direction, "domcontentloaded", cancel)
    }
    pub fn history_with_wait(
        &mut self,
        direction: &str,
        wait_until: &str,
        cancel: &Cancellation,
    ) -> Result<bool> {
        cancel.check()?;
        if !matches!(wait_until, "load" | "domcontentloaded") {
            return Err(Error::new("browser_load_state_invalid"));
        }
        if !matches!(direction, "back" | "forward" | "reload") {
            return Err(Error::new("browser_history_direction_invalid"));
        }
        let deadline = Instant::now() + Duration::from_secs(15);
        let before = self.cdp.main_loader.clone();
        let generation_before = self.cdp.document_generation;
        let session = self.session.clone();
        let (method, params) = if direction == "reload" {
            ("Page.reload", json!({}))
        } else {
            let history = self.cdp.call(
                "Page.getNavigationHistory",
                json!({}),
                Some(&session),
                cancel,
                deadline.saturating_duration_since(Instant::now()),
            )?;
            let current = history["currentIndex"].as_i64().unwrap_or(0);
            let index = if direction == "back" {
                current - 1
            } else {
                current + 1
            };
            let Some(entry) = history["entries"]
                .as_array()
                .and_then(|e| usize::try_from(index).ok().and_then(|i| e.get(i)))
            else {
                return Ok(false);
            };
            if !request_allowed(
                self.allowed_origin.as_deref(),
                entry["url"].as_str().unwrap_or(""),
            ) {
                return Ok(false);
            }
            (
                "Page.navigateToHistoryEntry",
                json!({"entryId":entry["id"]}),
            )
        };
        self.cdp.navigation_in_flight = true;
        let result = (|| -> Result<bool> {
            self.cdp.call(
                method,
                params,
                Some(&session),
                cancel,
                deadline.saturating_duration_since(Instant::now()),
            )?;
            while self.cdp.document_generation == generation_before {
                cancel.check()?;
                if Instant::now() >= deadline {
                    return Err(Error::new("BrowserNavigationTimeout"));
                }
                self.cdp.pump(Duration::from_millis(20), cancel)?;
            }
            self.wait_for_load_state(
                wait_until,
                deadline.saturating_duration_since(Instant::now()),
                cancel,
            )?;
            Ok(direction == "reload"
                || self.cdp.main_loader != before
                    && self.cdp.response_loader.as_deref() == Some(self.cdp.main_loader.as_str()))
        })();
        if result.is_err() {
            self.cdp.navigation_in_flight = false;
            let _ = self.cdp.send("Page.stopLoading", json!({}), Some(&session));
        }
        result
    }
    pub fn wait_for_download(&mut self, timeout: Duration, cancel: &Cancellation) -> Result<Value> {
        let deadline = Instant::now() + timeout;
        let outcome = (|| -> Result<Value> {
            loop {
                cancel.check()?;
                if let Some(download) = &self.cdp.download {
                    if download["state"] == "completed" {
                        return Ok(self
                            .cdp
                            .download_ledger
                            .rows()
                            .iter()
                            .find(|d| d["guid"] == download["guid"])
                            .cloned()
                            .unwrap_or_else(|| download.clone()));
                    }
                    if download["state"] == "canceled" {
                        return Err(Error::new("browser_download_cancelled"));
                    }
                }
                self.cdp.next_message(deadline, cancel)?;
            }
        })();
        if outcome
            .as_ref()
            .is_err_and(|e| e.code == "BrowserActionCancelled" || e.code == "browser_timeout")
        {
            let guids = self
                .cdp
                .download_ledger
                .rows()
                .iter()
                .filter(|d| d["state"] == "inProgress")
                .map(|d| d["guid"].clone())
                .collect::<Vec<_>>();
            for guid in guids {
                let _ = self.cdp.send(
                    "Browser.cancelDownload",
                    json!({"guid":guid,"browserContextId":self.context_id}),
                    None,
                );
            }
            let _ = self
                .cdp
                .pump(Duration::from_millis(200), &Cancellation::default());
        }
        outcome.map_err(|e| {
            if e.code == "browser_timeout" {
                Error::new("BrowserActionTimeout")
            } else {
                e
            }
        })
    }
    pub fn close(&mut self) -> Result<()> {
        self.try_close()
    }
    /// Return success only after our process containment is empty. On error
    /// the caller can retain the browser and retry without losing its handles.
    pub fn try_close(&mut self) -> Result<()> {
        if !self.closed {
            let _ = self.cdp.send("Browser.close", json!({}), None);
            let deadline = Instant::now() + Duration::from_secs(2);
            while !self.process.leader_exited()? && Instant::now() < deadline {
                thread::sleep(Duration::from_millis(20));
            }
            self.process.stop_confirmed()?;
            self.closed = true;
        }
        Ok(())
    }
}
impl Drop for Browser {
    fn drop(&mut self) {
        let _ = self.close();
    }
}

fn request_allowed(origin: Option<&str>, value: &str) -> bool {
    let Ok(url) = url::Url::parse(value) else {
        return false;
    };
    match url.scheme() {
        "about" | "data" | "blob" => true,
        "http" | "https" => {
            origin.is_none_or(|origin| url.origin().ascii_serialization() == origin)
        }
        _ => false,
    }
}

impl Browser {
    pub fn diagnostics(&self) -> (Vec<String>, Vec<String>) {
        let scalar = |v: &Utf16String| {
            v.to_unicode()
                .unwrap_or_else(|| String::from_utf16_lossy(v.as_units()))
        };
        (
            self.cdp.console_errors.iter().map(scalar).collect(),
            self.cdp.network_failures.iter().map(scalar).collect(),
        )
    }
    pub fn set_command_policy(&mut self, popup_policy: &Value, authorization: Option<&Value>) {
        let policy = serde_json::value::RawValue::from_string(popup_policy.to_string())
            .expect("scalar policy JSON");
        let authorization = authorization.map(|value| {
            serde_json::value::RawValue::from_string(value.to_string())
                .expect("scalar authorization JSON")
        });
        self.set_command_policy_json(&policy, authorization.as_deref());
    }
    pub fn set_command_policy_json(
        &mut self,
        popup_policy: &serde_json::value::RawValue,
        authorization: Option<&serde_json::value::RawValue>,
    ) {
        self.cdp.popup_policy = serde_json::value::RawValue::from_string(popup_policy.get().into())
            .expect("validated raw policy");
        self.cdp.download_authorization = if self.download_dir.is_some() {
            authorization.map(|value| {
                serde_json::value::RawValue::from_string(value.get().into())
                    .expect("validated raw authorization")
            })
        } else {
            None
        };
        let accepted =
            self.download_dir.is_some() && has_download_authorization_json(authorization);
        let mut behavior = if accepted {
            json!({"behavior":"allowAndName","downloadPath":self.download_dir,"eventsEnabled":true})
        } else {
            json!({"behavior":"deny","eventsEnabled":true})
        };
        behavior["browserContextId"] = json!(self.context_id);
        if self
            .cdp
            .call(
                "Browser.setDownloadBehavior",
                behavior,
                None,
                &Cancellation::default(),
                Duration::from_secs(5),
            )
            .is_err()
        {
            let _ = self.close();
        }
    }
    pub fn policy_decisions(&self) -> &[Value] {
        &self.cdp.policy_decisions
    }
    pub fn policy_decisions_raw(&self) -> &[Box<serde_json::value::RawValue>] {
        &self.cdp.raw_policy_decisions
    }
    pub fn downloads(&self) -> &[Value] {
        self.cdp.download_ledger.rows()
    }
    pub fn set_viewport(&mut self, width: u32, height: u32, cancel: &Cancellation) -> Result<()> {
        let width = width.clamp(320, 2400);
        let height = height.clamp(320, 2400);
        if let Some((dx, dy)) = self.window_insets {
            let window = self.cdp.call(
                "Browser.getWindowForTarget",
                json!({"targetId":self.target}),
                None,
                cancel,
                Duration::from_secs(5),
            )?;
            self.cdp.call("Browser.setWindowBounds",json!({"windowId":window["windowId"],"bounds":{"width":width+dx,"height":height+dy}}),None,cancel,Duration::from_secs(5))?;
        }
        self.call("Emulation.setDeviceMetricsOverride",json!({"width":width,"height":height,"screenWidth":width,"screenHeight":height,"deviceScaleFactor":1,"mobile":false}),cancel)?;
        self.width = width;
        self.height = height;
        Ok(())
    }
    pub fn resolve_target_point(
        &mut self,
        selector: &str,
        cancel: &Cancellation,
    ) -> Result<(f64, f64)> {
        self.target_point(selector, cancel)
    }
}

fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
fn number_text(value: f64) -> String {
    if value.is_nan() {
        "NaN".into()
    } else if value == f64::INFINITY {
        "Infinity".into()
    } else if value == f64::NEG_INFINITY {
        "-Infinity".into()
    } else {
        ryu_js::Buffer::new().format(value).to_owned()
    }
}
fn console_preview(value: &Value) -> String {
    if value["type"] == "undefined" {
        return "undefined".into();
    }
    if let Some(v) = value.get("value") {
        return match v {
            Value::String(s) => s.clone(),
            Value::Number(n) => n.as_f64().map(number_text).unwrap_or_else(|| v.to_string()),
            _ => v.to_string(),
        };
    }
    if let Some(s) = value["unserializableValue"].as_str() {
        return s.into();
    }
    if value["description"] == "Object" {
        if let Some(properties) = value["preview"]["properties"].as_array() {
            return format!(
                "{{{}}}",
                properties
                    .iter()
                    .map(|p| format!(
                        "{}: {}",
                        p["name"].as_str().unwrap_or(""),
                        p["value"].as_str().unwrap_or("undefined")
                    ))
                    .collect::<Vec<_>>()
                    .join(", ")
            );
        }
    }
    if value["subtype"] == "array" {
        if let Some(properties) = value["preview"]["properties"].as_array() {
            let mut entries = properties
                .iter()
                .filter_map(|p| {
                    let name = p["name"].as_str().unwrap_or("");
                    let index = if name.trim().is_empty() {
                        0.0
                    } else {
                        name.parse::<f64>().ok()?
                    };
                    if index.is_nan() || index < 0.0 {
                        return None;
                    }
                    Some((index, p["value"].as_str().unwrap_or("undefined")))
                })
                .collect::<Vec<_>>();
            entries.sort_by(|a, b| a.0.total_cmp(&b.0));
            let mut last = -1.0;
            let mut tokens = vec![];
            for (index, value) in entries {
                let empty = index - last - 1.0;
                if empty == 1.0 {
                    tokens.push("empty".into())
                } else if empty > 1.0 {
                    tokens.push(format!("empty x {}", number_text(empty)))
                }
                tokens.push(value.to_owned());
                last = index;
            }
            return format!("[{}]", tokens.join(", "));
        }
    }
    value["description"].as_str().unwrap_or("").into()
}
impl Browser {
    pub fn owned_process_ids(&self) -> Vec<u32> {
        self.process.process_ids()
    }
}

impl Browser {
    pub fn diagnostics_raw(&self) -> (Vec<Utf16String>, Vec<Utf16String>) {
        (
            self.cdp.console_errors.clone(),
            self.cdp.network_failures.clone(),
        )
    }
}

impl Browser {
    pub fn focus_visible(&mut self, cancel: &Cancellation) -> Result<()> {
        self.call("Page.bringToFront", json!({}), cancel)?;
        if self.evaluate_internal("document.hasFocus()", cancel)? != true {
            return Err(Error::new(
                "trusted_visible_browser_input_refused: visible browser page must have focus",
            ));
        }
        Ok(())
    }
    pub fn wait_for_load_state(
        &mut self,
        state: &str,
        timeout: Duration,
        cancel: &Cancellation,
    ) -> Result<()> {
        if !matches!(state, "load" | "domcontentloaded") {
            return Err(Error::new("browser_load_state_invalid"));
        }
        let deadline = Instant::now() + timeout;
        let result = (|| -> Result<()> {
            loop {
                cancel.check()?;
                if !self.cdp.navigation_in_flight
                    && if state == "load" {
                        self.cdp.load_loaded
                    } else {
                        self.cdp.dom_loaded
                    }
                {
                    return self.cdp.finish_dialog_budget();
                }
                if Instant::now() >= deadline {
                    return Err(Error::new("BrowserNavigationTimeout"));
                }
                self.cdp.pump(Duration::from_millis(20), cancel)?;
            }
        })();
        if result.as_ref().is_err_and(|e| {
            e.code == "BrowserActionCancelled" || e.code == "BrowserNavigationTimeout"
        }) {
            let _ = self
                .cdp
                .send("Page.stopLoading", json!({}), Some(&self.session));
        }
        result
    }
}

impl Browser {
    /// Inner JSON is returned as a CDP string, preserving lone UTF16 units
    /// produced by the existing observation helper's text.slice boundaries.
    pub fn observation_raw(&mut self, cancel: &Cancellation) -> Result<String> {
        let expression = format!("JSON.stringify({})", include_str!("observation.js"));
        self.evaluate_internal(&expression, cancel)?
            .as_str()
            .map(str::to_owned)
            .ok_or_else(|| Error::new("browser_protocol_invalid"))
    }
}

impl Browser {
    pub fn browser_context_id(&self) -> &str {
        &self.context_id
    }
}

fn default_media() -> Value {
    json!({"media":"","features":[{"name":"prefers-color-scheme","value":"light"},{"name":"prefers-reduced-motion","value":"no-preference"},{"name":"forced-colors","value":"none"},{"name":"prefers-contrast","value":"no-preference"}]})
}
impl Browser {
    pub fn current_url(&self) -> &str {
        &self.cdp.current_url
    }
}
impl Browser {
    /// Internal Studio bootstrap capability only. The caller selects the single
    /// allowed cookie; this API cannot add headers or reach another origin.
    pub fn set_origin_cookies(
        &mut self,
        origin: &str,
        cookies: &[(String, String)],
        cancel: &Cancellation,
    ) -> Result<()> {
        let url =
            url::Url::parse(origin).map_err(|_| Error::new("browser_cookie_origin_invalid"))?;
        if !matches!(url.scheme(), "http" | "https")
            || url.origin().ascii_serialization() != origin
            || self.allowed_origin.as_deref() != Some(origin)
        {
            return Err(Error::new("browser_cookie_origin_invalid"));
        }
        for (name, value) in cookies {
            if name.is_empty()
                || !name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b))
                || value
                    .chars()
                    .any(|c| c <= '\u{1f}' || c == '\u{7f}' || c == ';')
            {
                return Err(Error::new("browser_cookie_invalid"));
            }
        }
        let secure = url.scheme() == "https";
        let entries=cookies.iter().map(|(name,value)|json!({"name":name,"value":value,"url":format!("{origin}/"),"path":"/","httpOnly":true,"secure":secure,"sameSite":"Lax"})).collect::<Vec<_>>();
        self.call("Network.setCookies", json!({"cookies":entries}), cancel)?;
        Ok(())
    }
}

impl Browser {
    pub fn set_action_timeout(&mut self, timeout: Duration) {
        self.action_timeout = timeout.clamp(Duration::from_millis(500), Duration::from_secs(10));
    }
}

fn launch_switches(headless: bool) -> Vec<String> {
    static DEFAULTS: std::sync::OnceLock<Value> = std::sync::OnceLock::new();
    let defaults = DEFAULTS.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../vendor/playwright-injected/launch-defaults.json"
        ))
        .expect("pinned launch defaults")
    });
    ["common", "innerCommon"]
        .into_iter()
        .chain(if headless { Some("headless") } else { None })
        .flat_map(|key| {
            defaults[key]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(str::to_owned)
        })
        .collect()
}
fn default_fonts() -> Value {
    static FONTS: std::sync::OnceLock<Value> = std::sync::OnceLock::new();
    let fonts = FONTS.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../vendor/playwright-injected/font-families.json"
        ))
        .expect("pinned font defaults")
    });
    let platform = if cfg!(windows) {
        "win"
    } else if cfg!(target_os = "macos") {
        "mac"
    } else {
        "linux"
    };
    fonts[platform].clone()
}

impl Browser {
    pub fn wait_navigation_commit(
        &mut self,
        timeout: Duration,
        cancel: &Cancellation,
    ) -> Result<()> {
        let deadline = Instant::now() + timeout;
        while self.cdp.navigation_in_flight {
            cancel.check()?;
            if Instant::now() >= deadline {
                return Err(Error::new("BrowserNavigationTimeout"));
            }
            self.cdp.pump(Duration::from_millis(20), cancel)?;
        }
        Ok(())
    }
}

impl Browser {
    pub fn drain_download_events(&mut self) -> Vec<Value> {
        self.cdp.download_ledger.drain()
    }
    pub fn drain_download_events_json(&mut self) -> Vec<Box<serde_json::value::RawValue>> {
        self.cdp.download_ledger.drain_json()
    }
}

impl Browser {
    pub fn dialogs_raw(&self) -> &[Box<serde_json::value::RawValue>] {
        &self.cdp.raw_dialogs
    }
}

impl Browser {
    fn interrupt_owned_runtimes(&mut self) {
        let mut sessions = std::collections::HashSet::from([self.session.clone()]);
        sessions.extend(self.cdp.frame_sessions.values().cloned());
        for session in sessions {
            let _ = self.cdp.send(
                "Page.handleJavaScriptDialog",
                json!({"accept":false}),
                Some(&session),
            );
            // Do not return a timeout with another alert still queued from the
            // interrupted script. The acknowledgement proves it has stopped.
            let _ = self.cdp.call(
                "Runtime.terminateExecution",
                json!({}),
                Some(&session),
                &Cancellation::default(),
                Duration::from_secs(1),
            );
            let _ = self.cdp.send("Page.stopLoading", json!({}), Some(&session));
        }
    }
    fn call_raw(
        &mut self,
        method: &str,
        params: &serde_json::value::RawValue,
        cancel: &Cancellation,
    ) -> Result<Value> {
        let timeout = if method.starts_with("Input.") {
            self.action_timeout
        } else {
            Duration::from_secs(15)
        };
        let answer = self
            .cdp
            .call_raw(method, params, Some(&self.session), cancel, timeout);
        if answer.as_ref().is_err_and(|e| {
            matches!(
                e.code.as_str(),
                "BrowserActionCancelled" | "browser_timeout"
            )
        }) {
            self.interrupt_owned_runtimes();
        }
        answer
    }
    fn insert_text_raw(&mut self, text: &Utf16String, cancel: &Cancellation) -> Result<()> {
        let params =
            serde_json::value::RawValue::from_string(format!("{{\"text\":{}}}", text.json_text()))?;
        self.call_raw("Input.insertText", &params, cancel)?;
        Ok(())
    }
}

fn startup_timeout_ms() -> u64 {
    // DEFAULT_PLAYWRIGHT_LAUNCH_TIMEOUT from the same pinned package as the
    // browser switches. The endpoint poll and WebSocket handshake share it.
    let defaults: Value = serde_json::from_str(include_str!(
        "../vendor/playwright-injected/launch-defaults.json"
    ))
    .expect("pinned launch defaults");
    defaults["launchTimeoutMs"]
        .as_u64()
        .expect("pinned launch timeout milliseconds")
}

#[cfg(test)]
#[path = "../../../../../tests/adapters/fn5-browser-native/launch-contract.rs"]
mod launch_contract_tests;

/// Page-level diagnostics include its iframe sessions, never a separate popup
/// Page or that popup's descendants. Provenance comes only from CDP envelopes.
fn session_belongs_to_page(
    main: &str,
    session: &str,
    registry: &HashMap<String, String>,
    parents: &HashMap<String, String>,
) -> bool {
    let mut current = Some(session);
    let mut seen = std::collections::HashSet::new();
    while let Some(session) = current {
        if session == main {
            return true;
        }
        if !seen.insert(session) {
            return false;
        }
        current = registry
            .iter()
            .find(|(_, child)| child.as_str() == session)
            .and_then(|(frame, _)| parents.get(frame))
            .map(String::as_str);
    }
    false
}
