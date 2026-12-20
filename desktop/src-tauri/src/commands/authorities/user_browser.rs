//! The single runtime authority for tab-scoped native UserBrowser children.
//!
//! The authority itself is `Send + Sync`, because Tauri command adapters run on
//! worker threads. The native [`UserBrowserWebViews`] owner is not: on Windows
//! it lives in one UI-thread-local slot and every operation is synchronously
//! dispatched to that thread. No raw WebView, COM controller, profile path, or
//! Tauri handle crosses into a child page.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::commands::user_browser::UserBrowserAuthority;
use crate::host_bridge::{HostAuthorities, HostGroup};

/// Runtime failures after the contract adapter has validated a request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UserBrowserRuntimeError {
    Uninitialized,
    WorkspaceIdInvalid,
    TabIdInvalid,
    UrlDenied,
    BoundsInvalid,
    TabAlreadyExists,
    TabNotFound,
    ControllerConstructionFailed,
    PolicyHookFailed,
    OperationFailed,
}

type MainThreadTask = Box<dyn FnOnce() + Send + 'static>;

#[cfg(any(target_os = "windows", test))]
fn with_native_controller_slot<T, R>(
    slot: &std::cell::RefCell<Option<T>>,
    operation: impl FnOnce(&mut Option<T>) -> R,
) -> R {
    // Native WebView operations can pump UI callbacks, including the cleanup
    // that runs when an old host authority loses its last reference. Keep no
    // RefCell borrow across those callbacks or the destruction of old views.
    struct Lease<'a, T> {
        slot: &'a std::cell::RefCell<Option<T>>,
        controller: Option<T>,
    }
    impl<T> Drop for Lease<'_, T> {
        fn drop(&mut self) {
            loop {
                let newer = self.slot.borrow_mut().take();
                if let Some(newer) = newer {
                    // Keep a replacement out of reach while destruction of the
                    // displaced owner pumps its old cleanup callbacks.
                    let displaced = self.controller.replace(newer);
                    drop(displaced);
                } else {
                    *self.slot.borrow_mut() = self.controller.take();
                    break;
                }
            }
        }
    }
    let mut lease = Lease { slot, controller: slot.borrow_mut().take() };
    let result = operation(&mut lease.controller);
    drop(lease);
    result
}
type MainThreadScheduler =
    Arc<dyn Fn(MainThreadTask) -> Result<(), UserBrowserRuntimeError> + Send + Sync>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PendingPhase {
    Queued,
    Running,
    Cancelled,
    Finished,
}

struct PendingState {
    phase: PendingPhase,
    result: Option<Result<(), UserBrowserRuntimeError>>,
}

struct PendingMainThreadOperation {
    state: Mutex<PendingState>,
    changed: Condvar,
}

impl PendingMainThreadOperation {
    fn new() -> Self {
        Self {
            state: Mutex::new(PendingState {
                phase: PendingPhase::Queued,
                result: None,
            }),
            changed: Condvar::new(),
        }
    }

    fn begin(&self) -> bool {
        let Ok(mut state) = self.state.lock() else {
            return false;
        };
        if state.phase != PendingPhase::Queued {
            return false;
        }
        state.phase = PendingPhase::Running;
        true
    }

    /// Returns true when cancellation won and any completed side effect must be
    /// rolled back before the UI task exits.
    fn complete(&self, result: Result<(), UserBrowserRuntimeError>) -> bool {
        let Ok(mut state) = self.state.lock() else {
            return true;
        };
        if state.phase == PendingPhase::Cancelled {
            return result.is_ok();
        }
        state.phase = PendingPhase::Finished;
        state.result = Some(result);
        self.changed.notify_all();
        false
    }

    fn cancel(&self, error: UserBrowserRuntimeError) {
        let Ok(mut state) = self.state.lock() else {
            return;
        };
        if matches!(state.phase, PendingPhase::Queued | PendingPhase::Running) {
            state.phase = PendingPhase::Cancelled;
            state.result = Some(Err(error));
            self.changed.notify_all();
        }
    }

    fn wait(&self, timeout: Duration) -> Option<Result<(), UserBrowserRuntimeError>> {
        let deadline = Instant::now() + timeout;
        let mut state = self.state.lock().ok()?;
        loop {
            if let Some(result) = &state.result {
                return Some(result.clone());
            }
            let remaining = deadline.checked_duration_since(Instant::now())?;
            let (next, timed_out) = self.changed.wait_timeout(state, remaining).ok()?;
            state = next;
            if timed_out.timed_out() && state.result.is_none() {
                return None;
            }
        }
    }
}

struct MainThreadDispatchRegistry {
    next_id: u64,
    shutdown: bool,
    pending: BTreeMap<u64, Arc<PendingMainThreadOperation>>,
}

struct BoundedMainThreadDispatcherInner {
    scheduler: MainThreadScheduler,
    timeout: Duration,
    registry: Mutex<MainThreadDispatchRegistry>,
}

/// Bounded synchronous dispatch whose timeout cancels queued work and forces
/// already-started work to roll back before the UI task may finish.
#[derive(Clone)]
struct BoundedMainThreadDispatcher(Arc<BoundedMainThreadDispatcherInner>);

impl BoundedMainThreadDispatcher {
    fn new(scheduler: MainThreadScheduler, timeout: Duration) -> Self {
        Self(Arc::new(BoundedMainThreadDispatcherInner {
            scheduler,
            timeout,
            registry: Mutex::new(MainThreadDispatchRegistry {
                next_id: 0,
                shutdown: false,
                pending: BTreeMap::new(),
            }),
        }))
    }

    fn dispatch<Execute, Rollback>(
        &self,
        execute: Execute,
        rollback: Rollback,
    ) -> Result<(), UserBrowserRuntimeError>
    where
        Execute: FnOnce() -> Result<(), UserBrowserRuntimeError> + Send + 'static,
        Rollback: FnOnce() + Send + 'static,
    {
        let operation = Arc::new(PendingMainThreadOperation::new());
        let operation_id = {
            let mut registry = self
                .0
                .registry
                .lock()
                .map_err(|_| UserBrowserRuntimeError::OperationFailed)?;
            if registry.shutdown {
                return Err(UserBrowserRuntimeError::Uninitialized);
            }
            let operation_id = registry.next_id;
            registry.next_id = registry.next_id.wrapping_add(1);
            registry
                .pending
                .insert(operation_id, Arc::clone(&operation));
            operation_id
        };

        let scheduled_operation = Arc::clone(&operation);
        let task: MainThreadTask = Box::new(move || {
            if !scheduled_operation.begin() {
                return;
            }
            let result = execute();
            if scheduled_operation.complete(result) {
                rollback();
            }
        });
        if let Err(error) = (self.0.scheduler)(task) {
            operation.cancel(error);
        }

        let result = match operation.wait(self.0.timeout) {
            Some(result) => result,
            None => {
                operation.cancel(UserBrowserRuntimeError::OperationFailed);
                operation
                    .wait(Duration::ZERO)
                    .unwrap_or(Err(UserBrowserRuntimeError::OperationFailed))
            }
        };
        if let Ok(mut registry) = self.0.registry.lock() {
            registry.pending.remove(&operation_id);
        }
        result
    }

    fn shutdown(&self) {
        let pending = {
            let Ok(mut registry) = self.0.registry.lock() else {
                return;
            };
            if registry.shutdown {
                return;
            }
            registry.shutdown = true;
            std::mem::take(&mut registry.pending)
        };
        for operation in pending.into_values() {
            operation.cancel(UserBrowserRuntimeError::Uninitialized);
        }
    }
}

impl UserBrowserRuntimeError {
    fn refusal_code(&self) -> &'static str {
        match self {
            Self::Uninitialized => "host_authority_unavailable",
            Self::WorkspaceIdInvalid => "user_browser_workspace_id_invalid",
            Self::TabIdInvalid => "user_browser_tab_id_invalid",
            Self::UrlDenied => "user_browser_url_denied",
            Self::BoundsInvalid => "user_browser_bounds_invalid",
            Self::TabAlreadyExists => "user_browser_tab_already_exists",
            Self::TabNotFound => "user_browser_tab_not_found",
            Self::ControllerConstructionFailed | Self::PolicyHookFailed | Self::OperationFailed => {
                "user_browser_operation_failed"
            }
        }
    }

    fn disproves_runtime_capability(&self) -> bool {
        matches!(
            self,
            Self::Uninitialized
                | Self::ControllerConstructionFailed
                | Self::PolicyHookFailed
                | Self::OperationFailed
        )
    }
}

/// The thread-safe edge around the one main-thread native controller.
///
/// Test implementations exercise registration and lifecycle policy without
/// constructing WebView2. The production implementation below is the only one
/// that owns access to [`UserBrowserWebViews`].
pub trait MainThreadUserBrowserController: Send + Sync {
    fn is_initialized(&self) -> bool;
    fn invoke(&self, path: &str, request: &Value) -> Result<(), UserBrowserRuntimeError>;
    fn agent(&self, _request: &Value) -> Value { json!({ "ok": false, "error": "user_browser_agent_unsupported" }) }
    /// Terminal: cancels queued work, closes every child, and the controller
    /// accepts nothing afterwards. Shutdown only.
    fn close_all(&self);
    /// Closes every native child and NOTHING else: the dispatcher stays open
    /// and the next `createTab` is served. This is what the Studio document
    /// being replaced needs — the children belonged to a page that no longer
    /// exists, but the runtime is still the runtime the next page will use.
    fn close_all_tabs(&self);
}

#[derive(Default)]
struct UserBrowserLifecycleState {
    terminal: bool,
    available: bool,
}

#[derive(Default)]
struct UserBrowserLifecycle {
    state: Mutex<UserBrowserLifecycleState>,
    #[cfg(test)]
    before_publication: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
}

impl UserBrowserLifecycle {
    fn is_terminal(&self) -> bool {
        self.state.lock().map_or(true, |state| state.terminal)
    }

    /// Returns true only for the call that linearized terminal shutdown.
    fn shutdown(&self) -> bool {
        let Ok(mut state) = self.state.lock() else {
            return false;
        };
        if state.terminal {
            return false;
        }
        state.terminal = true;
        state.available = false;
        true
    }

    /// Publish a successful operation only if terminal shutdown has not already
    /// linearized on this same state lock.
    fn publish_success(&self, proves_capability: bool) -> bool {
        let Ok(mut state) = self.state.lock() else {
            return false;
        };
        if state.terminal {
            return false;
        }
        if proves_capability {
            state.available = true;
        }
        true
    }

    /// Apply a failure transition only while the runtime is live. `false`
    /// means shutdown won and the caller must return terminal refusal.
    fn publish_failure(&self, disproves_capability: bool) -> bool {
        let Ok(mut state) = self.state.lock() else {
            return false;
        };
        if state.terminal {
            return false;
        }
        if disproves_capability {
            state.available = false;
        }
        true
    }

    #[cfg(test)]
    fn run_before_publication_hook(&self) {
        let hook = self
            .before_publication
            .lock()
            .ok()
            .and_then(|hook| hook.clone());
        if let Some(hook) = hook {
            hook();
        }
    }
}

/// A live, runtime-derived capability bit. It is never inferred from the build
/// target: a successful native `createTab` is the proof that WebView2 creation
/// and every mandatory security-hook installation succeeded.
#[derive(Clone)]
pub struct UserBrowserCapability(Arc<UserBrowserLifecycle>);

impl Default for UserBrowserCapability {
    fn default() -> Self {
        Self(Arc::new(UserBrowserLifecycle::default()))
    }
}

impl UserBrowserCapability {
    pub fn is_available(&self) -> bool {
        self.0
            .state
            .lock()
            .is_ok_and(|state| state.available && !state.terminal)
    }
}

struct UserBrowserRuntimeInner {
    controller: Option<Arc<dyn MainThreadUserBrowserController>>,
    capability: UserBrowserCapability,
    registered: AtomicBool,
}

/// Registration, capability, and shutdown are three views of the same native
/// owner. Clones share that owner; they never create a second controller.
#[derive(Clone)]
pub struct UserBrowserRuntime(Arc<UserBrowserRuntimeInner>);

impl UserBrowserRuntime {
    pub fn new<C>(controller: Arc<C>) -> Self
    where
        C: MainThreadUserBrowserController + 'static,
    {
        let initialized = controller.is_initialized();
        let controller: Arc<dyn MainThreadUserBrowserController> = controller;
        Self(Arc::new(UserBrowserRuntimeInner {
            controller: initialized.then_some(controller),
            capability: UserBrowserCapability::default(),
            registered: AtomicBool::new(false),
        }))
    }

    pub fn unavailable() -> Self {
        Self(Arc::new(UserBrowserRuntimeInner {
            controller: None,
            capability: UserBrowserCapability::default(),
            registered: AtomicBool::new(false),
        }))
    }

    pub fn capability(&self) -> UserBrowserCapability {
        self.0.capability.clone()
    }

    /// Register exactly one `HostGroup::UserBrowser` closure, and only when the
    /// native controller was constructed on its owning thread.
    pub fn register(&self, authorities: &HostAuthorities) {
        if self.0.controller.is_none() || self.0.registered.swap(true, Ordering::AcqRel) {
            return;
        }
        let authority = UserBrowserAuthorityImpl {
            runtime: self.clone(),
        };
        authorities.register(
            HostGroup::UserBrowser,
            Arc::new(move |path, request| authority.invoke(path, request)),
        );
    }

    pub fn shutdown(&self) {
        if !self.0.capability.0.shutdown() {
            return;
        }
        if let Some(controller) = &self.0.controller {
            controller.close_all();
        }
    }

    /// The Studio webview is loading a NEW DOCUMENT: every native child tab
    /// was positioned by the page that is going away, and the renderer-side
    /// cleanup that would have closed it never runs on a hard navigation. Close
    /// them here, authoritatively, without ending the runtime — the document
    /// that arrives next opens its own tabs through the same controller.
    ///
    /// A no-op before the controller exists (the skeleton's own load) and after
    /// shutdown (the fatal document's), so it can be called on every load.
    pub fn close_all_tabs(&self) {
        if self.0.capability.0.is_terminal() {
            return;
        }
        if let Some(controller) = &self.0.controller {
            controller.close_all_tabs();
        }
    }

    fn invoke(&self, path: &str, request: &Value) -> Value {
        if self.0.capability.0.is_terminal() {
            return refusal(UserBrowserRuntimeError::Uninitialized);
        }
        let Some(controller) = &self.0.controller else {
            return refusal(UserBrowserRuntimeError::Uninitialized);
        };
        if path == "userBrowser.agent" {
            let result = controller.agent(request);
            return if self.0.capability.0.is_terminal() { refusal(UserBrowserRuntimeError::Uninitialized) } else { result };
        }
        let result = controller.invoke(path, request);
        #[cfg(test)]
        self.0.capability.0.run_before_publication_hook();
        match result {
            Ok(()) => {
                if !self
                    .0
                    .capability
                    .0
                    .publish_success(path == "userBrowser.createTab")
                {
                    return refusal(UserBrowserRuntimeError::Uninitialized);
                }
                json!({ "ok": true })
            }
            Err(error) => {
                let disproves_capability =
                    path == "userBrowser.createTab" && error.disproves_runtime_capability();
                if !self.0.capability.0.publish_failure(disproves_capability) {
                    return refusal(UserBrowserRuntimeError::Uninitialized);
                }
                refusal(error)
            }
        }
    }

    #[cfg(test)]
    fn set_before_publication_hook(&self, hook: Arc<dyn Fn() + Send + Sync>) {
        if let Ok(mut before_publication) = self.0.capability.0.before_publication.lock() {
            *before_publication = Some(hook);
        }
    }
}

struct UserBrowserAuthorityImpl {
    runtime: UserBrowserRuntime,
}

impl UserBrowserAuthority for UserBrowserAuthorityImpl {
    fn invoke(&self, path: &str, request: &Value) -> Value {
        self.runtime.invoke(path, request)
    }
}

fn refusal(error: UserBrowserRuntimeError) -> Value {
    json!({ "ok": false, "error": error.refusal_code() })
}

#[cfg(target_os = "windows")]
fn map_native_error(
    error: crate::window::user_browser_windows::UserBrowserError,
) -> UserBrowserRuntimeError {
    use crate::window::user_browser_windows::UserBrowserError;

    match error {
        UserBrowserError::WorkspaceIdInvalid => UserBrowserRuntimeError::WorkspaceIdInvalid,
        UserBrowserError::TabIdInvalid => UserBrowserRuntimeError::TabIdInvalid,
        UserBrowserError::UrlDenied => UserBrowserRuntimeError::UrlDenied,
        UserBrowserError::BoundsInvalid => UserBrowserRuntimeError::BoundsInvalid,
        UserBrowserError::TabAlreadyExists => UserBrowserRuntimeError::TabAlreadyExists,
        UserBrowserError::TabNotFound => UserBrowserRuntimeError::TabNotFound,
        UserBrowserError::WebView(_) => UserBrowserRuntimeError::ControllerConstructionFailed,
        UserBrowserError::PermissionHook(_) | UserBrowserError::SecurityHook(_) => {
            UserBrowserRuntimeError::PolicyHookFailed
        }
    }
}

#[cfg(target_os = "windows")]
mod windows {
    use std::cell::RefCell;
    use std::path::PathBuf;
    use std::sync::{mpsc, Arc};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::thread::{self, ThreadId};
    use std::time::Duration;

    use serde_json::{json, Value};
    use tauri::{AppHandle, Manager};

    use super::{
        map_native_error, BoundedMainThreadDispatcher, MainThreadScheduler,
        MainThreadUserBrowserController, UserBrowserRuntime, UserBrowserRuntimeError,
    };
    use crate::window::user_browser_windows::{
        BrowserBounds, CreateUserBrowser, UserBrowserEventSinks, UserBrowserWebViews,
    };

    const MAIN_THREAD_TIMEOUT: Duration = Duration::from_secs(30);

    thread_local! {
        /// The sole native owner. `UserBrowserWebViews` is intentionally
        /// `!Send + !Sync`, and this slot makes that invariant structural.
        static USER_BROWSER_WEBVIEWS: RefCell<Option<UserBrowserWebViews>> = const { RefCell::new(None) };
    }

    struct WindowsUserBrowserController {
        app: AppHandle,
        user_data_path: PathBuf,
        // Lot G — G3 (N1): the settings file the profile reads, for downloads.
        settings_path: PathBuf,
        lifecycle_sink: Arc<dyn Fn(Value) + Send + Sync>,
        main_thread_id: ThreadId,
        initialized: bool,
        dispatcher: BoundedMainThreadDispatcher,
    }

    impl WindowsUserBrowserController {
        fn close_on_owner_thread(&self) {
            if thread::current().id() == self.main_thread_id {
                close_native();
                return;
            }
            let (send, receive) = mpsc::sync_channel(1);
            if self
                .app
                .run_on_main_thread(move || {
                    let _named = crate::main_thread_watchdog::running("user_browser.close");
                    close_native();
                    let _ = send.send(());
                })
                .is_ok()
            {
                let _ = receive.recv_timeout(MAIN_THREAD_TIMEOUT);
            }
        }
    }

    impl MainThreadUserBrowserController for WindowsUserBrowserController {
        fn is_initialized(&self) -> bool {
            self.initialized
        }

        fn agent(&self, request: &Value) -> Value {
            if !self.initialized || thread::current().id() == self.main_thread_id {
                return json!({ "ok": false, "error": "user_browser_agent_unavailable" });
            }
            let request = request.clone();
            let user_data_path = self.user_data_path.clone();
            let cancelled = Arc::new(AtomicBool::new(false));
            let queued_cancelled = Arc::clone(&cancelled);
            let (send, receive) = mpsc::sync_channel(1);
            let timeout = Duration::from_secs(15);
            let deadline_ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |value| value.as_millis() as u64) + 14_000;
            if self.app.run_on_main_thread(move || {
                let _named = crate::main_thread_watchdog::running("user_browser.agent");
                if queued_cancelled.load(Ordering::Acquire) { return; }
                let failed = send.clone();
                let outcome = USER_BROWSER_WEBVIEWS.try_with(|slot| super::with_native_controller_slot(slot, |slot| {
                    if let Some(controller) = slot.as_mut() {
                        controller.agent(&user_data_path, &request, queued_cancelled, deadline_ms, move |value| { let _ = send.try_send(value); })
                    } else { Err("user_browser_agent_unavailable") }
                }));
                if let Ok(Err(error)) = outcome { let _ = failed.try_send(json!({ "ok": false, "error": error })); }
                else if outcome.is_err() { let _ = failed.try_send(json!({ "ok": false, "error": "user_browser_agent_unavailable" })); }
            }).is_err() { return json!({ "ok": false, "error": "user_browser_agent_unavailable" }); }
            match receive.recv_timeout(timeout) {
                Ok(value) => value,
                Err(_) => { cancelled.store(true, Ordering::Release); json!({ "ok": false, "error": "user_browser_agent_timeout" }) }
            }
        }

        fn invoke(&self, path: &str, request: &Value) -> Result<(), UserBrowserRuntimeError> {
            if !self.initialized {
                return Err(UserBrowserRuntimeError::Uninitialized);
            }
            let app = self.app.clone();
            let user_data_path = self.user_data_path.clone();
            let settings_path = self.settings_path.clone(); // Lot G — G3 (N1)
            let lifecycle_sink = Arc::clone(&self.lifecycle_sink);
            let path = path.to_owned();
            let request = request.clone();
            let rollback_tab_id = (path == "userBrowser.createTab")
                .then(|| {
                    request
                        .get("tabId")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                })
                .flatten();
            self.dispatcher.dispatch(
                move || invoke_native_named(&app, &user_data_path, &settings_path, &lifecycle_sink, &path, &request), // Lot G — G3 (N1)
                move || {
                    if let Some(tab_id) = rollback_tab_id {
                        rollback_native_create(&tab_id);
                    }
                },
            )
        }

        fn close_all(&self) {
            self.dispatcher.shutdown();
            if self.initialized {
                self.close_on_owner_thread();
            }
        }

        fn close_all_tabs(&self) {
            if self.initialized {
                self.close_on_owner_thread();
            }
        }
    }

    /// `invoke_native`, named for the main-thread watchdog.
    fn invoke_native_named(
        app: &AppHandle,
        user_data_path: &std::path::Path,
        settings_path: &std::path::Path,
        lifecycle_sink: &Arc<dyn Fn(Value) + Send + Sync>,
        path: &str,
        request: &Value,
    ) -> Result<(), UserBrowserRuntimeError> {
        let _named = crate::main_thread_watchdog::running("user_browser.invoke");
        invoke_native(app, user_data_path, settings_path, lifecycle_sink, path, request)
    }

    pub(super) fn production_runtime(
        app: AppHandle,
        user_data_path: PathBuf,
        settings_path: PathBuf, // Lot G — G3 (N1)
        lifecycle_sink: Arc<dyn Fn(Value) + Send + Sync>,
    ) -> UserBrowserRuntime {
        let main_thread_id = thread::current().id();
        let scheduler_app = app.clone();
        let scheduler: MainThreadScheduler = Arc::new(move |task| {
            if thread::current().id() == main_thread_id {
                task();
                return Ok(());
            }
            scheduler_app
                .run_on_main_thread(task)
                .map_err(|_| UserBrowserRuntimeError::OperationFailed)
        });
        let initialized = USER_BROWSER_WEBVIEWS
            .try_with(|slot| super::with_native_controller_slot(slot, |slot| {
                if let Some(controller) = slot.as_mut() {
                    controller.close_all();
                }
                *slot = Some(UserBrowserWebViews::default());
            }))
            .is_ok();
        UserBrowserRuntime::new(Arc::new(WindowsUserBrowserController {
            app,
            user_data_path,
            settings_path, // Lot G — G3 (N1)
            lifecycle_sink,
            main_thread_id,
            initialized,
            dispatcher: BoundedMainThreadDispatcher::new(scheduler, MAIN_THREAD_TIMEOUT),
        }))
    }

    fn invoke_native(
        app: &AppHandle,
        user_data_path: &std::path::Path,
        settings_path: &std::path::Path, // Lot G — G3 (N1)
        lifecycle_sink: &Arc<dyn Fn(Value) + Send + Sync>,
        path: &str,
        request: &Value,
    ) -> Result<(), UserBrowserRuntimeError> {
        let parent = app
            .get_webview_window(crate::MAIN_STUDIO_LABEL)
            .ok_or(UserBrowserRuntimeError::Uninitialized)?;
        USER_BROWSER_WEBVIEWS
            .try_with(|slot| super::with_native_controller_slot(slot, |slot| {
                let controller = slot
                    .as_mut()
                    .ok_or(UserBrowserRuntimeError::Uninitialized)?;
                match path {
                    "userBrowser.createTab" => {
                        let bounds = request_bounds(request)?;
                        let tab_id = string_field(request, "tabId")?;
                        let workspace_id = string_field(request, "workspaceId")?;
                        let url = string_field(request, "url")?;
                        let visible = request.get("visible").and_then(Value::as_bool).ok_or(UserBrowserRuntimeError::OperationFailed)?;
                        let event_sink = Arc::clone(lifecycle_sink);
                        controller
                            .create(
                                &parent,
                                user_data_path,
                                CreateUserBrowser {
                                    tab_id,
                                    workspace_id,
                                    url,
                                    bounds,
                                    visible,
                                    owner: request.get("owner").and_then(Value::as_str), // Owner, 12 Oct 2026: its conversation's
                                    settings_path, // Lot G — G3 (N1)
                                },
                                UserBrowserEventSinks::new(
                                    Arc::new(move |event| {
                                        if let Ok(value) = serde_json::to_value(event) {
                                            event_sink(value);
                                        }
                                    }),
                                    Arc::new(|_| {}),
                                ),
                            )
                            .map(|_| ())
                            .map_err(map_native_error)
                    }
                    "userBrowser.navigateTab" => controller
                        .navigate(
                            string_field(request, "tabId")?,
                            string_field(request, "url")?,
                        )
                        .map_err(map_native_error),
                    "userBrowser.traverseHistory" => controller
                        .traverse_history(string_field(request, "tabId")?, string_field(request, "direction")?)
                        .map_err(map_native_error),
                    "userBrowser.setTabBounds" => controller
                        .set_bounds(string_field(request, "tabId")?, request_bounds(request)?)
                        .map_err(map_native_error),
                    "userBrowser.setTabVisibility" => {
                        let tab_id = string_field(request, "tabId")?;
                        match request.get("visible").and_then(Value::as_bool) {
                            Some(true) => controller.show(tab_id).map_err(map_native_error),
                            Some(false) => controller.hide(tab_id).map_err(map_native_error),
                            None => Err(UserBrowserRuntimeError::OperationFailed),
                        }
                    }
                    "userBrowser.closeTab" => controller
                        .close(string_field(request, "tabId")?)
                        .map_err(map_native_error),
                    "userBrowser.evalScript" => controller
                        .eval_script(
                            string_field(request, "tabId")?,
                            string_field(request, "script")?,
                        )
                        .map_err(map_native_error),
                    _ => Err(UserBrowserRuntimeError::OperationFailed),
                }
            }))
            .map_err(|_| UserBrowserRuntimeError::Uninitialized)?
    }

    fn close_native() {
        let _ = USER_BROWSER_WEBVIEWS.try_with(|slot| super::with_native_controller_slot(slot, |slot| {
            if let Some(controller) = slot.as_mut() {
                controller.close_all();
            }
        }));
    }

    fn rollback_native_create(tab_id: &str) {
        let _ = USER_BROWSER_WEBVIEWS.try_with(|slot| super::with_native_controller_slot(slot, |slot| {
            let Some(controller) = slot.as_mut() else {
                return;
            };
            if controller.close(tab_id).is_err() {
                controller.close_all();
            }
        }));
    }

    fn string_field<'a>(
        request: &'a Value,
        field: &str,
    ) -> Result<&'a str, UserBrowserRuntimeError> {
        request
            .get(field)
            .and_then(Value::as_str)
            .ok_or(UserBrowserRuntimeError::OperationFailed)
    }

    fn request_bounds(request: &Value) -> Result<BrowserBounds, UserBrowserRuntimeError> {
        let bounds = request
            .get("bounds")
            .ok_or(UserBrowserRuntimeError::BoundsInvalid)?;
        let integer = |field: &str| {
            bounds
                .get(field)
                .and_then(Value::as_i64)
                .ok_or(UserBrowserRuntimeError::BoundsInvalid)
        };
        let x = i32::try_from(integer("x")?).map_err(|_| UserBrowserRuntimeError::BoundsInvalid)?;
        let y = i32::try_from(integer("y")?).map_err(|_| UserBrowserRuntimeError::BoundsInvalid)?;
        let width =
            u32::try_from(integer("width")?).map_err(|_| UserBrowserRuntimeError::BoundsInvalid)?;
        let height = u32::try_from(integer("height")?)
            .map_err(|_| UserBrowserRuntimeError::BoundsInvalid)?;
        BrowserBounds::new(x, y, width, height).map_err(map_native_error)
    }
}

/// Construct the platform runtime from evidence available now. Unsupported
/// platforms return an unavailable runtime; they never borrow the Windows
/// result and never fall back to an external browser.
#[cfg(target_os = "windows")]
pub fn production_runtime(
    app: tauri::AppHandle,
    user_data_path: std::path::PathBuf,
    // Lot G — G3 (N1): the settings file resolved once at boot (item 15), so
    // the tab's download handler reads the file the Settings page writes.
    settings_path: std::path::PathBuf,
    lifecycle_sink: Arc<dyn Fn(Value) + Send + Sync>,
) -> UserBrowserRuntime {
    windows::production_runtime(app, user_data_path, settings_path, lifecycle_sink)
}

#[cfg(not(target_os = "windows"))]
pub fn production_runtime<R: tauri::Runtime>(
    _app: tauri::AppHandle<R>,
    _user_data_path: std::path::PathBuf,
    _settings_path: std::path::PathBuf, // Lot G — G3 (N1)
    _lifecycle_sink: Arc<dyn Fn(Value) + Send + Sync>,
) -> UserBrowserRuntime {
    UserBrowserRuntime::unavailable()
}

#[cfg(test)]
mod tests {
    use std::collections::VecDeque;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::{mpsc, Arc, Condvar, Mutex};
    use std::thread;
    use std::time::{Duration, Instant};

    use serde_json::json;

    use super::*;

    #[test]
    fn native_controller_slot_reentrant_cleanup_does_not_borrow_twice() {
        let slot = std::cell::RefCell::new(Some(7));
        with_native_controller_slot(&slot, |controller| {
            assert_eq!(*controller, Some(7));
            with_native_controller_slot(&slot, |nested| assert!(nested.is_none()));
            assert_eq!(*controller, Some(7));
        });
        assert_eq!(*slot.borrow(), Some(7));
    }

    #[test]
    fn native_controller_slot_preserves_a_new_owner_during_callback() {
        let slot = std::cell::RefCell::new(Some(7));
        with_native_controller_slot(&slot, |old| {
            *slot.borrow_mut() = Some(9);
            assert_eq!(*old, Some(7));
        });
        assert_eq!(*slot.borrow(), Some(9));
    }

    #[test]
    fn native_controller_slot_restores_ownership_when_an_operation_unwinds() {
        let slot = std::cell::RefCell::new(Some(7));
        let failed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            with_native_controller_slot(&slot, |_| panic!("synthetic native operation failure"));
        }));
        assert!(failed.is_err());
        assert_eq!(*slot.borrow(), Some(7));
    }

    #[test]
    fn native_controller_slot_old_drop_cannot_close_a_replacement() {
        struct Controller { closed: bool, on_drop: Option<Box<dyn Fn()>> }
        impl Drop for Controller {
            fn drop(&mut self) { if let Some(callback) = self.on_drop.take() { callback(); } }
        }
        let slot = std::rc::Rc::new(std::cell::RefCell::new(None));
        let weak = std::rc::Rc::downgrade(&slot);
        *slot.borrow_mut() = Some(Controller { closed: false, on_drop: Some(Box::new(move || {
            if let Some(slot) = weak.upgrade() {
                with_native_controller_slot(&slot, |current: &mut Option<Controller>| {
                    if let Some(current) = current.as_mut() { current.closed = true; }
                });
            }
        })) });
        with_native_controller_slot(&slot, |_| {
            *slot.borrow_mut() = Some(Controller { closed: false, on_drop: None });
        });
        assert!(!slot.borrow().as_ref().unwrap().closed);
    }

    #[derive(Default)]
    struct ManualScheduler {
        tasks: Mutex<VecDeque<MainThreadTask>>,
        changed: Condvar,
    }

    impl ManualScheduler {
        fn scheduler(self: &Arc<Self>) -> MainThreadScheduler {
            let scheduler = Arc::clone(self);
            Arc::new(move |task| {
                scheduler.tasks.lock().expect("tasks").push_back(task);
                scheduler.changed.notify_all();
                Ok(())
            })
        }

        fn take_next(&self) -> MainThreadTask {
            let deadline = Instant::now() + Duration::from_secs(2);
            let mut tasks = self.tasks.lock().expect("tasks");
            loop {
                if let Some(task) = tasks.pop_front() {
                    return task;
                }
                let remaining = deadline
                    .checked_duration_since(Instant::now())
                    .expect("task was never scheduled");
                let (next, timeout) = self.changed.wait_timeout(tasks, remaining).expect("wait");
                tasks = next;
                assert!(!timeout.timed_out(), "task was never scheduled");
            }
        }
    }

    type TestAction = Box<dyn FnOnce() -> Result<(), UserBrowserRuntimeError> + Send>;
    type TestCleanup = Box<dyn FnOnce() + Send>;

    struct DispatchingController {
        dispatcher: BoundedMainThreadDispatcher,
        action: Mutex<Option<TestAction>>,
        cleanup: Mutex<Option<TestCleanup>>,
        close_all_calls: AtomicUsize,
    }

    struct CompletedCreateController {
        retained: Arc<AtomicBool>,
        close_all_calls: AtomicUsize,
        close_all_tabs_calls: AtomicUsize,
    }

    impl CompletedCreateController {
        fn new(retained: Arc<AtomicBool>) -> Self {
            Self {
                retained,
                close_all_calls: AtomicUsize::new(0),
                close_all_tabs_calls: AtomicUsize::new(0),
            }
        }
    }

    impl MainThreadUserBrowserController for CompletedCreateController {
        fn is_initialized(&self) -> bool {
            true
        }

        fn invoke(&self, _path: &str, _request: &Value) -> Result<(), UserBrowserRuntimeError> {
            self.retained.store(true, Ordering::SeqCst);
            Ok(())
        }

        fn close_all(&self) {
            self.retained.store(false, Ordering::SeqCst);
            self.close_all_calls.fetch_add(1, Ordering::SeqCst);
        }

        fn close_all_tabs(&self) {
            self.retained.store(false, Ordering::SeqCst);
            self.close_all_tabs_calls.fetch_add(1, Ordering::SeqCst);
        }
    }

    impl DispatchingController {
        fn new(
            dispatcher: BoundedMainThreadDispatcher,
            action: TestAction,
            cleanup: TestCleanup,
        ) -> Self {
            Self {
                dispatcher,
                action: Mutex::new(Some(action)),
                cleanup: Mutex::new(Some(cleanup)),
                close_all_calls: AtomicUsize::new(0),
            }
        }
    }

    impl MainThreadUserBrowserController for DispatchingController {
        fn is_initialized(&self) -> bool {
            true
        }

        fn invoke(&self, _path: &str, _request: &Value) -> Result<(), UserBrowserRuntimeError> {
            self.dispatcher.dispatch(
                self.action
                    .lock()
                    .expect("action")
                    .take()
                    .expect("one action"),
                self.cleanup
                    .lock()
                    .expect("cleanup")
                    .take()
                    .expect("one cleanup"),
            )
        }

        fn close_all(&self) {
            self.dispatcher.shutdown();
            self.close_all_calls.fetch_add(1, Ordering::SeqCst);
        }

        fn close_all_tabs(&self) {
            unreachable!("the dispatching double never has its tabs closed in these tests");
        }
    }

    /// The Studio document being replaced closes the children and leaves the
    /// runtime standing: the capability survives, the next `createTab` is
    /// served, and terminal `close_all` is never the thing that ran.
    #[test]
    fn a_document_swap_closes_every_tab_without_ending_the_runtime() {
        let retained = Arc::new(AtomicBool::new(false));
        let controller = Arc::new(CompletedCreateController::new(Arc::clone(&retained)));
        let runtime = UserBrowserRuntime::new(Arc::clone(&controller));

        assert_eq!(
            runtime.invoke("userBrowser.createTab", &json!({})),
            json!({ "ok": true })
        );
        assert!(retained.load(Ordering::SeqCst));
        assert!(runtime.capability().is_available());

        runtime.close_all_tabs();

        assert!(!retained.load(Ordering::SeqCst), "the children are gone");
        assert_eq!(controller.close_all_tabs_calls.load(Ordering::SeqCst), 1);
        assert_eq!(controller.close_all_calls.load(Ordering::SeqCst), 0, "not a shutdown");
        assert!(runtime.capability().is_available(), "the runtime is still live");
        assert_eq!(
            runtime.invoke("userBrowser.createTab", &json!({})),
            json!({ "ok": true }),
            "the next document opens its own tabs through the same controller"
        );
        assert!(retained.load(Ordering::SeqCst));

        // After shutdown it is a no-op rather than a second teardown.
        runtime.shutdown();
        runtime.close_all_tabs();
        assert_eq!(controller.close_all_tabs_calls.load(Ordering::SeqCst), 1);
        assert_eq!(controller.close_all_calls.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn timed_out_queued_create_never_starts_or_sets_capability() {
        let scheduler = Arc::new(ManualScheduler::default());
        let starts = Arc::new(AtomicUsize::new(0));
        let retained = Arc::new(AtomicBool::new(false));
        let action_starts = Arc::clone(&starts);
        let action_retained = Arc::clone(&retained);
        let cleanup_retained = Arc::clone(&retained);
        let controller = Arc::new(DispatchingController::new(
            BoundedMainThreadDispatcher::new(scheduler.scheduler(), Duration::from_millis(20)),
            Box::new(move || {
                action_starts.fetch_add(1, Ordering::SeqCst);
                action_retained.store(true, Ordering::SeqCst);
                Ok(())
            }),
            Box::new(move || cleanup_retained.store(false, Ordering::SeqCst)),
        ));
        let runtime = UserBrowserRuntime::new(controller);

        assert_eq!(
            runtime.invoke("userBrowser.createTab", &json!({})),
            json!({ "ok": false, "error": "user_browser_operation_failed" })
        );
        scheduler.take_next()();

        assert_eq!(starts.load(Ordering::SeqCst), 0);
        assert!(!retained.load(Ordering::SeqCst));
        assert!(!runtime.capability().is_available());
    }

    #[test]
    fn timed_out_in_flight_create_is_rolled_back_before_it_can_remain_owned() {
        let scheduler = Arc::new(ManualScheduler::default());
        let retained = Arc::new(AtomicBool::new(false));
        let cleanup_calls = Arc::new(AtomicUsize::new(0));
        let action_retained = Arc::clone(&retained);
        let cleanup_retained = Arc::clone(&retained);
        let observed_cleanup_calls = Arc::clone(&cleanup_calls);
        let (started_send, started_receive) = mpsc::channel();
        let (release_send, release_receive) = mpsc::channel();
        let controller = Arc::new(DispatchingController::new(
            BoundedMainThreadDispatcher::new(scheduler.scheduler(), Duration::from_millis(30)),
            Box::new(move || {
                started_send.send(()).expect("started");
                release_receive.recv().expect("release");
                action_retained.store(true, Ordering::SeqCst);
                Ok(())
            }),
            Box::new(move || {
                observed_cleanup_calls.fetch_add(1, Ordering::SeqCst);
                cleanup_retained.store(false, Ordering::SeqCst);
            }),
        ));
        let runtime = UserBrowserRuntime::new(controller);
        let capability = runtime.capability();
        let caller_runtime = runtime.clone();
        let caller =
            thread::spawn(move || caller_runtime.invoke("userBrowser.createTab", &json!({})));
        let task = scheduler.take_next();
        let runner = thread::spawn(task);
        started_receive.recv().expect("started");

        assert_eq!(
            caller.join().expect("caller"),
            json!({ "ok": false, "error": "user_browser_operation_failed" })
        );
        assert!(!capability.is_available());
        release_send.send(()).expect("release");
        runner.join().expect("runner");

        assert!(!retained.load(Ordering::SeqCst));
        assert_eq!(cleanup_calls.load(Ordering::SeqCst), 1);
        assert!(!capability.is_available());
    }

    #[test]
    fn shutdown_cancels_queued_create_and_wakes_the_caller() {
        let scheduler = Arc::new(ManualScheduler::default());
        let starts = Arc::new(AtomicUsize::new(0));
        let action_starts = Arc::clone(&starts);
        let controller = Arc::new(DispatchingController::new(
            BoundedMainThreadDispatcher::new(scheduler.scheduler(), Duration::from_secs(2)),
            Box::new(move || {
                action_starts.fetch_add(1, Ordering::SeqCst);
                Ok(())
            }),
            Box::new(|| {}),
        ));
        let runtime = UserBrowserRuntime::new(Arc::clone(&controller));
        let caller_runtime = runtime.clone();
        let caller =
            thread::spawn(move || caller_runtime.invoke("userBrowser.createTab", &json!({})));
        let queued = scheduler.take_next();

        runtime.shutdown();

        assert_eq!(
            caller.join().expect("caller"),
            json!({ "ok": false, "error": "host_authority_unavailable" })
        );
        queued();
        assert_eq!(starts.load(Ordering::SeqCst), 0);
        assert_eq!(controller.close_all_calls.load(Ordering::SeqCst), 1);
        assert!(!runtime.capability().is_available());
    }

    #[test]
    fn shutdown_linearizes_before_paused_capability_publication() {
        let retained = Arc::new(AtomicBool::new(false));
        let controller = Arc::new(CompletedCreateController::new(Arc::clone(&retained)));
        let runtime = UserBrowserRuntime::new(Arc::clone(&controller));
        let capability = runtime.capability();
        let (publication_send, publication_receive) = mpsc::channel();
        let (resume_send, resume_receive) = mpsc::channel();
        let resume_receive = Mutex::new(resume_receive);
        runtime.set_before_publication_hook(Arc::new(move || {
            publication_send.send(()).expect("at publication");
            resume_receive
                .lock()
                .expect("resume receiver")
                .recv()
                .expect("resume");
        }));
        let caller_runtime = runtime.clone();
        let caller =
            thread::spawn(move || caller_runtime.invoke("userBrowser.createTab", &json!({})));
        publication_receive.recv().expect("publication reached");

        runtime.shutdown();
        resume_send.send(()).expect("resume publication");

        assert_eq!(
            caller.join().expect("caller"),
            json!({ "ok": false, "error": "host_authority_unavailable" })
        );
        assert!(!capability.is_available());
        assert!(!retained.load(Ordering::SeqCst));
        assert_eq!(controller.close_all_calls.load(Ordering::SeqCst), 1);
        runtime.shutdown();
        assert_eq!(controller.close_all_calls.load(Ordering::SeqCst), 1);
        assert_eq!(
            runtime.invoke("userBrowser.createTab", &json!({})),
            json!({ "ok": false, "error": "host_authority_unavailable" })
        );
        assert!(!capability.is_available());
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn native_security_and_permission_hook_failures_map_to_policy_failure() {
        use crate::window::user_browser_windows::UserBrowserError;

        for error in [
            UserBrowserError::SecurityHook("navigation".to_owned()),
            UserBrowserError::PermissionHook("permission".to_owned()),
        ] {
            assert_eq!(
                map_native_error(error),
                UserBrowserRuntimeError::PolicyHookFailed
            );
        }
    }
}
