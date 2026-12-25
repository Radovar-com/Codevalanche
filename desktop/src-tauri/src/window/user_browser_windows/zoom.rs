//! A site is zoomed together with the Studio window it sits in (Maintainer, 22 Dec 2026).
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use webview2_com::ZoomFactorChangedEventHandler;
use wry::{WebView, WebViewExtWindows};

/// WebView2 answers Ctrl+wheel and the zoom keys over the site itself, frames
/// inside it included, so a page cannot ask for a zoom with a message. The
/// factor it lands on goes to `on_zoom`; a trackpad pinch stays off, as before.
pub(super) fn install(
    webview: &WebView,
    studio_zoom: f64,
    visible: Arc<AtomicBool>,
    on_zoom: Box<dyn Fn(f64)>,
) -> Result<(), wry::Error> {
    webview.zoom(studio_zoom)?;
    let mut token = 0i64;
    // SAFETY: the live controller, its settings and the callback belong to this
    // UI thread; WebView2 keeps the handler, and the out-pointers are locals.
    unsafe {
        webview.webview().Settings()?.SetIsZoomControlEnabled(true)?;
        webview.controller().add_ZoomFactorChanged(
            &ZoomFactorChangedEventHandler::create(Box::new(move |controller, _| {
                let mut factor = 1.0;
                if let Some(controller) = controller.filter(|_| visible.load(Ordering::Acquire)) {
                    controller.ZoomFactor(&mut factor)?;
                    on_zoom(factor);
                }
                Ok(())
            })),
            &mut token,
        )?;
    }
    Ok(())
}
