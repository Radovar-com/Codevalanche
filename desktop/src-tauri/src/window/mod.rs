//! Windows and chrome — the Tauri side of what `splash-window.cjs` and
//! `titlebar-chrome.cjs` did under Electron.
//!
//! THERE IS NO SPLASH ANY MORE, and the reason is measured rather than a taste
//! call. Both shells covered the boot's long pole — the Next sidecar starting
//! and answering `/api/health` — with a frameless, transparent card, because
//! the Studio window was not created until the runtime answered. Boot 4 creates
//! the window first, on `shell-assets/studio-skeleton.html`, so there is no
//! wait left to cover: three cold pairs put the Studio's own first frame at a
//! median 263 ms without a splash and 493 ms with one, the difference being the
//! splash's own webview, built on the main thread in front of it.
//!
//! What the splash used to carry now lives in three places that outlast it: the
//! skeleton is the first frame, `studio-fatal.html` is what a failed boot shows,
//! and `BootStage` phases are logged to `main.log` instead of drawn.
//!
//! CHROME PARITY IS HONEST ABOUT ITS GAP. `applyCodevalancheDesktopWindowMaterial`
//! does two different things: macOS vibrancy, and on Windows a background colour
//! plus `setTitleBarOverlay` for the native caption strip. Tauri has vibrancy
//! (`set_effects`) and background colour, but no equivalent of Electron's
//! `titleBarOverlay`. The plan is computed identically on every platform and
//! reported in the same `{ok, material, applied, skipped}` shape, so the missing
//! piece is a named `skipped` entry rather than a silent difference.

pub mod app_icon;
pub mod app_badge;
// Lot E — E5 (Q87): the Studio asks before a close stops running tasks.
pub mod close_gate;
pub mod computer_use_presence;
pub mod page_watchdog;
pub mod close_shutdown;
pub mod controls;
// The close hides the Studio first; on Linux GTK's hide must not be queued.
pub mod hide_now;
// A launch during the close opens the app again once the close completes (1.1.78.1).
pub mod reopen_after_close;
#[cfg(target_os = "windows")]
pub mod dialog_centring;
pub(crate) mod fatal_page;
#[cfg(target_os = "windows")]
pub mod focus_keeper;
pub mod placement;
pub mod shortcut_icon;
pub(crate) mod skeleton_controls;
// Lot E — E5 (Q90): every native dialog the shell opens is owned by the Studio window.
pub mod studio_dialog;
#[cfg(target_os = "windows")]
pub mod studio_placement;
#[cfg(target_os = "windows")]
pub mod studio_resize_keeper;
pub mod teardown;
#[cfg(all(test, target_os = "windows"))]
mod test_desktop;
#[cfg(target_os = "windows")]
pub mod user_browser_windows;
// Lot G — G3 (N1): Settings > Browser > Downloads for the native browser tab.
pub mod user_browser_downloads;
// Lot E — E5 (Q89): the agent's screenshot of a browser tab, bounded.
pub mod user_browser_screenshot;
#[cfg(target_os = "windows")]
pub mod microphone;
#[cfg(target_os = "windows")]
pub mod studio_autofill;
#[cfg(target_os = "windows")] mod page_process; // P28: a page process that dies leaves a black box.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

use tauri::webview::PageLoadEvent;
use tauri::{AppHandle, Runtime, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

// THE WEBVIEW2 IMPORTS WENT WITH THE SPLASH. `install_splash_webview2_network_guard`
// reached into the raw `ICoreWebView2` to answer 204 to every http(s) request the
// splash document made, because that document allowed inline script and a
// belt-and-braces guard was cheap. Neither surviving document can run a script
// (`script-src 'none'`, proved in a real engine by
// `tests/electron_parity.rs::the_shell_documents_let_no_injected_script_run_in_a_real_engine`),
// and the Studio window must reach the proxy, so a blanket network guard on it
// would be wrong rather than redundant. The isolation is the navigation policy,
// the one-shot document gates and the origin-bound capability.

/// The Studio's own dark page background; both themes pinned by `tests/electron_parity.rs`.
pub const CHROME_BACKGROUND: &str = "#07090b";
/// The reserved caption strip height Electron asks Windows for.
pub const TITLE_BAR_HEIGHT: u32 = 36;
/// Above this perceived luminance the caption symbols switch to the dark ink.
const SYMBOL_CONTRAST_THRESHOLD: u32 = 160;

const LIGHT_TITLE_BAR: (&str, &str) = ("#f7f9fa", "#101424");
const DARK_TITLE_BAR: (&str, &str) = (CHROME_BACKGROUND, "#dbe7ff");

/// The Studio window's fixed geometry, matching `buildCodevalancheDesktopBrowserWindowOptions`.
const STUDIO_WIDTH: f64 = 1440.0;
const STUDIO_HEIGHT: f64 = 960.0;
const STUDIO_MIN_WIDTH: f64 = 960.0;
const STUDIO_MIN_HEIGHT: f64 = 680.0;

/// The Studio window's compositor-visible configuration.
///
/// ## Why this exists now, when the splash's did not survive
///
/// The owner's 2026-08-31 report was about a window that outlived its contents,
/// and the answer had been a single builder flag (`shadow(false)`) with nothing
/// checking it. This lane deleted the window that report was about, so that
/// particular ghost cannot happen again — but the reason it happened twice was
/// that compositor-visible decisions were builder literals nobody re-read, and
/// the Studio window has four of its own that would each be a visible defect:
///
///  - `transparent(true)` would let the desktop through the application;
///  - `always_on_top(true)` would make Codevalanche impossible to put behind
///    anything, which is the same class of complaint as a splash that will not
///    leave;
///  - `visible(true)` would show the window before its first document commits,
///    i.e. a blank or white rectangle — the flash this lane exists to remove,
///    moved from 4.9 s to 0.25 s rather than removed;
///  - `browser_extensions_enabled(true)` would put a third party inside the one
///    origin that holds the desktop authority.
///
/// The two flags that are false BY OMISSION in the builder — transparency and
/// always-on-top — are stated here anyway, because "we never wrote it" is not a
/// decision a test can hold onto.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StudioWindowChrome {
    /// The OS draws no frame on Windows and Linux (the renderer draws the
    /// titlebar) and a real one on macOS, where the traffic lights are inset
    /// into the renderer's strip. Derived, not stated: see
    /// [`controls::titlebar_plan`].
    pub decorations: bool,
    /// NEVER transparent. The Studio is an opaque application window.
    pub transparent: bool,
    /// NEVER above everything else.
    pub always_on_top: bool,
    /// NOT visible until the first document paints.
    pub visible_before_first_paint: bool,
    /// No browser extensions in the window that holds the desktop authority.
    pub browser_extensions: bool,
}

/// The one description the builder and the test both read.
pub fn studio_window_chrome(platform: &str) -> StudioWindowChrome {
    StudioWindowChrome {
        decorations: controls::titlebar_plan(platform).decorations,
        transparent: false,
        always_on_top: false,
        visible_before_first_paint: false,
        browser_extensions: false,
    }
}

/// The chrome for the platform this build targets. A `const` cannot call
/// `titlebar_plan`, so the test below asserts the two agree.
const STUDIO_CHROME: StudioWindowChrome = StudioWindowChrome {
    decorations: cfg!(target_os = "macos"),
    transparent: false,
    always_on_top: false,
    visible_before_first_paint: false,
    browser_extensions: false,
};

#[cfg(target_os = "windows")]
const SHELL_DOCUMENT_ORIGIN: (&str, &str) = ("http", "tauri.localhost");
#[cfg(not(target_os = "windows"))]
const SHELL_DOCUMENT_ORIGIN: (&str, &str) = ("tauri", "localhost");

/// The Studio window's own first document, shipped in `shell-assets`.
pub const STUDIO_SKELETON_DOCUMENT: &str = "studio-skeleton.html";

/// How long a fatal teardown waits for a surface to put its message on.
///
/// The window is built inside `setup` and paints at ~250 ms. This is six times
/// that, which covers a machine slow enough to take a second over a WebView2
/// environment and is still short enough that it cannot become the reason a
/// failed launch feels wedged — the message is held for
/// [`teardown::FATAL_MESSAGE_HOLD`] afterwards either way.
///
/// It is only ever spent by a boot that failed BEFORE the window existed, which
/// is a boot with no children to tear down yet. See `show_fatal_document`.
const FATAL_SURFACE_WAIT: std::time::Duration = std::time::Duration::from_millis(1_500);

/// The document a late boot failure replaces the skeleton with.
///
/// WINDOW FIRST MADE THIS NECESSARY. While the Studio window was created only
/// after the runtime was ready, every fatal condition that could still happen
/// had a splash in front of it and the splash carried the message. The window
/// is now on screen from ~263 ms, wearing a skeleton, and a boot that fails
/// after that would otherwise leave the skeleton breathing forever over a
/// process that is already tearing itself down. That is a worse lie than the
/// infinite splash item 14 removed: it looks like an application still loading.
pub const STUDIO_FATAL_DOCUMENT: &str = "studio-fatal.html";

/// One of the shell's own documents, on the shell's own origin, exactly.
///
/// No query, no fragment, no port, no credentials, and the scheme and host the
/// custom protocol actually serves. Shared by both gates below so a second
/// document cannot be admitted by a looser copy of the same check.
fn is_shell_document(document: &str, url: &tauri::Url) -> bool {
    url.path().strip_prefix('/') == Some(document)
        && url.query().is_none()
        && url.fragment().is_none()
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && url.scheme() == SHELL_DOCUMENT_ORIGIN.0
        && url.host_str() == Some(SHELL_DOCUMENT_ORIGIN.1)
}

/// The URL of one of the shell's own documents in the Studio window.
fn shell_document_url(document: &str) -> Option<tauri::Url> {
    tauri::Url::parse(&format!(
        "{}://{}/{document}",
        SHELL_DOCUMENT_ORIGIN.0, SHELL_DOCUMENT_ORIGIN.1
    ))
    .ok()
}

/// The one-shot permission for the Studio window's first frame.
///
/// The Studio window's navigation policy is "the proxy origin, and nothing
/// else", and that is what carries its isolation. The skeleton needs exactly
/// one exception to it, so the exception is spelled out here rather than
/// widened into the policy: the same document, on the same local origin, with
/// no query, fragment, port or credentials, admitted ONCE.
///
/// Once consumed, this gate refuses forever. A window that has painted its
/// first frame and moved to the proxy origin can never be walked back to a
/// local document, so the skeleton cannot become a way to re-enter the Studio's
/// label on an origin the capability was not written for.
#[derive(Default)]
struct StudioSkeletonGate {
    consumed: AtomicBool,
}

impl StudioSkeletonGate {
    fn is_skeleton(url: &tauri::Url) -> bool {
        is_shell_document(STUDIO_SKELETON_DOCUMENT, url)
    }

    fn allows_first_paint(&self, url: &tauri::Url) -> bool {
        Self::is_skeleton(url)
            && self
                .consumed
                .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                .is_ok()
    }
}

/// The one-shot permission for the fatal document.
///
/// Same shape and same discipline as the skeleton's gate, and deliberately a
/// SEPARATE allowance rather than a second use of it: the skeleton's gate is
/// spent on the first frame, and a fatal teardown must still be able to reach
/// the window afterwards. Admitted once, so a page that has been told the boot
/// failed cannot navigate itself anywhere, including back to the same document.
#[derive(Default)]
struct StudioFatalGate {
    consumed: AtomicBool,
}

impl StudioFatalGate {
    fn is_fatal(url: &tauri::Url) -> bool {
        is_shell_document(STUDIO_FATAL_DOCUMENT, url)
    }

    fn allows_fatal_document(&self, url: &tauri::Url) -> bool {
        Self::is_fatal(url)
            && self
                .consumed
                .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                .is_ok()
    }
}

// ---------------------------------------------------------------------------
// Browser-engine data location
// ---------------------------------------------------------------------------

/// Where the browser engine keeps ITS state, which is not where Codevalanche
/// keeps its own.
///
/// Spike finding #10: WebView2's user-data folder holds cookies, permissions,
/// cache, local storage and service-worker state. Left to the default it lands
/// beside the executable or under a Tauri-chosen path, and a reader trying to
/// answer "what does clearing this delete?" has to guess. Pinning it to a named
/// subdirectory keeps browser state separate from Codevalanche's settings,
/// workspaces, credentials, model state and audit chain — none of which move —
/// and gives the safe-reset surface one directory to reason about.
///
/// macOS is deliberately not covered here: WKWebView uses a store identity
/// rather than a directory, it only maps to a named persistent store from macOS
/// 14, and that decision belongs to Agent D.
pub fn webview_data_directory(user_data_path: &Path, label: &str) -> PathBuf {
    user_data_path.join("webview2").join(label)
}

// ---------------------------------------------------------------------------
// Boot progress
// ---------------------------------------------------------------------------

/// One step of the boot, as `bootstrap::start` reports it.
///
/// ## What this used to drive, and what it drives now
///
/// This was the splash's vocabulary: each stage carried a status string and a
/// point on a progress bar, and the bar's two curves were fitted to a measured
/// boot because the owner reported (2026-08-29) that a bar frozen at 32% reads
/// as a hang.
///
/// There is no splash any more. The window-first measurement is what removed it:
/// with the splash, the Studio window's first frame landed at a median 493 ms
/// cold and the splash occupied the 250 ms in front of it; WITHOUT the splash
/// the first frame landed at **263 ms**, because the splash's own webview was
/// 230 ms of main-thread work sitting in front of the window the user is
/// actually waiting for. A card that appears at 250 ms and is replaced at 493 ms
/// is not covering a wait — it IS the wait.
///
/// So the stages no longer carry a progress fraction, and the two fitted curves
/// went with the bar they fitted. What survives is [`Self::status`], because the
/// boot still has phases worth naming: the shell logs each transition to
/// `main.log`, which is where a boot that goes wrong is reconstructed from.
#[derive(Debug, Clone, PartialEq)]
pub enum BootStage {
    /// The sidecar is being spawned.
    StartingRuntime,
    /// Waiting for `/api/health`. Reported repeatedly, with the elapsed time.
    WaitingForRuntime { elapsed_ms: u64 },
    /// Ready; the window is about to be pointed at the proxy.
    OpeningWorkspace,
    /// The readiness deadline passed.
    RuntimeFailed,
}

impl BootStage {
    /// The phase's name. Deliberately the same for `StartingRuntime` and every
    /// `WaitingForRuntime` tick: nothing changed for the user between them, and
    /// the shell logs a transition only when this string changes, which is what
    /// keeps a readiness wait polling every 200 ms from filling the log.
    pub fn status(&self) -> String {
        match self {
            Self::StartingRuntime | Self::WaitingForRuntime { .. } => {
                "Starting local runtime".into()
            }
            Self::OpeningWorkspace => "Opening workspace".into(),
            Self::RuntimeFailed => "Runtime failed to start".into(),
        }
    }
}

// ---------------------------------------------------------------------------
// Studio window
// ---------------------------------------------------------------------------

/// Everything the Studio window's own callbacks need but cannot know when the
/// window is built.
///
/// ## Why this type exists
///
/// The Studio window used to be created after `bootstrap::start` returned, so
/// the proxy origin and the `/studio` URL were both in hand before the builder
/// ran and could simply be captured by the callbacks. Boot 3 measured what that
/// costs: the skeleton's first frame landed at **4,896 ms** on a cold boot,
/// because the window was not created until **4,865 ms**, because readiness
/// finished at **4,269 ms**. Four and a half seconds of splash for a window
/// that needs none of it to paint its own chrome.
///
/// The window is now built FIRST, on the skeleton, and told about the runtime
/// afterwards. Everything the callbacks used to capture by value they now read
/// through this, on the two clocks that can race: the page-load callback (which
/// learns the skeleton is on screen) and [`Self::bind`] (which learns the proxy
/// answers). Whichever arrives second issues the one navigation.
///
/// ## What it refuses until it is bound
///
/// `origin` is empty until the bootstrap succeeds, and the navigation policy
/// reads it. So between `window.created` and `proxy.ready` the Studio window
/// admits the shell's own two documents and NOTHING else — not the proxy
/// (there is none), not a remote origin, not a local file. The window cannot be
/// pointed anywhere by anything during the window in which it holds no
/// capability.
#[derive(Default)]
pub struct StudioHandoff {
    /// The proxy origin, once there is one. Written exactly once.
    origin: std::sync::OnceLock<String>,
    /// Where the window goes when the runtime answers.
    destination: std::sync::Mutex<Option<tauri::Url>>,
    /// The skeleton is on screen.
    painted: AtomicBool,
    /// `navigate` to the Studio has been issued. Exactly once, from whichever
    /// of the two clocks arrives second.
    navigated: AtomicBool,
    /// The load watchdog's flag (item 14), created WITH the window so the
    /// page-load callback can disarm a watchdog that is armed later. Under
    /// window-first the watchdog cannot be armed at window creation: there is
    /// no `/studio` to wait for yet, and a deadline started at `window.created`
    /// would be counting the sidecar's boot.
    loaded: Arc<AtomicBool>,
    /// `studio.did-finish-load` is a BOOT milestone. A reload is not a boot.
    load_reported: AtomicBool,
    /// Runs when the Studio webview STARTS loading a new document — a reload
    /// from any cause, or a navigation that got past the renderer. Installed by
    /// `attach_runtime` once the user-browser runtime exists, because that is
    /// what it closes: the native child tabs are positioned by the page that
    /// is going away and are not DOM nodes, so nothing in the page's own
    /// teardown removes them. Absent until installed; the skeleton's own load
    /// fires before it and finds nothing to run.
    document_replaced: std::sync::Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
}

impl StudioHandoff {
    /// Install the one hook that runs when the Studio document is replaced.
    pub fn on_document_replaced(&self, hook: Arc<dyn Fn() + Send + Sync>) {
        if let Ok(mut slot) = self.document_replaced.lock() {
            *slot = Some(hook);
        }
    }

    /// A new document is loading in the Studio window. Runs the installed hook
    /// outside the lock, so a hook that reaches back into the shell cannot
    /// deadlock on it.
    fn notify_document_replaced(&self) {
        let hook = self
            .document_replaced
            .lock()
            .ok()
            .and_then(|slot| slot.clone());
        if let Some(hook) = hook {
            hook();
        }
    }

    /// The navigation policy's origin clause. Refuses everything until bound.
    fn allows_proxy_origin(&self, url: &tauri::Url) -> bool {
        self.origin
            .get()
            .is_some_and(|origin| url.origin().ascii_serialization() == *origin)
    }

    /// The runtime is up: this is its origin and this is where the window goes.
    ///
    /// Returns the URL to navigate to if the skeleton has already painted, and
    /// `None` if it has not — in which case the page-load callback issues it.
    fn bind(&self, allowed_origin: &str, startup_url: tauri::Url) -> Option<tauri::Url> {
        // `set` rather than an assignment: the origin is written once per
        // launch, and a second bind is a bug rather than a re-point.
        let _ = self.origin.set(allowed_origin.to_owned());
        if let Ok(mut destination) = self.destination.lock() {
            *destination = Some(startup_url);
        }
        self.pending_navigation()
    }

    fn mark_painted(&self) {
        self.painted.store(true, Ordering::Release);
    }

    /// Whether the skeleton is on screen. Read by the fatal path, which must
    /// not navigate a window whose first document has not committed yet.
    pub fn has_painted(&self) -> bool {
        self.painted.load(Ordering::Acquire)
    }

    /// The one navigation, handed to exactly one caller.
    ///
    /// Both preconditions have to hold: the skeleton is on screen (so the swap
    /// is skeleton → Studio and never blank → Studio), and the proxy answers.
    fn pending_navigation(&self) -> Option<tauri::Url> {
        if !self.painted.load(Ordering::Acquire) {
            return None;
        }
        let destination = self.destination.lock().ok()?.clone()?;
        if self.navigated.swap(true, Ordering::AcqRel) {
            return None;
        }
        Some(destination)
    }

    /// The watchdog's flag, so `attach_runtime` can arm a watchdog the window's
    /// callback already knows how to disarm.
    pub fn load_flag(&self) -> Arc<AtomicBool> {
        self.loaded.clone()
    }
}

/// The native background for a resolved theme, matching the skeleton
/// document's own `prefers-color-scheme` branches exactly (see
/// `the_skeletons_background_matches_the_native_chrome_in_both_themes`).
///
/// A pure function of an already-resolved theme, not of the window, so the
/// mapping is testable without a live webview. `Window::theme()` reads the
/// OS/webview signal directly — the same one the skeleton's media query
/// resolves against — and the caller passes its result straight through;
/// `None` here (theme unreadable, or a future variant this build does not
/// special-case) falls back to the dark chrome exactly as it always did,
/// which is also the skeleton's own `:root` default.
pub fn chrome_background_for_theme(theme: Option<tauri::Theme>) -> &'static str {
    match theme {
        Some(tauri::Theme::Light) => LIGHT_TITLE_BAR.0,
        _ => CHROME_BACKGROUND,
    }
}

/// A rehearsal second window: the Studio document of the bound origin only.
fn second_window_allowed(same_origin: bool, url: &tauri::Url) -> bool {
    same_origin && url.path() == "/studio" && url.username().is_empty() && url.password().is_none()
}

/// The one window that carries the Studio's authority.
pub struct StudioWindow<R: Runtime> {
    window: WebviewWindow<R>,
    handoff: Arc<StudioHandoff>,
}

impl<R: Runtime> StudioWindow<R> {
    /// Create the Studio window on its own first frame, before the runtime.
    ///
    /// Three independent gates travel with it: `on_navigation` admits the
    /// shell's own two documents once each and otherwise refuses to leave the
    /// bound proxy origin — which does not exist yet, so it refuses everything;
    /// every command re-checks the label AND the live origin; and the runtime
    /// capability, installed later, is bound to that one origin. None of them
    /// is load-bearing alone.
    ///
    /// The handoff is created by the CALLER and handed in, because the boot
    /// thread now starts before this function runs — see `run()`. Building the
    /// window is ~250 ms of main-thread work, and while it was in front of the
    /// `bootstrap::start` spawn it pushed `sidecar.spawn` out by exactly that
    /// much: measured `nodeGate` 789-831 ms against 1,036-1,156 ms, and
    /// `proxy.ready` a median 97 ms later cold and 323 ms later warm. The two
    /// have no dependency on each other, so they run at the same time and the
    /// handoff is what they share.
    pub fn create_first_frame(
        app: &AppHandle<R>,
        handoff: Arc<StudioHandoff>,
        initialization_script: &str,
        user_data_path: &Path,
    ) -> tauri::Result<Self> {
        let navigation_handoff = handoff.clone();
        let page_handoff = handoff.clone();
        let revealed = Arc::new(AtomicBool::new(false));
        let reveal_guard = revealed.clone();
        let skeleton_gate = Arc::new(StudioSkeletonGate::default());
        let skeleton_navigation = skeleton_gate.clone();
        let fatal_gate = Arc::new(StudioFatalGate::default());
        let fatal_navigation = fatal_gate.clone();
        // Q65: set once the saved placement is applied below, read by the
        // first reveal, which then shows the window maximized in one step.
        let reveal_maximized = Arc::new(AtomicBool::new(false));
        let reveal_state = reveal_maximized.clone();
        let document_sequence = AtomicU64::new(0);

        let builder = WebviewWindowBuilder::new(
            app,
            crate::MAIN_STUDIO_LABEL,
            WebviewUrl::App(STUDIO_SKELETON_DOCUMENT.into()),
        )
        .title("Codevalanche")
        .inner_size(STUDIO_WIDTH, STUDIO_HEIGHT)
        .min_inner_size(STUDIO_MIN_WIDTH, STUDIO_MIN_HEIGHT)
        // Hidden until the skeleton has PAINTED, not until it has been asked
        // for. A window shown before its first document commits is a
        // transparent-or-white rectangle, which is the flash this whole lane is
        // about — it would simply have moved from 4.9 s to 0.25 s.
        .visible(STUDIO_CHROME.visible_before_first_paint)
        // Nothing in Studio needs a browser extension, and an extension in this
        // webview would sit inside the one origin that holds the desktop
        // authority. Stated rather than inherited from a default.
        .browser_extensions_enabled(STUDIO_CHROME.browser_extensions)
        // Variant B: the renderer draws the titlebar. See `controls` for the
        // platform split and the Windows 11 Snap Layouts caveat.
        .decorations(controls::titlebar_plan(std::env::consts::OS).decorations)
        .initialization_script(&format!("{initialization_script}\n;{}", skeleton_controls::initialization_script()))
        // THREE destinations, in this order and never any others: this window's
        // own skeleton document exactly once, the proxy origin for the rest of
        // the session once there IS one, and the fatal document exactly once if
        // the boot dies with the window already up. Neither local clause can be
        // reused to re-enter a local document later, and the origin clause
        // refuses everything while the origin is unbound.
        .on_navigation(move |url| {
            navigation_handoff.allows_proxy_origin(url)
                || skeleton_navigation.allows_first_paint(url)
                || fatal_navigation.allows_fatal_document(url)
        })
        .on_page_load(move |window, payload| {
            if crate::playlist_mode::enabled() {
                let phase = match payload.event() { PageLoadEvent::Started => "started", PageLoadEvent::Finished => "finished" };
                let sequence = if matches!(payload.event(), PageLoadEvent::Started) {
                    document_sequence.fetch_add(1, Ordering::AcqRel) + 1
                } else { document_sequence.load(Ordering::Acquire) };
                let kind = if StudioSkeletonGate::is_skeleton(payload.url()) { "skeleton" }
                    else if StudioFatalGate::is_fatal(payload.url()) { "fatal" }
                    else if payload.url().path() == "/studio" && payload.url().query_pairs().any(|(name, _)| name == crate::proxy::CLIENT_BOOTSTRAP_QUERY) { "bootstrap" }
                    else if payload.url().path() == "/studio" { "studio" } else { "other" };
                let at_epoch_ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|time| time.as_millis() as u64).unwrap_or(0);
                crate::logging::info("playlist.boot.document", Some(serde_json::json!({"phase":phase,"kind":kind,"sequence":sequence,"atEpochMs":at_epoch_ms})));
            }
            crate::desktop_integration::studio_inbox::studio_page_load(tauri::Manager::app_handle(&window), &payload); // W6-TRAY
            // A document is being REPLACED — every native child tab belonged to the one going
            // away. Closed here, on the shell's own signal, so a reload from any cause (a stray
            // link, a crash-recovery reload, a navigation the renderer's guards did not catch)
            // cannot leave a child webview frozen over the page that loads next. The
            // renderer's own `pagehide` close is best effort; this is not.
            if matches!(payload.event(), PageLoadEvent::Started) {
                page_handoff.notify_document_replaced();
                // Lot E — E5 (Q87): a close held for the page going away goes through.
                close_gate::on_studio_document_replaced(&window);
                // The page going away stops beating; that is not a freeze.
                page_watchdog::on_studio_document_replaced(&window);
                return;
            }
            if !matches!(payload.event(), PageLoadEvent::Finished) {
                return;
            }
            if StudioFatalGate::is_fatal(payload.url()) {
                // The ending. It disarms nothing and reports no milestone: the
                // teardown that navigated here is already running and is what
                // ends the process.
                if !reveal_guard.swap(true, Ordering::AcqRel) {
                    reveal_studio(&window, &reveal_state);
                }
                // NOT a `boot_event`: `main.fatal` already carries the milestone
                // and the code, and an event name outside the two allowlists
                // would be dropped from the diagnostics surface exactly the way
                // five Tauri events already were once. This is the line that
                // makes "the message actually reached the screen" checkable in
                // `main.log` without a screenshot — the fatal path's own E2E.
                crate::logging::info(
                    "fatal document painted",
                    Some(serde_json::json!({ "document": STUDIO_FATAL_DOCUMENT })),
                );
                return;
            }
            if StudioSkeletonGate::is_skeleton(payload.url()) {
                // FIRST PAINT, and under window-first this is the whole of what
                // the user waits for: the window has real chrome on it while
                // the sidecar is still starting behind it. Deliberately NOT disarming the load watchdog: the skeleton is
                // a local file that always loads, and letting it stand in for
                // `/studio` would retire the one guard that catches a Studio
                // that never arrives (item 14).
                if !reveal_guard.swap(true, Ordering::AcqRel) {
                    if !reveal_studio(&window, &reveal_state) {
                        return;
                    }
                    crate::bootstrap::startup_verification::first_frame_visible();
                    let _ = window.set_focus();
                    crate::logging::boot_event("main.first-paint", "ok", None);
                    crate::commands::authorities::update_boot_health::record_boot_stage("first-paint");
                }
                // The real document is asked for only once BOTH are true: this
                // frame is on screen, and the proxy answers. Cold, the second
                // one is still ~4 s away, so this call almost always does
                // nothing and `bind` issues the navigation instead.
                page_handoff.mark_painted();
                if let Some(destination) = page_handoff.pending_navigation() {
                    let _ = window.navigate(destination);
                }
                return;
            }
            // ITEM 14: disarm the load watchdog FIRST. A page that finished is a
            // page the shell must not tear the whole application down over, even
            // if the reveal below then returns early for its own reasons.
            page_handoff.loaded.store(true, Ordering::Release);
            // A Studio document that finished and then says nothing is named in
            // main.log (27 Nov 2026: a black window after the guest choice). The
            // bootstrap hop navigates on by itself and is replaced at once.
            if payload.url().path().starts_with("/studio")
                && !payload.url().query_pairs().any(|(name, _)| name == crate::proxy::CLIENT_BOOTSTRAP_QUERY)
            {
                page_watchdog::on_studio_document_finished(&window);
            }
            // The reveal is the Tauri equivalent of Electron's
            // `studio.did-finish-load` + `studio.ready-to-show` pair: the page
            // answered and the window is about to become visible. Reported once
            // — this is a BOOT milestone, and a reload is not a boot.
            if !page_handoff.load_reported.swap(true, Ordering::AcqRel) {
                crate::logging::boot_event("studio.did-finish-load", "ok", None);
                // Not healthy yet: the update is proven by this document's mount (page_watchdog).
            }
            // Normally already visible, from the skeleton above. Kept unconditional so a
            // build whose skeleton never painted still reveals the Studio rather than an
            // invisible window over a working application the user cannot tell is running.
            if !reveal_guard.swap(true, Ordering::AcqRel) {
                if !reveal_studio(&window, &reveal_state) {
                    return;
                }
                crate::bootstrap::startup_verification::first_frame_visible();
                let _ = window.set_focus();
            }
        });
        let builder = with_macos_titlebar_overlay(builder.on_web_resource_request(fatal_page::in_reader_language));
        // Execuție 36 (COR-H), rehearsal missions only: a second Studio window on the
        // same mission, in this instance and WebView2 profile, opened by the page's own
        // `window.open("/studio?workspaceId=…&conversationId=…")`. Without this handler
        // every new window is refused, as in every product launch (the product's
        // "Open in new window" is still off, CODEVALANCHE_STUDIO_SECOND_WINDOW_AVAILABLE).
        let builder = if crate::playlist_mode::mission_fixture_active() {
            let popup_handoff = handoff.clone();
            builder.on_new_window(move |url, _features| {
                if second_window_allowed(popup_handoff.allows_proxy_origin(&url), &url) {
                    tauri::webview::NewWindowResponse::Allow
                } else {
                    tauri::webview::NewWindowResponse::Deny
                }
            })
        } else {
            builder
        };
        let window = with_browser_data_directory(builder, user_data_path, crate::MAIN_STUDIO_LABEL)
            .build()?;

        // Q65: where the window was last time, applied while it is still
        // hidden, and saved again whenever it changes
        // (window/studio_placement.rs).
        #[cfg(target_os = "windows")]
        restore_and_remember_placement(&window, user_data_path, &reveal_maximized);
        #[cfg(not(target_os = "windows"))]
        let _ = &reveal_maximized;

        // The microphone opens without a WebView2 prompt (D69, window/microphone.rs). Installed on
        // the webview thread; the window is still hidden, so nothing can ask before the grant exists.
        #[cfg(target_os = "windows")]
        if let Err(error) = window.with_webview({ let recovery_handoff = handoff.clone(); let observer = tauri::Manager::app_handle(&window).clone(); move |webview| {
            microphone::allow_microphone_for_studio(&webview.controller());
            if !page_process::watch_studio_page_processes(&webview.controller(), recovery_handoff, observer) { crate::logging::warn("page process watch unavailable", None); }
            // drum-25: no composer text kept by WebView2 autofill (window/studio_autofill.rs).
            if !studio_autofill::forget_studio_autofill(&webview.controller()) {
                crate::logging::warn("Studio autofill could not be turned off", None);
            }
            if !studio_resize_keeper::keep_studio_sized(&webview.controller()) {
                crate::logging::warn("Studio resize keeper unavailable", None);
            }
            // Q81: the keyboard goes back into the page when the window is activated again (focus_keeper.rs).
            if !focus_keeper::keep_keyboard_in_studio(&webview.controller()) {
                crate::logging::warn("keyboard hand-back on activation unavailable", None);
            }
        }}) {
            crate::logging::boot_event("window.microphone_grant", "failed", Some(serde_json::json!({ "error": error.to_string() })));
        }

        // Electron paints the chrome colour before the first frame so the window
        // does not flash white on a dark desktop. It has to be the RIGHT
        // colour, not just A colour: the skeleton document's own background is
        // `@media (prefers-color-scheme: ...)`-driven and follows the OS theme,
        // so a native background hard-coded to the dark value used to paint a
        // dark rectangle for the handful of milliseconds between `build()` and
        // the skeleton's first composited frame on a light-theme desktop — a
        // dark-to-light cut, which is the "black, then loading" the owner
        // described, sharpened to its worst case. The window is still hidden
        // here (`visible_before_first_paint`), so reading the resolved theme
        // and repainting before anyone ever sees it costs nothing.
        let background = chrome_background_for_theme(window.theme().ok());
        let _ = apply_window_material(&window, None, Some(background), std::env::consts::OS);
        crate::logging::boot_event("window.created", "ok", None);

        Ok(Self { window, handoff })
    }

    /// The runtime answered: point the window at it.
    ///
    /// Called from `attach_runtime` on the main thread, AFTER the capability,
    /// the shell state and the authorities are installed — so the document that
    /// arrives on the proxy origin finds a fully wired host rather than a
    /// bridge whose every call refuses.
    pub fn bind_runtime(&self, allowed_origin: &str, startup_url: tauri::Url) {
        if let Some(destination) = self.handoff.bind(allowed_origin, startup_url) {
            let _ = self.window.navigate(destination);
        }
    }

    pub fn handoff(&self) -> Arc<StudioHandoff> {
        self.handoff.clone()
    }

    pub fn window(&self) -> &WebviewWindow<R> {
        &self.window
    }
}

/// Show the Studio window for the first time — maximized in the same step
/// when that is how it was left (Q65), so there is never a frame of the
/// smaller window first. Then the toolkit shows it as it always did, which
/// keeps its own idea of "visible" true (see `studio_placement`'s notes).
fn reveal_studio<R: Runtime>(window: &WebviewWindow<R>, maximized: &AtomicBool) -> bool {
    use tauri::Manager as _;
    // A first document can finish after Close already accepted the skeleton.
    // Never let that late load reveal the window over a running cleanup.
    if window
        .try_state::<close_shutdown::CloseShutdown>()
        .is_some_and(|close| close.has_started())
    {
        return false;
    }
    #[cfg(target_os = "windows")]
    if maximized.swap(false, Ordering::AcqRel) {
        if let Ok(hwnd) = window.hwnd() {
            // SAFETY: page-load callbacks run on the UI thread that owns the
            // Studio window.
            unsafe {
                studio_placement::reveal(hwnd.0 as windows_sys::Win32::Foundation::HWND);
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    let _ = maximized;
    window.show().is_ok()
}

/// Q65 at launch: apply the saved placement to the still-hidden Studio window
/// and keep saving it whenever it changes. Nothing saved (first launch):
/// today's default size and position, unchanged.
#[cfg(target_os = "windows")]
fn restore_and_remember_placement<R: Runtime>(
    window: &WebviewWindow<R>,
    user_data_path: &Path,
    reveal_maximized: &AtomicBool,
) {
    let Ok(hwnd) = window.hwnd() else {
        return;
    };
    let hwnd = hwnd.0 as windows_sys::Win32::Foundation::HWND;
    let store = placement::WindowStateStore::new(user_data_path);
    // SAFETY: the Studio window, still hidden, on the UI thread `setup` runs on.
    let restored = unsafe { studio_placement::restore(hwnd, &store) };
    let expected = restored.map(|(plan, expected)| {
        reveal_maximized.store(plan.maximized, Ordering::Release);
        expected
    });
    // SAFETY: the same window, on the same thread.
    if !unsafe { studio_placement::remember(hwnd, store, expected) } {
        crate::logging::warn("window placement will not be remembered", None);
    }
}

/// Q65 at exit: save where the Studio window is one last time. The update
/// restart and a session end leave through the application exit, not through
/// the window closing, so this is called from both exits. The placement is
/// normally saved already, at the last change; this covers a save that failed
/// then (a file held by a scanner, say). Main thread only.
pub fn save_studio_placement<R: Runtime>(app: &AppHandle<R>, user_data_path: &Path) {
    #[cfg(target_os = "windows")]
    {
        use tauri::Manager as _;
        let Some(window) = app.get_webview_window(crate::MAIN_STUDIO_LABEL) else {
            return;
        };
        let Ok(hwnd) = window.hwnd() else {
            return;
        };
        // SAFETY: a read of the live Studio window and a small file write.
        unsafe {
            studio_placement::save_now(
                hwnd.0 as windows_sys::Win32::Foundation::HWND,
                &placement::WindowStateStore::new(user_data_path),
            );
        }
    }
    #[cfg(not(target_os = "windows"))]
    let _ = (app, user_data_path);
}

/// Point the Studio window at the runtime, looking it up by label.
///
/// `attach_runtime` arrives on the main thread from the boot thread, which was
/// spawned BEFORE the window was built, so it cannot have been handed a
/// `StudioWindow` value. It has the handoff — which is what the window's own
/// callbacks read — and the label, which is what every other part of the shell
/// uses to find this window.
///
/// Returns `false` when there is no window to bind. That is a build that failed
/// in `setup`, and the caller turns it into the same bounded fatal teardown
/// every other late failure gets rather than a shell with a live runtime and
/// nothing on screen.
pub fn bind_studio_runtime<R: Runtime>(
    app: &AppHandle<R>,
    handoff: &StudioHandoff,
    allowed_origin: &str,
    startup_url: tauri::Url,
) -> bool {
    use tauri::Manager as _;
    let Some(window) = app.get_webview_window(crate::MAIN_STUDIO_LABEL) else {
        return false;
    };
    if let Some(destination) = handoff.bind(allowed_origin, startup_url) {
        let _ = window.navigate(destination);
    }
    true
}

/// Point the Studio window at a destination it is already allowed to reach.
///
/// The ONE caller is the service-stopped surface below, and the one URL it ever
/// passes is the startup URL on the proxy origin — the destination
/// [`StudioHandoff::bind`] was given. So this widens nothing: the navigation
/// policy's origin clause already admits it, and a window that has never been
/// bound has no origin and admits nothing.
///
/// `bind_studio_runtime` cannot be reused for it. That one issues the ONE
/// boot navigation, guarded by [`StudioHandoff::navigated`], and a second call
/// returns `None` by design — which is exactly right for the boot and exactly
/// wrong for a surface that has to be able to come and go.
///
/// Returns whether there was a window to navigate.
pub fn navigate_studio<R: Runtime>(app: &AppHandle<R>, destination: tauri::Url) -> bool {
    use tauri::Manager as _;
    let Some(window) = app.get_webview_window(crate::MAIN_STUDIO_LABEL) else {
        return false;
    };
    window.navigate(destination).is_ok()
}

/// What the shell puts on screen as the background service comes and goes.
///
/// ## OWNER DECISION, 2026-09-21 (approved)
///
/// Before this, the supervisor giving up ran the bounded fatal teardown: a
/// message, the children killed, four seconds, `exit`. The application closed
/// itself out from under a user who had not finished reading, and who had no
/// say in whether to try again — and the one affordance that CAN recover it,
/// Help ▸ Restart Sidecar, was taken off the screen four seconds after it
/// became useful.
///
/// The application now STAYS OPEN. The window is navigated to the startup URL,
/// which the local server answers with the service-stopped page while nothing
/// is listening behind it (see [`crate::proxy::service_stopped_page`]), and the
/// restart stays one menu item away. Nothing about staying open is unsafe: the
/// window is still a window, so closing it runs the same `CloseRequested` →
/// `Destroyed` teardown the caption X has always run, and the children that
/// outlive the sidecar are the ones that teardown stops.
///
/// ## Why this is a type and not two `if`s in `attach_runtime`
///
/// Two independent clocks reach it. The supervisor's TERMINAL handler fires
/// when the budget is exhausted — and also fires inline on wiring if the
/// supervisor gave up before the handler existed — while the EVENT sink sees
/// every published phase, including the `healthy` that a manual restart
/// produces. Either may arrive first, both may arrive for the same edge, and
/// only the transitions matter:
///
/// * the first `dead` shows the page, a second one does nothing;
/// * a `healthy` that follows a `dead` brings the Studio back, and a `healthy`
///   that follows nothing — every ordinary boot and every recovered crash —
///   does nothing at all.
///
/// There is deliberately no variant that ends the process.
#[derive(Debug, Default)]
pub struct ServiceStoppedSurface {
    showing: AtomicBool,
}

/// What the shell must do about the phase it just saw.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ServiceStoppedAction {
    /// Nothing changed that the window has to know about.
    Nothing,
    /// Navigate to the startup URL; the local server answers with the page.
    ShowNotice,
    /// The service answers again: navigate to the startup URL, which is now
    /// the Studio.
    Recover,
}

impl ServiceStoppedSurface {
    /// The supervisor has given up. Idempotent: the terminal handler and the
    /// event sink both see this edge.
    pub fn on_service_stopped(&self) -> ServiceStoppedAction {
        if self.showing.swap(true, Ordering::AcqRel) {
            ServiceStoppedAction::Nothing
        } else {
            ServiceStoppedAction::ShowNotice
        }
    }

    /// A phase frame arrived. The string is the supervisor's own
    /// `SidecarPhase::as_str`, which is what `sidecar.onEvent` already carries.
    pub fn observe_phase(&self, phase: &str) -> ServiceStoppedAction {
        match phase {
            "dead" => self.on_service_stopped(),
            "healthy" => {
                if self.showing.swap(false, Ordering::AcqRel) {
                    ServiceStoppedAction::Recover
                } else {
                    ServiceStoppedAction::Nothing
                }
            }
            // `starting` and `restarting` are on the way to one of the two
            // above. Nothing moves until the outcome is known, so a manual
            // restart that fails leaves the page where it is rather than
            // flashing the Studio at a workspace that is not there.
            _ => ServiceStoppedAction::Nothing,
        }
    }

    /// Whether the service-stopped page is what the window is showing.
    pub fn is_showing(&self) -> bool {
        self.showing.load(Ordering::Acquire)
    }
}

/// Replace whatever the Studio window is showing with the fatal document.
///
/// ## Why a document, when item 14 used a splash
///
/// It used a splash because a splash was there. Every late-boot failure item 14
/// enumerates — a bad startup URL, a refused capability, a sidecar that
/// exhausted its restarts — happens seconds into the boot, and the shell used to
/// still have a card on screen at that point. It does not: the window is on
/// screen from ~263 ms and there is no splash at all. Left alone, the skeleton
/// would keep breathing over a process that is tearing itself down — an
/// application that looks like it is still loading and never will be, which is
/// the item-14 lie in a different document. The window is navigated instead.
///
/// The code goes into the WINDOW TITLE and into `main.log`, not into the
/// document, because the document is script-free and fetch-free by test (see
/// `the_fatal_document_ships_in_the_bundle_and_fetches_nothing`) and a code
/// rendered into it would need one of the two.
///
/// Returns whether a window was found to show it on. `false` means the window
/// itself could not be built, which is the one failure that now has no surface
/// at all — the caller logs it and the teardown still exits, because a shell
/// that cannot create a webview cannot create a second one to apologise with.
pub fn show_fatal_document<R: Runtime>(
    app: &AppHandle<R>,
    handoff: &StudioHandoff,
    code: &str,
) -> bool {
    use tauri::Manager as _;
    // THE RACE THIS WAIT EXISTS FOR, FOUND BY RUNNING IT.
    //
    // The boot thread is spawned before the window is built, so a boot that
    // fails IMMEDIATELY fails before there is anything to show. Measured on the
    // built shell with a payload whose `server.js` is missing: `main.fatal` at
    // 4 ms, `window.created` at 228 ms, `main.first-paint` at 249 ms, process
    // gone at 4,375 ms — a message written only to the log, and a skeleton on
    // screen for four seconds saying the application is loading. Exactly the
    // frozen-skeleton failure this document exists to prevent, arrived at from
    // the other direction.
    //
    // So the fatal path waits for a surface, and waits for it to have PAINTED
    // rather than merely to exist: navigating a window whose first document has
    // not committed races the skeleton's own load, and the loser of that race
    // is what stays on screen.
    //
    // It is bounded, and the bound is what keeps "children first" honest. The
    // window is built inside `setup`, ~250 ms in, so the wait is a quarter of a
    // second in the only case it happens at all — a boot that failed before the
    // window existed, which is a boot with no children to tear down yet. Every
    // later failure finds the window already painted and does not wait.
    let deadline = std::time::Instant::now() + FATAL_SURFACE_WAIT;
    while !handoff.has_painted() && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    let Some(window) = app.get_webview_window(crate::MAIN_STUDIO_LABEL) else {
        return false;
    };
    let Some(url) = shell_document_url(STUDIO_FATAL_DOCUMENT) else {
        return false;
    };
    // The taskbar entry on frameless Windows, in the reader's language (fatal_page.rs).
    let _ = window.set_title(&fatal_page::startup_failed_title(fatal_page::system_language(), code));
    let _ = window.navigate(url);
    let _ = window.show();
    true
}

/// macOS keeps its real traffic lights, inset into the renderer's strip.
///
/// `TitleBarStyle::Overlay` requires `decorations: true`, which is why the plan
/// for macOS says so; the position centres the lights in the 36px strip the
/// chrome reserves. Not a `cfg` inside the builder chain because
/// `title_bar_style` and `traffic_light_position` do not exist as methods off
/// macOS — the whole call has to disappear, not just its argument.
#[cfg(target_os = "macos")]
fn with_macos_titlebar_overlay<'a, R: Runtime, M: tauri::Manager<R>>(
    builder: WebviewWindowBuilder<'a, R, M>,
) -> WebviewWindowBuilder<'a, R, M> {
    const TRAFFIC_LIGHT_INSET_X: f64 = 19.0;
    let inset_y = (controls::TITLE_BAR_HEIGHT - 16.0) / 2.0;
    builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .traffic_light_position(tauri::LogicalPosition::new(TRAFFIC_LIGHT_INSET_X, inset_y))
}

#[cfg(not(target_os = "macos"))]
fn with_macos_titlebar_overlay<'a, R: Runtime, M: tauri::Manager<R>>(
    builder: WebviewWindowBuilder<'a, R, M>,
) -> WebviewWindowBuilder<'a, R, M> {
    builder
}

/// Pin the browser engine's own storage where the platform supports it.
///
/// `data_directory` is a Windows/Linux control. macOS uses a store identity
/// instead, which is Agent D's decision (spike finding #5), so this is a no-op
/// there rather than a silently different arrangement.
#[cfg(not(target_os = "macos"))]
fn with_browser_data_directory<'a, R: Runtime, M: tauri::Manager<R>>(
    builder: WebviewWindowBuilder<'a, R, M>,
    user_data_path: &Path,
    label: &str,
) -> WebviewWindowBuilder<'a, R, M> {
    builder.data_directory(webview_data_directory(user_data_path, label))
}

#[cfg(target_os = "macos")]
fn with_browser_data_directory<'a, R: Runtime, M: tauri::Manager<R>>(
    builder: WebviewWindowBuilder<'a, R, M>,
    _user_data_path: &Path,
    _label: &str,
) -> WebviewWindowBuilder<'a, R, M> {
    builder
}

// ---------------------------------------------------------------------------
// Window material and title bar
// ---------------------------------------------------------------------------

/// What `applyCodevalancheDesktopWindowMaterial` decided, and what actually
/// happened.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MaterialOutcome {
    pub ok: bool,
    pub material: &'static str,
    pub applied: Vec<&'static str>,
    pub skipped: Vec<&'static str>,
}

mod chrome_colors;
pub use chrome_colors::*;

/// Apply the material, reporting what the platform actually supported.
///
/// The `skipped` list is the point of the return value: `title_bar_overlay` is
/// named there on Windows because Tauri has no `setTitleBarOverlay`, and a
/// reader comparing this shell with Electron sees the gap instead of guessing at
/// it.
pub fn apply_window_material<R: Runtime>(
    window: &WebviewWindow<R>,
    material: Option<&str>,
    background_color: Option<&str>,
    platform: &str,
) -> MaterialOutcome {
    let resolved = normalize_window_material(material, platform);
    let mut applied = Vec::new();
    let mut skipped = Vec::new();

    if platform == "macos" {
        let effects = if resolved == "translucent" {
            Some(tauri::utils::config::WindowEffectsConfig {
                effects: vec![tauri::utils::WindowEffect::Sidebar],
                interactive: false,
                state: None,
                radius: None,
                color: None,
            })
        } else {
            None
        };
        if window.set_effects(effects).is_ok() {
            applied.push("vibrancy");
        } else {
            skipped.push("vibrancy");
        }
        let color = if resolved == "translucent" {
            None
        } else {
            parse_color(&normalize_background_color(background_color))
        };
        if window.set_background_color(color).is_ok() {
            applied.push("background_color");
        } else {
            skipped.push("background_color");
        }
        return MaterialOutcome {
            ok: true,
            material: resolved,
            applied,
            skipped,
        };
    }

    let color = parse_color(&normalize_background_color(background_color));
    if window.set_background_color(color).is_ok() {
        applied.push("background_color");
    } else {
        skipped.push("background_color");
    }
    // Electron mirrors the rendered chrome onto the native Minimize/Maximize/Close
    // strip here. Tauri exposes no equivalent, so the strip keeps the system
    // colours and the divergence is recorded rather than hidden.
    skipped.push("title_bar_overlay_unsupported");
    skipped.push("unsupported_platform");
    MaterialOutcome {
        ok: true,
        material: resolved,
        applied,
        skipped,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_rehearsal_second_window_opens_only_the_studio_of_the_bound_origin() {
        let url = |u: &str| tauri::Url::parse(u).unwrap();
        assert!(second_window_allowed(true, &url("http://127.0.0.1:5123/studio?workspaceId=w&conversationId=c")));
        assert!(!second_window_allowed(false, &url("http://127.0.0.1:5123/studio?workspaceId=w")));
        assert!(!second_window_allowed(true, &url("http://127.0.0.1:5123/api/codevalanche/workspaces")));
        assert!(!second_window_allowed(true, &url("http://u:p@127.0.0.1:5123/studio")));
    }

    #[test]
    fn material_is_only_translucent_where_a_native_material_backs_it() {
        assert_eq!(
            normalize_window_material(Some("translucent"), "macos"),
            "translucent"
        );
        assert_eq!(
            normalize_window_material(Some("translucent"), "windows"),
            "opaque"
        );
        assert_eq!(
            normalize_window_material(Some("nonsense"), "macos"),
            "opaque"
        );
        assert_eq!(normalize_window_material(None, "macos"), "opaque");
    }

    #[test]
    fn a_renderer_colour_is_accepted_only_as_a_six_digit_hex() {
        assert_eq!(normalize_background_color(Some("#F7F9FA")), "#f7f9fa");
        assert_eq!(normalize_background_color(Some("red")), CHROME_BACKGROUND);
        assert_eq!(normalize_background_color(Some("#fff")), CHROME_BACKGROUND);
        assert_eq!(
            normalize_background_color(Some("#zzzzzz")),
            CHROME_BACKGROUND
        );
        assert_eq!(normalize_background_color(None), CHROME_BACKGROUND);
    }

    #[test]
    fn caption_symbols_follow_the_background_luminance() {
        let dark = title_bar_overlay_for_color(Some(CHROME_BACKGROUND));
        assert_eq!(dark.symbol_color, "#dbe7ff");
        assert_eq!(dark.height, TITLE_BAR_HEIGHT);

        let light = title_bar_overlay_for_color(Some("#f7f9fa"));
        assert_eq!(light.symbol_color, "#101424");

        assert_eq!(title_bar_overlay_for_theme(Some("light")).color, "#f7f9fa");
        assert_eq!(title_bar_overlay_for_theme(Some("dark")).color, "#07090b");
        assert_eq!(title_bar_overlay_for_theme(None).color, "#07090b");
    }

    /// THE OWNER'S "BLACK, THEN LOADING" REPORT, ONE CAUSE OF IT.
    ///
    /// The window used to be painted `CHROME_BACKGROUND` (the dark value)
    /// unconditionally, before the skeleton document — whose own
    /// `prefers-color-scheme: light` branch paints `#f7f9fa` — ever got a
    /// chance to say what theme it actually resolved to. On a light-theme
    /// desktop that is a dark rectangle for however long the compositor takes
    /// to hand the skeleton's own first frame to the screen, then a hard cut
    /// to a light one — worse than the near-black-on-near-black gap the dark
    /// theme had. This pins the mapping so the two ends of the swap are
    /// always the same colour, in both themes, independent of a live window.
    #[test]
    fn the_native_background_follows_the_resolved_theme() {
        assert_eq!(chrome_background_for_theme(Some(tauri::Theme::Light)), "#f7f9fa");
        assert_eq!(chrome_background_for_theme(Some(tauri::Theme::Dark)), CHROME_BACKGROUND);
        // Unreadable theme (the query failed) falls back to the dark chrome,
        // which is also the skeleton's own `:root` default with no media
        // query matched — the two ends still agree.
        assert_eq!(chrome_background_for_theme(None), CHROME_BACKGROUND);
    }

    /// A document swap before the runtime exists (the skeleton's own load) has
    /// nothing to run and must not fail; once the hook is installed every swap
    /// runs it exactly once; a re-install replaces rather than stacks.
    #[test]
    fn the_document_replaced_hook_is_a_no_op_until_installed_and_runs_per_swap() {
        use std::sync::atomic::AtomicUsize;

        let handoff = StudioHandoff::default();
        handoff.notify_document_replaced();

        let runs = Arc::new(AtomicUsize::new(0));
        let counted = runs.clone();
        handoff.on_document_replaced(Arc::new(move || {
            counted.fetch_add(1, Ordering::SeqCst);
        }));
        handoff.notify_document_replaced();
        handoff.notify_document_replaced();
        assert_eq!(runs.load(Ordering::SeqCst), 2);

        let replaced = Arc::new(AtomicUsize::new(0));
        let counted = replaced.clone();
        handoff.on_document_replaced(Arc::new(move || {
            counted.fetch_add(1, Ordering::SeqCst);
        }));
        handoff.notify_document_replaced();
        assert_eq!(runs.load(Ordering::SeqCst), 2, "the first hook was replaced, not stacked");
        assert_eq!(replaced.load(Ordering::SeqCst), 1);
    }

    /// THE OTHER END OF THE SAME SWAP: the skeleton document's own CSS has to
    /// declare the identical two colours, or the mapping above is testing a
    /// promise the shipped asset does not keep. Read from the real file
    /// rather than a copy, so an edit to one side that forgets the other
    /// fails here instead of on the owner's screen.
    #[test]
    fn the_skeletons_background_matches_the_native_chrome_in_both_themes() {
        let skeleton = include_str!("../../shell-assets/studio-skeleton.html");
        let dark_declaration = format!("--skeleton-bg: {CHROME_BACKGROUND};");
        assert!(
            skeleton.contains(&dark_declaration),
            "expected the skeleton's default (:root) background to be exactly \
             CHROME_BACKGROUND ({CHROME_BACKGROUND}) — looked for {dark_declaration:?}"
        );
        let light_background = chrome_background_for_theme(Some(tauri::Theme::Light));
        let light_declaration = format!("--skeleton-bg: {light_background};");
        assert!(
            skeleton.contains(&light_declaration),
            "expected the skeleton's light-theme background to match \
             chrome_background_for_theme(Light) ({light_background}) — looked \
             for {light_declaration:?}"
        );
    }

    #[test]
    fn browser_state_lives_under_its_own_directory_and_not_beside_codevalanches() {
        let user_data = Path::new(r"C:\Users\owner\AppData\Roaming\creator-desktop");
        let studio = webview_data_directory(user_data, "main-studio");
        assert!(studio.ends_with(Path::new("webview2").join("main-studio")));
        assert!(studio.starts_with(user_data));
        assert_ne!(
            studio,
            webview_data_directory(
                user_data,
                crate::commands::authorities::computer_use::COMPUTER_USE_PIP_LABEL
            ),
            "two windows must not share one browser store"
        );
    }

    #[test]
    fn colours_reach_the_runtime_as_opaque_rgb() {
        assert_eq!(
            parse_color("#07090b"),
            Some(tauri::window::Color(0x07, 0x09, 0x0b, 255))
        );
    }

    // -----------------------------------------------------------------
    // The window the owner actually looks at
    // -----------------------------------------------------------------

    /// THE FLAGS, PINNED BY NAME, ON THE WINDOW THAT SURVIVED.
    ///
    /// The splash's equivalent test went with the splash, and the ghost it was
    /// about cannot happen to a window that is never created. What outlives it
    /// is the reason the ghost happened twice: compositor-visible decisions
    /// living as builder literals that nobody re-reads. Each of these four
    /// would be a defect the owner would see in one look:
    /// transparency shows the desktop through the application, always-on-top
    /// makes it impossible to put behind anything, `visible(true)` puts a blank
    /// rectangle on screen before the first document commits — the same flash,
    /// moved from 4.9 s to 0.25 s rather than removed — and an extension would
    /// sit inside the one origin that holds the desktop authority.
    #[test]
    fn the_studio_window_asks_for_exactly_the_chrome_that_was_reviewed() {
        assert_eq!(
            studio_window_chrome(std::env::consts::OS),
            StudioWindowChrome {
                decorations: cfg!(target_os = "macos"),
                transparent: false,
                always_on_top: false,
                visible_before_first_paint: false,
                browser_extensions: false,
            }
        );
        // The builder reads the const; the const cannot call `titlebar_plan`.
        // If those two ever disagreed the window would be built with one shape
        // and tested against another, which is the failure mode this whole
        // pattern exists to remove.
        assert_eq!(STUDIO_CHROME, studio_window_chrome(std::env::consts::OS));
        // And the platform split itself, so a plan that stopped distinguishing
        // macOS is caught here rather than as a missing caption bar.
        assert!(studio_window_chrome("macos").decorations);
        assert!(!studio_window_chrome("windows").decorations);
        assert!(!studio_window_chrome("linux").decorations);
    }

    // -----------------------------------------------------------------
    // Window first: the handoff
    // -----------------------------------------------------------------

    const PROXY_ORIGIN: &str = "http://127.42.43.44:43121";

    fn studio_url() -> tauri::Url {
        tauri::Url::parse(&format!("{PROXY_ORIGIN}/studio")).expect("studio url")
    }

    /// THE PROPERTY WINDOW-FIRST TURNS ON.
    ///
    /// The window now exists for seconds before there is a proxy, and its
    /// navigation policy is the only thing standing between that window and
    /// anywhere else. Unbound, it must admit nothing at all — not the origin it
    /// will eventually be bound to, not a loopback address, not a file.
    #[test]
    fn an_unbound_window_admits_no_origin_whatsoever() {
        let handoff = StudioHandoff::default();
        for candidate in [
            "http://127.42.43.44:43121/studio",
            "http://127.0.0.1:3000/studio",
            "http://localhost/studio",
            "https://example.invalid/",
            "file:///C:/Windows/System32/",
        ] {
            let url = tauri::Url::parse(candidate).expect("candidate");
            assert!(
                !handoff.allows_proxy_origin(&url),
                "{candidate} was admitted before the runtime bound an origin"
            );
        }
    }

    #[test]
    fn a_bound_window_admits_exactly_its_own_origin() {
        let handoff = StudioHandoff::default();
        handoff.bind(PROXY_ORIGIN, studio_url());
        assert!(handoff.allows_proxy_origin(&studio_url()));
        assert!(handoff.allows_proxy_origin(
            &tauri::Url::parse(&format!("{PROXY_ORIGIN}/studio/settings")).expect("path")
        ));
        for candidate in [
            // One port off, one scheme off, one host off, and the loopback the
            // proxy is NOT on. The origin comparison is exact.
            "http://127.42.43.44:43122/studio",
            "https://127.42.43.44:43121/studio",
            "http://127.0.0.1:43121/studio",
            "http://evil.example/studio",
        ] {
            let url = tauri::Url::parse(candidate).expect("candidate");
            assert!(
                !handoff.allows_proxy_origin(&url),
                "{candidate} was admitted by a window bound to {PROXY_ORIGIN}"
            );
        }
    }

    /// THE RACE, IN BOTH DIRECTIONS.
    ///
    /// Two clocks decide when the Studio document is asked for: the skeleton
    /// painting, and the bootstrap finishing. Cold, the skeleton wins by about
    /// four seconds — but "about" is not a guarantee, and a shell that only
    /// works in one order is a shell that hangs on the machine where the other
    /// one happens. Whichever arrives SECOND issues the navigation, and it is
    /// issued exactly once either way.
    #[test]
    fn the_studio_navigation_is_issued_once_whichever_clock_arrives_second() {
        // Skeleton first, then the runtime — the cold-boot order.
        let paint_first = StudioHandoff::default();
        paint_first.mark_painted();
        assert!(
            paint_first.pending_navigation().is_none(),
            "a painted window navigated before there was an origin to navigate to"
        );
        assert_eq!(
            paint_first.bind(PROXY_ORIGIN, studio_url()),
            Some(studio_url()),
            "binding the runtime behind a painted skeleton must issue the navigation"
        );
        assert!(
            paint_first.pending_navigation().is_none(),
            "the navigation was handed out twice"
        );

        // The runtime first, then the paint — the order a warm boot on a slow
        // WebView2 could produce.
        let bind_first = StudioHandoff::default();
        assert!(
            bind_first.bind(PROXY_ORIGIN, studio_url()).is_none(),
            "the window was navigated before its first frame was on screen"
        );
        bind_first.mark_painted();
        assert_eq!(
            bind_first.pending_navigation(),
            Some(studio_url()),
            "the first paint must issue a navigation the bind already parked"
        );
        assert!(bind_first.pending_navigation().is_none());
    }

    /// The window may not be walked to the Studio over a blank frame.
    ///
    /// WebView2 keeps painting the current document until the next one commits,
    /// which is the whole reason the skeleton exists — but only if there IS a
    /// current document. Navigating before the first frame commits would leave
    /// the window showing nothing for the length of the `/studio` load, which
    /// is the 3.4 s the owner was complaining about wearing a different hat.
    #[test]
    fn nothing_is_navigated_until_the_first_frame_is_on_screen() {
        let handoff = StudioHandoff::default();
        handoff.bind(PROXY_ORIGIN, studio_url());
        for _ in 0..5 {
            assert!(handoff.pending_navigation().is_none());
        }
        handoff.mark_painted();
        assert!(handoff.pending_navigation().is_some());
    }

    /// The watchdog flag belongs to the window, not to the watchdog.
    ///
    /// Under window-first the watchdog is armed in `attach_runtime`, seconds
    /// after the callback that disarms it was built. If they stopped sharing a
    /// flag, a Studio that loaded normally would still be torn down at the
    /// deadline — a working application killed two minutes in.
    #[test]
    fn the_load_flag_is_shared_between_the_window_and_a_watchdog_armed_later() {
        let handoff = StudioHandoff::default();
        let armed_later = handoff.load_flag();
        assert!(!armed_later.load(Ordering::Acquire));
        handoff.loaded.store(true, Ordering::Release);
        assert!(
            armed_later.load(Ordering::Acquire),
            "the watchdog armed after the window would never see the page load"
        );
    }

    // -----------------------------------------------------------------
    // The fatal document
    // -----------------------------------------------------------------

    fn fatal_url() -> tauri::Url {
        shell_document_url(STUDIO_FATAL_DOCUMENT).expect("fatal url")
    }

    /// THE BOUND ON THE WAIT, WHICH A REAL RUN PUT THERE.
    ///
    /// Running a boot that fails immediately — a payload with no `server.js` —
    /// on the built shell produced `main.fatal` at 4 ms, `window.created` at
    /// 228 ms and the process gone at 4,375 ms, with the message in the log and
    /// a skeleton on screen for the whole four seconds. The fatal path now waits
    /// for a surface, and the two ends of that wait are what this pins:
    ///
    /// - long enough to cover the window actually appearing (~250 ms measured,
    ///   with room for a machine that takes four times as long), or the wait
    ///   does nothing and the message is lost again;
    /// - shorter than the hold, or the wait becomes the reason a failed launch
    ///   sits there, which is the same defect wearing a stopwatch.
    #[test]
    fn the_fatal_path_waits_for_a_surface_but_never_longer_than_it_shows_one() {
        const {
            assert!(FATAL_SURFACE_WAIT.as_millis() >= 1_000);
            assert!(FATAL_SURFACE_WAIT.as_millis() < teardown::FATAL_MESSAGE_HOLD.as_millis());
        }
    }

    /// The flag the wait reads is the one the first paint sets.
    ///
    /// If these came apart, the fatal path would spend its whole bound waiting
    /// for a paint that had already happened and then navigate anyway — which
    /// works, but adds a second and a half to every late failure.
    #[test]
    fn the_fatal_path_reads_the_flag_the_first_paint_sets() {
        let handoff = StudioHandoff::default();
        assert!(!handoff.has_painted());
        handoff.mark_painted();
        assert!(handoff.has_painted());
    }

    #[test]
    fn the_fatal_document_is_admitted_exactly_once() {
        let gate = StudioFatalGate::default();
        assert!(gate.allows_fatal_document(&fatal_url()));
        assert!(
            !gate.allows_fatal_document(&fatal_url()),
            "a window that has been told the boot failed may not navigate itself anywhere"
        );
    }

    /// The two local allowances are SEPARATE, and that is deliberate.
    ///
    /// The skeleton's gate is spent on the first frame at ~263 ms. A late boot
    /// failure happens after that, so a fatal teardown sharing the skeleton's
    /// one allowance would find it already consumed and leave the skeleton
    /// breathing over a dying process — the item-14 lie, in a new document.
    #[test]
    fn spending_the_first_frame_does_not_spend_the_fatal_allowance() {
        let skeleton = StudioSkeletonGate::default();
        let fatal = StudioFatalGate::default();
        assert!(skeleton.allows_first_paint(&skeleton_url()));
        assert!(
            fatal.allows_fatal_document(&fatal_url()),
            "the fatal document could not reach a window that had already painted"
        );
        // And neither gate ever admits the other's document.
        assert!(!skeleton.allows_first_paint(&fatal_url()));
        assert!(!fatal.allows_fatal_document(&skeleton_url()));
    }

    #[test]
    fn nothing_but_that_exact_document_counts_as_the_fatal_document() {
        for candidate in [
            "http://tauri.localhost/studio-skeleton.html",
            "http://tauri.localhost/studio-fatal.html?code=x",
            "http://tauri.localhost/studio-fatal.html#x",
            "http://tauri.localhost:9/studio-fatal.html",
            "http://user@tauri.localhost/studio-fatal.html",
            "http://evil.example/studio-fatal.html",
            "https://tauri.localhost/studio-fatal.html",
        ] {
            let url = tauri::Url::parse(candidate).expect("candidate url");
            assert!(
                !StudioFatalGate::is_fatal(&url),
                "{candidate} must not be treated as the shell's fatal document"
            );
            assert!(!StudioFatalGate::default().allows_fatal_document(&url));
        }
    }

    /// Same constraint as the first frame, for a harder reason.
    ///
    /// By the time this document is on screen the sidecar and the proxy are
    /// already torn down and the process has four seconds left. A document that
    /// waited on a font, a stylesheet or a script would spend some of those
    /// four seconds failing to load and the user would watch a blank window
    /// disappear.
    #[test]
    fn the_fatal_document_ships_in_the_bundle_and_fetches_nothing() {
        let asset = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("shell-assets")
            .join(STUDIO_FATAL_DOCUMENT);
        let body = std::fs::read_to_string(&asset)
            .unwrap_or_else(|error| panic!("{} unreadable: {error}", asset.display()));
        for offender in ["src=", "href=", "@import", "url(", "<script"] {
            assert!(
                !body.contains(offender),
                "the fatal document must fetch nothing and run nothing; found {offender}"
            );
        }
        // It has to SAY something. A bounded fatal teardown that shows a blank
        // window for four seconds is the same incident with better logging.
        assert!(body.contains("could not finish starting"));
        assert!(body.contains("main.log"));
    }

    // -----------------------------------------------------------------
    // The Studio window's first frame
    // -----------------------------------------------------------------

    fn skeleton_url() -> tauri::Url {
        tauri::Url::parse(&format!(
            "{}://{}/{}",
            SHELL_DOCUMENT_ORIGIN.0, SHELL_DOCUMENT_ORIGIN.1, STUDIO_SKELETON_DOCUMENT
        ))
        .expect("skeleton url")
    }

    #[test]
    fn the_first_frame_document_is_admitted_exactly_once() {
        let gate = StudioSkeletonGate::default();
        assert!(gate.allows_first_paint(&skeleton_url()));
        assert!(
            !gate.allows_first_paint(&skeleton_url()),
            "a window that has painted and moved to the proxy origin may never \
             be walked back to a local document"
        );
    }

    #[test]
    fn nothing_but_that_exact_document_counts_as_the_first_frame() {
        for candidate in [
            "http://tauri.localhost/studio-fatal.html",
            "http://tauri.localhost/studio-skeleton.html?x=1",
            "http://tauri.localhost/studio-skeleton.html#x",
            "http://tauri.localhost:9/studio-skeleton.html",
            "http://user@tauri.localhost/studio-skeleton.html",
            "http://evil.example/studio-skeleton.html",
            "https://tauri.localhost/studio-skeleton.html",
        ] {
            let url = tauri::Url::parse(candidate).expect("candidate url");
            assert!(
                !StudioSkeletonGate::is_skeleton(&url),
                "{candidate} must not be treated as the Studio's own first frame"
            );
            assert!(!StudioSkeletonGate::default().allows_first_paint(&url));
        }
    }

    /// OWNER DECISION, 2026-09-21. The two clocks that reach this state share
    /// one piece of it, so the EDGES are what it reports and a repeat of the
    /// same edge is nothing.
    #[test]
    fn the_service_stopped_surface_reports_edges_and_never_an_ending() {
        let surface = ServiceStoppedSurface::default();
        assert!(!surface.is_showing());

        // Ordinary life: a boot, a crash, a recovery. Nothing on screen moves.
        for phase in ["starting", "healthy", "restarting", "healthy", "stopped"] {
            assert_eq!(
                surface.observe_phase(phase),
                ServiceStoppedAction::Nothing,
                "{phase} moved the window"
            );
        }
        assert!(!surface.is_showing());

        // The budget runs out. The terminal handler and the event sink both
        // see it; the first one to arrive shows the page.
        assert_eq!(
            surface.observe_phase("dead"),
            ServiceStoppedAction::ShowNotice
        );
        assert!(surface.is_showing());
        assert_eq!(surface.on_service_stopped(), ServiceStoppedAction::Nothing);
        assert_eq!(surface.observe_phase("dead"), ServiceStoppedAction::Nothing);

        // A restart that is on its way changes nothing: the page stays until
        // there is something behind it, so a failed attempt does not flash the
        // workspace at a runtime that is not there.
        assert_eq!(
            surface.observe_phase("restarting"),
            ServiceStoppedAction::Nothing
        );
        assert!(surface.is_showing());

        // It worked.
        assert_eq!(surface.observe_phase("healthy"), ServiceStoppedAction::Recover);
        assert!(!surface.is_showing());
        // And the next healthy frame is just a frame.
        assert_eq!(
            surface.observe_phase("healthy"),
            ServiceStoppedAction::Nothing
        );

        // Twice around, because a manual restart re-arms the ending.
        assert_eq!(surface.on_service_stopped(), ServiceStoppedAction::ShowNotice);
        assert_eq!(surface.observe_phase("healthy"), ServiceStoppedAction::Recover);
    }

    /// The whole vocabulary, exhaustively. This match is the guard: a variant
    /// that ended the process would have to be added here, in a test whose
    /// name says it must not exist.
    #[test]
    fn nothing_the_service_stopped_surface_can_ask_for_ends_the_application() {
        for action in [
            ServiceStoppedAction::Nothing,
            ServiceStoppedAction::ShowNotice,
            ServiceStoppedAction::Recover,
        ] {
            match action {
                // Each of these is a navigation, or nothing at all.
                ServiceStoppedAction::Nothing
                | ServiceStoppedAction::ShowNotice
                | ServiceStoppedAction::Recover => {}
            }
        }
    }

    /// The page the local server answers a navigation with while the service
    /// is stopped ships in the bundle and reaches nothing, exactly like the
    /// other two documents the shell can put on screen by itself.
    ///
    /// WHAT CHANGED ON 2026-09-21, SECOND ROUND, AND WHAT DID NOT. The page now
    /// carries one `href`, and this test used to forbid `href=` outright. The
    /// rule it was written for — THIS PAGE FETCHES NOTHING — is unchanged and
    /// is still the rule below: an `href` on an anchor is a destination a
    /// person may choose to go to, not a subresource the engine goes and gets,
    /// so the document still issues no request of its own. What replaced the
    /// blanket ban is strictly more specific than the ban was: exactly one
    /// `href`, its value pinned to the shell's own restart path, and that value
    /// proven to be a relative same-origin path — no scheme, no host, not even
    /// protocol-relative. `src=`, `@import` and `url(` are forbidden exactly as
    /// before, because each of those IS a fetch.
    #[test]
    fn the_service_stopped_document_ships_in_the_bundle() {
        let asset = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("shell-assets")
            .join(crate::proxy::SERVICE_STOPPED_DOCUMENT);
        let body = std::fs::read_to_string(&asset)
            .unwrap_or_else(|error| panic!("{} unreadable: {error}", asset.display()));
        // The proxy serves this file through `proxy::stopped_page`, so the file on disk and the wire cannot drift.
        let served = crate::proxy::stopped_page::render(&body, crate::proxy::stopped_page::PageLanguage::English, false);
        assert_eq!(served, crate::proxy::service_stopped_page());
        for offender in ["src=", "@import", "url("] {
            assert!(
                !body.contains(offender),
                "the service-stopped page must fetch nothing; found {offender}"
            );
        }

        // Exactly one destination, and it is the one the shell answers itself.
        let hrefs: Vec<&str> = body
            .match_indices("href=\"")
            .map(|(offset, needle)| {
                let rest = &body[offset + needle.len()..];
                let end = rest.find('"').expect("the one href is quoted");
                &rest[..end]
            })
            .collect();
        assert_eq!(
            body.matches("href=").count(),
            1,
            "the page carries one control and no other destination"
        );
        assert_eq!(hrefs, vec![crate::proxy::SERVICE_RESTART_PATH]);
        let target = hrefs[0];
        assert!(
            target.starts_with('/') && !target.starts_with("//"),
            "{target:?} must be a relative same-origin path"
        );
        assert!(
            !target.contains(':'),
            "{target:?} must carry no scheme and no host"
        );
    }

    #[test]
    fn the_first_frame_document_ships_in_the_bundle() {
        let asset = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("shell-assets")
            .join(STUDIO_SKELETON_DOCUMENT);
        let body = std::fs::read_to_string(&asset)
            .unwrap_or_else(|error| panic!("{} unreadable: {error}", asset.display()));
        // The whole point of a first frame is that it needs nothing else to
        // paint. A single external reference would put a round trip in front of
        // it, which is the defect this document exists to remove.
        for offender in ["src=", "href=", "@import", "url("] {
            assert!(
                !body.contains(offender),
                "the first frame must fetch nothing; found {offender}"
            );
        }
    }
}
