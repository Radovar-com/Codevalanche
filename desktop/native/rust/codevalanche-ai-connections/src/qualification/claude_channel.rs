//! Claude Code's own release channel: the newest version Anthropic publishes, so the
//! app can run the official updater when the installed one is behind.
//!
//! Claude Code updates itself only in an interactive session; Codevalanche runs it
//! headless, so without this an installation stays at the version it was installed
//! with and never learns the models released after it (22 Dec 2026). The person's own
//! choices decide: their release channel, and no check at all when they turned Claude
//! Code's automatic updates off.
use crate::Context;
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
};

const TAGS_URL: &str = "https://registry.npmjs.org/-/package/@anthropic-ai/claude-code/dist-tags";
const CHANNEL: &str = "claude-code-release";
const REFRESH_MS: i64 = 6 * 60 * 60 * 1000;
const RETRY_MS: i64 = 30 * 60 * 1000;

#[derive(Default)]
struct Cell {
    /// `{"stable":"…","latest":"…"}` as last read.
    tags: Option<Value>,
    due: i64,
    asked: i64,
    flight: bool,
}
static CELLS: Mutex<BTreeMap<PathBuf, Cell>> = Mutex::new(BTreeMap::new());

/// Whether an organization manages Claude Code on this computer (Claude Code's own managed
/// settings: a file, its drop-ins or the Windows policy). Which version runs is then its decision.
fn organization_managed(system: &Path) -> bool {
    let present = |path: PathBuf| !matches!(path.symlink_metadata(), Err(error) if error.kind() == std::io::ErrorKind::NotFound);
    let dropped = std::fs::read_dir(system.join("managed-settings.d"))
        .is_ok_and(|entries| entries.flatten().any(|entry| entry.path().extension().is_some_and(|kind| kind == "json")));
    present(system.join("managed-settings.json")) || dropped
}
const SYSTEM_SETTINGS: &str = if cfg!(windows) { r"C:\Program Files\ClaudeCode" } else { "/etc/claude-code" };
#[cfg(windows)]
fn organization_policy() -> bool {
    use windows_sys::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, RRF_RT_ANY};
    let wide = |text: &str| text.encode_utf16().chain([0]).collect::<Vec<u16>>();
    let (key, name) = (wide(r"SOFTWARE\Policies\ClaudeCode"), wide("Settings"));
    [HKEY_LOCAL_MACHINE, HKEY_CURRENT_USER].into_iter().any(|root| {
        // SAFETY: both names are NUL-terminated and live through the call; no data is asked for.
        unsafe { RegGetValueW(root, key.as_ptr(), name.as_ptr(), RRF_RT_ANY, std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null_mut()) == 0 }
    })
}
#[cfg(not(windows))]
fn organization_policy() -> bool {
    false
}

/// The channel the person's Claude Code follows; `None` when they turned its updates off,
/// when an organization decides them, and when their settings cannot be read.
fn channel(ctx: &Context, home: &Path) -> Option<&'static str> {
    (!organization_managed(Path::new(SYSTEM_SETTINGS)) && !organization_policy()).then(|| own_channel(ctx, home)).flatten()
}
fn own_channel(ctx: &Context, home: &Path) -> Option<&'static str> {
    // Read as Claude Code reads it, through any link the person keeps their settings behind.
    let file = crate::feed::default_run::settings_files("claude-code").0.first()?;
    let settings = match std::fs::read(home.join(file)) {
        Ok(bytes) => serde_json::from_slice(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes)).ok()?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Value::Null,
        Err(_) => return None,
    };
    let on = |value: &str| !["", "0", "false", "no", "off"].contains(&value.trim().to_ascii_lowercase().as_str());
    // This one turns updates off whatever it says, "0" included (Claude Code's own rule).
    let filled = |value: &str| !value.is_empty();
    for name in ["DISABLE_AUTOUPDATER", "DISABLE_UPDATES", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"] {
        let on: &dyn Fn(&str) -> bool = if name.starts_with("DISABLE_") { &on } else { &filled };
        let declared = &settings["env"][name];
        let declared = declared.as_str().map(str::to_owned).or_else(|| (!declared.is_null()).then(|| declared.to_string()));
        if ctx.env(name).is_some_and(on) || declared.as_deref().is_some_and(on) {
            return None;
        }
    }
    Some(if settings["autoUpdatesChannel"] == "stable" { "stable" } else { "latest" })
}
fn release(value: &str) -> Option<Vec<u64>> {
    let parts = value.split('.').map(|part| part.parse::<u64>().ok()).collect::<Option<Vec<_>>>()?;
    (parts.len() == 3).then_some(parts)
}
/// Only plain `a.b.c` versions are kept: anything else is not a release to update to.
fn read_tags(bytes: &[u8]) -> Option<Value> {
    let answer: Value = serde_json::from_slice(bytes).ok()?;
    let mut tags = json!({});
    for name in ["stable", "latest"] {
        if let Some(version) = answer[name].as_str().filter(|version| release(version).is_some()) {
            tags[name] = json!(version);
        }
    }
    tags["latest"].is_string().then_some(tags)
}
fn verdict(channel: Option<&str>, tags: Option<&Value>, installed: Option<&str>) -> Value {
    // The screens word the reason; `detail` only repeats the code the reader requires.
    let unknown = |reason: &str| json!({"kind":"unknown","reason":reason,"detail":reason});
    let Some(channel) = channel else {
        return unknown("no_release_channel");
    };
    let Some(installed) = installed.map(str::trim).filter(|version| !version.is_empty()) else {
        return unknown("installed_version_unreadable");
    };
    let Some(latest) = tags.and_then(|tags| tags[channel].as_str()) else {
        return unknown("channel_unavailable");
    };
    let (Some(have), Some(want)) = (release(installed.trim_start_matches('v')), release(latest)) else {
        return unknown("versions_not_comparable");
    };
    json!({"kind":if want > have{"update_available"}else{"up_to_date"},"installedVersion":installed,"latestVersion":latest,"channel":CHANNEL})
}

/// The Claude row's `update`, as `CodevalancheDesktopCliUpdateAvailability` reads it.
pub(super) fn availability(ctx: &Context, installed: Option<&str>) -> Value {
    let channel = crate::accounts::profiles::Provider::Claude.home(ctx).and_then(|home| channel(ctx, &home));
    let cells = CELLS.lock().unwrap_or_else(|e| e.into_inner());
    verdict(channel, cells.get(&ctx.user_data).and_then(|cell| cell.tags.as_ref()), installed)
}

/// Reads the channel in the background when due; a changed answer bumps `generation`
/// so the runtime inventory is recomputed. A failed read keeps the last answer.
pub fn ensure(ctx: &Context, generation: Arc<AtomicU64>) {
    if ctx.env("CODEVALANCHE_DESKTOP_CURRENT_VERSION").is_none_or(|s| s.trim().is_empty()) {
        return;
    }
    let Some(home) = crate::accounts::profiles::Provider::Claude.home(ctx) else { return };
    if channel(ctx, &home).is_none() {
        return;
    }
    {
        let mut cells = CELLS.lock().unwrap_or_else(|e| e.into_inner());
        let cell = cells.entry(ctx.user_data.clone()).or_default();
        // A clock moved back past the last question asks again.
        if cell.flight || ctx.now_ms < cell.due && ctx.now_ms >= cell.asked {
            return;
        }
        cell.flight = true;
        cell.asked = ctx.now_ms;
        cell.due = ctx.now_ms + RETRY_MS;
    }
    let context = Context {
        user_data: ctx.user_data.clone(),
        env: ctx.env.clone(),
        now_ms: ctx.now_ms,
        transport: ctx.transport.clone(),
        custody: ctx.custody.clone(),
    };
    std::thread::spawn(move || {
        let tags = crate::release_asset::fetch(&context, TAGS_URL, 4096, std::time::Instant::now(), "claude_channel_unavailable")
            .ok()
            .and_then(|bytes| read_tags(&bytes));
        let mut cells = CELLS.lock().unwrap_or_else(|e| e.into_inner());
        let Some(cell) = cells.get_mut(&context.user_data) else { return };
        cell.flight = false;
        if tags.is_some() {
            cell.due = context.now_ms + REFRESH_MS;
            if cell.tags != tags {
                cell.tags = tags;
                generation.fetch_add(1, Ordering::AcqRel);
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_installed_claude_code_behind_its_channel_has_an_update() {
        let tags = read_tags(br#"{"stable":"2.1.352","latest":"2.1.355","next":"2.1.355"}"#).unwrap();
        assert_eq!(
            verdict(Some("latest"), Some(&tags), Some("2.1.353")),
            json!({"kind":"update_available","installedVersion":"2.1.353","latestVersion":"2.1.355","channel":CHANNEL})
        );
        for (channel, installed) in [("latest", "2.1.355"), ("latest", "2.2.0"), ("stable", "2.1.353")] {
            assert_eq!(verdict(Some(channel), Some(&tags), Some(installed))["kind"], "up_to_date", "{channel} {installed}");
        }
    }
    struct Unused;
    impl crate::HttpTransport for Unused {
        fn execute(&self, _: crate::HttpRequest) -> Result<crate::HttpResponse, crate::TransportError> {
            Err(crate::TransportError::Upstream)
        }
    }
    impl crate::SecretCustody for Unused {
        fn available(&self) -> bool {
            false
        }
        fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
            Err("unused".into())
        }
        fn decrypt(&self, _: &[u8]) -> Result<String, String> {
            Err("unused".into())
        }
    }
    #[test]
    fn a_person_or_an_organization_that_decides_the_version_is_left_alone() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path().join("home");
        std::fs::create_dir(&home).unwrap();
        let own = |env: &[(&str, &str)]| {
            let env = env.iter().map(|(name, value)| ((*name).to_owned(), (*value).to_owned())).collect();
            let ctx = Context::new(root.path().to_owned(), env, 0, Arc::new(Unused), Arc::new(Unused)).unwrap();
            own_channel(&ctx, &home)
        };
        assert_eq!(own(&[]), Some("latest"));
        const QUIET: &str = "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC";
        for (env, channel) in [(("DISABLE_AUTOUPDATER", "1"), None), (("DISABLE_AUTOUPDATER", "0"), Some("latest")), (("DISABLE_UPDATES", "true"), None),
            ((QUIET, "1"), None), ((QUIET, "0"), None), ((QUIET, ""), Some("latest"))] {
            assert_eq!(own(&[env]), channel, "{env:?}");
        }
        let settings = home.join("settings.json");
        for (text, channel) in [("{}", Some("latest")), ("\u{feff}{\"autoUpdatesChannel\":\"stable\"}", Some("stable")), ("{\"env\":{\"DISABLE_AUTOUPDATER\":\"1\"}}", None),
            ("{\"env\":{\"CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC\":\"0\"}}", None), ("{ not json", None)] {
            std::fs::write(&settings, text).unwrap();
            assert_eq!(own(&[]), channel, "{text}");
        }
        // Settings that exist and cannot be read say nothing about updates.
        std::fs::remove_file(&settings).unwrap();
        std::fs::create_dir(&settings).unwrap();
        assert_eq!(own(&[]), None);

        let system = root.path().join("system");
        assert!(!organization_managed(&system));
        std::fs::create_dir_all(system.join("managed-settings.d")).unwrap();
        assert!(!organization_managed(&system));
        std::fs::write(system.join("managed-settings.d").join("10-updates.json"), "{}").unwrap();
        assert!(organization_managed(&system));
        std::fs::remove_dir_all(system.join("managed-settings.d")).unwrap();
        std::fs::write(system.join("managed-settings.json"), "{}").unwrap();
        assert!(organization_managed(&system));
    }
    #[test]
    fn what_cannot_be_known_is_never_an_update() {
        let tags = json!({"latest":"2.1.355"});
        for (channel, tags, installed, reason) in [
            (None, Some(&tags), Some("2.1.353"), "no_release_channel"),
            (Some("latest"), None, Some("2.1.353"), "channel_unavailable"),
            (Some("stable"), Some(&tags), Some("2.1.353"), "channel_unavailable"),
            (Some("latest"), Some(&tags), None, "installed_version_unreadable"),
            (Some("latest"), Some(&tags), Some("dev"), "versions_not_comparable"),
        ] {
            let answer = verdict(channel, tags, installed);
            assert_eq!((answer["kind"].as_str(), answer["reason"].as_str()), (Some("unknown"), Some(reason)));
        }
        assert!(read_tags(br#"{"latest":"2.1.355; rm"}"#).is_none());
        assert!(read_tags(b"<html>").is_none());
    }
}
