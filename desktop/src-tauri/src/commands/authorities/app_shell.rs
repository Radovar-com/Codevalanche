//! The `appShell` group authority: native activity notifications.
//!
//! `register_all` must register AppShell even on platforms without a presenter.
//! Delivery errors are best-effort and cannot interrupt a run.
//!
//! ## What decides what
//!
//! The DECISION is the shipped one, ported from
//! `lib/desktop/codevalancheDesktopNotifications.ts` field for field, so the
//! Settings screen and this authority cannot disagree:
//!
//! * `enabled` and `systemNotifications` are master gates;
//! * each event has its own frequency — `never`, `unfocused`, `always`;
//! * `unfocused` means exactly that: nothing is shown while the Studio has
//!   focus, because the user is already looking at it;
//! * `sound` is a separate opt-in channel, still under the master toggle; and
//! * `hideSensitiveDetails` (ON by default) keeps the copy generic. With it off
//!   the ONLY extra context is the workspace name — prompts, paths, commands,
//!   diffs and terminal output are refused by shape in
//!   [`crate::commands::app_shell`] and never reach this file.
//!
//! ## What this authority does NOT do
//!
//! It never invents copy, never takes a title or body from the renderer, and
//! never puts an identifier the renderer chose into anything but a
//! percent-encoded `/studio` query.
//!
//! ## Run-lifecycle channels (#92; Projects PT-74)
//!
//! `phoneNotifications` is ON by default and is fed by the RUN LIFECYCLE
//! alone: the run journal's observer (`agents_run_alerts`; before it the
//! sidecar's, over the signed backend lifecycle lane) sends every run's
//! approval, question, end and failure to
//! [`AppShellAuthorityImpl::publish_run_notification`], with the copy already
//! in the app's language. The renderer only knows the conversation open on the
//! desktop, so its `notifications.publish` no longer pushes — one event, one
//! push, including runs started from the phone. The signed lifecycle lane also
//! reaches the existing OS presenter for closed projects, with independent
//! channel preferences and the same OS deduplication as renderer publishes.

use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use codevalanche_desktop_domain_api::settings::{SettingsEnvironment, SettingsStore};
use serde_json::{json, Value};

use crate::commands::app_shell::NotificationAuthority;
use crate::commands::appearance::{write, Notification, Publish};

/// How many recent event identities are remembered for deduplication.
///
/// In memory and per launch, deliberately. The identity is a run-scoped event
/// id; remembering it across launches would suppress a notification for an
/// event the user never saw because the application was closed, which is the
/// opposite of the point. Bounded so a long session cannot grow it without end.
const DEDUPLICATION_WINDOW: usize = 512;

/// The bounds of a lifecycle notification's localized copy, in characters —
/// the same ones the bridge's `buildPushMessage` enforces.
const PHONE_TITLE_MAX: usize = 120;
const PHONE_BODY_MAX: usize = 240;

/// Delivers one OS notification. Injected so the decision above is testable
/// without a desktop session, and so a platform with no notification surface
/// refuses with its own code instead of pretending.
pub type NotificationPresenter = Arc<dyn Fn(&str, &str, Option<&str>) -> Result<(), ()> + Send + Sync>;

#[path = "app_shell_notification_taps.rs"]
pub(crate) mod notification_taps;

// The lifecycle observer and Studio's fallback both see individual turns.
// Only Studio's work-result event carries the verdict of all workers.
fn mission_turn(event: &str, run_id: &str) -> bool {
    matches!(event, "finished" | "failure")
        && run_id.starts_with(crate::native_composition::missions::MISSIONS_RUN)
}

/// n10 F5: the operating system's language, as a BCP 47 tag, for a profile
/// whose interface follows the system. Injected so tests read one language
/// whatever machine runs them.
pub type SystemLocale = Arc<dyn Fn() -> String + Send + Sync>;

/// The words of OS notifications (n10 F5).
#[path = "app_shell_copy.rs"]
pub mod copy;

/// `SystemLocale` from the operating system's preferred UI languages.
pub fn operating_system_locale() -> SystemLocale {
    Arc::new(|| crate::window::fatal_page::system_language().tag().to_owned())
}

/// Whether the Studio window has focus right now. `unfocused` frequencies mean
/// nothing without it, so it is a required input rather than an assumption.
pub type FocusReader = Arc<dyn Fn() -> bool + Send + Sync>;

/// The honest presenter for a platform with no wired notification surface: it
/// refuses, and the refusal reaches the renderer as `native_notification_unavailable`.
pub fn unavailable_presenter() -> NotificationPresenter {
    Arc::new(|_title: &str, _body: &str, _href| Err(()))
}

/// `focused: false` — the safe default. Assuming focus would silence every
/// `unfocused` event; assuming no focus at worst shows one notification the
/// user did not need.
pub fn assume_unfocused() -> FocusReader {
    Arc::new(|| false)
}

/// Pushes one event to the paired phones through the mobile bridge host.
///
/// Injected, like the presenter: the decision (settings, frequency, focus,
/// dedup) is made HERE; the bridge only carries it. The request is the host's
/// `notifyPhones` shape — event, routing ids and the run lifecycle's localized
/// title and body, never a workspace name — and the answer is kept for the
/// log only.
pub type PhoneNotifier = Arc<dyn Fn(&Value) -> Value + Send + Sync>;

pub struct AppShellConfig {
    /// The settings file this profile actually reads, resolved once by the
    /// shell (including the legacy compatibility location) rather than guessed
    /// here — a second resolver is a second answer waiting to disagree.
    pub settings_path: PathBuf,
    pub presenter: NotificationPresenter,
    pub focused: FocusReader,
    /// `None` on a shell without a mobile bridge: `phoneNotifications` then
    /// reads as a channel with nobody behind it, and nothing pretends.
    pub phone_notifier: Option<PhoneNotifier>,
    /// n10 F5: the language when Settings says "follow this machine".
    pub system_locale: SystemLocale,
}

pub struct AppShellAuthorityImpl {
    config: AppShellConfig,
    recent: Mutex<VecDeque<String>>,
    /// The phone channel's own identities: a lifecycle event retried by the
    /// sidecar is one push, and it never consumes the desktop's claim.
    recent_phone: Mutex<VecDeque<String>>,
}

/// `normalizeCodevalancheNotificationSettings`, with the same defaults.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct NotificationSettings {
    pub enabled: bool,
    pub approval_requests: Frequency,
    pub agent_finished: Frequency,
    pub failures: Frequency,
    pub system_notifications: bool,
    /// Send remote push notifications to paired phones (default ON since #92,
    /// owner 11 Oct 2026: a paired phone is a full remote and hears about its runs).
    pub phone_notifications: bool,
    pub sound: bool,
    pub sound_decision: bool,
    pub sound_blocked: bool,
    pub sound_finished: bool,
    pub sound_mission: bool,
    pub hide_sensitive_details: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Frequency {
    Never,
    Unfocused,
    Always,
}

impl Default for NotificationSettings {
    /// `createDefaultCodevalancheNotificationSettings`.
    fn default() -> Self {
        Self {
            enabled: true,
            approval_requests: Frequency::Always,
            agent_finished: Frequency::Unfocused,
            failures: Frequency::Always,
            system_notifications: true,
            phone_notifications: true,
            sound: false,
            sound_decision: true,
            sound_blocked: true,
            sound_finished: true,
            sound_mission: false,
            hide_sensitive_details: true,
        }
    }
}

impl NotificationSettings {
    fn frequency_for(&self, event: &str) -> Frequency {
        match event {
            // A question waits on the person exactly like an approval does.
            "approval" | "question" => self.approval_requests,
            "finished" => self.agent_finished,
            _ => self.failures,
        }
    }

    /// The event's own frequency, the same for every channel.
    fn due(&self, event: &str, focused: bool) -> bool {
        match self.frequency_for(event) {
            Frequency::Never => false,
            Frequency::Unfocused => !focused,
            Frequency::Always => true,
        }
    }

    /// `shouldShowCodevalancheNotification`.
    pub fn should_show(&self, event: &str, focused: bool) -> bool {
        self.enabled && self.system_notifications && self.due(event, focused)
    }

    /// Authorize the channel here. The renderer rechecks the exact result kind before playback.
    pub fn should_play_sound(&self, event: &str, focused: bool) -> bool {
        self.enabled && self.sound && self.due(event, focused) && match event {
            "finished" => self.sound_finished || self.sound_mission,
            "approval" | "question" => self.sound_decision,
            "failure" => self.sound_blocked,
            _ => false,
        }
    }

    /// The phone channel: the same master toggle and per-event frequency as
    /// the desktop one, under `phoneNotifications` instead of
    /// `systemNotifications`. `unfocused` still means unfocused — a person
    /// looking at the Studio does not need the phone to buzz about it.
    pub fn should_push_phone(&self, event: &str, focused: bool) -> bool {
        self.enabled && self.phone_notifications && self.due(event, focused)
    }
}

fn frequency_from(value: Option<&str>, fallback: Frequency) -> Frequency {
    match value {
        Some("never") => Frequency::Never,
        Some("unfocused") => Frequency::Unfocused,
        Some("always") => Frequency::Always,
        _ => fallback,
    }
}

fn settings_store(settings_path: &std::path::Path) -> Option<SettingsStore> {
    let path = std::path::absolute(settings_path).ok()?;
    Some(SettingsStore::new(SettingsEnvironment::explicit(path)))
}

/// Reads the normalized notification preferences. Unavailable settings use the
/// shipped defaults so a fresh profile can still receive notifications.
pub(crate) fn read_notification_settings(settings_path: &std::path::Path) -> NotificationSettings {
    let defaults = NotificationSettings::default();
    let Some(block) =
        settings_store(settings_path).and_then(|store| store.shell_notifications_compat())
    else {
        return defaults;
    };
    let boolean = |key: &str, fallback: bool| block[key].as_bool().unwrap_or(fallback);
    let frequency = |key: &str, fallback: Frequency| frequency_from(block[key].as_str(), fallback);
    NotificationSettings {
        enabled: boolean("enabled", defaults.enabled),
        approval_requests: frequency("approvalRequests", defaults.approval_requests),
        agent_finished: frequency("agentFinished", defaults.agent_finished),
        failures: frequency("failures", defaults.failures),
        system_notifications: boolean("systemNotifications", defaults.system_notifications),
        phone_notifications: boolean("phoneNotifications", defaults.phone_notifications),
        sound: boolean("sound", defaults.sound),
        sound_decision: boolean("soundDecision", false),
        sound_blocked: boolean("soundBlocked", false),
        sound_finished: boolean("soundFinished", true),
        sound_mission: boolean("soundMission", false),
        hide_sensitive_details: boolean("hideSensitiveDetails", defaults.hide_sensitive_details),
    }
}

/// The notification for `event` (n10 F5): in `locale`'s language; the
/// project's name is its title only when the owner turned "Hide sensitive
/// details" off.
fn build_payload(
    settings: &NotificationSettings,
    event: &str,
    workspace_name: &str,
    locale: &str,
) -> Option<(String, String)> {
    copy::payload(locale, event, settings.hide_sensitive_details, workspace_name)
}

/// `settings.localization.uiLocale`, unless it is missing or "system".
pub fn read_ui_locale(settings_path: &std::path::Path) -> Option<String> {
    settings_store(settings_path)?.shell_ui_locale_compat()
}

/// `/studio?workspaceId=…&conversationId=…`, percent-encoded.
///
/// Encoded because the identifiers are renderer-supplied. An unencoded `&` or
/// `#` would either split the query into a third parameter — which
/// [`crate::commands::app_shell::validate_response`] refuses outright — or
/// change where the click lands.
pub fn studio_href(workspace_id: &str, conversation_id: &str) -> String {
    const QUERY: &percent_encoding::AsciiSet = &percent_encoding::NON_ALPHANUMERIC
        .remove(b'-')
        .remove(b'_')
        .remove(b'.')
        .remove(b'~');
    let encode = |value: &str| percent_encoding::utf8_percent_encode(value, QUERY).to_string();
    format!(
        "/studio?workspaceId={}&conversationId={}",
        encode(workspace_id),
        encode(conversation_id)
    )
}

/// The question a request's notification opens, as the Studio's own request
/// links name it. It only shows the question: nothing is answered by a tap.
fn request_fragment(identity: &str) -> String {
    let event = identity.split("::").next().unwrap_or_default();
    let Some((kind, id)) = event.strip_prefix("codevalanche-").and_then(|request| request.split_once(':')) else {
        return String::new();
    };
    if !matches!(kind, "approval" | "question") || !is_routing_id(id, 160) {
        return String::new();
    }
    let id = percent_encoding::utf8_percent_encode(id, percent_encoding::NON_ALPHANUMERIC);
    format!("#projects-native-request-run-decision%3A{kind}%3A{id}")
}

impl AppShellAuthorityImpl {
    pub fn new(config: AppShellConfig) -> Self {
        Self {
            config,
            recent: Mutex::new(VecDeque::new()),
            recent_phone: Mutex::new(VecDeque::new()),
        }
    }

    /// Returns whether this identity has been seen before, remembering it
    /// either way.
    fn claim_identity(&self, identity: &str) -> bool {
        Self::claim_in(&self.recent, identity)
    }

    fn claim_in(window: &Mutex<VecDeque<String>>, identity: &str) -> bool {
        let mut recent = window
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if recent.iter().any(|seen| seen == identity) {
            return true;
        }
        if recent.len() >= DEDUPLICATION_WINDOW {
            recent.pop_front();
        }
        recent.push_back(identity.to_owned());
        false
    }
}

impl AppShellAuthorityImpl {
    fn present_system(&self, settings: &NotificationSettings, event: &str, identity: &str,
        copy: (&str, &str), target: (&str, &str), run_id: &str) -> Value {
        let href = studio_href(target.0, target.1);
        if mission_turn(event, run_id) {
            return write::<Publish>(Notification::Muted { sound: false, href });
        }
        let focused = (self.config.focused)();
        let play_sound = settings.should_play_sound(event, focused);
        let result = identity.starts_with("work-result:") && identity == run_id;

        // MUTED IS NOT AN ERROR. The user asked for silence and got it, and the
        // renderer distinguishes "muted" from "failed" precisely so a disabled
        // channel does not look like a broken one.
        if !settings.should_show(event, focused) {
            // Completion audio and visual notifications are independent settings.
            return write::<Publish>(Notification::Muted {
                sound: play_sound && (!result || !self.claim_identity(identity)),
                href,
            });
        }

        if self.claim_identity(identity) {
            return write::<Publish>(Notification::Duplicate {
                sound: play_sound && !result,
                href,
            });
        }

        let destination = (is_routing_id(target.0, 160) && is_routing_id(target.1, 160))
            .then(|| format!("{href}{}", request_fragment(identity)));
        match (self.config.presenter)(copy.0, copy.1, destination.as_deref()) {
            Ok(()) => write::<Publish>(Notification::Delivered { sound: play_sound, href }),
            // Nobody saw it: the other lane, or a retry, may still show it.
            // The failure keeps the href, so the renderer knows where it pointed.
            Err(()) => {
                self.recent.lock().unwrap_or_else(std::sync::PoisonError::into_inner).retain(|seen| seen != identity);
                write::<Publish>(Notification::Failed { href })
            }
        }
    }
}

impl NotificationAuthority for AppShellAuthorityImpl {
    fn publish(&self, request: &Value) -> Value {
        // The renderer adapter validates its exact shape; only the signed
        // lifecycle lane below can supply already-localized generic copy.
        let field = |key: &str| request.get(key).and_then(Value::as_str).unwrap_or_default();
        let event = field("event");
        let settings = read_notification_settings(&self.config.settings_path);
        let identity = match request.get("approvalId").and_then(Value::as_str) {
            Some(approval) => format!("{}::{approval}", field("eventId")),
            None => field("eventId").to_owned(),
        };
        let locale = read_ui_locale(&self.config.settings_path).unwrap_or_else(|| (self.config.system_locale)());
        let Some((title, body)) = build_payload(&settings, event, field("workspaceName"), &locale) else {
            return write::<Publish>(Notification::Invalid {});
        };
        self.present_system(&settings, event, &identity, (&title, &body),
            (field("workspaceId"), field("conversationId")), field("providerTaskId"))
    }
}

/// The bridge's `ID_PATTERN` (`^[A-Za-z0-9_.:-]{1,160}$`), with the length bound
/// as a parameter: an event id embeds an approval or question id, so it may be
/// longer than the ids the phone routes on.
fn is_routing_id(value: &str, max: usize) -> bool {
    (1..=max).contains(&value.len())
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b':' | b'-'))
}

/// One line of copy: non-blank, bounded in characters, no control or line
/// separator characters — the same rule the bridge applies before Expo.
fn is_phone_copy(value: &str, max: usize) -> bool {
    !value.trim().is_empty()
        && value.chars().count() <= max
        && !value
            .chars()
            .any(|c| c.is_control() || c == '\u{2028}' || c == '\u{2029}')
}

impl AppShellAuthorityImpl {
    /// One signed run-lifecycle event for independent desktop and phone channels.
    ///
    /// The sidecar's journal observer calls this — through the signed backend
    /// lifecycle lane — for every run: the phone's own runs and conversations
    /// nobody has open on the desktop included. The copy arrives already in
    /// the app's language from the shipped bundles; it is checked for shape
    /// here, never composed. The decision is this authority's: the master
    /// toggle, `phoneNotifications`, the event's frequency and focus, and one
    /// push per event id however often the sidecar retries it.
    pub fn publish_run_notification(&self, notification: &Value) -> Value {
        self.publish_on_channels(notification, false, true)
    }

    /// The native journal can wake the desktop without enabling the phone channel.
    pub(super) fn publish_on_channels(&self, notification: &Value, background: bool, phone: bool) -> Value {
        let text = |key: &str| notification.get(key).and_then(Value::as_str);
        let optional_id = |key: &str| match notification.get(key) {
            None | Some(Value::Null) => Some(None),
            Some(Value::String(value)) if value.is_empty() => Some(None),
            Some(Value::String(value)) if is_routing_id(value, 160) => Some(Some(value.as_str())),
            Some(_) => None,
        };
        let (Some(event), Some(event_id), Some(run_id), Some(title), Some(body)) =
            (text("event"), text("eventId"), text("runId"), text("title"), text("body"))
        else {
            return json!({ "ok": false, "error": "run_notification_invalid" });
        };
        let (Some(workspace_id), Some(conversation_id), Some(approval_id)) = (
            optional_id("workspaceId"),
            optional_id("conversationId"),
            optional_id("approvalId"),
        ) else {
            return json!({ "ok": false, "error": "run_notification_invalid" });
        };
        if !matches!(event, "approval" | "question" | "finished" | "failure")
            || !is_routing_id(event_id, 256)
            || !is_routing_id(run_id, 160)
            || !is_phone_copy(title, PHONE_TITLE_MAX)
            || !is_phone_copy(body, PHONE_BODY_MAX)
        {
            return json!({ "ok": false, "error": "run_notification_invalid" });
        }

        let settings = read_notification_settings(&self.config.settings_path);
        let identity = match approval_id {
            Some(approval) => format!("{event_id}::{approval}"),
            None => event_id.to_owned(),
        };
        let mut system = if background || notification.get("projectsRun").and_then(Value::as_bool) == Some(true) {
            self.present_system(&settings, event, &identity, (title, body),
                (workspace_id.unwrap_or_default(), conversation_id.unwrap_or_default()), run_id)
        } else { json!({ "ok": true, "delivered": false, "reason": "ordinary_run" }) };
        if system.get("delivered").is_none() { system["delivered"] = json!(false); }
        // Preserve the phone reply fields. Its switch never mutes the OS;
        // a refused OS presenter never prevents the independent phone push.
        let mut answer = (|| {
        if !phone || !settings.should_push_phone(event, (self.config.focused)()) {
            return json!({ "ok": true, "pushed": false, "muted": true });
        }
        if self.config.phone_notifier.is_none() {
            return json!({ "ok": true, "pushed": false, "reason": "phone_channel_unavailable" });
        }
        if Self::claim_in(&self.recent_phone, &identity) {
            return json!({ "ok": true, "pushed": false, "deduplicated": true });
        }
        let mut params = json!({ "event": event, "runId": run_id, "title": title, "body": body });
        for (key, value) in [
            ("workspaceId", workspace_id),
            ("conversationId", conversation_id),
            ("approvalId", approval_id),
        ] {
            if let Some(value) = value {
                params[key] = Value::String(value.to_owned());
            }
        }
        self.push_phone(params);
        json!({ "ok": true, "pushed": true })
        })();
        answer["system"] = system;
        answer
    }

    /// Hand one already-decided event to the bridge host's `notifyPhones`.
    ///
    /// The frame carries the event kind, the ids the phone routes on —
    /// `conversationId` is the session the phone opens — and the localized
    /// title and body; never the workspace name. A bridge that is off simply
    /// answers `sent: 0`.
    fn push_phone(&self, params: Value) {
        let Some(notifier) = self.config.phone_notifier.as_ref() else {
            return;
        };
        // OFF THE CALLER'S PATH. The bridge call holds the host's serialized
        // slot for the Expo round trip (bounded at 8 s host-side); the signed
        // lifecycle answer must not wait for it, so the push goes out on its
        // own thread. A thread that cannot be spawned means one lost push.
        let notifier = Arc::clone(notifier);
        let _ = std::thread::Builder::new()
            .name("codevalanche-phone-push".into())
            .spawn(move || {
                let _ = notifier(&params);
            });
    }

    pub fn invoke(&self, path: &str, request: &Value) -> Value {
        match path {
            "notifications.publish" => crate::commands::app_shell::dispatch(self, request),
            // Menu actions travel on the shell's own menu event, not through a
            // host authority. The subscription ack is all this path is.
            "onMenuAction" => json!({ "ok": true }),
            _ => json!({ "ok": false, "error": "activity_notification_request_invalid" }),
        }
    }
}

/// The phone channel (#92): on by default, run lifecycle only, one push per event.
#[cfg(test)]
#[path = "app_shell_phone_tests.rs"]
mod phone_tests;
#[cfg(test)]
#[path = "app_shell_appearance_tests.rs"]
mod appearance_tests;
#[cfg(test)]
#[path = "app_shell_sound_tests.rs"]
mod sound_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use tempfile::tempdir;

    pub(super) struct Harness {
        _directory: tempfile::TempDir,
        settings_path: PathBuf,
        shown: Arc<Mutex<Vec<(String, String)>>>,
        calls: Arc<AtomicUsize>,
        pub(super) focused: Arc<AtomicBool>,
        pub(super) fail: Arc<AtomicBool>,
    }

    impl Harness {
        pub(super) fn new(settings: Option<&str>) -> (Self, AppShellAuthorityImpl) {
            let directory = tempdir().expect("tempdir");
            let settings_path = directory.path().join("settings.json");
            if let Some(body) = settings {
                std::fs::write(&settings_path, body).expect("settings");
            }
            let shown = Arc::new(Mutex::new(Vec::new()));
            let calls = Arc::new(AtomicUsize::new(0));
            let focused = Arc::new(AtomicBool::new(false));
            let fail = Arc::new(AtomicBool::new(false));

            let presenter = {
                let shown = shown.clone();
                let calls = calls.clone();
                let fail = fail.clone();
                Arc::new(move |title: &str, body: &str, _href: Option<&str>| {
                    calls.fetch_add(1, Ordering::AcqRel);
                    if fail.load(Ordering::Acquire) {
                        return Err(());
                    }
                    shown
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner)
                        .push((title.to_owned(), body.to_owned()));
                    Ok(())
                }) as NotificationPresenter
            };
            let focus_reader = {
                let focused = focused.clone();
                Arc::new(move || focused.load(Ordering::Acquire)) as FocusReader
            };
            let authority = AppShellAuthorityImpl::new(AppShellConfig {
                settings_path: settings_path.clone(),
                presenter,
                focused: focus_reader,
                phone_notifier: None,
                // n10 F5: one language whatever machine runs the tests.
                system_locale: Arc::new(|| "en".to_owned()),
            });
            (
                Self {
                    _directory: directory,
                    settings_path,
                    shown,
                    calls,
                    focused,
                    fail,
                },
                authority,
            )
        }

        fn shown(&self) -> Vec<(String, String)> {
            self.shown
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .clone()
        }
    }

    pub(super) fn request(event: &str) -> Value {
        json!({
            "event": event,
            "eventId": "evt_1",
            "providerTaskId": "task_1",
            "workspaceId": "ws_1",
            "conversationId": "conv_1",
            "workspaceName": "",
        })
    }

    /// THE DEFECT, CLOSED. Before item 12 this returned
    /// `host_authority_unavailable` from an unregistered group.
    #[test]
    fn a_publish_is_delivered_and_reports_where_the_click_should_land() {
        let (harness, authority) = Harness::new(None);
        let answer = authority.invoke("notifications.publish", &request("finished"));
        assert_eq!(
            answer,
            json!({
                "ok": true,
                "delivered": true,
                "deduplicated": false,
                "muted": false,
                "playSound": false,
                "href": "/studio?workspaceId=ws_1&conversationId=conv_1",
            })
        );
        assert_eq!(
            harness.shown(),
            vec![(
                "Agent finished".to_owned(),
                "Your task is complete. Open Codevalanche to review the result.".to_owned()
            )]
        );
        // And the answer survives the adapter's own response validation, which
        // is what actually reaches the renderer.
        assert!(crate::commands::app_shell::validate_response(&answer).is_ok());
    }

    #[test]
    fn the_same_event_twice_is_deduplicated_and_the_os_is_asked_once() {
        let (harness, authority) = Harness::new(None);
        let first = authority.invoke("notifications.publish", &request("failure"));
        let second = authority.invoke("notifications.publish", &request("failure"));
        assert_eq!(first["delivered"], json!(true));
        assert_eq!(second["delivered"], json!(false));
        assert_eq!(second["deduplicated"], json!(true));
        assert_eq!(harness.calls.load(Ordering::Acquire), 1);

        // A different approval on the same run event is a different identity.
        let mut approval = request("approval");
        approval["approvalId"] = json!("appr_2");
        assert_eq!(
            authority.invoke("notifications.publish", &approval)["delivered"],
            json!(true)
        );
        assert_eq!(harness.calls.load(Ordering::Acquire), 2);
    }

    #[test]
    fn the_master_toggle_and_the_system_channel_both_mute_without_failing() {
        for body in [
            r#"{"notifications":{"enabled":false}}"#,
            r#"{"notifications":{"systemNotifications":false}}"#,
        ] {
            let (harness, authority) = Harness::new(Some(body));
            let answer = authority.invoke("notifications.publish", &request("failure"));
            assert_eq!(answer["ok"], json!(true), "{body}");
            assert_eq!(answer["muted"], json!(true), "{body}");
            assert_eq!(answer["delivered"], json!(false), "{body}");
            assert_eq!(harness.calls.load(Ordering::Acquire), 0, "{body}");
            assert!(crate::commands::app_shell::validate_response(&answer).is_ok());
        }
    }

    #[test]
    fn unfocused_means_nothing_is_shown_while_the_studio_has_focus() {
        let (harness, authority) = Harness::new(Some(
            r#"{"notifications":{"agentFinished":"unfocused","failures":"never"}}"#,
        ));
        harness.focused.store(true, Ordering::Release);
        assert_eq!(
            authority.invoke("notifications.publish", &request("finished"))["muted"],
            json!(true)
        );

        harness.focused.store(false, Ordering::Release);
        let mut second = request("finished");
        second["eventId"] = json!("evt_2");
        assert_eq!(
            authority.invoke("notifications.publish", &second)["delivered"],
            json!(true)
        );

        // `never` is never, focus or not.
        let mut failure = request("failure");
        failure["eventId"] = json!("evt_3");
        assert_eq!(
            authority.invoke("notifications.publish", &failure)["muted"],
            json!(true)
        );
        assert_eq!(harness.calls.load(Ordering::Acquire), 1);
    }

    /// THE BACKGROUND PATH, with the shipped defaults. An approval the agent is
    /// waiting on and a failed run must reach the OS when the Studio is in the
    /// background (minimized or another app in front), and an approval or a
    /// failure must not be muted by the focus check either way.
    #[test]
    fn approval_and_failure_reach_the_os_while_the_studio_is_in_the_background() {
        let (harness, authority) = Harness::new(None);
        harness.focused.store(false, Ordering::Release);

        let mut approval = request("approval");
        approval["approvalId"] = json!("appr_bg");
        assert_eq!(
            authority.invoke("notifications.publish", &approval)["delivered"],
            json!(true)
        );

        let mut failure = request("failure");
        failure["eventId"] = json!("evt_bg_failure");
        assert_eq!(
            authority.invoke("notifications.publish", &failure)["delivered"],
            json!(true)
        );

        let mut finished = request("finished");
        finished["eventId"] = json!("evt_bg_finished");
        assert_eq!(
            authority.invoke("notifications.publish", &finished)["delivered"],
            json!(true)
        );
        assert_eq!(harness.calls.load(Ordering::Acquire), 3);

        // The same kinds while the Studio has focus: failure still shows
        // (Always), and the finished one is muted (Unfocused).
        harness.focused.store(true, Ordering::Release);
        let mut focused_failure = request("failure");
        focused_failure["eventId"] = json!("evt_fg_failure");
        assert_eq!(
            authority.invoke("notifications.publish", &focused_failure)["delivered"],
            json!(true)
        );
        let mut focused_finished = request("finished");
        focused_finished["eventId"] = json!("evt_fg_finished");
        assert_eq!(
            authority.invoke("notifications.publish", &focused_finished)["muted"],
            json!(true)
        );
    }

    /// THE PRIVACY RULE. `hideSensitiveDetails` is ON by default, and the ONLY
    /// thing turning it off adds is the workspace name.
    #[test]
    fn the_workspace_name_reaches_the_body_only_when_the_user_turned_the_privacy_gate_off() {
        let mut named = request("finished");
        named["workspaceName"] = json!("  Codevalanche   Desktop  ");

        let (private, authority) = Harness::new(None);
        authority.invoke("notifications.publish", &named);
        assert_eq!(
            private.shown()[0].1,
            "Your task is complete. Open Codevalanche to review the result."
        );

        let (open, authority) =
            Harness::new(Some(r#"{"notifications":{"hideSensitiveDetails":false}}"#));
        authority.invoke("notifications.publish", &named);
        // n10 F5.5: the project's name is the title; the text says what happened.
        assert_eq!(
            open.shown()[0],
            ("Codevalanche Desktop".to_owned(), "Agent finished. Your task is complete. Open Codevalanche to review the result.".to_owned()),
            "whitespace was not collapsed the way the renderer collapses it"
        );

        // A long name is cut to the same length as before.
        let mut long = named.clone();
        long["workspaceName"] = json!("w".repeat(200));
        long["eventId"] = json!("evt_long");
        authority.invoke("notifications.publish", &long);
        assert_eq!(open.shown()[1].0, "w".repeat(copy::NAME_MAX));
    }

    /// n10 F5 (#81, #82; f5_04, f5_05): the OS notification is in the app's
    /// language: the one chosen in Settings, else the system's. It was the
    /// same English sentence on every machine.
    #[test]
    fn n10_f5_the_notification_speaks_the_apps_language_and_names_the_project() {
        let (chosen, authority) = Harness::new(Some(r#"{"localization":{"uiLocale":" ro "}}"#));
        authority.invoke("notifications.publish", &request("finished"));
        assert_eq!(chosen.shown(), vec![("Agentul a terminat".to_owned(), "Sarcina ta e gata. Deschide Codevalanche ca să vezi rezultatul.".to_owned())]);

        let (named, authority) = Harness::new(Some(r#"{"localization":{"uiLocale":"ro"},"notifications":{"hideSensitiveDetails":false}}"#));
        let mut failed = request("failure");
        failed["workspaceName"] = json!("Creator");
        authority.invoke("notifications.publish", &failed);
        let (title, body) = named.shown()[0].clone();
        assert_eq!(title, "Creator");
        assert_eq!(body, "Ceva n-a mers. Ultima rulare nu s-a încheiat. Deschide Codevalanche ca să vezi ce s-a întâmplat.");
        assert!(body.chars().count() <= copy::BODY_MAX);

        // "Follow this machine": the system's language.
        let (system, mut authority) = Harness::new(Some(r#"{"localization":{"uiLocale":"system"}}"#));
        authority.config.system_locale = Arc::new(|| "de-DE".to_owned());
        authority.invoke("notifications.publish", &request("approval"));
        assert_eq!(system.shown()[0].0, copy::words("de", "approval").unwrap().0);
        assert_ne!(system.shown()[0].0, "Codevalanche needs approval");
    }

    #[test]
    fn legacy_sound_is_a_completion_only_channel_under_the_master_toggle() {
        let (_harness, authority) = Harness::new(Some(r#"{"notifications":{"sound":true}}"#));
        assert_eq!(
            authority.invoke("notifications.publish", &request("finished"))["playSound"],
            json!(true)
        );
        let mut approval = request("approval");
        approval["eventId"] = json!("evt_appr");
        assert_eq!(
            authority.invoke("notifications.publish", &approval)["playSound"],
            json!(false)
        );

        let (_harness, authority) =
            Harness::new(Some(r#"{"notifications":{"sound":true,"enabled":false}}"#));
        assert_eq!(
            authority.invoke("notifications.publish", &request("finished"))["playSound"],
            json!(false)
        );
    }

    #[test]
    fn a_platform_that_cannot_show_a_notification_says_so_instead_of_claiming_delivery() {
        let (harness, authority) = Harness::new(None);
        harness.fail.store(true, Ordering::Release);
        let answer = authority.invoke("notifications.publish", &request("failure"));
        assert_eq!(answer["ok"], json!(false));
        assert_eq!(answer["error"], json!("native_notification_delivery_failed"));
        assert_eq!(answer["playSound"], json!(false));
        assert_eq!(
            answer["href"],
            json!("/studio?workspaceId=ws_1&conversationId=conv_1")
        );
    }

    /// A renderer-chosen identifier can never change where the click lands, or
    /// smuggle a third query parameter past the adapter's href check.
    #[test]
    fn identifiers_are_encoded_before_they_enter_the_studio_href() {
        let href = studio_href("ws&evil=1", "conv#top");
        assert_eq!(href, "/studio?workspaceId=ws%26evil%3D1&conversationId=conv%23top");
        let answer = json!({
            "ok": true, "delivered": true, "deduplicated": false,
            "muted": false, "playSound": false, "href": href,
        });
        assert!(crate::commands::app_shell::validate_response(&answer).is_ok());
    }

    #[test]
    fn a_missing_or_broken_settings_file_reads_as_the_shipped_defaults() {
        let directory = tempdir().expect("tempdir");
        let missing = directory.path().join("absent.json");
        assert_eq!(
            read_notification_settings(&missing),
            NotificationSettings::default()
        );
        let broken = directory.path().join("broken.json");
        std::fs::write(&broken, b"{not json").expect("write");
        assert_eq!(
            read_notification_settings(&broken),
            NotificationSettings::default()
        );
        let empty = directory.path().join("empty.json");
        std::fs::write(&empty, b"{}").expect("write");
        assert_eq!(
            read_notification_settings(&empty),
            NotificationSettings::default()
        );
    }

    #[test]
    fn shell_preferences_accept_the_same_document_encoding_as_settings() {
        let directory = tempdir().expect("tempdir");
        let path = directory.path().join("explicit.json");
        std::fs::write(
            &path,
            "\u{feff}{\"schemaVersion\":\"1.0.0\",\"providers\":[],\"notifications\":{\"enabled\":false},\"localization\":{\"uiLocale\":\"ro\"}}",
        )
        .expect("settings");
        assert!(!read_notification_settings(&path).enabled);
        assert_eq!(read_ui_locale(&path).as_deref(), Some("ro"));
    }

    #[test]
    fn shell_preferences_refuse_an_unknown_schema_and_keep_sensitive_details_hidden() {
        let directory = tempdir().expect("tempdir");
        let path = directory.path().join("explicit.json");
        std::fs::write(
            &path,
            r#"{"schemaVersion":"999.0.0","providers":[],"notifications":{"enabled":false,"hideSensitiveDetails":false},"localization":{"uiLocale":"ro"}}"#,
        )
        .expect("settings");
        assert_eq!(
            read_notification_settings(&path),
            NotificationSettings::default()
        );
        assert_eq!(read_ui_locale(&path), None);
    }

    #[test]
    fn settings_are_re_read_on_every_publish_rather_than_cached() {
        let (harness, authority) = Harness::new(Some(r#"{"notifications":{"enabled":false}}"#));
        assert_eq!(
            authority.invoke("notifications.publish", &request("failure"))["muted"],
            json!(true)
        );
        // The user turns notifications back on. The very next event must obey
        // the new preference; the renderer's `invalidate…Cache` hook is a no-op
        // precisely because the host is supposed to re-read.
        std::fs::write(&harness.settings_path, r#"{"notifications":{"enabled":true}}"#)
            .expect("rewrite settings");
        let mut second = request("failure");
        second["eventId"] = json!("evt_2");
        assert_eq!(
            authority.invoke("notifications.publish", &second)["delivered"],
            json!(true)
        );
    }

    #[test]
    fn the_deduplication_window_is_bounded() {
        let (_harness, authority) = Harness::new(None);
        for index in 0..(DEDUPLICATION_WINDOW + 8) {
            let mut value = request("failure");
            value["eventId"] = json!(format!("evt_{index}"));
            authority.invoke("notifications.publish", &value);
        }
        let remembered = authority
            .recent
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .len();
        assert_eq!(remembered, DEDUPLICATION_WINDOW);
    }

    #[test]
    fn an_unknown_path_refuses_rather_than_notifying() {
        let (harness, authority) = Harness::new(None);
        assert_eq!(
            authority.invoke("notifications.publishAll", &request("failure"))["ok"],
            json!(false)
        );
        assert_eq!(authority.invoke("onMenuAction", &Value::Null), json!({ "ok": true }));
        assert_eq!(harness.calls.load(Ordering::Acquire), 0);
    }
}
