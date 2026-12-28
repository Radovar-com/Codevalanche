//! f40 (21 Nov 2026): the browser keeps a sign-in across a restart.
//!
//! WebView2 keeps the cookies that carry an expiry date in the project's own
//! profile folder, but it drops "session" cookies (no expiry) when the
//! process ends, so a site that signs in with one asks again after every
//! restart. Chrome's "continue where you left off" keeps them; so does this:
//! when a tab is hidden or closed, and when the app closes, the profile's
//! session cookies are written next to the profile, sealed with Windows
//! DPAPI for this Windows user, and put back before the next tab of that
//! project loads its first page. A site that signs out removes them from the
//! next copy. Nothing leaves the PC.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use webview2_com::{
    GetCookiesCompletedHandler, NavigationCompletedEventHandler,
    Microsoft::Web::WebView2::Win32::{
        ICoreWebView2, ICoreWebView2Cookie, ICoreWebView2_2, COREWEBVIEW2_COOKIE_SAME_SITE_KIND,
        COREWEBVIEW2_COOKIE_SAME_SITE_KIND_LAX, COREWEBVIEW2_COOKIE_SAME_SITE_KIND_NONE,
        COREWEBVIEW2_COOKIE_SAME_SITE_KIND_STRICT,
    },
};
use windows_core::{Interface, BOOL, PCWSTR, PWSTR};
use wry::cookie::{Cookie, SameSite};

use crate::commands::authorities::secrets_custody::{dpapi_protect, dpapi_unprotect};

const FILE_NAME: &str = "codevalanche-session-cookies.v1";
/// Bounds that keep a broken or hostile copy from growing without limit.
const MAX_COOKIES: usize = 4_000;
const MAX_FILE_BYTES: u64 = 8 * 1024 * 1024;
const MAX_FIELD: usize = 16 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct SavedCookie {
    pub name: String,
    pub value: String,
    pub domain: String,
    pub path: String,
    pub secure: bool,
    pub http_only: bool,
    /// "Strict", "Lax" or "None"; absent when the site gave none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub same_site: Option<String>,
}

#[derive(Serialize, Deserialize)]
struct Snapshot {
    version: u8,
    cookies: Vec<SavedCookie>,
}

pub(crate) fn file_for(data_directory: &Path) -> PathBuf {
    data_directory.join(FILE_NAME)
}

fn field_ok(value: &str) -> bool {
    value.len() <= MAX_FIELD && !value.contains(['\r', '\n', '\0'])
}

impl SavedCookie {
    /// Only a session cookie of a web site is kept; one with an expiry is
    /// already WebView2's to keep.
    pub(crate) fn from_cookie(cookie: &Cookie<'_>) -> Option<Self> {
        if cookie.expires().is_some() || cookie.max_age().is_some() {
            return None;
        }
        let saved = Self {
            name: cookie.name().to_owned(),
            value: cookie.value().to_owned(),
            domain: cookie.domain()?.to_owned(),
            path: cookie.path().unwrap_or("/").to_owned(),
            secure: cookie.secure().unwrap_or(false),
            http_only: cookie.http_only().unwrap_or(false),
            same_site: cookie.same_site().map(|s| s.to_string()),
        };
        saved.is_valid().then_some(saved)
    }

    fn is_valid(&self) -> bool {
        !self.name.is_empty()
            && !self.domain.trim_start_matches('.').is_empty()
            && self.path.starts_with('/')
            && [&self.name, &self.value, &self.domain, &self.path].iter().all(|f| field_ok(f))
    }

    pub(crate) fn to_cookie(&self) -> Cookie<'static> {
        let mut cookie = Cookie::new(self.name.clone(), self.value.clone());
        cookie.set_domain(self.domain.clone());
        cookie.set_path(self.path.clone());
        cookie.set_secure(self.secure);
        cookie.set_http_only(self.http_only);
        cookie.set_same_site(match self.same_site.as_deref() {
            Some("Strict") => Some(SameSite::Strict),
            Some("Lax") => Some(SameSite::Lax),
            Some("None") => Some(SameSite::None),
            _ => None,
        });
        cookie
    }
}

pub(crate) fn seal(cookies: &[SavedCookie]) -> Option<Vec<u8>> {
    let cookies = cookies.iter().filter(|c| c.is_valid()).take(MAX_COOKIES).cloned().collect();
    let plain = serde_json::to_vec(&Snapshot { version: 1, cookies }).ok()?;
    dpapi_protect(&plain)
}

/// Tolerant: anything unreadable (another Windows user, a damaged file, a
/// newer format) is an empty copy, never an error on screen.
pub(crate) fn unseal(sealed: &[u8]) -> Vec<SavedCookie> {
    let Ok(plain) = dpapi_unprotect(sealed) else { return Vec::new() };
    match serde_json::from_slice::<Snapshot>(&plain) {
        Ok(snapshot) if snapshot.version == 1 => {
            snapshot.cookies.into_iter().filter(SavedCookie::is_valid).take(MAX_COOKIES).collect()
        }
        _ => Vec::new(),
    }
}

/// The copy for the next start, written whole (a temporary file renamed over
/// the old one), so a crash mid-write keeps the previous copy.
pub(crate) fn save(data_directory: &Path, cookies: &[SavedCookie]) {
    let path = file_for(data_directory);
    if cookies.is_empty() {
        let _ = std::fs::remove_file(&path); // Signed out everywhere: nothing to keep.
        return;
    }
    let Some(sealed) = seal(cookies) else { return };
    let _ = codevalanche_fs_journal::atomic::replace_private_file(&path, &sealed);
}

pub(crate) fn load(data_directory: &Path) -> Vec<SavedCookie> {
    let path = file_for(data_directory);
    match std::fs::metadata(&path) {
        Ok(meta) if meta.len() <= MAX_FILE_BYTES => std::fs::read(&path).map(|b| unseal(&b)).unwrap_or_default(),
        _ => Vec::new(),
    }
}

/// Before the tab's first page: the project's session cookies from last time.
pub(crate) fn restore(webview: &wry::WebView, data_directory: &Path) {
    for saved in load(data_directory) {
        let _ = webview.set_cookie(&saved.to_cookie());
    }
}

/// Every session cookie of the project's profile, for the next start. Asked
/// for without waiting: the answer arrives later on this thread and is
/// written then, so no message loop runs while the tab table is borrowed.
pub(crate) fn remember(core: &ICoreWebView2, data_directory: &Path) {
    let directory = data_directory.to_path_buf();
    let handler = GetCookiesCompletedHandler::create(Box::new(move |result, list| {
        result?;
        let mut saved = Vec::new();
        if let Some(list) = list {
            let mut count = 0u32;
            // SAFETY: the list is live for this callback; count is a local.
            unsafe { list.Count(&mut count)? };
            for index in 0..count {
                // SAFETY: index is below the count the list reported.
                if let Some(cookie) = unsafe { list.GetValueAtIndex(index) }.ok().and_then(|c| read_session_cookie(&c)) {
                    saved.push(cookie);
                }
            }
        }
        save(&directory, &saved);
        Ok(())
    }));
    // SAFETY: core is the tab's live WebView2 on its UI thread; WebView2 keeps
    // the handler until it answers.
    let _ = unsafe {
        core.cast::<ICoreWebView2_2>()
            .and_then(|core| core.CookieManager())
            .and_then(|manager| manager.GetCookies(PCWSTR::null(), &handler))
    };
}

/// After every page the tab finishes, so a crash keeps the last sign-in too.
pub(crate) fn remember_after_each_page(core: &ICoreWebView2, data_directory: &Path) -> windows_core::Result<()> {
    let directory = data_directory.to_path_buf();
    let mut token = 0i64;
    // SAFETY: core is live on its UI thread; WebView2 keeps the handler and
    // writes the local token.
    unsafe {
        core.add_NavigationCompleted(
            &NavigationCompletedEventHandler::create(Box::new(move |sender, _| {
                if let Some(sender) = sender {
                    remember(&sender, &directory);
                }
                Ok(())
            })),
            &mut token,
        )
    }
}

fn read_text(read: impl FnOnce(*mut PWSTR) -> windows_core::Result<()>) -> Option<String> {
    let mut value = PWSTR::null();
    read(&mut value).ok()?;
    super::take_webview2_string(value).ok()
}

fn read_flag(read: impl FnOnce(*mut BOOL) -> windows_core::Result<()>) -> bool {
    let mut value = BOOL::default();
    read(&mut value).is_ok() && value.as_bool()
}

fn read_session_cookie(cookie: &ICoreWebView2Cookie) -> Option<SavedCookie> {
    // SAFETY: every getter writes a local; strings are freed by `read_text`.
    unsafe {
        if !read_flag(|v| cookie.IsSession(v)) {
            return None;
        }
        let mut same_site = COREWEBVIEW2_COOKIE_SAME_SITE_KIND::default();
        let same_site = cookie.SameSite(&mut same_site).ok().and_then(|_| match same_site {
            COREWEBVIEW2_COOKIE_SAME_SITE_KIND_STRICT => Some("Strict".to_owned()),
            COREWEBVIEW2_COOKIE_SAME_SITE_KIND_LAX => Some("Lax".to_owned()),
            COREWEBVIEW2_COOKIE_SAME_SITE_KIND_NONE => Some("None".to_owned()),
            _ => None,
        });
        let saved = SavedCookie {
            name: read_text(|v| cookie.Name(v))?,
            value: read_text(|v| cookie.Value(v))?,
            domain: read_text(|v| cookie.Domain(v))?,
            path: read_text(|v| cookie.Path(v))?,
            secure: read_flag(|v| cookie.IsSecure(v)),
            http_only: read_flag(|v| cookie.IsHttpOnly(v)),
            same_site,
        };
        saved.is_valid().then_some(saved)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn saved(name: &str) -> SavedCookie {
        SavedCookie {
            name: name.into(),
            value: "v=1".into(),
            domain: ".example.com".into(),
            path: "/".into(),
            secure: true,
            http_only: true,
            same_site: Some("Lax".into()),
        }
    }

    /// f40: a sign-in held by a session cookie is still there after a
    /// restart; cookies with an expiry stay WebView2's own; a damaged copy
    /// or one sealed for someone else reads as empty; signing out clears it.
    #[test]
    fn session_cookies_survive_a_restart_sealed_for_this_windows_user() {
        let session = Cookie::build(("sid", "abc")).domain("app.example.com").path("/").secure(true).http_only(true).same_site(SameSite::Strict).build();
        let kept = SavedCookie::from_cookie(&session).expect("a session cookie is kept");
        assert_eq!(kept.to_cookie().same_site(), Some(SameSite::Strict));
        assert_eq!(kept.to_cookie().expires(), None, "it comes back as a session cookie");
        let lasting = Cookie::build(("remember", "1")).domain("example.com").secure(true).max_age(wry::cookie::time::Duration::days(30)).build();
        assert_eq!(SavedCookie::from_cookie(&lasting), None, "WebView2 keeps it already");
        let hostless = Cookie::build(("x", "1")).secure(true).build();
        assert_eq!(SavedCookie::from_cookie(&hostless), None);

        let dir = std::env::temp_dir().join(format!("cv-f40-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        save(&dir, &[kept.clone(), saved("other")]);
        let on_disk = std::fs::read(file_for(&dir)).unwrap();
        assert!(!String::from_utf8_lossy(&on_disk).contains("abc"), "sealed, not readable on disk");
        assert_eq!(load(&dir), vec![kept, saved("other")], "back after the restart");

        std::fs::write(file_for(&dir), b"damaged").unwrap();
        assert!(load(&dir).is_empty(), "a damaged copy is an empty one");
        save(&dir, &[saved("a")]);
        save(&dir, &[]);
        assert!(!file_for(&dir).exists(), "signed out: nothing kept");
        let mut broken = saved("bad");
        broken.value = "line\nbreak".into();
        assert!(unseal(&seal(&[broken]).unwrap()).is_empty(), "malformed cookies are never restored");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
