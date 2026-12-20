//! How the shell hands the Studio something to do: a page to open, a new
//! conversation, a Quick Ask to send.
//!
//! WHY NOT A NEW HOST COMMAND OR SUBSCRIPTION. The DesktopHost contract is
//! renderer → shell; these are shell → renderer, at moments the renderer did
//! not ask for (a link clicked in a browser, a shortcut pressed in another
//! application). A subscription would have to exist before the page that
//! listens to it does, and the first of these usually arrives exactly then: a
//! link that LAUNCHED the application lands seconds before there is a Studio.
//!
//! So the shell keeps an inbox. A message is written into the Studio document
//! as data — `window.__codevalancheDesktopInbox.push(<JSON>)` and a
//! `codevalanche-desktop-inbox` event — and only once a document from the
//! bound proxy origin has finished loading; until then it waits here. The
//! Studio drains the array when it mounts and on every event
//! (`app/studio/_components/useCodevalancheDesktopShellInbox.ts`), so neither
//! side can miss the other: a message that arrives before React is ready
//! waits in the array, one that arrives before the document waits here.
//!
//! WHAT CROSSES. Three shapes, built here from validated parts: an `/studio`
//! href made of percent-encoded ids, the bare word for a new conversation, and
//! a Quick Ask's text as a JSON string (so it is data, never code). Nothing a
//! web page or another application says is evaluated.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use crate::proxy::cookies::SessionCookieJar;
use uuid::Uuid;

use serde_json::json;
use tauri::{AppHandle, Manager, Runtime};

/// The event the Studio listens for.
pub const INBOX_EVENT: &str = "codevalanche-desktop-inbox";
/// The array on the Studio's `window`.
pub const INBOX_GLOBAL: &str = "__codevalancheDesktopInbox";
/// More waiting than this is not a person; the oldest go.
const MAX_PENDING: usize = 16;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InboxMessage {
    /// An `/studio?…` href (a project or a conversation).
    Open { href: String },
    /// A new conversation in the project on screen.
    NewConversation,
    /// Text typed in the Quick Ask box, sent as a new conversation.
    QuickAsk { text: String },
    TerminalConversation { workspace_id: String, conversation_id: String, text: String, session_context: Uuid },
    JournalReady { revision: Uuid },
}

impl InboxMessage {
    pub fn kind(&self) -> &'static str {
        match self {
            InboxMessage::Open { .. } => "open",
            InboxMessage::NewConversation => "new-conversation",
            InboxMessage::QuickAsk { .. } => "quick-ask",
            InboxMessage::TerminalConversation { .. } => "terminal-conversation",
            InboxMessage::JournalReady { .. } => "journal-ready",
        }
    }

    fn to_json(&self) -> serde_json::Value {
        match self {
            InboxMessage::Open { href } => json!({ "kind": "open", "href": href }),
            InboxMessage::NewConversation => json!({ "kind": "new-conversation" }),
            InboxMessage::QuickAsk { text } => json!({ "kind": "quick-ask", "text": text }),
            InboxMessage::TerminalConversation { workspace_id, conversation_id, text, .. } => json!({ "kind": "terminal-conversation", "workspaceId":workspace_id, "conversationId":conversation_id, "text":text }),
            InboxMessage::JournalReady { revision } => json!({ "kind": self.kind(), "journalVerificationRevision": revision.to_string() }),
        }
    }
}

/// The script that posts `message` into the Studio document.
///
/// The message is a JSON value spliced in as a literal. `serde_json` escapes
/// quotes, backslashes and control characters; U+2028 and U+2029 are escaped
/// as well, so the literal is valid in every JavaScript engine and a text can
/// never end the expression it is inside.
pub fn delivery_script(message: &InboxMessage) -> String {
    let literal = message
        .to_json()
        .to_string()
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029");
    format!(
        "(function(m){{try{{var w=window;var q=w.{INBOX_GLOBAL};if(!Array.isArray(q)){{q=[];w.{INBOX_GLOBAL}=q;}}q.push(m);w.dispatchEvent(new CustomEvent('{INBOX_EVENT}'));}}catch(e){{}}}})({literal});"
    )
}

/// Managed on the app from `setup`.
#[derive(Default)]
pub struct StudioInbox {
    session: OnceLock<Arc<SessionCookieJar>>,
    origin: OnceLock<String>,
    journal: OnceLock<Arc<JournalVerificationWake>>,
    final_document_ready: AtomicBool,
    /// A Studio document from the bound origin has finished loading and no
    /// newer document has started since.
    ready: AtomicBool,
    pending: Mutex<Vec<InboxMessage>>,
}

/// One verifier transition for this boot attempt. A temporary document cannot consume it.
pub(crate) struct JournalVerificationWake {
    cancelled: Arc<AtomicBool>,
    revision: OnceLock<Uuid>,
}

impl JournalVerificationWake {
    pub(crate) fn new(cancelled: Arc<AtomicBool>) -> Self {
        Self { cancelled, revision: OnceLock::new() }
    }

    fn revision(&self) -> Option<Uuid> {
        self.revision.get().copied().filter(|_| !self.cancelled.load(Ordering::Acquire))
    }

    pub(crate) fn record_revision(&self, revision: Uuid) -> bool {
        !self.cancelled.load(Ordering::Acquire) && self.revision.set(revision).is_ok()
    }
}

pub(crate) type JournalVerificationPublisher = Box<dyn Fn(Arc<JournalVerificationWake>) + Send + Sync>;

pub(crate) fn journal_verification_publisher(app: tauri::AppHandle) -> JournalVerificationPublisher {
    Box::new(move |wake| {
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            if let Some(inbox) = handle.try_state::<StudioInbox>() {
                if inbox.journal.get().is_some_and(|bound| Arc::ptr_eq(bound, &wake)) {
                    post_verified_journal(&handle, &inbox);
                }
            }
        });
    })
}

impl StudioInbox {
    pub(crate) fn bind_session(&self, jar: Arc<SessionCookieJar>) { let _ = self.session.set(jar); }
    fn session_current(&self, message: &InboxMessage) -> bool {
        match message {
            InboxMessage::TerminalConversation {session_context,..} => self.session.get().is_some_and(|jar|crate::proxy::terminal::session_current(jar,*session_context)),
            _ => true,
        }
    }
    /// The proxy origin, once there is one (`attach_runtime`).
    pub fn bind_origin(&self, origin: &str) {
        let _ = self.origin.set(origin.trim_end_matches('/').to_owned());
    }

    pub(crate) fn bind_runtime(&self, origin: &str, journal: Arc<JournalVerificationWake>) {
        self.bind_origin(origin);
        let _ = self.journal.set(journal);
    }

    fn is_bound_origin(&self, url: &tauri::Url) -> bool {
        let Some(origin) = self.origin.get() else {
            return false;
        };
        url.origin().ascii_serialization() == *origin
    }

    /// Queue `message`, or hand it back for delivery now.
    fn admit(&self, message: InboxMessage) -> Option<InboxMessage> {
        if self.ready.load(Ordering::Acquire) {
            return Some(message);
        }
        let mut pending = self.pending.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if pending.len() >= MAX_PENDING {
            pending.remove(0);
        }
        pending.push(message);
        None
    }

    fn document_started(&self) {
        self.ready.store(false, Ordering::Release);
        self.final_document_ready.store(false, Ordering::Release);
    }

    /// A document finished loading at `url`. Returns what was waiting for it.
    fn document_finished(&self, url: &tauri::Url) -> Vec<InboxMessage> {
        self.final_document_ready.store(self.is_bound_origin(url) && url.path() == "/studio"
            && !url.query_pairs().any(|(name, _)| name == crate::proxy::CLIENT_BOOTSTRAP_QUERY), Ordering::Release);
        if !self.is_bound_origin(url) || !url.path().starts_with("/studio") {
            self.ready.store(false, Ordering::Release);
            return Vec::new();
        }
        let mut pending = self.pending.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        self.ready.store(true, Ordering::Release);
        std::mem::take(&mut *pending)
    }

    fn verified_journal(&self) -> Option<(&str, Uuid)> {
        if !self.final_document_ready.load(Ordering::Acquire) { return None; }
        Some((self.origin.get()?.as_str(), self.journal.get()?.revision()?))
    }
}

/// Hand `message` to the Studio: now when its document is ready, otherwise as
/// soon as it is.
pub fn deliver<R: Runtime>(app: &AppHandle<R>, message: InboxMessage) {
    let Some(inbox) = app.try_state::<StudioInbox>() else {
        return;
    };
    crate::logging::info("studio inbox", Some(json!({ "kind": message.kind() })));
    if let Some(now) = inbox.admit(message) {
        post(app, &now);
    }
}

fn post<R: Runtime>(app: &AppHandle<R>, message: &InboxMessage) {
    if !app.try_state::<StudioInbox>().is_some_and(|inbox|inbox.session_current(message)) { return; }
    if let Some(studio) = app.get_webview_window(crate::MAIN_STUDIO_LABEL) {
        let _ = studio.eval(delivery_script(message));
    }
}

fn post_verified_journal<R: Runtime>(app: &AppHandle<R>, inbox: &StudioInbox) {
    let Some((origin, revision)) = inbox.verified_journal() else { return; };
    let Some(studio) = app.get_webview_window(crate::MAIN_STUDIO_LABEL) else { return; };
    let origin = json!(origin);
    let bootstrap = json!(crate::proxy::CLIENT_BOOTSTRAP_QUERY);
    let message = delivery_script(&InboxMessage::JournalReady { revision });
    // Recheck in the WebView in case navigation started after eval was scheduled.
    let _ = studio.eval(format!("if(location.origin==={origin} && location.pathname==='/studio' && !new URLSearchParams(location.search).has({bootstrap})){{{message}}}"));
}

/// The Studio window's page-load callback: a new document is loading.
pub fn studio_document_started<R: Runtime>(app: &AppHandle<R>) {
    if let Some(inbox) = app.try_state::<StudioInbox>() {
        inbox.document_started();
    }
}

/// The Studio window's page-load callback: a document finished at `url`.
pub fn studio_document_finished<R: Runtime>(app: &AppHandle<R>, url: &tauri::Url) {
    let Some(inbox) = app.try_state::<StudioInbox>() else {
        return;
    };
    for message in inbox.document_finished(url) {
        post(app, &message);
    }
    post_verified_journal(app, &inbox);
}

/// The Studio window's page-load callback, both events, called first thing
/// (`window::StudioWindow`). Only a Studio document of the bound origin ever
/// receives a message: the skeleton and the fatal page are the shell's own
/// documents on another origin.
pub fn studio_page_load<R: Runtime>(app: &AppHandle<R>, payload: &tauri::webview::PageLoadPayload<'_>) {
    match payload.event() {
        tauri::webview::PageLoadEvent::Started => studio_document_started(app),
        tauri::webview::PageLoadEvent::Finished => studio_document_finished(app, payload.url()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(value: &str) -> tauri::Url {
        tauri::Url::parse(value).unwrap()
    }

    #[test]
    fn messages_wait_for_a_studio_document_from_the_bound_origin() {
        let inbox = StudioInbox::default();
        assert_eq!(inbox.admit(InboxMessage::NewConversation), None, "no origin yet: it waits");
        inbox.bind_origin("http://127.4.5.6:41000");
        // The skeleton (a local document) is not the Studio.
        assert!(inbox.document_finished(&url("http://tauri.localhost/studio-skeleton.html")).is_empty());
        assert_eq!(inbox.admit(InboxMessage::QuickAsk { text: "hi".into() }), None);
        let drained = inbox.document_finished(&url("http://127.4.5.6:41000/studio?x=1"));
        assert_eq!(
            drained,
            vec![InboxMessage::NewConversation, InboxMessage::QuickAsk { text: "hi".into() }]
        );
        // Ready now: the next one goes straight through.
        assert_eq!(
            inbox.admit(InboxMessage::NewConversation),
            Some(InboxMessage::NewConversation)
        );
        // A reload starts: it waits again.
        inbox.document_started();
        assert_eq!(inbox.admit(InboxMessage::NewConversation), None);
        // Another origin (a stray navigation) never receives it.
        assert!(inbox.document_finished(&url("http://127.9.9.9:1/studio")).is_empty());
        assert_eq!(inbox.document_finished(&url("http://127.4.5.6:41000/studio")).len(), 1);
    }

    #[test]
    fn the_queue_is_bounded() {
        let inbox = StudioInbox::default();
        for index in 0..40 {
            inbox.admit(InboxMessage::QuickAsk { text: index.to_string() });
        }
        inbox.bind_origin("http://127.0.0.1:9");
        let drained = inbox.document_finished(&url("http://127.0.0.1:9/studio"));
        assert_eq!(drained.len(), MAX_PENDING);
        assert_eq!(drained.last(), Some(&InboxMessage::QuickAsk { text: "39".into() }));
    }

    #[test]
    fn journal_verification_survives_the_bootstrap_document_only_for_the_active_attempt() {
        let inbox = StudioInbox::default();
        let origin = "http://127.0.0.1:41000";
        let cancelled = Arc::new(AtomicBool::new(false));
        let journal = Arc::new(JournalVerificationWake::new(cancelled.clone()));
        let revision = Uuid::new_v4();
        assert!(journal.record_revision(revision));
        inbox.bind_runtime(origin, journal.clone());
        let bootstrap = format!("{origin}/studio?{}=fixture", crate::proxy::CLIENT_BOOTSTRAP_QUERY);

        assert!(inbox.document_finished(&url(&bootstrap)).is_empty());
        assert_eq!(inbox.verified_journal(), None);
        inbox.document_started();
        assert!(inbox.document_finished(&url("http://127.0.0.2:41000/studio")).is_empty());
        assert_eq!(inbox.verified_journal(), None);
        inbox.document_started();
        assert!(inbox.document_finished(&url(&format!("{origin}/studio"))).is_empty());
        assert_eq!(inbox.verified_journal(), Some((origin, revision)));
        inbox.document_started();
        assert_eq!(inbox.verified_journal(), None);
        assert!(inbox.document_finished(&url(&format!("{origin}/studio"))).is_empty());
        assert_eq!(inbox.verified_journal(), Some((origin, revision)));

        cancelled.store(true, Ordering::Release);
        assert!(!journal.record_revision(Uuid::new_v4()));
        assert_eq!(inbox.verified_journal(), None);
    }

    #[test]
    fn text_is_data_in_the_script_never_code() {
        let hostile = "'); alert(1); //\u{2028}\"</script>\n\\";
        let script = delivery_script(&InboxMessage::QuickAsk { text: hostile.into() });
        assert!(!script.contains('\u{2028}'));
        assert!(script.contains("\\u2028"));
        // The literal is the last argument and parses back to the same text.
        let start = script.rfind(")({").unwrap() + 2;
        let literal = &script[start..script.len() - 2];
        let value: serde_json::Value = serde_json::from_str(literal).unwrap();
        assert_eq!(value["kind"], "quick-ask");
        assert_eq!(value["text"], hostile);
        assert!(script.contains(INBOX_EVENT) && script.contains(INBOX_GLOBAL));
    }
}
