//! A tab says that it loads from the moment the page is asked for, not from
//! the moment the server answers: a development server may take seconds.

use std::cell::Cell;
use std::rc::Rc;
use webview2_com::{NavigationCompletedEventHandler, NavigationStartingEventHandler};
use wry::{WebView, WebViewExtWindows};

use super::{UserBrowserError, UserBrowserEvent, UserBrowserEventSinks};

/// The navigation the tab waits for. A new one replaces the one before it,
/// whose own end (always reported, as aborted) then changes nothing.
#[derive(Default)]
struct Awaited(Cell<Option<u64>>);

impl Awaited {
    /// Whether the tab began to load now.
    fn start(&self, id: u64) -> bool {
        self.0.replace(Some(id)).is_none()
    }

    /// Whether the tab stopped loading now.
    fn complete(&self, id: u64) -> bool {
        let ended = self.0.get() == Some(id);
        if ended { self.0.set(None); }
        ended
    }
}

/// Installed after the navigation gate: a page it refused is not loading.
pub(super) fn install_loading_handlers(webview: &WebView, tab_id: &str, sinks: UserBrowserEventSinks) -> Result<(), UserBrowserError> {
    let core = webview.webview();
    let awaited = Rc::new(Awaited::default());
    let (start_tab, start_sinks, start_awaited) = (tab_id.to_owned(), sinks.clone(), Rc::clone(&awaited));
    let end_tab = tab_id.to_owned();
    let (mut start_token, mut end_token) = (0i64, 0i64);
    // SAFETY: The live core and callbacks run on the webview's UI thread. WebView2
    // retains the owned handlers; tokens and event outputs are writable locals.
    unsafe {
        core.add_NavigationStarting(&NavigationStartingEventHandler::create(Box::new(move |_, args| {
            let Some(args) = args else { return Ok(()) };
            let (mut id, mut refused) = (0u64, windows_core::BOOL::default());
            args.NavigationId(&mut id)?;
            args.Cancel(&mut refused)?;
            if !refused.as_bool() && start_awaited.start(id) {
                start_sinks.emit(UserBrowserEvent::LoadingChanged { tab_id: start_tab.clone(), loading: true });
            }
            Ok(())
        })), &mut start_token).map_err(|error| UserBrowserError::WebView(error.to_string()))?;
        core.add_NavigationCompleted(&NavigationCompletedEventHandler::create(Box::new(move |_, args| {
            let Some(args) = args else { return Ok(()) };
            let mut id = 0u64;
            args.NavigationId(&mut id)?;
            if awaited.complete(id) {
                sinks.emit(UserBrowserEvent::LoadingChanged { tab_id: end_tab.clone(), loading: false });
            }
            Ok(())
        })), &mut end_token).map_err(|error| UserBrowserError::WebView(error.to_string()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_replaced_navigation_ends_without_stopping_the_one_that_replaced_it() {
        let awaited = Awaited::default();
        assert!(!awaited.complete(1), "nothing was awaited: the bootstrap page says nothing");
        assert!(awaited.start(2));
        assert!(!awaited.start(3), "already loading");
        assert!(!awaited.complete(2), "the aborted one");
        assert!(awaited.complete(3));
        assert!(awaited.start(4), "the next page loads again");
    }
}
