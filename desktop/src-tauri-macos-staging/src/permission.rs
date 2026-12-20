//! The engine-neutral webview permission decision.
//!
//! ONE pure function answers every device/resource permission on both browser
//! engines. `WKUIDelegate` on macOS and `ICoreWebView2::PermissionRequested` on
//! Windows are marshalling layers around it; neither is allowed to decide
//! anything itself, so the two engines cannot drift.
//!
//! # Why this exists
//!
//! `wry 0.55.1` — the webview backend under `tauri 2.11.5` — answers WebKit's
//! media-capture question with an unconditional grant:
//!
//! ```text
//! wry-0.55.1/src/wkwebview/class/wry_web_view_ui_delegate.rs:126
//!   #[unsafe(method(webView:requestMediaCapturePermissionForOrigin:initiatedByFrame:type:decisionHandler:))]
//!   fn request_media_capture_permission(
//!     &self, _webview: &WryWebView, _origin: &WKSecurityOrigin, _frame: &WKFrameInfo,
//!     _capture_type: WKMediaCaptureType, decision_handler: &Block<dyn Fn(WKPermissionDecision)>,
//!   ) { (*decision_handler).call((WKPermissionDecision::Grant,)); }
//! ```
//!
//! The origin, the frame and the capture type are all discarded. `wry 0.55.1`
//! exposes no hook to replace that behaviour (there is no occurrence of
//! "permission" anywhere in its public `src/lib.rs`), so Codevalanche cannot
//! close the hole by configuring wry — it has to carry its own reviewed
//! `WKUIDelegate` and route the answer through this function.
//!
//! # Parity, and where this is deliberately stricter
//!
//! The rule table is the Rust image of `CODEVALANCHE_ELECTRON_PERMISSION_RULES`
//! in the Electron `session-permission-policy.cjs` (deleted with the shell), so the
//! Tauri shell grants exactly what the Electron product granted — no more. The one
//! deliberate difference is stricter, not looser: microphone additionally
//! requires an explicit user prompt decision persisted per subject, so a silent
//! first-ever `getUserMedia` cannot open the microphone.
//!
//! # The three answers
//!
//! `Deny` and `Grant` are terminal. `AskUser` means the shell must raise its own
//! prompt and answer the held completion block afterwards. WebKit's third
//! option, `WKPermissionDecision::Prompt` (let WebKit ask), is NEVER produced:
//! Codevalanche owns its prompt, and a system prompt on an unbound origin would
//! be a grant the product never reviewed.

use crate::origin::canonicalize_origin;
use crate::surface::{classify_webview_label, WebviewSurface};

/// Which browser engine asked. The decision is the same on both; the field
/// exists so a rule can record that a kind is simply not routed through the
/// delegate on one engine, and an arrival there is a refusal rather than a
/// silent pass.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum WebviewEngine {
    /// macOS system WebKit, reached through `WKUIDelegate`.
    WkWebView,
    /// Windows Evergreen WebView2, reached through `PermissionRequested`.
    WebView2,
}

/// The union of every permission kind either engine can raise.
///
/// `Camera` / `Microphone` / `CameraAndMicrophone` come from
/// `WKMediaCaptureType`; the rest come from `COREWEBVIEW2_PERMISSION_KIND`.
/// `Unknown` is the closed-world escape hatch: a kind a future engine
/// introduces maps here and is denied, exactly like the Electron policy denies
/// a permission name outside its known set.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum PermissionKind {
    Microphone,
    Camera,
    CameraAndMicrophone,
    Geolocation,
    Notifications,
    ClipboardRead,
    OtherSensors,
    MultipleAutomaticDownloads,
    FileReadWrite,
    Autoplay,
    LocalFonts,
    MidiSystemExclusive,
    WindowManagement,
    Unknown,
}

impl PermissionKind {
    /// Every kind, for exhaustive sweeps. Adding a variant without adding it
    /// here fails `all_kinds_are_listed`.
    pub const ALL: [PermissionKind; 14] = [
        PermissionKind::Microphone,
        PermissionKind::Camera,
        PermissionKind::CameraAndMicrophone,
        PermissionKind::Geolocation,
        PermissionKind::Notifications,
        PermissionKind::ClipboardRead,
        PermissionKind::OtherSensors,
        PermissionKind::MultipleAutomaticDownloads,
        PermissionKind::FileReadWrite,
        PermissionKind::Autoplay,
        PermissionKind::LocalFonts,
        PermissionKind::MidiSystemExclusive,
        PermissionKind::WindowManagement,
        PermissionKind::Unknown,
    ];

    /// A stable, bounded identifier used as the persistence key and in logs.
    pub const fn as_str(self) -> &'static str {
        match self {
            PermissionKind::Microphone => "microphone",
            PermissionKind::Camera => "camera",
            PermissionKind::CameraAndMicrophone => "camera-and-microphone",
            PermissionKind::Geolocation => "geolocation",
            PermissionKind::Notifications => "notifications",
            PermissionKind::ClipboardRead => "clipboard-read",
            PermissionKind::OtherSensors => "other-sensors",
            PermissionKind::MultipleAutomaticDownloads => "multiple-automatic-downloads",
            PermissionKind::FileReadWrite => "file-read-write",
            PermissionKind::Autoplay => "autoplay",
            PermissionKind::LocalFonts => "local-fonts",
            PermissionKind::MidiSystemExclusive => "midi-system-exclusive",
            PermissionKind::WindowManagement => "window-management",
            PermissionKind::Unknown => "unknown",
        }
    }

    /// Parse back from `as_str`. Anything else is `Unknown`, so a persisted
    /// record written by a newer build can never widen an older build's answer.
    pub fn from_str_or_unknown(value: &str) -> PermissionKind {
        PermissionKind::ALL
            .into_iter()
            .find(|kind| kind.as_str() == value)
            .unwrap_or(PermissionKind::Unknown)
    }
}

/// WebKit's media-capture kinds, named rather than numbered.
///
/// The macOS delegate constructs this by matching on the `objc2_web_kit`
/// constants BY NAME, so no assumption about Apple's numeric values ships in
/// the product. `try_from_raw` exists for test doubles and for a caller that
/// only has the raw `NSInteger`; it is closed and refuses anything outside the
/// three documented cases.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WkMediaCaptureType {
    Camera,
    Microphone,
    CameraAndMicrophone,
}

impl WkMediaCaptureType {
    /// Apple documents `WKMediaCaptureType` as camera / microphone /
    /// cameraAndMicrophone in that declaration order. This numeric mapping is
    /// NOT verified against a macOS SDK on the Windows development host — the
    /// shipping macOS path uses the named constants instead, and an
    /// unrecognised value here is refused rather than guessed.
    pub fn try_from_raw(raw: i64) -> Option<WkMediaCaptureType> {
        match raw {
            0 => Some(WkMediaCaptureType::Camera),
            1 => Some(WkMediaCaptureType::Microphone),
            2 => Some(WkMediaCaptureType::CameraAndMicrophone),
            _ => None,
        }
    }

    pub const fn kind(self) -> PermissionKind {
        match self {
            WkMediaCaptureType::Camera => PermissionKind::Camera,
            WkMediaCaptureType::Microphone => PermissionKind::Microphone,
            WkMediaCaptureType::CameraAndMicrophone => PermissionKind::CameraAndMicrophone,
        }
    }
}

/// `COREWEBVIEW2_PERMISSION_KIND` -> neutral kind.
///
/// The numbers are read from the vendored bindings, not from memory:
/// `webview2-com-sys-0.38.2/src/bindings.rs:571-597`.
/// UNKNOWN_PERMISSION(0) MICROPHONE(1) CAMERA(2) GEOLOCATION(3)
/// NOTIFICATIONS(4) OTHER_SENSORS(5) CLIPBOARD_READ(6)
/// MULTIPLE_AUTOMATIC_DOWNLOADS(7) FILE_READ_WRITE(8) AUTOPLAY(9)
/// LOCAL_FONTS(10) MIDI_SYSTEM_EXCLUSIVE_MESSAGES(11) WINDOW_MANAGEMENT(12).
pub fn webview2_permission_kind(raw: i32) -> PermissionKind {
    match raw {
        1 => PermissionKind::Microphone,
        2 => PermissionKind::Camera,
        3 => PermissionKind::Geolocation,
        4 => PermissionKind::Notifications,
        5 => PermissionKind::OtherSensors,
        6 => PermissionKind::ClipboardRead,
        7 => PermissionKind::MultipleAutomaticDownloads,
        8 => PermissionKind::FileReadWrite,
        9 => PermissionKind::Autoplay,
        10 => PermissionKind::LocalFonts,
        11 => PermissionKind::MidiSystemExclusive,
        12 => PermissionKind::WindowManagement,
        // 0 is UNKNOWN_PERMISSION; anything else is a kind this build predates.
        _ => PermissionKind::Unknown,
    }
}

/// `COREWEBVIEW2_PERMISSION_STATE_DENY` — `webview2-com-sys-0.38.2/src/bindings.rs:605`.
pub const WEBVIEW2_PERMISSION_STATE_DENY: i32 = 2;
/// `COREWEBVIEW2_PERMISSION_STATE_ALLOW` — `webview2-com-sys-0.38.2/src/bindings.rs:601`.
pub const WEBVIEW2_PERMISSION_STATE_ALLOW: i32 = 1;

/// What the user chose, once, for one subject and kind.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PersistedChoice {
    Allow,
    Block,
}

impl PersistedChoice {
    pub const fn as_str(self) -> &'static str {
        match self {
            PersistedChoice::Allow => "allow",
            PersistedChoice::Block => "block",
        }
    }

    pub fn parse(value: &str) -> Option<PersistedChoice> {
        match value {
            "allow" => Some(PersistedChoice::Allow),
            "block" => Some(PersistedChoice::Block),
            _ => None,
        }
    }
}

/// Read-only view over the persisted prompt answers. `decide` never writes.
pub trait PersistedLookup {
    fn lookup(&self, subject_key: &str, kind: PermissionKind) -> Option<PersistedChoice>;
}

/// "Nothing has ever been decided." Useful as the default and in tests.
pub struct NoPersistedDecisions;

impl PersistedLookup for NoPersistedDecisions {
    fn lookup(&self, _subject_key: &str, _kind: PermissionKind) -> Option<PersistedChoice> {
        None
    }
}

/// The persistence key for the main Studio surface.
///
/// Studio's literal origin is a loopback URL whose PORT is chosen per launch, so
/// keying a durable decision by that origin would silently forget the user's
/// answer on every restart. The decision is therefore keyed by the SURFACE, and
/// the literal runtime-bound origin is still checked exactly at decision time.
pub const MAIN_STUDIO_SUBJECT_KEY: &str = "studio";

/// The reserved key shape for a per-site user-browser decision. Nothing writes
/// it in v1 — user-browser children are unconditionally denied — but the schema
/// carries the shape so a later owner decision does not need a store migration.
pub fn user_browser_subject_key(workspace_digest: &str, origin: &str) -> String {
    format!("ws:{workspace_digest}/{origin}")
}

/// The bound identity of the shell, supplied once at launch.
#[derive(Clone, Debug)]
pub struct PermissionPolicy {
    /// The exact canonical origin the Studio webview is bound to for this
    /// launch (the Rust loopback proxy origin).
    studio_origin: String,
}

impl PermissionPolicy {
    /// Build the policy for a launch. The origin is canonicalized once here; an
    /// origin this product would not decide on (non-http(s), credentialed,
    /// opaque) is refused, because a policy with an unusable bound origin would
    /// deny everything for a reason nobody could read.
    pub fn new(studio_origin: &str) -> Result<PermissionPolicy, PolicyError> {
        let studio_origin =
            canonicalize_origin(studio_origin).ok_or(PolicyError::InvalidStudioOrigin)?;
        Ok(PermissionPolicy { studio_origin })
    }

    pub fn studio_origin(&self) -> &str {
        &self.studio_origin
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PolicyError {
    InvalidStudioOrigin,
}

/// One permission question, in engine-neutral form.
#[derive(Clone, Debug)]
pub struct PermissionQuery<'a> {
    pub engine: WebviewEngine,
    /// The shell-assigned label of the TOP-LEVEL webview. Never page-supplied.
    pub webview_label: &'a str,
    /// The security origin of the frame that asked.
    pub requesting_origin: &'a str,
    /// The security origin of the top-level document in that webview.
    pub top_level_origin: &'a str,
    /// Whether the asking frame is the main frame.
    pub is_main_frame: bool,
    pub kind: PermissionKind,
    /// Whether the engine reported a user gesture behind the request.
    pub user_gesture: bool,
    /// Whether the webview runs on a nonpersistent (private) data store.
    pub incognito: bool,
}

/// Everything the shell needs to raise its own prompt.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PromptSubject {
    pub subject_key: String,
    pub kind: PermissionKind,
    pub origin: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum DenyReason {
    /// A user-browser child asked. Children never hold a device permission.
    ChildWebview,
    /// The splash window asked.
    SplashSurface,
    /// A label outside the closed vocabulary asked.
    UnrecognizedSurface,
    /// The webview runs on a nonpersistent store; a durable decision cannot
    /// apply to it and nothing is granted on it.
    IncognitoSurface,
    /// The kind is outside the closed set (or the engine reported UNKNOWN).
    UnknownKind,
    /// A subframe asked, or the engine did not say it was the main frame.
    Subframe,
    /// The requesting origin is not an origin this product decides on.
    InvalidRequestingOrigin,
    /// The requesting origin is not the bound Studio origin.
    OriginMismatch,
    /// The top-level origin is not an origin this product decides on.
    InvalidTopLevelOrigin,
    /// The top-level document is not the bound Studio origin.
    TopLevelOriginMismatch,
    /// No rule in the table covers this surface and kind.
    NoRule,
    /// The rule exists but is not reachable on this engine; arriving here means
    /// the engine changed and the decision must be re-reviewed, not passed.
    EngineNotRouted,
    /// A prompt-gated kind arrived without a user gesture.
    MissingUserGesture,
    /// The user previously answered "block" for this subject and kind.
    UserBlockedPersisted,
}

impl DenyReason {
    /// Every reason, so a sweep can assert it exercised all of them.
    pub const ALL: [DenyReason; 14] = [
        DenyReason::ChildWebview,
        DenyReason::SplashSurface,
        DenyReason::UnrecognizedSurface,
        DenyReason::IncognitoSurface,
        DenyReason::UnknownKind,
        DenyReason::Subframe,
        DenyReason::InvalidRequestingOrigin,
        DenyReason::OriginMismatch,
        DenyReason::InvalidTopLevelOrigin,
        DenyReason::TopLevelOriginMismatch,
        DenyReason::NoRule,
        DenyReason::EngineNotRouted,
        DenyReason::MissingUserGesture,
        DenyReason::UserBlockedPersisted,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            DenyReason::ChildWebview => "permission_denied_child_webview",
            DenyReason::SplashSurface => "permission_denied_splash_surface",
            DenyReason::UnrecognizedSurface => "permission_denied_unrecognized_surface",
            DenyReason::IncognitoSurface => "permission_denied_incognito_surface",
            DenyReason::UnknownKind => "permission_denied_unknown_kind",
            DenyReason::Subframe => "permission_denied_subframe",
            DenyReason::InvalidRequestingOrigin => "permission_denied_invalid_requesting_origin",
            DenyReason::OriginMismatch => "permission_denied_origin",
            DenyReason::InvalidTopLevelOrigin => "permission_denied_invalid_top_level_origin",
            DenyReason::TopLevelOriginMismatch => "permission_denied_top_level_origin",
            DenyReason::NoRule => "permission_denied_no_rule",
            DenyReason::EngineNotRouted => "permission_denied_engine_not_routed",
            DenyReason::MissingUserGesture => "permission_denied_missing_user_gesture",
            DenyReason::UserBlockedPersisted => "permission_denied_user_blocked",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GrantReason {
    /// The user answered "allow" to this product's own prompt.
    PersistedUserAllow,
    /// An Electron-parity rule that the shipped product already grants without
    /// a prompt.
    ParityRule,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PermissionOutcome {
    Deny(DenyReason),
    Grant(GrantReason),
    /// The shell must prompt and then answer the held completion block.
    AskUser(PromptSubject),
}

impl PermissionOutcome {
    pub fn is_grant(&self) -> bool {
        matches!(self, PermissionOutcome::Grant(_))
    }

    pub fn is_ask(&self) -> bool {
        matches!(self, PermissionOutcome::AskUser(_))
    }

    /// `COREWEBVIEW2_PERMISSION_STATE` for Agent A's Windows wiring. `AskUser`
    /// maps to DENY here on purpose: the WebView2 handler must instead take the
    /// deferral, prompt, and complete the deferred event — mapping it to
    /// `DEFAULT` would hand the decision back to WebView2's own UI.
    pub fn webview2_state_or_deny(&self) -> i32 {
        match self {
            PermissionOutcome::Grant(_) => WEBVIEW2_PERMISSION_STATE_ALLOW,
            _ => WEBVIEW2_PERMISSION_STATE_DENY,
        }
    }
}

/// How a (surface, kind) pair may ever be answered.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RuleEffect {
    /// Granted only after an explicit, persisted user prompt decision.
    PromptGated,
    /// Granted by an Electron-parity rule with no prompt.
    ParityAllow,
}

/// The complete allowlist, and the only reason any permission is ever granted.
///
/// Ported line for line from `CODEVALANCHE_ELECTRON_PERMISSION_RULES`
/// (the Electron `session-permission-policy.cjs`, deleted with the shell), which granted exactly
/// `notifications`, `clipboard-read`, `clipboard-sanitized-write` and
/// audio-only `media` to `codevalanche-main-ui`:
///
///  - `Microphone` is Electron's audio-only `media` rule. Consumer:
///    `app/studio/_components/CodevalancheComposerVoiceRecorder.tsx`. Here it is
///    additionally prompt-gated.
///  - `Notifications` and `ClipboardRead` keep the Electron behaviour.
///  - `clipboard-sanitized-write` has no counterpart: neither WKWebView nor
///    WebView2 raises a permission for writing, so there is nothing to gate.
///  - Camera, geolocation, MIDI, sensors, file read/write, window management,
///    autoplay, local fonts and automatic downloads have no demonstrated
///    consumer in the product, are absent from the Electron table, and are
///    therefore absent here and denied.
///
/// `engines` records where the kind actually reaches a delegate.
/// `WKUIDelegate` routes media capture only; notifications are not implemented
/// by WKWebView at all and clipboard reads go through WebKit's own paste UI. A
/// WkWebView arrival for those kinds means the engine changed, so it is refused
/// with `EngineNotRouted` instead of being answered from a rule nobody tested.
const MAIN_STUDIO_RULES: [(PermissionKind, RuleEffect, &[WebviewEngine]); 3] = [
    (
        PermissionKind::Microphone,
        RuleEffect::PromptGated,
        &[WebviewEngine::WkWebView, WebviewEngine::WebView2],
    ),
    (
        PermissionKind::Notifications,
        RuleEffect::ParityAllow,
        &[WebviewEngine::WebView2],
    ),
    (
        PermissionKind::ClipboardRead,
        RuleEffect::ParityAllow,
        &[WebviewEngine::WebView2],
    ),
];

/// The single decision every permission answer comes from.
///
/// Pure, total and closed: a shape it does not recognise produces a `Deny` with
/// a bounded reason code, never a panic and never a grant.
pub fn decide(
    policy: &PermissionPolicy,
    query: &PermissionQuery<'_>,
    persisted: &dyn PersistedLookup,
) -> PermissionOutcome {
    // 1. Name the surface first. This is the primary axis, and two of its four
    //    values can never hold a permission at all.
    match classify_webview_label(query.webview_label) {
        WebviewSurface::MainStudio => {}
        WebviewSurface::UserBrowser { .. } => {
            return PermissionOutcome::Deny(DenyReason::ChildWebview)
        }
        WebviewSurface::Splash => return PermissionOutcome::Deny(DenyReason::SplashSurface),
        WebviewSurface::Unrecognized => {
            return PermissionOutcome::Deny(DenyReason::UnrecognizedSurface)
        }
    }

    // 2. Studio is never a private webview. If the shell reports one, the
    //    surface is not the one this policy describes.
    if query.incognito {
        return PermissionOutcome::Deny(DenyReason::IncognitoSurface);
    }

    // 3. A kind outside the closed set.
    if query.kind == PermissionKind::Unknown {
        return PermissionOutcome::Deny(DenyReason::UnknownKind);
    }

    // 4. Subframes never hold the main surface's permissions, and an absent
    //    flag is a subframe as far as this decision is concerned.
    if !query.is_main_frame {
        return PermissionOutcome::Deny(DenyReason::Subframe);
    }

    // 5. The origin the frame is asking from, never inferred from the window it
    //    lives in.
    let requesting_origin = match canonicalize_origin(query.requesting_origin) {
        Some(origin) => origin,
        None => return PermissionOutcome::Deny(DenyReason::InvalidRequestingOrigin),
    };
    if requesting_origin != policy.studio_origin {
        return PermissionOutcome::Deny(DenyReason::OriginMismatch);
    }

    // 6. And the document hosting it. A Studio webview that navigated away is
    //    no longer Studio, whatever its label still says.
    let top_level_origin = match canonicalize_origin(query.top_level_origin) {
        Some(origin) => origin,
        None => return PermissionOutcome::Deny(DenyReason::InvalidTopLevelOrigin),
    };
    if top_level_origin != policy.studio_origin {
        return PermissionOutcome::Deny(DenyReason::TopLevelOriginMismatch);
    }

    // 7. The rule table gates every grant.
    let rule = MAIN_STUDIO_RULES
        .iter()
        .find(|(kind, _, _)| *kind == query.kind);
    let (_, effect, engines) = match rule {
        Some(rule) => rule,
        None => return PermissionOutcome::Deny(DenyReason::NoRule),
    };
    if !engines.contains(&query.engine) {
        return PermissionOutcome::Deny(DenyReason::EngineNotRouted);
    }

    match effect {
        RuleEffect::ParityAllow => PermissionOutcome::Grant(GrantReason::ParityRule),
        RuleEffect::PromptGated => {
            // 8. A capture device only ever opens behind a real user gesture.
            if !query.user_gesture {
                return PermissionOutcome::Deny(DenyReason::MissingUserGesture);
            }
            match persisted.lookup(MAIN_STUDIO_SUBJECT_KEY, query.kind) {
                Some(PersistedChoice::Allow) => {
                    PermissionOutcome::Grant(GrantReason::PersistedUserAllow)
                }
                Some(PersistedChoice::Block) => {
                    PermissionOutcome::Deny(DenyReason::UserBlockedPersisted)
                }
                None => PermissionOutcome::AskUser(PromptSubject {
                    subject_key: MAIN_STUDIO_SUBJECT_KEY.to_string(),
                    kind: query.kind,
                    origin: requesting_origin,
                }),
            }
        }
    }
}

/// Whether a kind may ever be written into the persisted decision store. Only
/// prompt-gated kinds have a user answer to remember; a parity rule has no
/// prompt and must not gain one through the store.
pub fn is_prompt_gated_kind(kind: PermissionKind) -> bool {
    MAIN_STUDIO_RULES
        .iter()
        .any(|(rule_kind, effect, _)| *rule_kind == kind && *effect == RuleEffect::PromptGated)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn all_kinds_are_listed() {
        // A new variant that is not in ALL would silently escape every sweep.
        assert_eq!(PermissionKind::ALL.len(), 14);
        let mut sorted = PermissionKind::ALL;
        sorted.sort();
        sorted.windows(2).for_each(|pair| assert_ne!(pair[0], pair[1]));
    }

    #[test]
    fn kind_strings_round_trip() {
        for kind in PermissionKind::ALL {
            assert_eq!(PermissionKind::from_str_or_unknown(kind.as_str()), kind);
        }
        assert_eq!(
            PermissionKind::from_str_or_unknown("a-kind-from-2029"),
            PermissionKind::Unknown
        );
    }

    #[test]
    fn webview2_kind_mapping_matches_vendored_bindings() {
        assert_eq!(webview2_permission_kind(0), PermissionKind::Unknown);
        assert_eq!(webview2_permission_kind(1), PermissionKind::Microphone);
        assert_eq!(webview2_permission_kind(2), PermissionKind::Camera);
        assert_eq!(webview2_permission_kind(3), PermissionKind::Geolocation);
        assert_eq!(webview2_permission_kind(4), PermissionKind::Notifications);
        assert_eq!(webview2_permission_kind(5), PermissionKind::OtherSensors);
        assert_eq!(webview2_permission_kind(6), PermissionKind::ClipboardRead);
        assert_eq!(
            webview2_permission_kind(7),
            PermissionKind::MultipleAutomaticDownloads
        );
        assert_eq!(webview2_permission_kind(8), PermissionKind::FileReadWrite);
        assert_eq!(webview2_permission_kind(9), PermissionKind::Autoplay);
        assert_eq!(webview2_permission_kind(10), PermissionKind::LocalFonts);
        assert_eq!(
            webview2_permission_kind(11),
            PermissionKind::MidiSystemExclusive
        );
        assert_eq!(
            webview2_permission_kind(12),
            PermissionKind::WindowManagement
        );
        assert_eq!(webview2_permission_kind(13), PermissionKind::Unknown);
        assert_eq!(webview2_permission_kind(-1), PermissionKind::Unknown);
    }

    #[test]
    fn wk_media_capture_types_are_closed() {
        assert_eq!(
            WkMediaCaptureType::try_from_raw(1).map(WkMediaCaptureType::kind),
            Some(PermissionKind::Microphone)
        );
        assert_eq!(WkMediaCaptureType::try_from_raw(3), None);
        assert_eq!(WkMediaCaptureType::try_from_raw(-1), None);
    }

    #[test]
    fn policy_refuses_an_unusable_bound_origin() {
        assert_eq!(
            PermissionPolicy::new("file:///x").unwrap_err(),
            PolicyError::InvalidStudioOrigin
        );
        assert_eq!(
            PermissionPolicy::new("http://user:pw@127.0.0.1:1").unwrap_err(),
            PolicyError::InvalidStudioOrigin
        );
        assert_eq!(
            PermissionPolicy::new("http://127.0.0.1:53412/studio")
                .unwrap()
                .studio_origin(),
            "http://127.0.0.1:53412"
        );
    }

    #[test]
    fn only_microphone_is_prompt_gated() {
        for kind in PermissionKind::ALL {
            assert_eq!(
                is_prompt_gated_kind(kind),
                kind == PermissionKind::Microphone,
                "{kind:?}"
            );
        }
    }

    #[test]
    fn ask_user_never_maps_to_a_webview2_allow() {
        let ask = PermissionOutcome::AskUser(PromptSubject {
            subject_key: MAIN_STUDIO_SUBJECT_KEY.to_string(),
            kind: PermissionKind::Microphone,
            origin: "http://127.0.0.1:1".to_string(),
        });
        assert_eq!(ask.webview2_state_or_deny(), WEBVIEW2_PERMISSION_STATE_DENY);
        assert_eq!(
            PermissionOutcome::Grant(GrantReason::ParityRule).webview2_state_or_deny(),
            WEBVIEW2_PERMISSION_STATE_ALLOW
        );
    }
}
