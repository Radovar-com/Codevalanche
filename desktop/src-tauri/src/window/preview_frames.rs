//! Linux: the workspace preview loads inside its frame, and only there.
//!
//! WebKitGTK asks `on_navigation` about frames too, without saying that it is a
//! frame, so the Studio window's policy refused the preview and its panel
//! stayed blank. (WebView2 asks only about the main page.) The policy therefore
//! lets the address of a preview this app is serving through, and the answer is
//! judged a second time, where WebKitGTK does say which frame it is for: as the
//! main page, everything but the Studio's own origin is dropped before it is
//! shown. Until that second check is in place no preview address is let through.
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use webkit2gtk::{
    PolicyDecisionExt, PolicyDecisionType, ResponsePolicyDecision, ResponsePolicyDecisionExt,
    URIRequestExt, WebViewExt,
};

#[derive(Default)]
pub struct PreviewFrames {
    main_page_guarded: AtomicBool,
}

impl PreviewFrames {
    pub fn allows(&self, url: &tauri::Url) -> bool {
        self.main_page_guarded.load(Ordering::Acquire) && is_served_preview(url)
    }

    /// Installs the second check on the Studio's webview, then opens the first.
    pub fn guard_main_page(
        self: &Arc<Self>,
        webview: &webkit2gtk::WebView,
        studio_origin: impl Fn(&tauri::Url) -> bool + 'static,
    ) {
        webview.connect_decide_policy(move |_, decision, kind| {
            use gtk::glib::object::Cast;
            if kind != PolicyDecisionType::Response {
                return false;
            }
            let Some(response) = decision.dynamic_cast_ref::<ResponsePolicyDecision>() else {
                return false;
            };
            let address = response.request().and_then(|request| request.uri());
            if !leaves_studio(response.is_main_frame_main_resource(), address.as_deref(), &studio_origin) {
                return false;
            }
            crate::logging::warn("a page outside Studio was kept out of its window", None);
            decision.ignore();
            true
        });
        self.main_page_guarded.store(true, Ordering::Release);
    }
}

/// The exact address of a preview proxy this process is running now.
fn is_served_preview(url: &tauri::Url) -> bool {
    url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_some_and(codevalanche_workspace_preview::proxy::is_serving)
}

/// The shell's own documents are not http; anything on http that is not the
/// Studio's origin, or has no readable address, may not become the main page.
fn leaves_studio(main_page: bool, address: Option<&str>, studio_origin: &impl Fn(&tauri::Url) -> bool) -> bool {
    main_page
        && address
            .and_then(|address| tauri::Url::parse(address).ok())
            .is_none_or(|url| matches!(url.scheme(), "http" | "https") && !studio_origin(&url))
}

#[cfg(test)]
mod tests {
    use super::*;
    use codevalanche_workspace_preview::proxy::PreviewProxy;

    fn url(text: &str) -> tauri::Url {
        tauri::Url::parse(text).expect("address")
    }

    #[test]
    fn only_a_preview_this_app_serves_is_let_through_and_only_while_it_runs() {
        let mut proxy = PreviewProxy::start(1, std::time::Duration::from_millis(10), vec![]).expect("preview");
        let port = proxy.port();
        let frames = PreviewFrames::default();
        let page = url(&format!("http://127.0.0.1:{port}/shop?tab=1"));
        assert!(!frames.allows(&page), "nothing passes before the main page is guarded");
        frames.main_page_guarded.store(true, Ordering::Release);
        assert!(frames.allows(&page));
        for other in [
            format!("https://127.0.0.1:{port}/"),
            format!("http://localhost:{port}/"),
            format!("http://127.0.0.2:{port}/"),
            format!("http://person@127.0.0.1:{port}/"),
            format!("http://example.invalid:{port}/"),
            "http://127.0.0.1/".to_owned(),
            "file:///etc/passwd".to_owned(),
        ] {
            assert!(!frames.allows(&url(&other)), "{other} was let through");
        }
        // A server that is not a preview of this app, on the same address.
        let stranger = std::net::TcpListener::bind("127.0.0.1:0").expect("listener");
        let stranger = stranger.local_addr().expect("address").port();
        assert!(!frames.allows(&url(&format!("http://127.0.0.1:{stranger}/"))));
        proxy.shutdown();
        assert!(!frames.allows(&page), "a preview that ended is an address like any other");
    }

    #[test]
    fn the_main_page_stays_in_studio() {
        let studio = |url: &tauri::Url| url.origin().ascii_serialization() == "http://127.42.43.44:43121";
        assert!(!leaves_studio(true, Some("http://127.42.43.44:43121/studio"), &studio));
        assert!(!leaves_studio(true, Some("tauri://localhost/skeleton.html"), &studio));
        assert!(!leaves_studio(false, Some("http://127.0.0.1:3400/"), &studio), "a frame may show the preview");
        assert!(leaves_studio(true, Some("http://127.0.0.1:3400/"), &studio));
        assert!(leaves_studio(true, Some("https://example.invalid/"), &studio));
        assert!(leaves_studio(true, None, &studio));
    }
}
