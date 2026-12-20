//! Windows-native child WebView2 ownership for the embedded UserBrowser.

#![cfg(target_os = "windows")]

use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::marker::PhantomData;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use webview2_com::{
    LaunchingExternalUriSchemeEventHandler,
    Microsoft::Web::WebView2::Win32::{
        ICoreWebView2, ICoreWebView2LaunchingExternalUriSchemeEventArgs,
        ICoreWebView2NavigationStartingEventArgs, ICoreWebView2NewWindowRequestedEventArgs,
        ICoreWebView2NewWindowRequestedEventArgs2,
        ICoreWebView2PermissionRequestedEventArgs3, ICoreWebView2_18,
        COREWEBVIEW2_PERMISSION_KIND,
        COREWEBVIEW2_PERMISSION_STATE_DENY,
    },
    NavigationStartingEventHandler, NewWindowRequestedEventHandler,
    PermissionRequestedEventHandler,
};
use windows_core::{Interface, PWSTR};
use windows_sys::Win32::System::Com::CoTaskMemFree;
use wry::dpi::{LogicalPosition, LogicalSize};
use wry::raw_window_handle::HasWindowHandle;
use wry::{PageLoadEvent, Rect, WebContext, WebView, WebViewBuilder, WebViewExtWindows};

use super::webview_data_directory;

mod inspector;
use inspector::parse_inspector_ipc_message;
mod history;
mod capture;
mod owner;
mod overlay; // Tab 6: the agent's cursor, ring and outline, from an isolated world
mod title;
mod session_cookies; // f40: a sign-in survives a restart
use history::{admit_user_browser_load_event, agent_tab_move, install_history_handlers, traverse_native_history};
use capture::{capture_visible_tab, retire_capture_visibility};
use title::title_changed_event;

const MAX_WORKSPACE_ID: usize = 160;
const MAX_TAB_ID: usize = 128;
const MAX_URL: usize = 2_048;
const MAX_BOUND: u32 = 32_768;
const BOOTSTRAP_URL: &str = "about:blank";

/// Failures are stable codes at the adapter boundary and descriptive strings
/// only for errors originating in Wry/WebView2.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum UserBrowserError {
    #[error("user_browser_workspace_id_invalid")]
    WorkspaceIdInvalid,
    #[error("user_browser_tab_id_invalid")]
    TabIdInvalid,
    #[error("user_browser_url_denied")]
    UrlDenied,
    #[error("user_browser_bounds_invalid")]
    BoundsInvalid,
    #[error("user_browser_tab_already_exists")]
    TabAlreadyExists,
    #[error("user_browser_tab_not_found")]
    TabNotFound,
    #[error("user_browser_webview_failed:{0}")]
    WebView(String),
    #[error("user_browser_permission_hook_failed:{0}")]
    PermissionHook(String),
    #[error("user_browser_security_hook_failed:{0}")]
    SecurityHook(String),
}

/// The one-way workspace identity shared with the existing
/// `prepareUserBrowserPartition` adapter. The renderer sees `partition`; the
/// raw data-directory path remains Rust-owned.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkspaceProfile {
    secondary: bool,
    pub digest: String,
    pub label: String,
    pub partition: String,
    pub data_directory: PathBuf,
}

impl WorkspaceProfile {
    // A second sign-in in this project. A fixed sibling, never a path from the renderer.
    // The workspace digest on the wire stays unchanged; agent access is checked in owner.
    fn for_tab(root: &Path, workspace_id: &str, tab_id: &str) -> Result<Self, UserBrowserError> {
        let mut profile = Self::derive(root, workspace_id)?;
        if tab_id.starts_with("cv2-") {
            profile.secondary = true;
            profile.label.push_str("-secondary");
            profile.partition.push_str("-secondary");
            profile.data_directory = webview_data_directory(root, &profile.label);
            use std::os::windows::fs::MetadataExt;
            match profile.data_directory.symlink_metadata() {
                Ok(info) if info.is_dir() && info.file_attributes() & 0x400 == 0 => (),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
                _ => return Err(UserBrowserError::WebView("user_browser_secondary_unavailable".into())),
            }
        }
        Ok(profile)
    }

    pub fn derive(user_data_path: &Path, workspace_id: &str) -> Result<Self, UserBrowserError> {
        if !is_workspace_id(workspace_id) {
            return Err(UserBrowserError::WorkspaceIdInvalid);
        }
        let hash = Sha256::digest(workspace_id.as_bytes());
        let mut digest = String::with_capacity(16);
        for byte in &hash[..8] {
            let _ = write!(digest, "{byte:02x}");
        }
        let label = format!("user-browser-{digest}");
        Ok(Self {
            secondary: false,
            partition: format!("persist:codevalanche-browser-{digest}"),
            data_directory: webview_data_directory(user_data_path, &label),
            digest,
            label,
        })
    }
}

fn is_workspace_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_WORKSPACE_ID
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b':' | b'-'))
}

fn is_tab_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_TAB_ID
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b':' | b'-'))
}

/// CSS/logical-pixel rectangle relative to the Studio content area.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct BrowserBounds {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

impl BrowserBounds {
    pub fn new(x: i32, y: i32, width: u32, height: u32) -> Result<Self, UserBrowserError> {
        let bounds = Self {
            x,
            y,
            width,
            height,
        };
        bounds.validate()?;
        Ok(bounds)
    }

    fn validate(self) -> Result<(), UserBrowserError> {
        if self.x < 0
            || self.y < 0
            || self.x as u32 > MAX_BOUND
            || self.y as u32 > MAX_BOUND
            || self.width == 0
            || self.height == 0
            || self.width > MAX_BOUND
            || self.height > MAX_BOUND
        {
            return Err(UserBrowserError::BoundsInvalid);
        }
        Ok(())
    }

    fn to_wry(self) -> Rect {
        Rect {
            position: LogicalPosition::new(self.x as f64, self.y as f64).into(),
            size: LogicalSize::new(self.width as f64, self.height as f64).into(),
        }
    }
}

/// Every public native boundary calls this instead of trusting public fields.
fn native_bounds(bounds: BrowserBounds) -> Result<Rect, UserBrowserError> {
    bounds.validate()?;
    Ok(bounds.to_wry())
}

/// Child pages may browse the web or return to a blank document. Local files,
/// script/data URLs and Codevalanche schemes never enter the guest engine.
pub fn is_guest_navigation_allowed(candidate: &str) -> bool {
    if candidate == BOOTSTRAP_URL {
        return true;
    }
    is_http_url(candidate)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum NavigationDecision {
    Allow,
    Deny,
}

fn frame_navigation_decision(candidate: &str) -> NavigationDecision {
    if is_guest_navigation_allowed(candidate) {
        NavigationDecision::Allow
    } else {
        NavigationDecision::Deny
    }
}

/// Native callbacks begin cancelled; only a successful URI read followed by
/// admission may reverse that decision.
fn navigation_decision_after_read<E>(candidate: Result<String, E>) -> NavigationDecision {
    match candidate {
        Ok(url) => frame_navigation_decision(&url),
        Err(_) => NavigationDecision::Deny,
    }
}

fn external_uri_decision(_candidate: &str) -> NavigationDecision {
    NavigationDecision::Deny
}

fn is_http_url(candidate: &str) -> bool {
    if candidate.is_empty() || candidate.len() > MAX_URL {
        return false;
    }
    let Ok(url) = url::Url::parse(candidate) else {
        return false;
    };
    matches!(url.scheme(), "http" | "https") && url.host_str().is_some()
}

/// What a page asked for when it opened a new window.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PopupIntent<'a> {
    pub url: &'a str,
    /// The `window.open` target name (`""`, `_blank`, or a page's own name).
    pub frame_name: &'a str,
    /// `window.open(url, name, "width=..,height=..")` asked for a size or a place.
    pub has_features: bool,
}

/// Dedicated sign-in hosts: a new window there is a sign-in popup.
const OAUTH_HOSTS: [&str; 7] = [
    "accounts.google.com", "accounts.youtube.com", "appleid.apple.com",
    "login.microsoftonline.com", "login.live.com", "auth0.com", "okta.com",
];

fn host_is(host: &str, domain: &str) -> bool {
    host == domain || host.ends_with(&format!(".{domain}"))
}

/// Multi-purpose sites count only on their sign-in path, so their ordinary
/// `target="_blank"` links still become tabs.
fn is_likely_sign_in_url(candidate: &str) -> bool {
    let Ok(url) = url::Url::parse(candidate) else { return false };
    let host = url.host_str().unwrap_or_default().to_ascii_lowercase();
    let path = url.path().to_ascii_lowercase();
    if OAUTH_HOSTS.iter().any(|domain| host_is(&host, domain)) {
        return true;
    }
    let on = |domain: &str, paths: &[&str]| host_is(&host, domain) && paths.contains(&path.as_str());
    on("github.com", &["/login/oauth/authorize"])
        || on("gitlab.com", &["/oauth/authorize"])
        || on("facebook.com", &["/dialog/oauth"])
        || (host_is(&host, "facebook.com") && path.starts_with("/v") && path.ends_with("/dialog/oauth"))
        || on("slack.com", &["/oauth/v2/authorize", "/openid/connect/authorize"])
        || on("discord.com", &["/oauth2/authorize", "/api/oauth2/authorize"])
        || on("linkedin.com", &["/oauth/v2/authorization"])
}

/// f40 (21 Nov 2026): a real popup opens as a window of
/// its own on this tab's profile, so the page keeps `window.opener`, a
/// "Sign in with Google" window can hand its answer back and close itself,
/// and the person stays signed in. That is a blank staging window an OAuth
/// library fills after `window.open` returns, a window with a size or place,
/// a named window, or a sign-in address. A plain `target="_blank"` link still
/// becomes a new tab here.
pub fn opens_as_native_popup(intent: PopupIntent<'_>) -> bool {
    let url = intent.url.trim();
    if url.eq_ignore_ascii_case(BOOTSTRAP_URL) {
        return true;
    }
    if !is_http_url(url) {
        return false;
    }
    let name = intent.frame_name.trim().to_ascii_lowercase();
    intent.has_features
        || !["", "_blank", "_self", "_parent", "_top"].contains(&name.as_str())
        || is_likely_sign_in_url(url)
}

/// Every other new window: WebView2 never creates it itself. A safe HTTP(S)
/// target is handed to the existing `onUserBrowserOpenUrl` adapter so Studio
/// may create a normal renderer-owned tab; every other target is denied.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PopupPlan {
    pub deny: bool,
    pub open_url: Option<String>,
}

impl PopupPlan {
    pub fn for_url(candidate: &str) -> Self {
        Self {
            deny: true,
            open_url: is_http_url(candidate).then(|| candidate.to_owned()),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PermissionDecision {
    Deny,
}

fn permission_decision_for_user_browser(_raw_kind: i32) -> PermissionDecision {
    PermissionDecision::Deny
}

fn permission_denial_is_saved_in_profile() -> bool {
    false
}

/// Lifecycle frames are tab-scoped so two child WebViews can never update one
/// another's renderer state. Popup URLs also travel through the legacy exact
/// `{ url }` sink for compatibility with the current adapter.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "type")]
pub enum UserBrowserEvent {
    #[serde(rename = "created")]
    Created {
        #[serde(rename = "tabId")]
        tab_id: String,
        #[serde(rename = "workspaceDigest")]
        workspace_digest: String,
    },
    #[serde(rename = "loadStarted")]
    LoadStarted {
        #[serde(rename = "tabId")]
        tab_id: String,
        url: String,
    },
    #[serde(rename = "loadFinished")]
    LoadFinished {
        #[serde(rename = "tabId")]
        tab_id: String,
        url: String,
    },
    #[serde(rename = "sameDocumentNavigation")]
    SameDocumentNavigation {
        #[serde(rename = "tabId")]
        tab_id: String,
        url: String,
    },
    #[serde(rename = "historyChanged")]
    HistoryChanged {
        #[serde(rename = "tabId")]
        tab_id: String,
        #[serde(rename = "canGoBack")]
        can_go_back: bool,
        #[serde(rename = "canGoForward")]
        can_go_forward: bool,
    },
    #[serde(rename = "navigationDenied")]
    NavigationDenied {
        #[serde(rename = "tabId")]
        tab_id: String,
        url: String,
    },
    #[serde(rename = "downloadRefused")]
    DownloadRefused {
        #[serde(rename = "tabId")]
        tab_id: String,
        url: String,
    },
    #[serde(rename = "openUrlRequested")]
    OpenUrlRequested {
        #[serde(rename = "tabId")]
        tab_id: String,
        url: String,
    },
    #[serde(rename = "popupDenied")]
    PopupDenied {
        #[serde(rename = "tabId")]
        tab_id: String,
        url: String,
    },
    #[serde(rename = "permissionDenied")]
    PermissionDenied {
        #[serde(rename = "tabId")]
        tab_id: String,
        #[serde(rename = "permissionKind")]
        permission_kind: i32,
    },
    #[serde(rename = "boundsChanged")]
    BoundsChanged {
        #[serde(rename = "tabId")]
        tab_id: String,
        bounds: BrowserBounds,
    },
    #[serde(rename = "visibilityChanged")]
    VisibilityChanged {
        #[serde(rename = "tabId")]
        tab_id: String,
        visible: bool,
    },
    #[serde(rename = "closed")]
    Closed {
        #[serde(rename = "tabId")]
        tab_id: String,
    },
    /// A frame the annotation overlay posted from inside the page, relayed
    /// verbatim. The renderer validates the payload against the inspector
    /// protocol; the shell only bounds and scopes it to the tab it came from.
    #[serde(rename = "inspector")]
    Inspector {
        #[serde(rename = "tabId")]
        tab_id: String,
        payload: Value,
    },
    /// The page in the tab named itself (owner, 12 Oct 2026). `url` is the
    /// page the tab was on when it did; see `title::title_changed_event`.
    #[serde(rename = "titleChanged")]
    TitleChanged {
        #[serde(rename = "tabId")]
        tab_id: String,
        url: String,
        title: String,
    },
}

pub(super) fn download_refused_event(tab_id: &str, url: &str) -> UserBrowserEvent {
    UserBrowserEvent::DownloadRefused {
        tab_id: tab_id.to_owned(),
        url: url.to_owned(),
    }
}

fn download_refusal_callback(
    tab_id: String,
    sinks: UserBrowserEventSinks,
) -> impl Fn(&str) + 'static {
    move |url| sinks.emit(download_refused_event(&tab_id, url))
}

/// The largest IPC frame a page may relay: an annotation carries one element
/// crop as a data URL, which is well under this; anything larger is dropped
/// before it is parsed.
const MAX_INSPECTOR_MESSAGE_BYTES: usize = 4 * 1024 * 1024;

/// Installed on document creation in every tab the Studio opens. It gives the
/// annotation overlay (evaluated later with `userBrowser.evalScript`) one way
/// back to the host: `window.__codevalancheInspector.post(frame)`. The page can
/// call it too, which is no different from the preview iframe where any page
/// script can `postMessage` - the renderer treats every frame as data.
pub const INSPECTOR_RELAY_SCRIPT: &str = r#"(() => {
  if (window.__codevalancheInspector) return;
  Object.defineProperty(window, "__codevalancheInspector", {
    value: Object.freeze({
      post(payload) {
        try {
          const ipc = window.ipc;
          if (!ipc || typeof ipc.postMessage !== "function") return;
          ipc.postMessage(JSON.stringify({ kind: "inspector", payload }));
        } catch {
          // The relay is evidence-only; the page keeps running.
        }
      },
    }),
    configurable: false,
    writable: false,
  });
})();"#;

/// The inspector frames after which the keyboard belongs to the Studio: a pick
/// (`element_selected`) and a pin badge asking for its composer
/// (`annotation_pin_clicked`). The Studio opens the annotation composer for
/// both, and a composer the keyboard cannot reach sent the note's first
/// keystrokes into the page instead (D6). Nothing else a page posts - and no
/// other frame - moves focus.
pub fn inspector_frame_hands_focus_to_studio(payload: &Value) -> bool {
    matches!(
        payload.get("type").and_then(Value::as_str),
        Some("element_selected") | Some("annotation_pin_clicked")
    )
}

/// Moves keyboard focus from a child tab to the Studio window that hosts it.
/// The Studio's own WebView2 answers the window's `WM_SETFOCUS` by taking
/// focus (wry's parent subclass), which is what lets the composer's DOM
/// `focus()` actually receive keys. Called on the UI thread that owns the
/// window, from the tab's message handler.
fn hand_focus_to_studio(parent_hwnd: isize) {
    // SAFETY: `parent_hwnd` is the Studio's top-level window handle, read from
    // the live parent when the tab was created on this same UI thread. A stale
    // handle only makes SetFocus fail, which is harmless here.
    unsafe {
        windows_sys::Win32::UI::Input::KeyboardAndMouse::SetFocus(parent_hwnd as windows_sys::Win32::Foundation::HWND);
    }
}

fn raw_parent_hwnd<W: HasWindowHandle>(parent: &W) -> Option<isize> {
    match parent.window_handle().ok()?.as_raw() {
        wry::raw_window_handle::RawWindowHandle::Win32(handle) => Some(handle.hwnd.get()),
        _ => None,
    }
}

/// At most one keyboard hand-off to the Studio per tab in this window, so a
/// page cannot keep stealing focus by posting picks in a loop.
const FOCUS_HANDOFF_MIN_INTERVAL_MS: u64 = 750;

fn focus_handoff_allowed(last_ms: &std::sync::atomic::AtomicU64) -> bool {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0);
    let previous = last_ms.load(Ordering::Acquire);
    if previous != 0 && now.saturating_sub(previous) < FOCUS_HANDOFF_MIN_INTERVAL_MS {
        return false;
    }
    last_ms
        .compare_exchange(previous, now.max(1), Ordering::AcqRel, Ordering::Acquire)
        .is_ok()
}

pub type UserBrowserEventSink = Arc<dyn Fn(UserBrowserEvent) + Send + Sync>;
pub type UserBrowserOpenUrlSink = Arc<dyn Fn(serde_json::Value) + Send + Sync>;

#[derive(Clone)]
pub struct UserBrowserEventSinks {
    lifecycle: UserBrowserEventSink,
    open_url: UserBrowserOpenUrlSink,
}

impl UserBrowserEventSinks {
    pub fn new(lifecycle: UserBrowserEventSink, open_url: UserBrowserOpenUrlSink) -> Self {
        Self {
            lifecycle,
            open_url,
        }
    }

    pub fn silent() -> Self {
        Self::new(Arc::new(|_| {}), Arc::new(|_| {}))
    }

    fn emit(&self, event: UserBrowserEvent) {
        (self.lifecycle)(event);
    }

    fn route_open_url(&self, tab_id: &str, url: String) {
        (self.open_url)(json!({ "url": url }));
        self.emit(UserBrowserEvent::OpenUrlRequested {
            tab_id: tab_id.to_owned(),
            url,
        });
    }
}

fn dispatch_popup(tab_id: &str, url: &str, sinks: &UserBrowserEventSinks) {
    sinks.emit(UserBrowserEvent::PopupDenied {
        tab_id: tab_id.to_owned(),
        url: url.to_owned(),
    });
    if let Some(open_url) = PopupPlan::for_url(url).open_url {
        sinks.route_open_url(tab_id, open_url);
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct LifecycleState {
    profile: WorkspaceProfile,
    bounds: BrowserBounds,
    visible: bool,
    /// The conversation the tab belongs to (owner, 12 Oct 2026; see `owner.rs`).
    owner: Option<String>,
}

#[derive(Default)]
struct LifecycleIndex {
    tabs: BTreeMap<String, LifecycleState>,
}

impl LifecycleIndex {
    fn insert(
        &mut self,
        tab_id: &str,
        profile: WorkspaceProfile,
        bounds: BrowserBounds,
        visible: bool,
        owner: Option<String>,
    ) -> Result<(), UserBrowserError> {
        if !is_tab_id(tab_id) {
            return Err(UserBrowserError::TabIdInvalid);
        }
        if self.tabs.contains_key(tab_id) {
            return Err(UserBrowserError::TabAlreadyExists);
        }
        self.tabs.insert(
            tab_id.to_owned(),
            LifecycleState {
                profile,
                bounds,
                visible,
                owner,
            },
        );
        Ok(())
    }

    #[cfg(test)]
    fn state(&self, tab_id: &str) -> Option<&LifecycleState> {
        self.tabs.get(tab_id)
    }

    fn update_bounds(
        &mut self,
        tab_id: &str,
        bounds: BrowserBounds,
    ) -> Result<(), UserBrowserError> {
        let state = self
            .tabs
            .get_mut(tab_id)
            .ok_or(UserBrowserError::TabNotFound)?;
        state.bounds = bounds;
        Ok(())
    }

    fn set_visible(&mut self, tab_id: &str, visible: bool) -> Result<(), UserBrowserError> {
        let state = self
            .tabs
            .get_mut(tab_id)
            .ok_or(UserBrowserError::TabNotFound)?;
        state.visible = visible;
        Ok(())
    }

    fn remove(&mut self, tab_id: &str) -> Result<LifecycleState, UserBrowserError> {
        self.tabs
            .remove(tab_id)
            .ok_or(UserBrowserError::TabNotFound)
    }
}

pub struct CreateUserBrowser<'a> {
    pub tab_id: &'a str,
    pub workspace_id: &'a str,
    pub url: &'a str,
    pub bounds: BrowserBounds,
    pub visible: bool,
    /// Owner, 12 Oct 2026: the conversation the tab belongs to (`owner.rs`).
    pub owner: Option<&'a str>,
    /// Lot G — G3 (N1): the profile's settings file, read by the tab's
    /// download handler (Settings > Browser > Downloads).
    pub settings_path: &'a Path,
}

struct ManagedWebView {
    webview: WebView,
    sinks: UserBrowserEventSinks,
    agent_key: String,
    agent_generation: Arc<AtomicU64>,
    agent_snapshot: Option<(String, u64)>,
    /// Whether the tab is on screen, shared with its message handler: only the
    /// tab the person is looking at may hand the keyboard to the Studio.
    visible: Arc<AtomicBool>,
    /// Lot E — E5 (Q89): the Studio window that hosts the tab. A minimized
    /// window paints nothing, so a screenshot is refused up front.
    parent_hwnd: Option<isize>,
    /// Owner, 12 Oct 2026: a hidden tab of a run's own is revealed off screen to be pictured.
    reveal: Rc<capture::OffscreenReveal>,
    /// f40: the project's profile folder, where its session cookies are kept.
    data_directory: PathBuf,
}

/// Drain the native child registry and its corresponding lifecycle records as
/// one operation. The generic value keeps this cleanup rule unit-testable
/// without creating a real WebView2 child window in the test process.
fn close_registered_tabs<T>(
    views: &mut BTreeMap<String, T>,
    index: &mut LifecycleIndex,
    mut on_close: impl FnMut(String, T),
) {
    let registered = std::mem::take(views);
    for (tab_id, view) in registered {
        let _ = index.remove(&tab_id);
        on_close(tab_id, view);
    }
    index.tabs.clear();
}

/// Main-thread owner of every raw Wry child WebView. `Rc` in the marker makes
/// this deliberately `!Send + !Sync`; the adapter must marshal calls onto the
/// Tauri UI thread rather than moving WebView2 COM controllers to a worker.
pub struct UserBrowserWebViews {
    views: BTreeMap<String, ManagedWebView>,
    index: LifecycleIndex,
    _main_thread_only: PhantomData<Rc<()>>,
}

impl Default for UserBrowserWebViews {
    fn default() -> Self {
        Self {
            views: BTreeMap::new(),
            index: LifecycleIndex::default(),
            _main_thread_only: PhantomData,
        }
    }
}

impl UserBrowserWebViews {
    pub fn create<W: HasWindowHandle>(
        &mut self,
        parent: &W,
        user_data_path: &Path,
        request: CreateUserBrowser<'_>,
        sinks: UserBrowserEventSinks,
    ) -> Result<WorkspaceProfile, UserBrowserError> {
        if !is_tab_id(request.tab_id) || request.owner.is_some_and(|owner| !is_tab_id(owner)) {
            return Err(UserBrowserError::TabIdInvalid);
        }
        if self.views.contains_key(request.tab_id) {
            return Err(UserBrowserError::TabAlreadyExists);
        }
        if !is_guest_navigation_allowed(request.url) {
            return Err(UserBrowserError::UrlDenied);
        }
        let initial_bounds = native_bounds(request.bounds)?;
        let profile = WorkspaceProfile::for_tab(user_data_path, request.workspace_id, request.tab_id)?;
        let mut context = WebContext::new(Some(profile.data_directory.clone()));

        let load_tab = request.tab_id.to_owned();
        let load_sinks = sinks.clone();
        let committed_guest = Arc::new(AtomicBool::new(false));
        let ipc_tab = request.tab_id.to_owned();
        let ipc_sinks = sinks.clone();
        let visible = Arc::new(AtomicBool::new(request.visible));
        let ipc_visible = Arc::clone(&visible);
        let ipc_parent_hwnd = raw_parent_hwnd(parent);
        let ipc_last_focus_handoff = std::sync::atomic::AtomicU64::new(0);
        let parent_hwnd = ipc_parent_hwnd;
        let agent_generation = Arc::new(AtomicU64::new(0));
        let load_generation = Arc::clone(&agent_generation);
        // Lot G — G3 (N1): the page the tab is on, which a download is judged
        // by, and the handler that applies Settings > Browser > Downloads.
        // Without it Wry accepts every file into WebView2's default folder.
        let page_url = Arc::new(std::sync::Mutex::new(String::new()));
        let load_page_url = Arc::clone(&page_url);
        let history_page_url = Arc::clone(&page_url);
        // Owner, 12 Oct 2026: a page's title reaches the history, named with the page the tab is on.
        let (title_page_url, title_tab, title_sinks) = (Arc::clone(&page_url), request.tab_id.to_owned(), sinks.clone());
        let download_tab = request.tab_id.to_owned();
        let download_sinks = sinks.clone();
        let download_handler = super::user_browser_downloads::download_started_handler(
            request.settings_path.to_path_buf(),
            page_url,
            download_refusal_callback(download_tab, download_sinks),
        );

        // `about:blank` is the only document loaded before the explicit
        // PermissionRequested handler below is installed. The requested URL is
        // navigated only after that hook exists, removing the creation race.
        let webview = WebViewBuilder::new_with_web_context(&mut context)
            .with_url(BOOTSTRAP_URL)
            .with_bounds(initial_bounds)
            .with_visible(false)
            .with_clipboard(false)
            .with_initialization_script(INSPECTOR_RELAY_SCRIPT)
            .with_ipc_handler(move |request| {
                if let Some(payload) = parse_inspector_ipc_message(request.body()) {
                    // Before the frame reaches the renderer: by the time the
                    // composer opens and focuses its text box, the Studio
                    // window already holds the keyboard (D6).
                    if inspector_frame_hands_focus_to_studio(&payload)
                        && ipc_visible.load(Ordering::Acquire)
                        && focus_handoff_allowed(&ipc_last_focus_handoff)
                    {
                        if let Some(parent_hwnd) = ipc_parent_hwnd {
                            hand_focus_to_studio(parent_hwnd);
                        }
                    }
                    ipc_sinks.emit(UserBrowserEvent::Inspector {
                        tab_id: ipc_tab.clone(),
                        payload,
                    });
                }
            })
            .with_download_started_handler(download_handler) // Lot G — G3 (N1)
            .with_document_title_changed_handler(move |title| {
                let url = title_page_url.lock().map(|current| current.clone()).unwrap_or_default();
                if let Some(event) = title_changed_event(&title_tab, &url, &title) {
                    title_sinks.emit(event);
                }
            })
            .with_on_page_load_handler(move |event, url| {
                if matches!(event, PageLoadEvent::Started) { load_generation.fetch_add(1, Ordering::AcqRel); }
                if let Ok(mut current) = load_page_url.lock() { current.clone_from(&url); } // Lot G — G3 (N1)
                if !admit_user_browser_load_event(&event, &url, &committed_guest) {
                    return;
                }
                let event = match event {
                    PageLoadEvent::Started => UserBrowserEvent::LoadStarted {
                        tab_id: load_tab.clone(),
                        url,
                    },
                    PageLoadEvent::Finished => UserBrowserEvent::LoadFinished {
                        tab_id: load_tab.clone(),
                        url,
                    },
                };
                load_sinks.emit(event);
            })
            .build_as_child(parent)
            .map_err(|error| UserBrowserError::WebView(error.to_string()))?;

        install_security_handlers(&webview, request.tab_id, sinks.clone())?;
        install_history_handlers(&webview, request.tab_id, sinks.clone(), Arc::clone(&agent_generation), history_page_url)?;
        session_cookies::restore(&webview, &profile.data_directory); // f40, before the first page
        session_cookies::remember_after_each_page(&webview.webview(), &profile.data_directory)
            .map_err(|error| UserBrowserError::SecurityHook(error.to_string()))?;
        if request.url != BOOTSTRAP_URL {
            webview
                .load_url(request.url)
                .map_err(|error| UserBrowserError::WebView(error.to_string()))?;
        }
        webview
            .set_visible(request.visible)
            .map_err(|error| UserBrowserError::WebView(error.to_string()))?;

        update_memory_target(&webview, true, request.visible);
        self.index.insert(
            request.tab_id,
            profile.clone(),
            request.bounds,
            request.visible,
            request.owner.map(str::to_owned),
        )?;
        self.views.insert(
            request.tab_id.to_owned(),
            ManagedWebView {
                webview,
                sinks: sinks.clone(),
                agent_key: format!("__codevalanche_agent_{}", uuid::Uuid::new_v4().simple()),
                agent_generation,
                agent_snapshot: None,
                visible,
                parent_hwnd,
                reveal: Rc::default(),
                data_directory: profile.data_directory.clone(),
            },
        );
        sinks.emit(UserBrowserEvent::Created {
            tab_id: request.tab_id.to_owned(),
            workspace_digest: profile.digest.clone(),
        });
        Ok(profile)
    }

    pub fn navigate(&self, tab_id: &str, url: &str) -> Result<(), UserBrowserError> {
        let managed = self
            .views
            .get(tab_id)
            .ok_or(UserBrowserError::TabNotFound)?;
        if !is_guest_navigation_allowed(url) {
            managed.sinks.emit(UserBrowserEvent::NavigationDenied {
                tab_id: tab_id.to_owned(),
                url: url.to_owned(),
            });
            return Err(UserBrowserError::UrlDenied);
        }
        managed
            .webview
            .load_url(url)
            .map_err(|error| UserBrowserError::WebView(error.to_string()))
    }

    pub fn traverse_history(&self, tab_id: &str, direction: &str) -> Result<(), UserBrowserError> {
        let managed = self.views.get(tab_id).ok_or(UserBrowserError::TabNotFound)?;
        traverse_native_history(&managed.webview.webview(), direction)
    }

    /// Runs a script the Studio wrote in one of its own tabs. This is how the
    /// annotation overlay reaches a page that no preview proxy injected it
    /// into; the script answers through the relay installed at creation.
    pub fn eval_script(&self, tab_id: &str, script: &str) -> Result<(), UserBrowserError> {
        let managed = self
            .views
            .get(tab_id)
            .ok_or(UserBrowserError::TabNotFound)?;
        managed
            .webview
            .evaluate_script(script)
            .map_err(|error| UserBrowserError::WebView(error.to_string()))
    }

    pub fn agent(
        &mut self,
        user_data_path: &Path,
        request: &Value,
        cancelled: Arc<AtomicBool>,
        deadline_ms: u64,
        callback: impl Fn(Value) + Send + 'static,
    ) -> Result<(), &'static str> {
        if cancelled.load(Ordering::Acquire) { return Err("user_browser_agent_timeout"); }
        let workspace_id = request.get("workspaceId").and_then(Value::as_str).ok_or("user_browser_workspace_id_invalid")?;
        let profile = WorkspaceProfile::derive(user_data_path, workspace_id).map_err(|_| "user_browser_workspace_id_invalid")?;
        let action = request.get("action").and_then(Value::as_str).ok_or("user_browser_agent_action_invalid")?;
        let owner = owner::request_owner(request)?; // Owner, 12 Oct 2026: that conversation's tabs, hidden ones too
        if action == "list" {
            let mut tabs = Vec::new();
            for (tab_id, state) in &self.index.tabs {
                if !owner::sees(state, &profile.digest, owner) { continue; }
                let managed = self.views.get(tab_id).ok_or("user_browser_tab_not_found")?;
                let url = managed.webview.url().map_err(|_| "user_browser_operation_failed")?;
                tabs.push(json!({ "tabId": tab_id, "url": url, "visible": state.visible }));
            }
            // Lot E — E5 (Q89): every WebView2 tab can be pictured
            // (`capture_visible_tab`). RETIRED HERE: `false`, hard-coded, which
            // kept `browser_screenshot` from ever being offered to an agent.
            callback(json!({ "ok": true, "result": { "tabs": tabs, "screenshotSupported": true } }));
            return Ok(());
        }
        let tab_id = request.get("tabId").and_then(Value::as_str).ok_or("user_browser_tab_id_invalid")?;
        self.index.agent_tab(tab_id, &profile.digest, owner)?;
        let managed = self.views.get_mut(tab_id).ok_or("user_browser_tab_not_found")?;
        if let Some(expected) = request.get("expectedUrl").and_then(Value::as_str) {
            if managed.webview.url().map_err(|_| "user_browser_operation_failed")? != expected {
                return Err("user_browser_agent_site_changed");
            }
        }
        // Lot E — E5 (Q89): after the same gates as a snapshot — this workspace's
        // tab, on screen, still on the page the person allowed.
        if action == "screenshot" {
            let expected_url = request.get("expectedUrl").and_then(Value::as_str).map(str::to_owned);
            return capture_visible_tab(managed, tab_id, expected_url, owner.is_some(), cancelled, callback);
        }
        if action == "overlay" { return overlay::paint(&managed.webview, request, callback); }
        // #165: navigate and history move the tab itself, after the same gates; a move consumes the snapshot.
        if matches!(action, "navigate" | "history") {
            let moved = agent_tab_move(&managed.webview, request)?;
            if moved { managed.agent_snapshot = None; }
            callback(json!({ "ok": true, "result": { "action": action, "moved": moved } }));
            return Ok(());
        }
        let generation = managed.agent_generation.load(Ordering::Acquire);
        let snapshot_id = if action == "snapshot" {
            let id = uuid::Uuid::new_v4().to_string();
            managed.agent_snapshot = Some((id.clone(), generation));
            id
        } else if matches!(action, "scroll" | "press") {
            // #165: no element ref. A key may change the page, so it consumes the snapshot; a scroll moves no element.
            if action == "press" { managed.agent_snapshot = None; }
            String::new()
        } else {
            let id = request.get("snapshotId").and_then(Value::as_str).ok_or("user_browser_agent_snapshot_stale")?;
            if !managed.agent_snapshot.as_ref().is_some_and(|(current, revision)| current == id && *revision == generation) {
                return Err("user_browser_agent_snapshot_stale");
            }
            managed.agent_snapshot = None;
            id.to_owned()
        };
        let payload = json!({
            "action": action, "snapshotId": snapshot_id,
            "ref": request.get("ref"), "text": request.get("text"),
            "direction": request.get("direction"), "amount": request.get("amount"), "key": request.get("key"),
            "agentKey": managed.agent_key, "deadlineMs": deadline_ms,
            "expectedUrl": request.get("expectedUrl"),
        });
        let script = include_str!("user_browser_agent.js").replace("__REQUEST__", &payload.to_string());
        let current_generation = Arc::clone(&managed.agent_generation);
        let is_snapshot = action == "snapshot";
        managed.webview.evaluate_script_with_callback(&script, move |raw| {
            if cancelled.load(Ordering::Acquire) { return; }
            if is_snapshot && current_generation.load(Ordering::Acquire) != generation {
                callback(json!({ "ok": false, "error": "user_browser_agent_snapshot_stale" }));
                return;
            }
            let value = if raw.len() <= 512 * 1024 { serde_json::from_str::<Value>(&raw).ok() } else { None };
            callback(value.unwrap_or_else(|| json!({ "ok": false, "error": "user_browser_agent_evaluation_failed" })));
        }).map_err(|_| "user_browser_agent_evaluation_failed")
    }

    pub fn set_bounds(
        &mut self,
        tab_id: &str,
        bounds: BrowserBounds,
    ) -> Result<(), UserBrowserError> {
        let managed = self
            .views
            .get(tab_id)
            .ok_or(UserBrowserError::TabNotFound)?;
        let wry_bounds = native_bounds(bounds)?;
        managed
            .webview
            .set_bounds(wry_bounds)
            .map_err(|error| UserBrowserError::WebView(error.to_string()))?;
        managed.sinks.emit(UserBrowserEvent::BoundsChanged {
            tab_id: tab_id.to_owned(),
            bounds,
        });
        self.index.update_bounds(tab_id, bounds)
    }

    pub fn show(&mut self, tab_id: &str) -> Result<(), UserBrowserError> {
        self.set_visibility(tab_id, true)
    }

    pub fn hide(&mut self, tab_id: &str) -> Result<(), UserBrowserError> {
        self.set_visibility(tab_id, false)
    }

    fn set_visibility(&mut self, tab_id: &str, visible: bool) -> Result<(), UserBrowserError> {
        let managed = self
            .views
            .get(tab_id)
            .ok_or(UserBrowserError::TabNotFound)?;
        managed
            .webview
            .set_visible(visible)
            .map_err(|error| UserBrowserError::WebView(error.to_string()))?;
        let previous = managed.visible.swap(visible, Ordering::AcqRel);
        update_memory_target(&managed.webview, previous, visible);
        if !visible {
            session_cookies::remember(&managed.webview.webview(), &managed.data_directory); // f40
        }
        managed.sinks.emit(UserBrowserEvent::VisibilityChanged {
            tab_id: tab_id.to_owned(),
            visible,
        });
        self.index.set_visible(tab_id, visible)
    }

    pub fn close(&mut self, tab_id: &str) -> Result<(), UserBrowserError> {
        let managed = self
            .views
            .remove(tab_id)
            .ok_or(UserBrowserError::TabNotFound)?;
        retire_capture_visibility(&managed.visible, &managed.agent_generation);
        self.index.remove(tab_id)?;
        let sinks = managed.sinks.clone();
        session_cookies::remember(&managed.webview.webview(), &managed.data_directory); // f40
        drop(managed); // Wry closes the controller and destroys its child HWND.
        sinks.emit(UserBrowserEvent::Closed {
            tab_id: tab_id.to_owned(),
        });
        Ok(())
    }

    pub fn close_all(&mut self) {
        close_registered_tabs(&mut self.views, &mut self.index, |tab_id, managed| {
            let sinks = managed.sinks.clone();
            retire_capture_visibility(&managed.visible, &managed.agent_generation);
            session_cookies::remember(&managed.webview.webview(), &managed.data_directory); // f40
            drop(managed); // Wry closes the controller and destroys its child HWND.
            sinks.emit(UserBrowserEvent::Closed { tab_id });
        });
    }

    pub fn contains(&self, tab_id: &str) -> bool {
        self.views.contains_key(tab_id)
    }
}

/// Let WebView2 trim a hidden tab without suspending its JS or disrupting the agent.
/// Older runtimes simply retain their normal memory policy.
fn update_memory_target(view: &WebView, previous: bool, visible: bool) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW as LOW,
        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL as NORMAL,
    };
    if previous != visible {
        if let Ok(core) = view.webview().cast::<ICoreWebView2_19>() {
            // SAFETY: the live child WebView and COM interface belong to this UI thread.
            let _ = unsafe { core.SetMemoryUsageTargetLevel(if visible { NORMAL } else { LOW }) };
        }
    }
}

fn current_source(core: &ICoreWebView2) -> Option<String> {
    let mut uri = PWSTR::null();
    // SAFETY: an out-pointer to a local; `take_webview2_string` frees it.
    unsafe { core.Source(&mut uri) }.ok()?;
    take_webview2_string(uri).ok()
}

fn window_is_minimized(hwnd: isize) -> bool {
    // SAFETY: a plain query about a window handle; a stale handle answers 0.
    unsafe { windows_sys::Win32::UI::WindowsAndMessaging::IsIconic(hwnd as windows_sys::Win32::Foundation::HWND) != 0 }
}

fn install_security_handlers(
    webview: &WebView,
    tab_id: &str,
    sinks: UserBrowserEventSinks,
) -> Result<(), UserBrowserError> {
    install_top_level_navigation_denial(webview, tab_id, sinks.clone())?;
    install_frame_navigation_denial(webview, tab_id, sinks.clone())?;
    install_popup_denial(webview, tab_id, sinks.clone())?;
    install_external_uri_denial(webview, tab_id, sinks.clone())?;
    install_permission_denial(webview, tab_id, sinks)
}

fn install_top_level_navigation_denial(
    webview: &WebView,
    tab_id: &str,
    sinks: UserBrowserEventSinks,
) -> Result<(), UserBrowserError> {
    let core = webview.webview();
    let tab_id = tab_id.to_owned();
    let mut token = 0i64;
    // SAFETY: The core belongs to this live webview on its UI thread. WebView2 retains the
    // owned handler; token and event-output locals are valid for their calls.
    unsafe {
        core.add_NavigationStarting(
            &NavigationStartingEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else {
                    return Ok(());
                };
                args.SetCancel(true)?;
                match navigation_uri(&args) {
                    Ok(url)
                        if navigation_decision_after_read(Ok::<_, ()>(url.clone()))
                            == NavigationDecision::Allow =>
                    {
                        args.SetCancel(false)?;
                    }
                    Ok(url) => sinks.emit(UserBrowserEvent::NavigationDenied {
                        tab_id: tab_id.clone(),
                        url,
                    }),
                    Err(_) => {}
                }
                Ok(())
            })),
            &mut token,
        )
        .map_err(|error| UserBrowserError::SecurityHook(error.to_string()))?;
    }
    Ok(())
}

fn install_frame_navigation_denial(
    webview: &WebView,
    tab_id: &str,
    sinks: UserBrowserEventSinks,
) -> Result<(), UserBrowserError> {
    let core = webview.webview();
    let tab_id = tab_id.to_owned();
    let mut token = 0i64;
    // SAFETY: The live core and callback run on the webview's UI thread. The owned handler
    // is retained by WebView2 and token is a writable local.
    unsafe {
        core.add_FrameNavigationStarting(
            &NavigationStartingEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else {
                    return Ok(());
                };
                args.SetCancel(true)?;
                match navigation_uri(&args) {
                    Ok(url)
                        if navigation_decision_after_read(Ok::<_, ()>(url.clone()))
                            == NavigationDecision::Allow =>
                    {
                        args.SetCancel(false)?;
                    }
                    Ok(url) => sinks.emit(UserBrowserEvent::NavigationDenied {
                        tab_id: tab_id.clone(),
                        url,
                    }),
                    Err(_) => {}
                }
                Ok(())
            })),
            &mut token,
        )
        .map_err(|error| UserBrowserError::SecurityHook(error.to_string()))?;
    }
    Ok(())
}

fn install_popup_denial(
    webview: &WebView,
    tab_id: &str,
    sinks: UserBrowserEventSinks,
) -> Result<(), UserBrowserError> {
    let core = webview.webview();
    let tab_id = tab_id.to_owned();
    let mut token = 0i64;
    // SAFETY: The live core and event arguments are used on the webview's UI thread;
    // WebView2 retains the owned handler and writes a local token.
    unsafe {
        core.add_NewWindowRequested(
            &NewWindowRequestedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else {
                    return Ok(());
                };
                let url = new_window_uri(&args).unwrap_or_default();
                let (frame_name, has_features) = new_window_shape(&args);
                if opens_as_native_popup(PopupIntent { url: &url, frame_name: &frame_name, has_features }) {
                    // Wry's own handler, which runs first, marked it handled
                    // (denied); WebView2 opens it as its own window instead.
                    args.SetHandled(false)?;
                    return Ok(());
                }
                args.SetHandled(true)?;
                if !url.is_empty() {
                    dispatch_popup(&tab_id, &url, &sinks);
                }
                Ok(())
            })),
            &mut token,
        )
        .map_err(|error| UserBrowserError::SecurityHook(error.to_string()))?;
    }
    Ok(())
}

fn install_external_uri_denial(
    webview: &WebView,
    tab_id: &str,
    sinks: UserBrowserEventSinks,
) -> Result<(), UserBrowserError> {
    let core = webview.webview();
    let core18 = core
        .cast::<ICoreWebView2_18>()
        .map_err(|error| UserBrowserError::SecurityHook(error.to_string()))?;
    let tab_id = tab_id.to_owned();
    let mut token = 0i64;
    // SAFETY: core18 is a successfully queried interface on the webview's UI thread. The
    // retained handler owns its captures and token is writable.
    unsafe {
        core18
            .add_LaunchingExternalUriScheme(
                &LaunchingExternalUriSchemeEventHandler::create(Box::new(move |_, args| {
                    let Some(args) = args else {
                        return Ok(());
                    };
                    args.SetCancel(true)?;
                    if let Ok(url) = external_uri(&args) {
                        if external_uri_decision(&url) == NavigationDecision::Deny {
                            sinks.emit(UserBrowserEvent::NavigationDenied {
                                tab_id: tab_id.clone(),
                                url,
                            });
                        }
                    }
                    Ok(())
                })),
                &mut token,
            )
            .map_err(|error| UserBrowserError::SecurityHook(error.to_string()))?;
    }
    Ok(())
}

fn install_permission_denial(
    webview: &WebView,
    tab_id: &str,
    sinks: UserBrowserEventSinks,
) -> Result<(), UserBrowserError> {
    let core = webview.webview();
    let tab_id = tab_id.to_owned();
    let mut token = 0i64;
    // SAFETY: The live core and callback run on the webview's UI thread. Handler captures
    // are owned, token and permission-kind outputs are locals.
    unsafe {
        core.add_PermissionRequested(
            &PermissionRequestedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else {
                    return Ok(());
                };
                args.SetState(COREWEBVIEW2_PERMISSION_STATE_DENY)?;
                let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
                if !permission_denial_is_saved_in_profile() {
                    if let Ok(args3) = args.cast::<ICoreWebView2PermissionRequestedEventArgs3>() {
                        let _ = args3.SetSavesInProfile(false);
                    }
                }
                let permission_kind = args.PermissionKind(&mut kind).map_or(-1, |_| kind.0);
                debug_assert_eq!(
                    permission_decision_for_user_browser(permission_kind),
                    PermissionDecision::Deny
                );
                sinks.emit(UserBrowserEvent::PermissionDenied {
                    tab_id: tab_id.clone(),
                    permission_kind,
                });
                Ok(())
            })),
            &mut token,
        )
        .map_err(|error| UserBrowserError::PermissionHook(error.to_string()))?;
    }
    Ok(())
}

fn navigation_uri(args: &ICoreWebView2NavigationStartingEventArgs) -> windows_core::Result<String> {
    let mut uri = PWSTR::null();
    // SAFETY: The event interface is live on its callback thread; uri is writable and the
    // returned COM allocation is consumed below.
    unsafe { args.Uri(&mut uri)? };
    take_webview2_string(uri)
}

fn external_uri(
    args: &ICoreWebView2LaunchingExternalUriSchemeEventArgs,
) -> windows_core::Result<String> {
    let mut uri = PWSTR::null();
    // SAFETY: The event interface is live on its callback thread; uri is writable and the
    // returned COM allocation is consumed below.
    unsafe { args.Uri(&mut uri)? };
    take_webview2_string(uri)
}

/// The target name and whether a size or place was asked for.
fn new_window_shape(args: &ICoreWebView2NewWindowRequestedEventArgs) -> (String, bool) {
    // SAFETY: The event interface is live on its callback thread; every
    // out-parameter is a local, and the name string is freed by its reader.
    let has_features = unsafe {
        args.WindowFeatures().is_ok_and(|features| {
            let (mut size, mut position) = (false.into(), false.into());
            let _ = features.HasSize(&mut size);
            let _ = features.HasPosition(&mut position);
            windows_core::BOOL::as_bool(size) || windows_core::BOOL::as_bool(position)
        })
    };
    let named = args.cast::<ICoreWebView2NewWindowRequestedEventArgs2>().ok().and_then(|args| {
        let mut name = PWSTR::null();
        // SAFETY: as above; the returned COM string is consumed below.
        unsafe { args.Name(&mut name).ok()? };
        take_webview2_string(name).ok()
    });
    (named.unwrap_or_default(), has_features)
}

fn new_window_uri(args: &ICoreWebView2NewWindowRequestedEventArgs) -> windows_core::Result<String> {
    let mut uri = PWSTR::null();
    // SAFETY: The event interface is live on its callback thread; uri is writable and the
    // returned COM allocation is consumed below.
    unsafe { args.Uri(&mut uri)? };
    take_webview2_string(uri)
}

fn take_webview2_string(value: PWSTR) -> windows_core::Result<String> {
    // SAFETY: All callers pass only the NUL-terminated PWSTR returned by a successful
    // WebView2 string getter; it remains allocated until freed below.
    let text = unsafe { value.to_string() };
    // SAFETY: The getter allocated value with the COM task allocator; free it once after
    // copying, including when UTF-16 conversion fails.
    unsafe { CoTaskMemFree(value.0.cast()) };
    Ok(text?)
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use serde_json::json;

    use super::*;

    #[test]
    fn workspace_profiles_are_stable_and_isolated() {
        let root = Path::new(r"C:\profile");
        let first = WorkspaceProfile::derive(root, "workspace-alpha").expect("first profile");
        let repeated = WorkspaceProfile::derive(root, "workspace-alpha").expect("repeated profile");
        let second = WorkspaceProfile::derive(root, "workspace-beta").expect("second profile");

        assert_eq!(first, repeated);
        assert_eq!(first.digest, "a0ba8c07d0462e6b");
        assert_eq!(first.label, "user-browser-a0ba8c07d0462e6b");
        assert_eq!(
            first.partition,
            "persist:codevalanche-browser-a0ba8c07d0462e6b"
        );
        assert_eq!(
            first.data_directory,
            root.join("webview2").join("user-browser-a0ba8c07d0462e6b")
        );
        assert_eq!(second.digest, "231ac57e9edaa387");
        assert_ne!(first.data_directory, second.data_directory);
        assert_ne!(first.partition, second.partition);
    }

    #[test]
    fn workspace_profiles_refuse_ids_the_adapter_refuses() {
        let root = Path::new(r"C:\profile");
        for hostile in [
            "",
            " workspace-alpha",
            "workspace-alpha ",
            "workspace/alpha",
            "workspace\\alpha",
            "workspace alpha",
        ] {
            assert_eq!(
                WorkspaceProfile::derive(root, hostile),
                Err(UserBrowserError::WorkspaceIdInvalid),
                "accepted {hostile:?}"
            );
        }
        assert_eq!(
            WorkspaceProfile::derive(root, &"w".repeat(161)),
            Err(UserBrowserError::WorkspaceIdInvalid)
        );
    }

    #[test]
    fn agent_actions_require_the_owning_workspace_and_a_visible_tab() {
        let owner = WorkspaceProfile::derive(Path::new(r"C:\fixture"), "workspace-a").unwrap();
        let other = WorkspaceProfile::derive(Path::new(r"C:\fixture"), "workspace-b").unwrap();
        let mut index = LifecycleIndex::default();
        index.insert("tab-a", owner.clone(), BrowserBounds::new(0, 0, 800, 600).unwrap(), true, None).unwrap();
        assert!(index.agent_tab("tab-a", &owner.digest, None).is_ok());
        assert_eq!(index.agent_tab("tab-a", &other.digest, None).err(), Some("user_browser_agent_workspace_mismatch"));
        index.set_visible("tab-a", false).unwrap();
        assert_eq!(index.agent_tab("tab-a", &owner.digest, None).err(), Some("user_browser_agent_tab_hidden"));
        assert_eq!(index.agent_tab("missing", &owner.digest, None).err(), Some("user_browser_tab_not_found"));
    }

    #[test]
    fn guest_navigation_and_popup_policy_is_closed() {
        for allowed in [
            "about:blank",
            "http://127.0.0.1:3000/",
            "https://example.com/path?q=1",
        ] {
            assert!(is_guest_navigation_allowed(allowed), "denied {allowed}");
        }
        for denied in [
            "",
            "file:///C:/Windows/System32/config/SAM",
            "javascript:alert(1)",
            "data:text/html,hello",
            "codevalanche://studio",
            "ftp://example.com/file",
            "https://",
        ] {
            assert!(!is_guest_navigation_allowed(denied), "allowed {denied}");
        }

        let routed = PopupPlan::for_url("https://example.com/new");
        assert!(routed.deny);
        assert_eq!(routed.open_url.as_deref(), Some("https://example.com/new"));

        // f40: sign-in popups open as their own window, keeping the opener;
        // a plain new-tab link stays a tab; nothing else gains a window.
        let popup = |url, frame_name, has_features| opens_as_native_popup(PopupIntent { url, frame_name, has_features });
        assert!(popup("about:blank", "", false), "an OAuth library's blank staging window");
        assert!(popup("https://example.com/auth", "", true), "window.open with a size");
        assert!(popup("https://example.com/auth", "signin", false), "a named window");
        assert!(popup("https://accounts.google.com/o/oauth2/v2/auth?x=1", "_blank", false));
        assert!(popup("https://github.com/login/oauth/authorize?client_id=1", "", false));
        assert!(!popup("https://github.com/owner/repo", "_blank", false), "an ordinary link is a tab");
        assert!(!popup("https://example.com/new", "_blank", false));
        assert!(!popup("https://example.com/new", "", false));
        assert!(!popup("file:///C:/secret.txt", "signin", true), "only web pages get a window");
        assert!(!popup("javascript:alert(1)", "", true));

        let local_file = PopupPlan::for_url("file:///C:/secret.txt");
        assert!(local_file.deny);
        assert_eq!(local_file.open_url, None);
    }

    #[test]
    fn browser_bounds_refuse_empty_or_unbounded_rectangles() {
        assert_eq!(
            BrowserBounds::new(12, 34, 900, 640).expect("bounds"),
            BrowserBounds {
                x: 12,
                y: 34,
                width: 900,
                height: 640,
            }
        );
        for hostile in [
            (0, 0, 0, 640),
            (0, 0, 900, 0),
            (-1, 0, 900, 640),
            (0, -1, 900, 640),
            (0, 0, 32_769, 640),
            (0, 0, 900, 32_769),
            (32_769, 0, 900, 640),
        ] {
            assert_eq!(
                BrowserBounds::new(hostile.0, hostile.1, hostile.2, hostile.3),
                Err(UserBrowserError::BoundsInvalid),
                "accepted {hostile:?}"
            );
        }
    }

    #[test]
    fn native_boundaries_revalidate_even_directly_constructed_invalid_bounds() {
        for bypass in [
            BrowserBounds {
                x: -1,
                y: 0,
                width: 800,
                height: 600,
            },
            BrowserBounds {
                x: 0,
                y: 0,
                width: 0,
                height: 600,
            },
            BrowserBounds {
                x: 32_769,
                y: 0,
                width: 800,
                height: 600,
            },
        ] {
            assert_eq!(native_bounds(bypass), Err(UserBrowserError::BoundsInvalid));
        }
    }

    #[test]
    fn navigation_read_failures_remain_denied_until_a_valid_web_url_is_inspected() {
        assert_eq!(
            navigation_decision_after_read(Ok::<String, ()>(
                "https://example.test/path".to_owned()
            )),
            NavigationDecision::Allow
        );
        assert_eq!(
            navigation_decision_after_read(Err::<String, ()>(())),
            NavigationDecision::Deny
        );
        assert_eq!(
            navigation_decision_after_read(Ok::<String, ()>("file:///C:/secret.txt".to_owned())),
            NavigationDecision::Deny
        );
    }

    #[test]
    fn lifecycle_index_never_rebinds_a_tab_to_another_workspace() {
        let root = Path::new(r"C:\profile");
        let first = WorkspaceProfile::derive(root, "workspace-alpha").expect("profile");
        let second = WorkspaceProfile::derive(root, "workspace-beta").expect("profile");
        let initial = BrowserBounds::new(0, 0, 800, 600).expect("bounds");
        let resized = BrowserBounds::new(8, 12, 1024, 720).expect("bounds");
        let mut index = LifecycleIndex::default();

        index
            .insert("tab-1", first.clone(), initial, false, None)
            .expect("insert");
        assert_eq!(
            index.insert("tab-1", second, initial, true, None),
            Err(UserBrowserError::TabAlreadyExists)
        );
        assert_eq!(index.state("tab-1").expect("state").profile, first);
        assert!(!index.state("tab-1").expect("state").visible);

        index.update_bounds("tab-1", resized).expect("resize");
        index.set_visible("tab-1", true).expect("show");
        assert_eq!(index.state("tab-1").expect("state").bounds, resized);
        assert!(index.state("tab-1").expect("state").visible);

        index.remove("tab-1").expect("close");
        assert_eq!(index.state("tab-1"), None);
        assert_eq!(
            index.set_visible("tab-1", false),
            Err(UserBrowserError::TabNotFound)
        );
    }

    #[test]
    fn events_are_tab_scoped_and_every_permission_kind_is_denied() {
        let event = UserBrowserEvent::PermissionDenied {
            tab_id: "tab-1".to_owned(),
            permission_kind: 6,
        };
        assert_eq!(
            serde_json::to_value(event).expect("event json"),
            json!({
                "type": "permissionDenied",
                "tabId": "tab-1",
                "permissionKind": 6,
            })
        );

        for raw_kind in -1..=14 {
            assert_eq!(
                permission_decision_for_user_browser(raw_kind),
                PermissionDecision::Deny
            );
        }
        assert_eq!(
            permission_decision_for_user_browser(i32::MAX),
            PermissionDecision::Deny
        );
        assert!(!permission_denial_is_saved_in_profile());
    }

    #[test]
    fn blocked_download_dispatches_a_distinct_refusal_event_to_its_tab_listener() {
        use std::sync::Mutex;

        let directory = tempfile::tempdir().expect("tempdir");
        let page_url = Arc::new(Mutex::new("https://files.example.test/".to_owned()));
        let events = Arc::new(Mutex::new(Vec::<UserBrowserEvent>::new()));
        let captured_events = Arc::clone(&events);
        let sinks = UserBrowserEventSinks::new(
            Arc::new(move |event| captured_events.lock().expect("event lock").push(event)),
            Arc::new(|_| {}),
        );
        let mut handler = crate::window::user_browser_downloads::download_started_handler(
            directory.path().join("missing-settings.json"),
            page_url,
            download_refusal_callback("tab-1".to_owned(), sinks),
        );
        let url = "https://cdn.example.test/report.csv?session_token=secret";
        let proposed = std::path::PathBuf::from(r"C:\Users\person\Downloads\report.csv");
        let mut actual_path = proposed.clone();

        assert!(!handler(url.to_owned(), &mut actual_path), "the Block policy remains a refusal");
        assert_eq!(actual_path, proposed, "the refusal leaves WebView2's target unchanged");
        let emitted = events.lock().expect("event lock");
        assert_eq!(emitted.as_slice(), &[UserBrowserEvent::DownloadRefused {
            tab_id: "tab-1".to_owned(),
            url: url.to_owned(),
        }]);
        let wire = serde_json::to_value(&emitted[0]).expect("serialize emitted event");
        assert_eq!(wire, json!({ "type": "downloadRefused", "tabId": "tab-1", "url": url }));
        crate::commands::user_browser::validate_event(&wire).expect("validate emitted event");
    }

    #[test]
    fn focus_hand_off_is_rate_limited() {
        let last = std::sync::atomic::AtomicU64::new(0);
        assert!(focus_handoff_allowed(&last));
        assert!(!focus_handoff_allowed(&last));
    }

    #[test]
    fn only_a_pick_or_a_pin_badge_hands_the_keyboard_to_the_studio() {
        // D6: after a pick the annotation composer opens in the Studio, so the
        // keyboard has to follow it out of the page.
        for handing in ["element_selected", "annotation_pin_clicked"] {
            let payload = json!({ "__codevalanchev2PreviewInspector": true, "type": handing, "evidence": {} });
            assert!(inspector_frame_hands_focus_to_studio(&payload), "{handing} must hand focus to the Studio");
        }
        // Everything else stays with the page: a hover, the page announcing
        // itself, crops, diagnostics, and anything without a type.
        for staying in [
            json!({ "type": "ready" }),
            json!({ "type": "element_hovered" }),
            json!({ "type": "selection_cleared" }),
            json!({ "type": "pin_screenshot", "requestId": "r", "pinId": "p", "dataUrl": null }),
            json!({ "type": "pin_screenshots_done", "requestId": "r" }),
            json!({ "type": "runtime_error", "message": "x" }),
            json!({ "type": 7 }),
            json!({}),
        ] {
            assert!(!inspector_frame_hands_focus_to_studio(&staying), "{staying} must not move focus");
        }
    }

    #[test]
    fn frame_and_external_navigation_are_fail_closed() {
        for allowed in [
            "about:blank",
            "http://localhost:3000/",
            "https://example.com/",
        ] {
            assert_eq!(
                frame_navigation_decision(allowed),
                NavigationDecision::Allow,
                "denied {allowed}"
            );
        }
        for denied in [
            "file:///C:/secret.txt",
            "javascript:alert(1)",
            "data:text/html,hello",
            "codevalanche://studio",
        ] {
            assert_eq!(
                frame_navigation_decision(denied),
                NavigationDecision::Deny,
                "allowed {denied}"
            );
            assert_eq!(
                external_uri_decision(denied),
                NavigationDecision::Deny,
                "launched {denied}"
            );
        }
    }

    #[test]
    fn every_popup_is_audited_as_denied_before_safe_targets_are_routed() {
        use std::sync::Mutex;

        let lifecycle = Arc::new(Mutex::new(Vec::new()));
        let open_urls = Arc::new(Mutex::new(Vec::new()));
        let lifecycle_capture = lifecycle.clone();
        let open_url_capture = open_urls.clone();
        let sinks = UserBrowserEventSinks::new(
            Arc::new(move |event| lifecycle_capture.lock().expect("events").push(event)),
            Arc::new(move |event| open_url_capture.lock().expect("urls").push(event)),
        );

        dispatch_popup("tab-1", "https://example.com/new", &sinks);

        assert_eq!(
            *lifecycle.lock().expect("events"),
            vec![
                UserBrowserEvent::PopupDenied {
                    tab_id: "tab-1".to_owned(),
                    url: "https://example.com/new".to_owned(),
                },
                UserBrowserEvent::OpenUrlRequested {
                    tab_id: "tab-1".to_owned(),
                    url: "https://example.com/new".to_owned(),
                },
            ]
        );
        assert_eq!(
            *open_urls.lock().expect("urls"),
            vec![json!({ "url": "https://example.com/new" })]
        );
    }

    /// Lot E — E5 (Q89): the tab list tells the Studio it can take pictures,
    /// which is what offers `browser_screenshot` to a run. Red before: `false`.
    #[test]
    fn the_agent_list_says_screenshots_are_supported() {
        let (answer, answered) = std::sync::mpsc::channel();
        let mut views = UserBrowserWebViews::default();
        views
            .agent(
                Path::new(r"C:\profile"),
                &json!({ "workspaceId": "workspace-alpha", "action": "list" }),
                Arc::new(AtomicBool::new(false)),
                0,
                move |value| {
                    let _ = answer.send(value);
                },
            )
            .expect("list");
        assert_eq!(
            answered.recv().expect("answer"),
            json!({ "ok": true, "result": { "tabs": [], "screenshotSupported": true } })
        );
    }

    /// A screenshot passes exactly the gates a snapshot does — this workspace's
    /// tab, on screen — and then goes to the capture. Red before: a visible tab
    /// of the workspace was answered `user_browser_agent_screenshot_unsupported`.
    #[test]
    fn a_screenshot_passes_the_snapshot_gates_and_then_goes_to_the_capture() {
        let root = Path::new(r"C:\profile");
        let owner = WorkspaceProfile::derive(root, "workspace-alpha").unwrap();
        let bounds = BrowserBounds::new(0, 0, 800, 600).unwrap();
        let mut views = UserBrowserWebViews::default();
        views.index.insert("tab-visible", owner.clone(), bounds, true, None).unwrap();
        views.index.insert("tab-hidden", owner, bounds, false, None).unwrap();
        let ask = |views: &mut UserBrowserWebViews, workspace: &str, tab: &str| {
            views.agent(
                root,
                &json!({ "workspaceId": workspace, "action": "screenshot", "tabId": tab }),
                Arc::new(AtomicBool::new(false)),
                0,
                |_| {},
            )
        };
        assert_eq!(ask(&mut views, "workspace-beta", "tab-visible"), Err("user_browser_agent_workspace_mismatch"));
        assert_eq!(ask(&mut views, "workspace-alpha", "tab-hidden"), Err("user_browser_agent_tab_hidden"));
        // Past every gate, the capture needs the tab's WebView, which this test never created.
        assert_eq!(ask(&mut views, "workspace-alpha", "tab-visible"), Err("user_browser_tab_not_found"));
    }

    #[test]
    fn close_all_cleanup_drains_every_registered_child_and_lifecycle_entry() {
        let root = Path::new(r"C:\\profile");
        let profile = WorkspaceProfile::derive(root, "workspace-alpha").expect("profile");
        let bounds = BrowserBounds::new(0, 0, 800, 600).expect("bounds");
        let mut index = LifecycleIndex::default();
        index
            .insert("tab-a", profile.clone(), bounds, true, None)
            .expect("first tab");
        index
            .insert("tab-b", profile, bounds, false, None)
            .expect("second tab");
        let mut views = BTreeMap::from([("tab-a".to_owned(), ()), ("tab-b".to_owned(), ())]);
        let mut closed = Vec::new();

        close_registered_tabs(&mut views, &mut index, |tab_id, ()| closed.push(tab_id));

        assert!(views.is_empty(), "all native children must be dropped");
        assert_eq!(index.state("tab-a"), None);
        assert_eq!(index.state("tab-b"), None);
        assert_eq!(closed, vec!["tab-a", "tab-b"]);
    }
}
