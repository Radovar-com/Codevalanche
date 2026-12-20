//! The key under which the feed keeps what it observed on disk
//! (`codevalancheDesktopConfiguredNativeObservationRevision`): the models
//! route's generation, and the identity of every file a sign-in or a managed
//! source lives in (device, inode, mode, size, times; absent files named as
//! such). A sign-out, a source replaced or a new managed home changes one of
//! them, so a cached observation is never served for a different source.
//! Contents are never read.
use crate::accounts::profiles::Provider;
use crate::Context;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

fn stat(file: &Path) -> Value {
    let name = file.to_string_lossy().into_owned();
    let Ok(meta) = std::fs::symlink_metadata(file) else { return json!([name, "absent"]) };
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        json!([name, meta.dev(), meta.ino(), meta.mode(), meta.size(), meta.mtime(), meta.mtime_nsec(), meta.ctime(), meta.ctime_nsec()])
    }
    #[cfg(not(unix))]
    {
        let since = |time: std::io::Result<std::time::SystemTime>| time.ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |d| d.as_nanos() as u64);
        json!([name, meta.len(), since(meta.modified()), since(meta.created())])
    }
}

fn named(ctx: &Context, key: &str) -> Option<PathBuf> {
    ctx.env(key).map(crate::trim_ecma).filter(|v| !v.is_empty()).map(PathBuf::from)
}

/// The names of the entries of `folder` that pass `keep`, sorted as Node sorts them.
fn entries(folder: &Path, keep: impl Fn(&str) -> bool) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(folder).into_iter().flatten().flatten().filter_map(|e| e.file_name().into_string().ok()).filter(|n| keep(n)).collect();
    names.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    names
}

pub fn observation_revision(ctx: &Context, revision: &str) -> String {
    let home = named(ctx, "USERPROFILE").or_else(|| named(ctx, "HOME")).unwrap_or_default();
    let claude = Provider::Claude.inherited_home(ctx).unwrap_or_default();
    let gemini = named(ctx, "GEMINI_CLI_HOME").unwrap_or_else(|| home.clone()).join(".gemini");
    let mut files: Vec<PathBuf> = vec![claude.join(".credentials.json"), claude.join(".claude.json"), claude.parent().map(|p| p.join(".claude.json")).unwrap_or_default()];
    files.extend(Provider::Codex.home(ctx).map(|codex| codex.join("auth.json")));
    files.extend(["settings.json", ".env", "oauth_creds.json"].iter().map(|name| gemini.join(name)));
    files.push(named(ctx, "CODEVALANCHE_ZCODE_PROVIDER_CONFIG_PATH").unwrap_or_else(|| home.join(".zcode").join("v2").join("config.json")));
    files.extend(["GOOGLE_APPLICATION_CREDENTIALS", "CODEVALANCHE_ZCODE_CLI_PATH", "CODEVALANCHE_ZCODE_BUILTIN_PROVIDER_CONFIG_PATH"].iter().filter_map(|key| named(ctx, key)));
    if let Some(root) = named(ctx, "CODEVALANCHE_DESKTOP_USER_DATA_DIR").filter(|root| root.is_absolute()) {
        files.push(root.join("managed-connection-configuration.anchor.json"));
        files.push(root.join("managed-connection-configuration").join("state.json"));
        let slots = root.join("configured-connection-identities");
        files.push(slots.clone());
        files.extend(entries(&slots, |name| name.ends_with(".json")).into_iter().map(|name| slots.join(name)));
        for folder in ["codex-account-profiles", "claude-account-profiles"] {
            let profiles = root.join(folder);
            files.push(profiles.clone());
            for name in entries(&profiles, |name| name.strip_prefix("acct_").is_some_and(|h| h.len() == 8 && h.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))) {
                let profile = profiles.join(name);
                files.extend(["auth.json", ".credentials.json", ".claude.json", "codevalanche-profile.json", "codevalanche-connection.json"].iter().map(|file| profile.join(file)));
            }
        }
    }
    json!([revision, files.iter().map(|file| stat(file)).collect::<Vec<_>>()]).to_string()
}
