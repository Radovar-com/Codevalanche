use crate::{
    evidence, targets, BrowserAnswer, BrowserAuthority, BrowserCancellation, BrowserRequest,
    OperationScope, PreviewLaunch,
};
use codevalanche_browser_cdp::{Browser, Error, LaunchOptions};
use codevalanche_browser_data::Utf16String;
use codevalanche_contained_fs::{ContainedFs, FsGrant, GrantMode};
use codevalanche_workspace_preview::OwnedPreviewProof;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::{atomic::Ordering, Arc, Mutex},
    time::{Duration, Instant},
};

pub(crate) struct SessionSlot {
    pub scope: OperationScope,
    pub launch_id: String,
    pub producer: Option<String>,
    pub owned_preview: bool,
    registry_key: String,
    origin: String,
    visible_authority: Option<Value>,
    artifacts_seen: Mutex<HashSet<String>>,
    inner: Mutex<Session>,
}
impl std::ops::Deref for SessionSlot {
    type Target = Mutex<Session>;
    fn deref(&self) -> &Self::Target {
        &self.inner
    }
}
pub(crate) struct Session {
    browser: Browser,
    profile_lease: Arc<ProfileLease>,
    download_directory: Option<PathBuf>,
    download_contexts: HashMap<String, DownloadContext>,
    queued_downloads: HashSet<String>,
    command_download: Option<DownloadContext>,
    run_key: Option<String>,
    launch_id: String,
    origin: String,
    generation: u64,
    navigation: u64,
    sequence: u64,
    previous: Value,
    snapshot: Option<Value>,
    references: HashMap<String, String>,
    updated: Instant,
    width: u32,
    height: u32,
    headed: bool,
    visible_authority: Option<Value>,
}
#[derive(Clone)]
struct DownloadContext {
    input: Value,
    run: BrowserCancellation,
    profile_lease: Arc<ProfileLease>,
}
struct SessionConfiguration<'a> {
    scope: &'a OperationScope,
    launch: &'a PreviewLaunch,
    origin: &'a str,
    visible: Option<Value>,
    input: &'a Value,
    raw_input: &'a crate::RawFields,
    cancel: &'a BrowserCancellation,
    owned: bool,
}
struct ProfileLease {
    path: PathBuf,
}
impl Drop for ProfileLease {
    fn drop(&mut self) {
        cleanup_profile(&self.path)
    }
}
pub(crate) struct ProfileCleanup {
    pub path: PathBuf,
    pub armed: bool,
}
impl Drop for ProfileCleanup {
    fn drop(&mut self) {
        if self.armed {
            cleanup_profile(&self.path)
        }
    }
}
fn cleanup_profile(path: &Path) {
    let owned = path.is_absolute()
        && path
            .file_name()
            .and_then(|v| v.to_str())
            .and_then(|v| v.strip_prefix("codevalanche-cdp-"))
            .is_some_and(|v| uuid::Uuid::parse_str(v).is_ok());
    if !owned {
        return;
    }
    let Ok(metadata) = fs::symlink_metadata(path) else {
        return;
    };
    #[cfg(windows)]
    let redirected = {
        use std::os::windows::fs::MetadataExt;
        metadata.file_type().is_symlink() || metadata.file_attributes() & 0x400 != 0
    };
    #[cfg(not(windows))]
    let redirected = metadata.file_type().is_symlink();
    if metadata.is_dir() && !redirected {
        let _ = fs::remove_dir_all(path);
    }
}
impl Drop for Session {
    fn drop(&mut self) {
        let _ = self.browser.close();
    }
}

mod capture;
mod input;
mod lifecycle;
use input::*;

impl BrowserAuthority {
    pub(crate) fn preview(
        &self,
        request: &BrowserRequest,
        cancel: &BrowserCancellation,
    ) -> BrowserAnswer {
        self.preview_inner(request, cancel, None, &mut None)
    }
    pub(crate) fn preview_inner(
        &self,
        request: &BrowserRequest,
        cancel: &BrowserCancellation,
        owned: Option<&OwnedPreviewProof>,
        inline_png: &mut Option<Vec<u8>>,
    ) -> BrowserAnswer {
        if request.method == "OPTIONS" {
            let mut answer = BrowserAnswer::empty(204);
            answer
                .headers
                .push(("Allow".into(), "OPTIONS, POST".into()));
            return answer;
        }
        if request.method != "POST" {
            return BrowserAnswer::empty(405);
        }
        let Some((input, raw_input)) = preview_input(&request.body) else {
            return BrowserAnswer::json(400, json!({"ok":false,"error":"invalid_json"}));
        };
        if [
            "workspaceId",
            "artifactWorkspaceId",
            "runKey",
            "sessionKey",
            "requestId",
        ]
        .iter()
        .any(|key| {
            crate::field_utf(&raw_input, key).is_some_and(|value| value.to_unicode().is_none())
        }) {
            return failure(Error::new("BrowserUnknownSession"), "action");
        }
        if input["workspaceId"]
            .as_str()
            .is_none_or(|v| v.is_empty() || v.len() > 512)
        {
            return BrowserAnswer::json(400, json!({"ok":false,"error":"workspace_id_required"}));
        }
        let scope = OperationScope::new(request, &input);
        let action = input["action"].as_str().unwrap_or("observe");
        if matches!(action, "cancel" | "dispose" | "human_control") {
            return self.control_preview(&input, &scope, action);
        }
        let retirement = self.retirement_epoch.load(Ordering::Acquire);
        let human = self.human_epoch(&scope);
        let initial_launch = if let Some(proof) = owned {
            if !proof.is_current()
                || proof.tenant() != scope.tenant
                || proof.user() != scope.user
                || proof.workspace() != scope.workspace
                || scope.artifact != scope.workspace
            {
                return failure(Error::new("BrowserNavigationChanged"), "navigation");
            }
            Some(PreviewLaunch {
                tenant_id: scope.tenant.clone(),
                workspace_id: scope.workspace.clone(),
                launch_id: proof.launch().into(),
                url: proof.url().into(),
                status: "running".into(),
            })
        } else {
            self.read_launch(&request.subject, &scope.workspace)
        };
        let _operation = self.begin_operation(
            scope.clone(),
            initial_launch
                .as_ref()
                .map(|l| l.launch_id.clone())
                .unwrap_or_default(),
            cancel,
            Self::producer_generation(request).ok().flatten(),
            retirement,
        );
        if action == "consent_open" {
            return match self.may_open_url(
                request,
                &input,
                cancel,
                crate::field_utf(&raw_input, "url").as_ref(),
            ) {
                Ok(result) => BrowserAnswer::json(200, json!({"ok":true,"result":result})),
                Err(answer) => answer,
            };
        }
        let command =
            self.command_lease(&scope, &Self::producer_generation(request).ok().flatten());
        let _command_guard = command.lock.lock().unwrap_or_else(|p| p.into_inner());
        if cancel.cdp.check().is_err()
            || self.retirement_epoch.load(Ordering::Acquire) != retirement
        {
            return failure(Error::new("BrowserActionCancelled"), "action");
        }
        let context = self.workspace_context(request);
        let _manifest =
            match codevalanche_browser_bootstrap::read_workspace(&context, &scope.workspace) {
                Ok(value) => value,
                Err(_) => {
                    return BrowserAnswer::json(
                        404,
                        json!({"ok":false,"error":"Workspace not found."}),
                    )
                }
            };
        let artifact =
            match codevalanche_browser_bootstrap::read_workspace(&context, &scope.artifact) {
                Ok(value) => value,
                Err(_) => {
                    return BrowserAnswer::json(
                        404,
                        json!({"ok":false,"error":"Workspace not found."}),
                    )
                }
            };
        let Some(launch) = initial_launch.filter(|launch| launch.status == "running") else {
            return BrowserAnswer::json(
                409,
                json!({"ok":false,"error":"Preview must be running before the agent can control the browser."}),
            );
        };
        if launch.launch_id.is_empty() {
            return BrowserAnswer::json(
                409,
                json!({"ok":false,"error":"Preview evidence requires an active launch identity."}),
            );
        }
        if input["expectedLaunchId"]
            .as_str()
            .is_some_and(|id| id != launch.launch_id)
        {
            return failure(Error::new("BrowserNavigationChanged"), "navigation");
        }
        let base = match url::Url::parse(&launch.url) {
            Ok(url) if local_preview(&url) => url,
            _ => {
                return BrowserAnswer::json(
                    400,
                    json!({"ok":false,"error":"Preview browser agent only supports local http preview URLs."}),
                )
            }
        };
        let origin = base.origin().ascii_serialization();
        let target = match input["url"]
            .as_str()
            .map(str::trim)
            .filter(|v| !v.is_empty())
        {
            Some(url) => match base.join(url) {
                Ok(url) => url,
                Err(_) => return failure(Error::new("browser_url_invalid"), "navigation"),
            },
            None => base,
        };
        if target.origin().ascii_serialization() != origin
            || owned.is_some() && (!target.username().is_empty() || target.password().is_some())
        {
            return BrowserAnswer::json(
                400,
                json!({"ok":false,"error":"Preview browser agent is restricted to the active workspace preview origin."}),
            );
        }
        let visible = match targets::validate_visible_authority(
            &input["trustedVisibleInputAuthority"],
            &self.environment,
            &scope.artifact,
            input["runKey"].as_str(),
        ) {
            Ok(value) => value,
            Err(error) => return failure(error, "action"),
        };
        if input["trustedVisibleInputRequired"] == true && visible.is_none() {
            return failure(Error::new(targets::VISIBLE_AUTHORITY_REFUSAL), "action");
        }
        // Transport pagination is not an authorization. Return the existing
        // question before constructing a browser; callers resume its requestId.
        let policy_input = json!({"workspaceId":scope.artifact,"sessionKey":scope.wire_key(),"runKey":input["runKey"],"url":target.as_str(),"origin":origin,"runBoundLifetime":input["runBoundLifetime"],"consentTimeoutMs":input["consentTimeoutMs"],"prepareOnly":true,"requestId":input["requestId"]});
        if owned.is_some() {
            let settings = self.browser_settings();
            if codevalanche_browser_consent::resolve_site_consent(
                &settings,
                "openWebsites",
                Some(&origin),
            ) == "block"
            {
                return BrowserAnswer::json(
                    403,
                    json!({"ok":false,"error":format!(
                    "Opening {origin} is blocked by Settings > Browser (Opening websites: Block, or a remembered answer for this site)."),
                    "code":"browser_site_blocked"}),
                );
            }
        } else if let Err(answer) = self.may_open_for_preview(request, &policy_input, cancel) {
            return answer;
        }
        if let Err(error) = self.lease_active(&scope, &launch, human, retirement, cancel, owned) {
            return failure(error, "action");
        }
        if !self.event_pump.ready() {
            return failure(Error::new("browser_runtime_unavailable"), "action");
        }
        _operation.enter_browser();
        let slot = match self.session_for(
            request,
            SessionConfiguration {
                scope: &scope,
                launch: &launch,
                origin: &origin,
                visible,
                input: &input,
                raw_input: &raw_input,
                cancel,
                owned: owned.is_some(),
            },
        ) {
            Ok(slot) => slot,
            Err(error) if owned.is_some() && error.code == "browser_executable_unavailable" => {
                return BrowserAnswer::json(503, json!({"ok":false,"error":error.code}));
            }
            Err(error) => return failure(error, "navigation"),
        };
        self.event_pump.arm();
        let mut session = slot.lock().unwrap_or_else(|p| p.into_inner());
        let outcome = (|| -> Result<Vec<u8>, Error> {
            self.lease_active(&scope, &launch, human, retirement, cancel, owned)?;
            if !self
                .sessions
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .get(&slot.registry_key)
                .is_some_and(|current| Arc::ptr_eq(current, &slot))
            {
                return Err(Error::new("BrowserActionCancelled"));
            }
            session.updated = Instant::now();
            session.browser.begin_command();
            session
                .browser
                .set_action_timeout(Duration::from_millis(number(
                    input.get("timeoutMs"),
                    5000.0,
                    500.0,
                    10000.0,
                ) as u64));
            let mode = codevalanche_browser_consent::resolve_site_consent(
                &self.browser_settings(),
                "downloads",
                Some(&origin),
            );
            let authorization = raw_input
                .get("downloadAuthorization")
                .map(Box::as_ref)
                .filter(|value| {
                    mode != "block"
                        && codevalanche_browser_cdp::has_download_authorization_json(Some(value))
                });
            let default_popup = serde_json::value::RawValue::from_string(
                "{\"mode\":\"deny\",\"decidedBy\":\"codevalanche_default\"}".into(),
            )
            .expect("static policy");
            let popup = raw_input
                .get("popupPolicy")
                .map(Box::as_ref)
                .filter(|value| value.get() != "null")
                .unwrap_or(default_popup.as_ref());
            session
                .browser
                .set_command_policy_json(popup, authorization);
            if authorization.is_some() && session.download_directory.is_some() {
                let token = self.persistent_run_cancel(request, &policy_input);
                session.command_download = Some(DownloadContext {
                    input: json!({"workspaceId":scope.artifact,"sessionKey":scope.wire_key(),"runKey":input["runKey"].as_str(),"origin":origin,"runBoundLifetime":input["runBoundLifetime"]==true,"consentTimeoutMs":input["consentTimeoutMs"].as_f64().filter(|value|value.is_finite()&&*value>0.0)}),
                    run: token,
                    profile_lease: session.profile_lease.clone(),
                });
            } else {
                session.command_download = None;
            }
            if viewport_requested(&input) {
                let (width, height) = viewport(input.get("viewport"));
                session.browser.set_viewport(width, height, &cancel.cdp)?;
                session.width = width;
                session.height = height;
            }
            if input["ref"].as_str().is_some_and(|v| !v.is_empty())
                && session.browser.navigation_in_flight()
            {
                return Err(Error::new("BrowserNavigationInFlight"));
            }
            let explicit_url = input["url"].as_str().is_some_and(|v| !v.is_empty());
            let navigate = action == "navigate"
                || action == "observe"
                    && (input["forceReload"] == true
                        || (owned.is_none() || explicit_url)
                            && comparable_url(session.browser.current_url())
                                != comparable_url(target.as_str()))
                || action == "screenshot" && explicit_url;
            if navigate {
                self.lease_active(&scope, &launch, human, retirement, cancel, owned)?;
                session.browser.navigate(target.as_str(), &cancel.cdp)?;
                session.navigation += 1;
            }
            assert_origin(&session)?;
            let before_action_document = session.browser.document_generation();
            let wire_key = scope.wire_key();
            let target_context = targets::TargetContext {
                session_key: &wire_key,
                snapshot: session.snapshot.as_ref(),
                references: &session.references,
                session_generation: session.generation,
                document_generation: before_action_document,
                human_epoch: human,
                navigation_in_flight: session.browser.navigation_in_flight(),
            };
            let owned_scroll = owned.is_some() && action == "scroll";
            let source = if !owned_scroll
                && matches!(action, "click" | "hover" | "type" | "scroll" | "drag")
            {
                Some(resolve_input_target(
                    &input,
                    &raw_input,
                    "",
                    &target_context,
                )?)
            } else {
                None
            };
            let destination = if action == "drag" {
                Some(resolve_input_target(
                    &input,
                    &raw_input,
                    "target",
                    &target_context,
                )?)
            } else {
                None
            };
            self.lease_active(&scope, &launch, human, retirement, cancel, owned)?;
            let required = input["trustedVisibleInputRequired"] == true;
            let mut history = None;
            match action {
                "observe" | "screenshot" | "navigate" => {}
                "scroll" if owned_scroll => {
                    let x = f64::from(session.width) / 2.0;
                    let y = f64::from(session.height) / 2.0;
                    let dx = number(input.get("deltaX"), 0.0, -10000.0, 10000.0);
                    let dy = number(input.get("deltaY"), 0.0, -10000.0, 10000.0);
                    if dx == 0.0 && dy == 0.0 {
                        return Err(Error::new("browser_scroll_amount_invalid"));
                    }
                    session.browser.scroll_at(x, y, dx, dy, &cancel.cdp)?;
                }
                "click" | "hover" | "scroll" | "type" | "drag" => {
                    let source = source.as_ref().expect("interaction target resolved");
                    check_visible(
                        &mut session,
                        &scope,
                        &input,
                        source.is_reference,
                        required,
                        cancel,
                    )?;
                    let dx = wheel(input.get("deltaX"));
                    let dy = wheel(input.get("deltaY"));
                    if action == "scroll" && dx == 0.0 && dy == 0.0 {
                        return Err(Error::new(
                            "Preview browser wheel input requires a non-zero bounded delta.",
                        ));
                    }
                    let point = if required || matches!(action, "hover" | "scroll") {
                        Some(target_point(&mut session, source, required, cancel)?)
                    } else {
                        None
                    };
                    let dest_point = if let Some(destination) = &destination {
                        check_visible(
                            &mut session,
                            &scope,
                            &input,
                            destination.is_reference,
                            required,
                            cancel,
                        )?;
                        if required {
                            Some(target_point(&mut session, destination, true, cancel)?)
                        } else {
                            None
                        }
                    } else {
                        None
                    };
                    if (source.is_reference
                        || destination
                            .as_ref()
                            .is_some_and(|target| target.is_reference))
                        && session.browser.document_generation() != before_action_document
                    {
                        return Err(Error::new("BrowserNavigationChanged"));
                    }
                    self.lease_active(&scope, &launch, human, retirement, cancel, owned)?;
                    assert_origin(&session)?;
                    match action {
                        "click" => {
                            if required {
                                let (x, y) = point.unwrap();
                                session.browser.click_at(x, y, &cancel.cdp)?;
                            } else if source.is_reference
                                || matches!(
                                    source.selector,
                                    targets::TargetSelector::JsonLiteral(_)
                                )
                            {
                                session
                                    .browser
                                    .click_json_selector(&selector_literal(source)?, &cancel.cdp)?;
                            } else if let targets::TargetSelector::Scalar(selector) =
                                &source.selector
                            {
                                session.browser.click(selector, &cancel.cdp)?;
                            }
                        }
                        "hover" => {
                            let (x, y) = point.unwrap();
                            session.browser.move_at(x, y, &cancel.cdp)?;
                        }
                        "scroll" => {
                            let (x, y) = point.unwrap();
                            session.browser.move_at(x, y, &cancel.cdp)?;
                            session.browser.scroll_at(x, y, dx, dy, &cancel.cdp)?;
                        }
                        "drag" => {
                            if required {
                                session.browser.drag_points(
                                    point.unwrap(),
                                    dest_point.unwrap(),
                                    &cancel.cdp,
                                )?;
                            } else {
                                session.browser.drag_json_selectors(
                                    &selector_literal(source)?,
                                    &selector_literal(
                                        destination.as_ref().expect("drag target resolved"),
                                    )?,
                                    &cancel.cdp,
                                )?;
                            }
                        }
                        "type" => {
                            let text = crate::field_utf(&raw_input, "text").unwrap_or_default();
                            let clear = input["clear"] == true;
                            let submit = input["submit"] == true;
                            if required {
                                let (x, y) = point.unwrap();
                                session.browser.click_at(x, y, &cancel.cdp)?;
                                session.browser.type_focused_text(
                                    &text,
                                    clear,
                                    submit,
                                    &cancel.cdp,
                                )?;
                            } else {
                                session.browser.type_json_selector_text(
                                    &selector_literal(source)?,
                                    &text,
                                    clear,
                                    submit,
                                    &cancel.cdp,
                                )?;
                            }
                        }
                        _ => unreachable!(),
                    }
                }
                "press" => {
                    targets::assert_visible_input(
                        required,
                        input.get("trustedVisibleInputAuthority"),
                        session.visible_authority.as_ref(),
                        &scope.artifact,
                        input["runKey"].as_str(),
                        "focused",
                        session.headed,
                    )?;
                    if required {
                        session.browser.focus_visible(&cancel.cdp)?;
                        session
                            .browser
                            .resolve_visible_target_point(":focus", &cancel.cdp)?;
                    }
                    session
                        .browser
                        .press(input["key"].as_str().unwrap_or(""), &cancel.cdp)?;
                }
                "history" => {
                    let direction = input["direction"].as_str().unwrap_or("");
                    let generation_before = session.browser.document_generation();
                    let url_before = session.browser.current_url().to_owned();
                    let wait_until = input["waitUntil"].as_str().unwrap_or("domcontentloaded");
                    let mut moved =
                        session
                            .browser
                            .history_with_wait(direction, wait_until, &cancel.cdp)?;
                    let returned = !on_origin(session.browser.current_url(), &origin);
                    if moved && !returned {
                        session.navigation += 1;
                    }
                    if returned {
                        let repair_started = Instant::now();
                        session.browser.navigate(&url_before, &cancel.cdp)?;
                        if wait_until == "load" {
                            session.browser.wait_for_load_state(
                                "load",
                                Duration::from_secs(15).saturating_sub(repair_started.elapsed()),
                                &cancel.cdp,
                            )?;
                        }
                        session.navigation += 1;
                        moved = false;
                    }
                    let mut value = json!({"direction":direction,"moved":moved,"documentGeneration":if moved{session.browser.document_generation()}else{generation_before}});
                    if returned {
                        value["returnedToOrigin"] = json!(true);
                    }
                    history = Some(value);
                }
                _ => return Err(Error::new("browser_action_invalid")),
            }
            assert_origin(&session)?;
            self.flush_downloads(&mut session);
            if let Some(selector) =
                crate::field_utf(&raw_input, "waitForSelector").filter(|v| !v.is_empty())
            {
                session.browser.wait_for_selector_text(
                    &selector,
                    Duration::from_millis(number(
                        input.get("waitForTimeoutMs"),
                        5000.0,
                        100.0,
                        10000.0,
                    ) as u64),
                    &cancel.cdp,
                )?;
            }
            if let Some(text) =
                crate::field_utf(&raw_input, "waitForText").filter(|v| !v.is_empty())
            {
                session.browser.wait_for_text_raw(
                    &text,
                    Duration::from_millis(number(
                        input.get("waitForTimeoutMs"),
                        5000.0,
                        100.0,
                        10000.0,
                    ) as u64),
                    &cancel.cdp,
                )?;
            }
            let end = Instant::now()
                + Duration::from_millis(number(input.get("waitMs"), 0.0, 0.0, 30000.0) as u64);
            while Instant::now() < end {
                self.lease_active(&scope, &launch, human, retirement, cancel, owned)?;
                session
                    .browser
                    .pump_events(Duration::from_millis(5), &cancel.cdp)?;
                self.flush_downloads(&mut session);
                std::thread::sleep(Duration::from_millis(5));
            }
            self.capture_preview(
                request,
                &input,
                &scope,
                &launch,
                &context,
                &artifact,
                &mut session,
                human,
                retirement,
                cancel,
                history,
                &slot,
                owned,
                inline_png,
            )
        })();
        self.flush_downloads(&mut session);
        session.command_download = None;
        session.browser.set_command_policy(
            &json!({"mode":"deny","decidedBy":"codevalanche_default"}),
            None,
        );
        let result = match self.lease_active(&scope, &launch, human, retirement, cancel, owned) {
            Err(error) => Err(error),
            Ok(()) => outcome,
        };
        drop(session);
        match result {
            Ok(result) => BrowserAnswer {
                status: 200,
                headers: vec![("content-type".into(), "application/json".into())],
                body: [b"{\"ok\":true,\"result\":".as_slice(), &result, b"}"].concat(),
            },
            Err(error) => failure(
                error,
                if action == "navigate" {
                    "navigation"
                } else {
                    "action"
                },
            ),
        }
    }
}

#[cfg(test)]
#[path = "../../../../../tests/adapters/fn5-browser-runtime/lifecycle.rs"]
mod lifecycle_tests;
#[cfg(test)]
#[path = "../../../../../tests/adapters/fn5-browser-runtime/fixture.rs"]
mod native_test_fixture;
#[cfg(test)]
#[path = "../../../../../tests/adapters/fn5-browser-runtime/semantic_conservation.rs"]
mod semantic_conservation;
