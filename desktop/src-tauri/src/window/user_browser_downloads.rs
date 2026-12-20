//! Lot G — G3 (N1): Settings > Browser > Downloads, applied to the Studio's
//! native browser tab.
//!
//! The agent's Playwright browser already obeys the setting
//! (`buildCodevalancheBrowserAgentDownloadPolicy` in
//! `lib/codevalanche/workspace/workspaceBrowserAgentConsentPolicy.ts`). The
//! native WebView2 tab did not: Wry's default download handler accepts every
//! file into WebView2's default folder, so Block and Ask were ignored there.
//! This is the same decision, read from the same `settings.json` block:
//!
//! - Block refuses.
//! - Ask refuses. The native tab has no way yet to put the question in the
//!   conversation, and a file nobody agreed to is not saved.
//! - Allow saves into the folder chosen in Settings > Browser > Download
//!   location, under a cleaned name that never overwrites a file. With no
//!   folder chosen, the file goes where WebView2 proposed: the person's
//!   Downloads folder.
//!
//! A remembered per-site answer wins over the global mode, exactly as in
//! `resolveCodevalancheDesktopBrowserSiteConsent`. The site is the page the tab
//! is on (the Playwright path judges the page the agent opened); only a tab
//! that is on no web page falls back to the download's own address.

use std::collections::BTreeMap;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};

/// `CODEVALANCHE_DESKTOP_BROWSER_SITE_OVERRIDE_LIMIT`.
const SITE_OVERRIDE_LIMIT: usize = 200;
/// `normalizeCodevalancheDesktopBrowserSiteOrigin` refuses longer input.
const MAX_ORIGIN_INPUT: usize = 2_048;
/// `normalizeCodevalancheDesktopBrowserDownloadDirectory` refuses longer input.
const MAX_DIRECTORY: usize = 1_024;
/// `sanitizeCodevalancheBrowserDownloadFilename` keeps at most this many characters.
const MAX_FILENAME: usize = 180;
/// `pickUniquePath` tries this many ` (n)` names before a random one.
const UNIQUE_ATTEMPTS: usize = 1_000;

/// `CodevalancheDesktopBrowserConsentMode` for downloads.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DownloadMode {
    Ask,
    Allow,
    Block,
}

impl DownloadMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ask => "ask",
            Self::Allow => "allow",
            Self::Block => "block",
        }
    }
}

/// A remembered per-site answer; `Inherit` defers to the global mode.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SiteDecision {
    Allow,
    Block,
    Inherit,
}

/// The download half of `CodevalancheDesktopBrowserSettings`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DownloadSettings {
    mode: DownloadMode,
    directory: Option<PathBuf>,
    site_downloads: BTreeMap<String, SiteDecision>,
}

impl Default for DownloadSettings {
    /// `createDefaultCodevalancheDesktopBrowserSettings`: downloads are
    /// blocked, no folder is chosen, no site is remembered.
    fn default() -> Self {
        Self {
            mode: DownloadMode::Block,
            directory: None,
            site_downloads: BTreeMap::new(),
        }
    }
}

/// What happens to one download.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DownloadDecision {
    /// Saved at this path.
    Save(PathBuf),
    /// Not saved; the mode that refused it.
    Refuse(DownloadMode),
}

/// Reads `settings.browser`. A missing, unreadable or malformed file reads as
/// the defaults, as `readCodevalancheDesktopBrowserSettings` does: downloads
/// blocked.
pub fn read_download_settings(settings_path: &Path) -> DownloadSettings {
    use codevalanche_desktop_domain_api::settings::{SettingsEnvironment, SettingsStore};

    SettingsStore::new(SettingsEnvironment::explicit(settings_path))
        .browser_preferences_compat()
        .map_or_else(DownloadSettings::default, |browser| download_settings_for_browser(&browser))
}

/// `normalizeCodevalancheDesktopBrowserSettings`, download fields only.
pub fn download_settings_from(document: &Value) -> DownloadSettings {
    download_settings_for_browser(&document["browser"])
}

fn download_settings_for_browser(browser: &Value) -> DownloadSettings {
    let Some(browser) = browser.as_object() else {
        return DownloadSettings::default();
    };
    DownloadSettings {
        mode: match browser.get("downloads").and_then(Value::as_str) {
            Some("ask") => DownloadMode::Ask,
            Some("allow") => DownloadMode::Allow,
            Some("block") => DownloadMode::Block,
            _ => DownloadSettings::default().mode,
        },
        directory: normalize_directory(browser.get("downloadDirectory")),
        site_downloads: normalize_site_overrides(browser.get("siteOverrides")),
    }
}

/// `normalizeCodevalancheDesktopBrowserSiteOrigin`: an http(s) URL with a host,
/// reduced to its origin; anything else is not a site.
pub fn normalize_site_origin(value: &str) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.encode_utf16().count() > MAX_ORIGIN_INPUT {
        return None;
    }
    let url = url::Url::parse(trimmed).ok()?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none_or(str::is_empty) {
        return None;
    }
    Some(url.origin().ascii_serialization())
}

/// `normalizeCodevalancheDesktopBrowserDownloadDirectory`: only an absolute
/// path names a folder the person meant.
fn normalize_directory(value: Option<&Value>) -> Option<PathBuf> {
    let trimmed = value?.as_str()?.trim();
    if trimmed.is_empty() || trimmed.encode_utf16().count() > MAX_DIRECTORY || trimmed.contains('\0') {
        return None;
    }
    let bytes = trimmed.as_bytes();
    let drive_absolute = bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'\\' | b'/');
    let absolute = drive_absolute || trimmed.starts_with(r"\\") || trimmed.starts_with('/');
    (absolute && !is_autostart_or_system_location(trimmed)).then(|| PathBuf::from(trimmed))
}

/// The settings file is written by the sidecar, so a download folder read
/// from it is not trusted to be a place a file may land and then run on its
/// own: Windows Startup folders, the Windows and Program Files trees, macOS
/// LaunchAgents/LaunchDaemons, Linux autostart and /etc are refused, and the
/// default download folder is used instead (security review 1.1.17).
fn is_autostart_or_system_location(directory: &str) -> bool {
    let normalized = format!("{}/", directory.replace('\\', "/").to_lowercase());
    let normalized = normalized.trim_start_matches("//?/");
    let under = |marker: &str| normalized.contains(marker);
    under("/start menu/programs/startup/")
        || under("/microsoft/windows/start menu/")
        || under(":/windows/")
        || under(":/program files/")
        || under(":/program files (x86)/")
        || under(":/programdata/microsoft/")
        || under("/library/launchagents/")
        || under("/library/launchdaemons/")
        || under("/library/startupitems/")
        || under("/.config/autostart/")
        || normalized.starts_with("/etc/")
}

fn site_decision(value: Option<&Value>) -> SiteDecision {
    match value.and_then(Value::as_str) {
        Some("allow") => SiteDecision::Allow,
        Some("block") => SiteDecision::Block,
        _ => SiteDecision::Inherit,
    }
}

/// `normalizeCodevalancheDesktopBrowserSiteOverrides`: the last row for an
/// origin wins, a row that decides nothing forgets the origin, and reading
/// stops once the limit is reached.
fn normalize_site_overrides(value: Option<&Value>) -> BTreeMap<String, SiteDecision> {
    let Some(rows) = value.and_then(Value::as_array) else {
        return BTreeMap::new();
    };
    let mut by_origin: BTreeMap<String, SiteDecision> = BTreeMap::new();
    for row in rows {
        let Some(object) = row.as_object() else {
            continue;
        };
        let Some(origin) = object
            .get("origin")
            .and_then(Value::as_str)
            .and_then(normalize_site_origin)
        else {
            continue;
        };
        let open_websites = site_decision(object.get("openWebsites"));
        let downloads = site_decision(object.get("downloads"));
        if open_websites == SiteDecision::Inherit && downloads == SiteDecision::Inherit {
            by_origin.remove(&origin);
            continue;
        }
        by_origin.insert(origin, downloads);
        if by_origin.len() >= SITE_OVERRIDE_LIMIT {
            break;
        }
    }
    by_origin
}

/// `resolveCodevalancheDesktopBrowserSiteConsent(settings, "downloads", origin)`.
pub fn resolve_download_mode(settings: &DownloadSettings, origin: Option<&str>) -> DownloadMode {
    let remembered = origin
        .and_then(normalize_site_origin)
        .and_then(|origin| settings.site_downloads.get(&origin).copied());
    match remembered {
        Some(SiteDecision::Allow) => DownloadMode::Allow,
        Some(SiteDecision::Block) => DownloadMode::Block,
        _ => settings.mode,
    }
}

/// `sanitizeCodevalancheBrowserDownloadFilename`: the name is page-controlled,
/// so separators and control characters go, it is kept short and never empty.
pub fn sanitize_download_filename(raw: &str) -> String {
    let replaced: String = raw
        .chars()
        .filter(|character| {
            let code = u32::from(*character);
            code >= 0x20 && code != 0x7f
        })
        .map(|character| {
            if matches!(character, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
                '_'
            } else {
                character
            }
        })
        .collect();
    let cleaned: String = replaced
        .trim_start_matches('.')
        .trim()
        .chars()
        .take(MAX_FILENAME)
        .collect();
    // Windows drops trailing dots and spaces from a file name, so a name made
    // only of them names nothing; the TypeScript twin keeps "..." here.
    let cleaned = cleaned.trim_end_matches(['.', ' ']);
    if cleaned.is_empty() {
        "download".to_owned()
    } else {
        cleaned.to_owned()
    }
}

/// `path.parse(filename)`: the extension starts at the last dot that is not
/// the first character.
fn split_extension(filename: &str) -> (&str, &str) {
    match filename.rfind('.') {
        Some(index) if index > 0 => filename.split_at(index),
        _ => (filename, ""),
    }
}

/// What `path.join` does to the folder: `.` and `..` are resolved and every
/// separator becomes `\`. WebView2 does not save to a path that still holds
/// `..` (the live drill in `tests/native_user_browser.rs` found it).
fn normalize_lexically(path: &Path) -> PathBuf {
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if matches!(normalized.components().next_back(), Some(Component::Normal(_))) {
                    normalized.pop();
                }
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    normalized
}

/// `pickUniquePath`: never overwrite a file that is already there.
fn unique_path(directory: &Path, filename: &str, exists: &dyn Fn(&Path) -> bool) -> PathBuf {
    let directory = normalize_lexically(directory);
    let directory = directory.as_path();
    let (stem, extension) = split_extension(filename);
    for attempt in 0..UNIQUE_ATTEMPTS {
        let candidate = if attempt == 0 {
            directory.join(filename)
        } else {
            directory.join(format!("{stem} ({attempt}){extension}"))
        };
        if !exists(&candidate) {
            return candidate;
        }
    }
    directory.join(format!("{stem}-{}{extension}", uuid::Uuid::new_v4()))
}

/// The decision for one download. `proposed` is the path WebView2 offered (its
/// default folder and the name the site suggested); `exists` says whether a
/// path is already taken.
pub fn decide_download(
    settings: &DownloadSettings,
    page_url: Option<&str>,
    download_url: &str,
    proposed: &Path,
    exists: &dyn Fn(&Path) -> bool,
) -> DownloadDecision {
    let origin = download_site(page_url, download_url);
    match resolve_download_mode(settings, origin.as_deref()) {
        DownloadMode::Block => DownloadDecision::Refuse(DownloadMode::Block),
        DownloadMode::Ask => DownloadDecision::Refuse(DownloadMode::Ask),
        DownloadMode::Allow => match &settings.directory {
            None => DownloadDecision::Save(proposed.to_path_buf()),
            Some(directory) => {
                let suggested = proposed
                    .file_name()
                    .map(|name| name.to_string_lossy().into_owned())
                    .unwrap_or_default();
                DownloadDecision::Save(unique_path(
                    directory,
                    &sanitize_download_filename(&suggested),
                    exists,
                ))
            }
        },
    }
}

/// The site a download is judged by: the page the tab is on, or, for a tab
/// on no web page, the download's own address.
fn download_site(page_url: Option<&str>, download_url: &str) -> Option<String> {
    page_url
        .and_then(normalize_site_origin)
        .or_else(|| normalize_site_origin(download_url))
}

/// The Wry `download_started_handler` for one native tab. The settings are
/// read for every download, so a change in Settings applies to the next file
/// without reopening the tab. `page_url` is the page the tab is on;
/// `on_refused` hears the address of every refused download.
pub fn download_started_handler(
    settings_path: PathBuf,
    page_url: Arc<Mutex<String>>,
    on_refused: impl Fn(&str) + 'static,
) -> impl FnMut(String, &mut PathBuf) -> bool + 'static {
    move |download_url, path| {
        let settings = read_download_settings(&settings_path);
        let page = page_url.lock().map(|current| current.clone()).ok();
        let chosen_folder = settings.directory.is_some();
        // `symlink_metadata`: a dangling link counts as taken, so a file is
        // never written through one.
        let exists = |candidate: &Path| candidate.symlink_metadata().is_ok();
        match decide_download(&settings, page.as_deref(), &download_url, path, &exists) {
            DownloadDecision::Save(target) => {
                // The folder is made before WebView2 writes into it; a folder
                // that cannot be made refuses the file.
                let folder_ready = target
                    .parent()
                    .is_none_or(|folder| std::fs::create_dir_all(folder).is_ok());
                log_decision(DownloadMode::Allow, folder_ready, chosen_folder);
                if !folder_ready {
                    on_refused(&download_url);
                    return false;
                }
                *path = target;
                true
            }
            DownloadDecision::Refuse(mode) => {
                log_decision(mode, false, chosen_folder);
                on_refused(&download_url);
                false
            }
        }
    }
}

/// One line per download in the shell log, so the setting can be checked in
/// the installed app without looking at the screen. No address: the shell log
/// is not a browsing history.
fn log_decision(mode: DownloadMode, saved: bool, chosen_folder: bool) {
    crate::logging::log(
        crate::logging::Level::Info,
        if saved {
            "user browser download allowed"
        } else {
            "user browser download refused"
        },
        Some(json!({
            "mode": mode.as_str(),
            "chosenFolder": chosen_folder,
        })),
    );
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;
    use std::collections::BTreeSet;
    use std::rc::Rc;

    use super::*;

    fn settings(browser: Value) -> DownloadSettings {
        download_settings_from(&json!({ "browser": browser }))
    }

    fn nothing_exists(_: &Path) -> bool {
        false
    }

    fn proposed() -> PathBuf {
        if cfg!(windows) {
            PathBuf::from(r"C:\Users\person\Downloads\report.pdf")
        } else {
            PathBuf::from("/downloads/report.pdf")
        }
    }

    fn saved_folder() -> PathBuf {
        if cfg!(windows) {
            PathBuf::from(r"D:\Saved")
        } else {
            PathBuf::from("/saved")
        }
    }

    const PAGE: Option<&str> = Some("https://files.example.com/reports/");
    const FILE: &str = "https://cdn.example.net/report.pdf";

    #[test]
    fn block_refuses_ask_refuses_without_a_prompt_and_allow_saves_in_the_chosen_folder() {
        let block = settings(json!({ "downloads": "block", "downloadDirectory": saved_folder().to_string_lossy() }));
        assert_eq!(
            decide_download(&block, PAGE, FILE, &proposed(), &nothing_exists),
            DownloadDecision::Refuse(DownloadMode::Block)
        );
        let ask = settings(json!({ "downloads": "ask", "downloadDirectory": saved_folder().to_string_lossy() }));
        assert_eq!(
            decide_download(&ask, PAGE, FILE, &proposed(), &nothing_exists),
            DownloadDecision::Refuse(DownloadMode::Ask)
        );
        let allow = settings(json!({ "downloads": "allow", "downloadDirectory": saved_folder().to_string_lossy() }));
        assert_eq!(
            decide_download(&allow, PAGE, FILE, &proposed(), &nothing_exists),
            DownloadDecision::Save(saved_folder().join("report.pdf"))
        );
    }

    #[test]
    fn the_shipped_default_and_an_unreadable_settings_file_refuse() {
        let directory = tempfile::tempdir().expect("tempdir");
        let missing = directory.path().join("settings.json");
        assert_eq!(read_download_settings(&missing), DownloadSettings::default());
        let malformed = directory.path().join("malformed.json");
        std::fs::write(&malformed, "{ not json").expect("write");
        assert_eq!(read_download_settings(&malformed), DownloadSettings::default());
        for document in [json!({}), json!({ "browser": [] }), json!({ "browser": { "downloads": "sometimes" } })] {
            assert_eq!(
                decide_download(&download_settings_from(&document), PAGE, FILE, &proposed(), &nothing_exists),
                DownloadDecision::Refuse(DownloadMode::Block),
                "{document}"
            );
        }
    }

    #[test]
    fn download_preferences_accept_legacy_documents_and_refuse_unknown_versions() {
        let directory = tempfile::tempdir().expect("tempdir");
        let path = directory.path().join("settings.json");
        std::fs::write(&path, br#"{"browser":{"downloads":"allow"}}"#).expect("write");
        assert_eq!(read_download_settings(&path).mode, DownloadMode::Allow);

        std::fs::write(&path, br#"{"schemaVersion":"9.0.0","browser":{"downloads":"allow"}}"#)
            .expect("write");
        assert_eq!(read_download_settings(&path).mode, DownloadMode::Block, "unsupported Settings schema");
    }

    #[test]
    fn download_preferences_reject_unpaired_utf16_destination() {
        let directory = tempfile::tempdir().expect("tempdir");
        let path = directory.path().join("settings.json");
        std::fs::write(
            &path,
            br#"{"browser":{"downloads":"allow","downloadDirectory":"D:/e4-synthetic/\ud800"}}"#,
        )
        .expect("write");
        assert_eq!(read_download_settings(&path), DownloadSettings::default());

        std::fs::write(
            &path,
            br#"{"browser":{"downloads":"allow","downloadDirectory":"D:/e4-synthetic/\ufffd"}}"#,
        )
        .expect("write");
        let accepted = read_download_settings(&path);
        assert_eq!(accepted.mode, DownloadMode::Allow);
        assert_eq!(accepted.directory, Some(PathBuf::from("D:/e4-synthetic/\u{fffd}")));
    }

    #[test]
    fn a_remembered_answer_for_the_page_wins_over_the_global_mode() {
        let blocked_site = settings(json!({
            "downloads": "allow",
            "siteOverrides": [{ "origin": "https://FILES.example.com:443/any/path", "openWebsites": "inherit", "downloads": "block" }],
        }));
        assert_eq!(
            decide_download(&blocked_site, PAGE, FILE, &proposed(), &nothing_exists),
            DownloadDecision::Refuse(DownloadMode::Block)
        );
        let allowed_site = settings(json!({
            "downloads": "block",
            "siteOverrides": [{ "origin": "https://files.example.com", "downloads": "allow" }],
        }));
        assert_eq!(
            decide_download(&allowed_site, PAGE, FILE, &proposed(), &nothing_exists),
            DownloadDecision::Save(proposed())
        );
        // The answer is about the page, not the host that serves the file.
        let file_host_only = settings(json!({
            "downloads": "block",
            "siteOverrides": [{ "origin": "https://cdn.example.net", "downloads": "allow" }],
        }));
        assert_eq!(
            decide_download(&file_host_only, PAGE, FILE, &proposed(), &nothing_exists),
            DownloadDecision::Refuse(DownloadMode::Block)
        );
        // A tab on no web page is judged by the download's own site.
        assert_eq!(
            decide_download(&file_host_only, Some("about:blank"), FILE, &proposed(), &nothing_exists),
            DownloadDecision::Save(proposed())
        );
    }

    #[test]
    fn site_rows_are_read_as_the_settings_page_writes_them() {
        let forgotten = settings(json!({
            "downloads": "allow",
            "siteOverrides": [
                { "origin": "https://files.example.com", "downloads": "block" },
                { "origin": "https://files.example.com", "openWebsites": "inherit", "downloads": "inherit" },
                { "origin": "file:///C:/", "downloads": "block" },
                { "origin": 7, "downloads": "block" },
                "https://files.example.com",
            ],
        }));
        assert_eq!(resolve_download_mode(&forgotten, PAGE), DownloadMode::Allow);
        let last_wins = settings(json!({
            "downloads": "allow",
            "siteOverrides": [
                { "origin": "https://files.example.com", "downloads": "allow" },
                { "origin": "https://files.example.com", "openWebsites": "allow", "downloads": "block" },
            ],
        }));
        assert_eq!(resolve_download_mode(&last_wins, PAGE), DownloadMode::Block);
        let rows: Vec<Value> = (0..SITE_OVERRIDE_LIMIT + 1)
            .map(|index| json!({ "origin": format!("https://site{index}.example.com"), "downloads": "block" }))
            .collect();
        let limited = settings(json!({ "downloads": "allow", "siteOverrides": rows }));
        assert_eq!(resolve_download_mode(&limited, Some("https://site199.example.com")), DownloadMode::Block);
        assert_eq!(resolve_download_mode(&limited, Some("https://site200.example.com")), DownloadMode::Allow);
    }

    #[test]
    fn allow_without_a_chosen_folder_keeps_the_path_webview2_proposed() {
        for directory in [json!(""), json!("   "), json!(r"relative\folder"), json!(r"C:"), json!(null), json!(5)] {
            let allow = settings(json!({ "downloads": "allow", "downloadDirectory": directory }));
            assert_eq!(
                decide_download(&allow, PAGE, FILE, &proposed(), &nothing_exists),
                DownloadDecision::Save(proposed()),
                "{directory}"
            );
        }
    }

    #[test]
    fn a_file_saved_in_the_chosen_folder_gets_a_clean_name_that_overwrites_nothing() {
        let allow = settings(json!({ "downloads": "allow", "downloadDirectory": format!("  {}  ", saved_folder().display()) }));
        let hostile = proposed().parent().expect("fixture parent").join("..\u{7}notes:v2?.txt");
        assert_eq!(
            decide_download(&allow, PAGE, FILE, &hostile, &nothing_exists),
            DownloadDecision::Save(saved_folder().join("notes_v2_.txt"))
        );
        let taken: BTreeSet<PathBuf> = [
            saved_folder().join("report.pdf"),
            saved_folder().join("report (1).pdf"),
        ]
        .into_iter()
        .collect();
        assert_eq!(
            decide_download(&allow, PAGE, FILE, &proposed(), &|path| taken.contains(path)),
            DownloadDecision::Save(saved_folder().join("report (2).pdf"))
        );
        let untidy_directory = if cfg!(windows) {
            r"D:\Saved\.\drafts\..//final".to_owned()
        } else {
            "/saved/./drafts/..//final".to_owned()
        };
        let untidy = settings(json!({ "downloads": "allow", "downloadDirectory": untidy_directory }));
        assert_eq!(
            decide_download(&untidy, PAGE, FILE, &proposed(), &nothing_exists),
            DownloadDecision::Save(saved_folder().join("final").join("report.pdf"))
        );
        let (above_root, rooted) = if cfg!(windows) {
            (Path::new(r"C:\..\..\x"), PathBuf::from(r"C:\x"))
        } else {
            (Path::new("/../../x"), PathBuf::from("/x"))
        };
        assert_eq!(normalize_lexically(above_root), rooted);
        assert_eq!(sanitize_download_filename(" ... "), "download");
        assert_eq!(sanitize_download_filename("notes. . "), "notes");
        assert_eq!(sanitize_download_filename(&"a".repeat(400)).chars().count(), MAX_FILENAME);
        assert_eq!(split_extension("archive.tar.gz"), ("archive.tar", ".gz"));
        assert_eq!(split_extension("README"), ("README", ""));
    }

    /// The handler Wry calls: false cancels the download, true saves it at the
    /// path it leaves behind. Red before: Wry's default `|_, _| true`.
    #[test]
    fn the_tab_handler_reads_the_settings_for_every_download() {
        let directory = tempfile::tempdir().expect("tempdir");
        let settings_path = directory.path().join("settings.json");
        let chosen = directory.path().join("chosen");
        let page_url = Arc::new(Mutex::new("https://files.example.com/reports/".to_owned()));
        let refused = Rc::new(RefCell::new(Vec::<String>::new()));
        let heard = Rc::clone(&refused);
        let mut handler = download_started_handler(settings_path.clone(), Arc::clone(&page_url), move |url| {
            heard.borrow_mut().push(url.to_owned());
        });

        // No settings file yet: the shipped default, Block.
        let mut path = proposed();
        assert!(!handler(FILE.to_owned(), &mut path));
        assert_eq!(path, proposed());

        std::fs::write(
            &settings_path,
            json!({ "browser": { "downloads": "ask" } }).to_string(),
        )
        .expect("write");
        assert!(!handler(FILE.to_owned(), &mut path));

        std::fs::write(
            &settings_path,
            json!({ "browser": { "downloads": "allow", "downloadDirectory": chosen.to_string_lossy() } }).to_string(),
        )
        .expect("write");
        let mut path = proposed();
        assert!(handler(FILE.to_owned(), &mut path));
        assert_eq!(path, chosen.join("report.pdf"));
        assert!(chosen.is_dir(), "the chosen folder is created before WebView2 writes into it");

        // A file already there is never overwritten.
        std::fs::write(chosen.join("report.pdf"), b"earlier").expect("write");
        let mut path = proposed();
        assert!(handler(FILE.to_owned(), &mut path));
        assert_eq!(path, chosen.join("report (1).pdf"));

        assert_eq!(*refused.borrow(), vec![FILE.to_owned(), FILE.to_owned()]);
    }

    #[test]
    fn a_startup_or_system_folder_is_never_the_download_folder() {
        for hostile in [
            r"C:\Users\dev\AppData\Roaming\Microsoft\Windows\Start Menu\Programs\Startup",
            r"C:\ProgramData\Microsoft\Windows\Start Menu\Programs\StartUp\",
            r"C:\Windows\System32",
            r"c:/program files/app",
            "/Users/m/Library/LaunchAgents",
            "/home/m/.config/autostart",
            "/etc/cron.d",
        ] {
            assert_eq!(normalize_directory(Some(&json!(hostile))), None, "{hostile}");
        }
        assert!(normalize_directory(Some(&json!(r"D:\Downloads\Codevalanche"))).is_some());
        assert!(normalize_directory(Some(&json!("/home/m/Downloads"))).is_some());
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn a_blocked_download_calls_back_with_a_distinct_native_event_and_keeps_webview_path() {
        let directory = tempfile::tempdir().expect("tempdir");
        let settings_path = directory.path().join("settings.json");
        let page_url = Arc::new(Mutex::new("https://files.example.com/reports/".to_owned()));
        let events = Rc::new(RefCell::new(Vec::<Value>::new()));
        let observed = Rc::clone(&events);
        let mut handler = download_started_handler(settings_path, page_url, move |url| {
            let event = serde_json::to_value(crate::window::user_browser_windows::download_refused_event("tab_1", url))
                .expect("serialize native download refusal event");
            crate::commands::user_browser::validate_event(&event)
                .expect("the exact download refusal event must cross the native event gate");
            observed.borrow_mut().push(event);
        });

        let attempted_url = "https://cdn.example.net/report.csv?session_token=must-not-be-rendered";
        let mut path = proposed();
        assert!(!handler(attempted_url.to_owned(), &mut path), "Block still cancels the native download");
        assert_eq!(path, proposed(), "a refused download leaves WebView2's proposed path unchanged");
        assert_eq!(events.borrow()[0]["type"], "downloadRefused");
        assert_eq!(events.borrow()[0]["url"], attempted_url);
    }
}
