//! A tab shows the page's own icon. WebView2 already fetched it for the page
//! it displays, so the picture comes from there: the Studio asks no site and
//! no icon service for it.

use base64::Engine as _;
use std::rc::Rc;
use std::cell::Cell;
use std::sync::{Arc, Mutex};
use webview2_com::{
    FaviconChangedEventHandler, GetFaviconCompletedHandler,
    Microsoft::Web::WebView2::Win32::{ICoreWebView2_15, COREWEBVIEW2_FAVICON_IMAGE_FORMAT_PNG},
};
use windows::Win32::System::Com::IStream;
use windows_core::{Interface, PWSTR};
use wry::{WebView, WebViewExtWindows};

use super::{take_webview2_string, UserBrowserError, UserBrowserEvent, UserBrowserEventSinks};
use crate::commands::user_browser::{USER_BROWSER_FAVICON_PREFIX, USER_BROWSER_MAX_FAVICON_BYTES};

/// The signature and the length of the header chunk, which is always 13.
const PNG_START: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\r";

/// The `faviconChanged` frame for the picture WebView2 handed over. An empty
/// `icon` says the page has none; so does a picture that is not a PNG or is
/// larger than a tab icon has any reason to be. `None` off an http(s) page.
fn favicon_changed_event(tab_id: &str, page_url: &str, png: &[u8]) -> Option<UserBrowserEvent> {
    if !(page_url.starts_with("http://") || page_url.starts_with("https://")) {
        return None;
    }
    let shown = png.starts_with(PNG_START) && png.len() <= USER_BROWSER_MAX_FAVICON_BYTES;
    Some(UserBrowserEvent::FaviconChanged {
        tab_id: tab_id.to_owned(),
        url: page_url.to_owned(),
        icon: if shown {
            format!("{USER_BROWSER_FAVICON_PREFIX}{}", base64::engine::general_purpose::STANDARD.encode(png))
        } else {
            String::new()
        },
    })
}

/// Reads the picture from its start, one byte past the limit at most: enough
/// to tell a picture that is too large.
fn read_icon(stream: &IStream) -> Vec<u8> {
    let mut bytes = Vec::new();
    let mut buffer = [0u8; 8 * 1024];
    while bytes.len() <= USER_BROWSER_MAX_FAVICON_BYTES {
        let mut read = 0u32;
        // SAFETY: `buffer` outlives the call and its length is the count passed.
        let status = unsafe { stream.Read(buffer.as_mut_ptr().cast(), buffer.len() as u32, Some(&mut read)) };
        if status.is_err() {
            return Vec::new();
        }
        if read == 0 {
            break;
        }
        bytes.extend_from_slice(&buffer[..read as usize]);
    }
    bytes
}

/// A WebView2 runtime too old to know icons leaves the tab without one.
pub(super) fn install_favicon_handler(
    webview: &WebView,
    tab_id: &str,
    sinks: UserBrowserEventSinks,
    page_url: Arc<Mutex<String>>,
) -> Result<(), UserBrowserError> {
    let Ok(core) = webview.webview().cast::<ICoreWebView2_15>() else { return Ok(()) };
    let tab_id = tab_id.to_owned();
    // Pictures arrive later than they are asked for: only the last one asked for counts.
    let asked = Rc::new(Cell::new(0u64));
    let mut token = 0i64;
    // SAFETY: The live core and callbacks run on the webview's UI thread. WebView2
    // retains the owned handlers; `token` and `uri` are writable locals.
    unsafe {
        core.add_FaviconChanged(&FaviconChangedEventHandler::create(Box::new(move |sender, _| {
            let Some(core) = sender.and_then(|sender| sender.cast::<ICoreWebView2_15>().ok()) else { return Ok(()) };
            let number = asked.get().wrapping_add(1);
            asked.set(number);
            let url = page_url.lock().map(|current| current.clone()).unwrap_or_default();
            let mut uri = PWSTR::null();
            core.FaviconUri(&mut uri)?;
            if take_webview2_string(uri)?.is_empty() {
                if let Some(event) = favicon_changed_event(&tab_id, &url, &[]) { sinks.emit(event); }
                return Ok(());
            }
            let (latest, tab_id, sinks) = (Rc::clone(&asked), tab_id.clone(), sinks.clone());
            core.GetFavicon(COREWEBVIEW2_FAVICON_IMAGE_FORMAT_PNG, &GetFaviconCompletedHandler::create(Box::new(move |result, stream| {
                if latest.get() != number { return Ok(()); }
                let png = match (result, stream) {
                    (Ok(()), Some(stream)) => read_icon(&stream),
                    _ => Vec::new(),
                };
                if let Some(event) = favicon_changed_event(&tab_id, &url, &png) { sinks.emit(event); }
                Ok(())
            })))
        })), &mut token).map_err(|error| UserBrowserError::WebView(error.to_string()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::user_browser::validate_event;

    fn icon_of(event: Option<UserBrowserEvent>) -> String {
        let wire = serde_json::to_value(event.expect("an http(s) page reports its icon")).expect("serialize icon event");
        validate_event(&wire).expect("the emitted icon passes the event validator");
        wire["icon"].as_str().expect("icon is text").to_owned()
    }

    #[test]
    fn a_page_icon_is_a_bounded_png_and_anything_else_says_the_page_has_none() {
        let page = "http://localhost:4004/ro/kids";
        let mut png = PNG_START.to_vec();
        png.extend_from_slice(b"IHDR");
        assert_eq!(icon_of(favicon_changed_event("tab-1", page, &png)), "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==");
        assert_eq!(icon_of(favicon_changed_event("tab-1", page, &[])), "");
        assert_eq!(icon_of(favicon_changed_event("tab-1", page, b"<svg onload=x>")), "");

        png.resize(USER_BROWSER_MAX_FAVICON_BYTES, 7);
        assert!(!icon_of(favicon_changed_event("tab-1", page, &png)).is_empty(), "a picture at the limit is shown");
        png.push(7);
        assert_eq!(icon_of(favicon_changed_event("tab-1", page, &png)), "");

        assert_eq!(favicon_changed_event("tab-1", "about:blank", &png), None);
    }
}
