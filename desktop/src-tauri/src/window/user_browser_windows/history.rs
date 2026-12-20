//! Native WebView2 history observation and traversal.

use super::{current_source, is_guest_navigation_allowed, UserBrowserError, UserBrowserEvent, UserBrowserEventSinks, BOOTSTRAP_URL};
use std::sync::{Arc, Mutex, atomic::{AtomicBool, AtomicU64, Ordering}};
use webview2_com::{HistoryChangedEventHandler, SourceChangedEventHandler, Microsoft::Web::WebView2::Win32::ICoreWebView2};
use wry::{PageLoadEvent, WebView, WebViewExtWindows};

pub(super) trait NativeHistory {
    fn source(&self) -> Option<String>;
    fn can_go(&self, direction: &str) -> Result<bool, UserBrowserError>;
    fn go(&self, direction: &str) -> Result<(), UserBrowserError>;
}

impl NativeHistory for ICoreWebView2 {
    fn source(&self) -> Option<String> { current_source(self) }

    fn can_go(&self, direction: &str) -> Result<bool, UserBrowserError> {
        let mut allowed = windows_core::BOOL::default();
        // SAFETY: This is the webview's live COM core on its UI thread; allowed is a
        // writable BOOL output that outlives the query.
        unsafe {
            match direction {
                "back" => self.CanGoBack(&mut allowed),
                "forward" => self.CanGoForward(&mut allowed),
                _ => return Err(UserBrowserError::WebView("invalid history direction".to_owned())),
            }
        }.map_err(|error| UserBrowserError::WebView(error.to_string()))?;
        Ok(allowed.as_bool())
    }

    fn go(&self, direction: &str) -> Result<(), UserBrowserError> {
        // SAFETY: The live webview core is called on its UI thread; GoBack/GoForward
        // take no borrowed pointers.
        unsafe {
            match direction {
                "back" => self.GoBack(),
                "forward" => self.GoForward(),
                _ => return Err(UserBrowserError::WebView("invalid history direction".to_owned())),
            }
        }.map_err(|error| UserBrowserError::WebView(error.to_string()))
    }
}

pub(super) fn traverse_native_history(core: &impl NativeHistory, direction: &str) -> Result<(), UserBrowserError> {
    if !matches!(direction, "back" | "forward") {
        return Err(UserBrowserError::WebView("invalid history direction".to_owned()));
    }
    if !core.source().as_deref().is_some_and(is_guest_navigation_allowed) {
        return Err(UserBrowserError::UrlDenied);
    }
    if !core.can_go(direction)? {
        return Err(UserBrowserError::WebView("history unavailable".to_owned()));
    }
    core.go(direction)
}

/// #165: a run's `navigate` or `history` in its tab, once the agent gates have
/// passed (its workspace's tab, its conversation's, still on the page the
/// person allowed). `Ok(false)`: history has nothing that way, so the tab
/// stays where it is; that is an answer, not a failure.
pub(super) fn agent_tab_move(webview: &WebView, request: &serde_json::Value) -> Result<bool, &'static str> {
    if request.get("action").and_then(serde_json::Value::as_str) == Some("navigate") {
        let url = request.get("url").and_then(serde_json::Value::as_str)
            .filter(|url| *url != BOOTSTRAP_URL && is_guest_navigation_allowed(url)).ok_or("user_browser_url_denied")?;
        webview.load_url(url).map_err(|_| "user_browser_operation_failed")?;
        return Ok(true);
    }
    let direction = request.get("direction").and_then(serde_json::Value::as_str).unwrap_or_default();
    agent_history_move(&webview.webview(), direction)
}

fn agent_history_move(core: &impl NativeHistory, direction: &str) -> Result<bool, &'static str> {
    if !matches!(direction, "back" | "forward") { return Err("user_browser_agent_action_invalid"); }
    if !core.can_go(direction).map_err(|_| "user_browser_operation_failed")? { return Ok(false); }
    traverse_native_history(core, direction).map(|()| true).map_err(|error| match error {
        UserBrowserError::UrlDenied => "user_browser_url_denied",
        _ => "user_browser_operation_failed",
    })
}

fn same_document_navigation_event(tab_id: &str, url: &str, is_new_document: bool) -> Option<UserBrowserEvent> {
    if is_new_document || !is_guest_navigation_allowed(url) { return None; }
    Some(UserBrowserEvent::SameDocumentNavigation { tab_id: tab_id.to_owned(), url: url.to_owned() })
}

fn native_history_event(core: &impl NativeHistory, tab_id: &str) -> Option<UserBrowserEvent> {
    if !core.source().as_deref().is_some_and(is_guest_navigation_allowed) { return None; }
    Some(UserBrowserEvent::HistoryChanged {
        tab_id: tab_id.to_owned(),
        can_go_back: core.can_go("back").ok()?,
        can_go_forward: core.can_go("forward").ok()?,
    })
}

pub(super) fn admit_user_browser_load_event(event: &PageLoadEvent, url: &str, committed_guest: &AtomicBool) -> bool {
    if url == BOOTSTRAP_URL { return committed_guest.load(Ordering::Acquire); }
    if matches!(event, PageLoadEvent::Finished) { committed_guest.store(true, Ordering::Release); }
    true
}

pub(super) fn install_history_handlers(
    webview: &WebView,
    tab_id: &str,
    sinks: UserBrowserEventSinks,
    generation: Arc<AtomicU64>,
    page_url: Arc<Mutex<String>>,
) -> Result<(), UserBrowserError> {
    let core = webview.webview();
    let source_tab = tab_id.to_owned();
    let source_sinks = sinks.clone();
    let source_generation = Arc::clone(&generation);
    let mut source_token = 0i64;
    let history_tab = tab_id.to_owned();
    let mut history_token = 0i64;
    // SAFETY: The live core and callbacks run on the webview's UI thread. WebView2 retains
    // owned handlers; tokens and IsNewDocument outputs are writable locals.
    unsafe {
        core.add_SourceChanged(&SourceChangedEventHandler::create(Box::new(move |sender, args| {
            let (Some(sender), Some(args)) = (sender, args) else { return Ok(()); };
            let mut is_new_document = windows_core::BOOL::default();
            args.IsNewDocument(&mut is_new_document)?;
            if let Some(url) = current_source(&sender) {
                if let Some(event) = same_document_navigation_event(&source_tab, &url, is_new_document.as_bool()) {
                    source_generation.fetch_add(1, Ordering::AcqRel);
                    if let Ok(mut current) = page_url.lock() { current.clone_from(&url); }
                    source_sinks.emit(event);
                }
            }
            Ok(())
        })), &mut source_token).map_err(|error| UserBrowserError::SecurityHook(error.to_string()))?;
        core.add_HistoryChanged(&HistoryChangedEventHandler::create(Box::new(move |sender, _| {
            if let Some(sender) = sender {
                // Same-URL pushState still invalidates the old DOM references.
                generation.fetch_add(1, Ordering::AcqRel);
                if let Some(event) = native_history_event(&sender, &history_tab) { sinks.emit(event); }
            }
            Ok(())
        })), &mut history_token).map_err(|error| UserBrowserError::SecurityHook(error.to_string()))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn native_history_dispatches_the_direction_on_the_existing_core_and_refuses_unsafe_sources() {
        use std::cell::RefCell;
        struct Core { url: String, can_go: bool, calls: RefCell<Vec<String>> }
        impl NativeHistory for Core {
            fn source(&self) -> Option<String> { Some(self.url.clone()) }
            fn can_go(&self, direction: &str) -> Result<bool, UserBrowserError> {
                self.calls.borrow_mut().push(format!("can:{direction}")); Ok(self.can_go)
            }
            fn go(&self, direction: &str) -> Result<(), UserBrowserError> {
                self.calls.borrow_mut().push(format!("go:{direction}")); Ok(())
            }
        }
        let core = Core { url: "https://example.com/B".to_owned(), can_go: true, calls: RefCell::new(Vec::new()) };
        assert_eq!(traverse_native_history(&core, "back"), Ok(()));
        assert_eq!(traverse_native_history(&core, "forward"), Ok(()));
        assert_eq!(*core.calls.borrow(), vec!["can:back", "go:back", "can:forward", "go:forward"]);
        let denied = Core { url: "file:///C:/secret".to_owned(), can_go: true, calls: RefCell::new(Vec::new()) };
        assert_eq!(traverse_native_history(&denied, "back"), Err(UserBrowserError::UrlDenied));
        assert!(denied.calls.borrow().is_empty());
        let empty = Core { url: "https://example.com/A".to_owned(), can_go: false, calls: RefCell::new(Vec::new()) };
        assert!(traverse_native_history(&empty, "back").is_err());
        assert_eq!(*empty.calls.borrow(), vec!["can:back"]);
        assert!(traverse_native_history(&core, "reload").is_err());
    }

    /// #165: an agent's history step moves the tab when there is somewhere to
    /// go, answers `false` (not an error) at either end, and keeps the native
    /// refusals. Red before: there was no agent history step at all.
    #[test]
    fn an_agent_history_step_moves_answers_false_at_an_end_and_keeps_the_refusals() {
        use std::cell::RefCell;
        struct Core { url: String, can_go: bool, calls: RefCell<Vec<String>> }
        impl NativeHistory for Core {
            fn source(&self) -> Option<String> { Some(self.url.clone()) }
            fn can_go(&self, direction: &str) -> Result<bool, UserBrowserError> {
                self.calls.borrow_mut().push(format!("can:{direction}")); Ok(self.can_go)
            }
            fn go(&self, direction: &str) -> Result<(), UserBrowserError> {
                self.calls.borrow_mut().push(format!("go:{direction}")); Ok(())
            }
        }
        let core = |url: &str, can_go: bool| Core { url: url.to_owned(), can_go, calls: RefCell::new(Vec::new()) };
        let page = core("https://example.com/B", true);
        assert_eq!(agent_history_move(&page, "back"), Ok(true));
        assert_eq!(agent_history_move(&page, "forward"), Ok(true));
        assert_eq!(*page.calls.borrow(), vec!["can:back", "can:back", "go:back", "can:forward", "can:forward", "go:forward"]);
        let first = core("https://example.com/A", false);
        assert_eq!(agent_history_move(&first, "back"), Ok(false));
        assert_eq!(*first.calls.borrow(), vec!["can:back"], "nothing earlier: the tab is not touched");
        let local = core("file:///C:/secret", true);
        assert_eq!(agent_history_move(&local, "back"), Err("user_browser_url_denied"));
        assert!(!local.calls.borrow().iter().any(|call| call.starts_with("go:")));
        let unknown = core("https://example.com/B", true);
        assert_eq!(agent_history_move(&unknown, "reload"), Err("user_browser_agent_action_invalid"));
        assert!(unknown.calls.borrow().is_empty());
    }

    #[test]
    fn native_history_events_observe_same_document_urls_and_same_url_stack_changes() {
        use std::cell::Cell;
        let route = "https://example.com/spa#route";
        assert_eq!(same_document_navigation_event("tab-a", route, false), Some(UserBrowserEvent::SameDocumentNavigation {
            tab_id: "tab-a".to_owned(), url: route.to_owned(),
        }));
        assert_eq!(same_document_navigation_event("tab-a", route, true), None, "new documents still wait for loadFinished");
        assert_eq!(same_document_navigation_event("tab-a", "file:///C:/secret", false), None);
        struct Core { back: Cell<bool> }
        impl NativeHistory for Core {
            fn source(&self) -> Option<String> { Some("https://example.com/same-url".to_owned()) }
            fn can_go(&self, direction: &str) -> Result<bool, UserBrowserError> { Ok(direction == "back" && self.back.get()) }
            fn go(&self, _: &str) -> Result<(), UserBrowserError> { panic!("observing history must never traverse it") }
        }
        let core = Core { back: Cell::new(false) };
        assert_eq!(native_history_event(&core, "tab-a"), Some(UserBrowserEvent::HistoryChanged {
            tab_id: "tab-a".to_owned(), can_go_back: false, can_go_forward: false,
        }));
        core.back.set(true);
        assert_eq!(native_history_event(&core, "tab-a"), Some(UserBrowserEvent::HistoryChanged {
            tab_id: "tab-a".to_owned(), can_go_back: true, can_go_forward: false,
        }));
    }

    #[test]
    fn native_history_return_to_blank_commits_after_the_initial_bootstrap() {
        let committed_guest = AtomicBool::new(false);
        assert!(!admit_user_browser_load_event(&PageLoadEvent::Started, BOOTSTRAP_URL, &committed_guest));
        assert!(!admit_user_browser_load_event(&PageLoadEvent::Finished, BOOTSTRAP_URL, &committed_guest));
        assert!(admit_user_browser_load_event(&PageLoadEvent::Finished, "https://example.com/", &committed_guest));
        assert!(admit_user_browser_load_event(&PageLoadEvent::Finished, BOOTSTRAP_URL, &committed_guest),
            "traversing to the blank document must not leave the prior page's URL in the renderer");
    }

}
