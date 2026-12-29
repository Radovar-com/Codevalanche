//! Keep leases alive from runtime selection through native launch.
use crate::Context;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{fs, io::Read, path::{Path, PathBuf}};

/// User-facing diagnostics shared by provider discovery and qualification.
pub mod discovery_messages {
    pub const ZCODE_CONFIG_MISSING: &str = "ZCode is installed but has no provider config; sign in to the Coding Plan inside ZCode.";
    pub const ZCODE_CONFIG_INVALID: &str = "ZCode's provider config does not contain a usable Coding Plan entry.";
    pub const ZCODE_CONFIG_UNREADABLE: &str = "ZCode's Coding Plan configuration could not be read just now; Codevalanche will check again.";
    pub const ZCODE_SUBSCRIPTION_MISSING: &str = "ZCode's Coding Plan subscription was not found.";
    pub const CLAUDE_VERIFIED: &str = "Claude Code passed Codevalanche's recorded live verification of the subscription.";
    pub const CLAUDE_SESSION_REJECTED: &str = "Claude rejected the saved session.";
    pub const NO_READINESS_AUTHORITY: &str = "No readiness authority is available.";
    pub const UPDATE_OWNER_UNKNOWN: &str = "The qualification failed before update ownership could be established.";
    pub const UNSAFE_EXECUTABLE_PATH: &str = "Codevalanche refused to run this executable because its path is not a shape it can invoke safely.";
    pub const CREDENTIAL_EVIDENCE_CHANGED: &str = "Credential evidence changed during qualification; check again.";
}

pub struct TrustedCodex {
    pub path: PathBuf,
    pub sha256: String,
    pub version: String,
    pub source: String,
    pub fallback_reason: Option<String>,
    /// Keep the verified Windows file identities immutable through native spawn.
    pub leases: Vec<std::fs::File>,
}
pub const CODEX_PIN: &str = codevalanche_engine_control::windows_packs::CODEX_SHA256;
/// A pack downloaded before this app was installed may be behind the Codex the
/// app now ships: the bundled one runs then, and that is not a fallback.
fn superseded_by_bundled(user_data: &Path) -> bool {
    crate::storage::read_json(&user_data.join(codevalanche_engine_control::windows_packs::CODEX_POINTER))
        .ok()
        .flatten()
        .is_some_and(|pointer| super::packs::behind_bundled_codex(&pointer["descriptor"]))
}
/// Whether this build runs a bundled Codex, whether it runs signed downloads,
/// and the SHA-256 its bundled Codex must have.
fn codex_target() -> (bool, bool, String) {
    #[cfg(test)]
    if let Some(stand) = super::update_stand::held() {
        return (true, true, stand.bundled_sha256);
    }
    use codevalanche_engine_control::windows_packs::{BUNDLED_CODEX_SUPPORTED, SUPPORTED};
    (BUNDLED_CODEX_SUPPORTED, SUPPORTED, CODEX_PIN.into())
}
pub fn resolve_trusted_codex(ctx: &Context) -> Result<TrustedCodex, String> {
    let (bundled_supported, packs_supported, pin) = codex_target();
    if !bundled_supported {
        return Err("codex_runtime_target_unqualified".into());
    }
    // Runtime packs (signed downloads) exist for Windows only; Linux runs the
    // bundled Codex its build pinned (windows_packs::CODEX_SHA256).
    let superseded = superseded_by_bundled(&ctx.user_data);
    let active = if packs_supported && !superseded {
        super::packs::resolve_active(ctx, codevalanche_engine_control::windows_packs::CODEX).ok()
    } else {
        None
    };
    if let Some((descriptor, root)) = active {
        let entry = descriptor["entrypoint"]
            .as_str()
            .ok_or("native_cli_identity_mismatch")?;
        let sha = descriptor["payload"]
            .as_array()
            .and_then(|a| a.iter().find(|v| v["file"] == entry))
            .and_then(|v| v["sha256"].as_str())
            .ok_or("native_cli_identity_mismatch")?;
        let leases = super::packs::lease_payload(&descriptor, &root)
            .map_err(|_| "native_cli_identity_mismatch")?;
        return Ok(TrustedCodex {
            path: root.join(entry),
            sha256: sha.into(),
            version: descriptor["engineVersion"].as_str().unwrap_or("").into(),
            source: "active-pack".into(),
            fallback_reason: None,
            leases,
        });
    }
    let root = ctx
        .env("CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH")
        .filter(|p| Path::new(p).is_absolute())
        .ok_or("codex_bundled_runtime_unavailable")?;
    let path = Path::new(root).join(codevalanche_engine_control::windows_packs::CODEX_BUNDLED_ENTRY);
    // Windows: the share-mode lease that denies replacement; elsewhere a plain
    // read handle on the regular file (accounts::process::executable_lease).
    let lease = crate::executable::executable_lease(&path)
        .map_err(|_| "native_cli_identity_mismatch")?;
    let identity =
        crate::executable::fingerprint(&path).ok_or("native_cli_identity_mismatch")?;
    let metadata = fs::metadata(&path).map_err(|_| "native_cli_identity_mismatch")?;
    if metadata.len() == 0 || metadata.len() > 1024 * 1024 * 1024 {
        return Err("native_cli_identity_mismatch".into());
    }
    let key = format!("{}:{identity}:{pin}", path.display());
    static VERIFIED: std::sync::OnceLock<std::sync::Mutex<std::collections::BTreeSet<String>>> =
        std::sync::OnceLock::new();
    let verified = VERIFIED.get_or_init(Default::default);
    if !verified
        .lock()
        .map_err(|_| "native_cli_identity_mismatch")?
        .contains(&key)
    {
        if hash_file(&path)? != pin
            || crate::executable::fingerprint(&path).as_deref() != Some(identity.as_str())
        {
            return Err("native_cli_identity_mismatch".into());
        }
        let mut cache = verified
            .lock()
            .map_err(|_| "native_cli_identity_mismatch")?;
        if cache.len() >= 16 {
            cache.clear()
        }
        cache.insert(key);
    }
    let fallback_reason = (!superseded
        && ctx
            .user_data
            .join(codevalanche_engine_control::windows_packs::CODEX_POINTER)
            .symlink_metadata()
            .is_ok())
        .then(|| "runtime_pack_verification_failed".into());
    Ok(TrustedCodex {
        path,
        sha256: pin,
        version: codevalanche_engine_control::windows_packs::CODEX_VERSION.into(),
        source: "bundled".into(),
        fallback_reason,
        leases: vec![lease],
    })
}
fn hash_file(path: &Path) -> Result<String, String> {
    let mut file = crate::executable::executable_lease(path)
        .map_err(|_| "native_cli_identity_mismatch")?;
    let mut hash = Sha256::new();
    let mut bytes = [0u8; 1024 * 64];
    loop {
        let n = file
            .read(&mut bytes)
            .map_err(|_| "native_cli_identity_mismatch")?;
        if n == 0 {
            break;
        }
        hash.update(&bytes[..n]);
    }
    Ok(format!("{:x}", hash.finalize()))
}

/// Keep the trusted image leased until the probe has produced its row.
/// The provider supplies the OS and account-specific evidence.
pub fn qualify_row_once(
    ctx: &Context,
    id: &str,
    probe: impl FnOnce(Option<&TrustedCodex>) -> Result<Value, String>,
) -> Result<Value, String> {
    let trusted = (id == "codex")
        .then(|| resolve_trusted_codex(ctx).ok())
        .flatten();
    let mut row = probe(trusted.as_ref())?;
    if let Some(trusted) = trusted {
        row["runtimeSource"] = json!(trusted.source);
        if let Some(reason) = trusted.fallback_reason {
            row["runtimeFallbackReason"] = json!(reason)
        }
    }
    Ok(row)
}

/// Gemini files fingerprinted in order before and after each readiness observation.
pub fn credential_generation(root: &Path) -> Vec<PathBuf> {
    vec![
        root.join("settings.json"),
        root.join("oauth_creds.json"),
        root.join(".env"),
    ]
}

pub fn fnv(value: &Value) -> String {
    fn stable(v: &Value) -> String {
        match v {
            Value::Array(values) => format!(
                "[{}]",
                values.iter().map(stable).collect::<Vec<_>>().join(",")
            ),
            Value::Object(values) => {
                let mut keys = values.keys().collect::<Vec<_>>();
                keys.sort();
                format!(
                    "{{{}}}",
                    keys.into_iter()
                        .map(|key| format!(
                            "{}:{}",
                            serde_json::to_string(key).unwrap(),
                            stable(&values[key])
                        ))
                        .collect::<Vec<_>>()
                        .join(",")
                )
            }
            _ => serde_json::to_string(v).unwrap(),
        }
    }
    let raw = stable(value);
    let mut hash = 0x811c9dc5u32;
    for u in raw.encode_utf16() {
        hash ^= u32::from(u & 0xff);
        hash = hash.wrapping_mul(0x01000193);
        hash ^= u32::from(u >> 8);
        hash = hash.wrapping_mul(0x01000193);
    }
    format!("{hash:08x}")
}
pub fn verify_update_route(v: &Value) -> bool {
    fn exact(v: &Value, keys: &[&str]) -> bool {
        v.as_object()
            .is_some_and(|m| m.len() == keys.len() && m.keys().all(|k| keys.contains(&k.as_str())))
    }
    fn strings(v: &Value, keys: &[&str]) -> bool {
        keys.iter().all(|key| v[*key].is_string())
    }
    let kind = v["kind"].as_str().unwrap_or("");
    let id = v["cliId"].as_str().unwrap_or("");
    if v["schema"] != "codevalanche.desktop.cli-update-route@2"
        || !["codex", "claude", "zcode", "gemini", "kimi"].contains(&id)
        || !strings(v, &["routeId", "fingerprint"])
        || !exact(
            v,
            if kind == "unavailable" {
                &[
                    "schema",
                    "kind",
                    "cliId",
                    "routeId",
                    "fingerprint",
                    "selectedExecutable",
                    "reason",
                    "evidence",
                ]
            } else {
                &[
                    "schema",
                    "kind",
                    "cliId",
                    "routeId",
                    "fingerprint",
                    "selectedExecutable",
                    "evidence",
                ]
            },
        )
    {
        return false;
    }
    let selected = &v["selectedExecutable"];
    if !exact(selected, &["path", "version"])
        || ["path", "version"]
            .iter()
            .any(|k| !selected[*k].is_null() && !selected[*k].is_string())
    {
        return false;
    }
    let e = &v["evidence"];
    let shape = match kind {
        "unavailable" => {
            exact(e, &["kind", "detail"])
                && e["kind"] == "refusal"
                && e["detail"].is_string()
                && v["reason"].as_str().is_some_and(|r| {
                    [
                        "not_installed",
                        "no_verified_update_authority",
                        "unmanaged_install",
                        "filesystem_evidence_missing",
                        "package_prefix_unverified",
                        "package_manifest_invalid",
                        "package_bin_invalid",
                        "ownership_escape",
                        "ownership_mismatch",
                        "executable_path_mismatch",
                        "version_mismatch",
                        "qualification_route_mismatch",
                        "route_fingerprint_invalid",
                        "legacy_unverified",
                        "unsupported_platform",
                    ]
                    .contains(&r)
                })
        }
        "claude_native_self_update" => {
            id == "claude"
                && exact(
                    e,
                    &[
                        "kind",
                        "officialInstallPath",
                        "canonicalExecutablePath",
                        "filesystemEntry",
                        "symbolicLink",
                    ],
                )
                && e["kind"] == "claude_native_install"
                && strings(e, &["officialInstallPath", "canonicalExecutablePath"])
                && e["filesystemEntry"] == "regular_file"
                && e["symbolicLink"] == false
        }
        "codevalanche_release" => {
            id == "codex"
                && exact(
                    e,
                    &[
                        "kind",
                        "canonicalExecutablePath",
                        "pinnedCodexVersion",
                        "codevalancheVersion",
                        "applicationUpdateAuthority",
                        "immediateCliReplacement",
                    ],
                )
                && e["kind"] == "codevalanche_bundled_codex"
                && strings(
                    e,
                    &[
                        "canonicalExecutablePath",
                        "pinnedCodexVersion",
                        "codevalancheVersion",
                    ],
                )
                && e["applicationUpdateAuthority"] == "codevalanche_application_release"
                && e["immediateCliReplacement"] == false
        }
        "codex_release_update" => {
            id == "codex"
                && exact(
                    e,
                    &[
                        "kind",
                        "canonicalExecutablePath",
                        "filesystemEntry",
                        "symbolicLink",
                    ],
                )
                && e["kind"] == "codex_release_install"
                && strings(e, &["canonicalExecutablePath"])
                && e["filesystemEntry"] == "regular_file"
                && e["symbolicLink"] == false
        }
        _ => false,
    };
    if !shape {
        return false;
    }
    let expected_id = format!(
        "codevalanche.cli-update-route/{kind}/{}",
        fnv(
            &json!({"schema":v["schema"],"kind":kind,"cliId":id,"selectedExecutablePath":selected["path"]})
        )
    );
    let mut payload = v.clone();
    payload.as_object_mut().unwrap().remove("fingerprint");
    v["routeId"] == expected_id && v["fingerprint"] == format!("fnv1a32:{}", fnv(&payload))
}

#[cfg(test)]
#[path = "discovery_shared_tests.rs"]
mod shared_tests;

#[cfg(test)]
mod bundled_floor_tests {
    use super::*;
    use codevalanche_engine_control::windows_packs::{CODEX_POINTER, CODEX_VERSION};

    fn downloaded(user_data: &Path, version: serde_json::Value) {
        let path = user_data.join(CODEX_POINTER);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, serde_json::json!({"descriptor":{"engineVersion":version}}).to_string()).unwrap();
    }

    #[test]
    fn the_newer_of_the_downloaded_and_the_bundled_codex_runs() {
        let dir = tempfile::tempdir().unwrap();
        assert!(!superseded_by_bundled(dir.path()), "nothing was downloaded");
        for (version, bundled_wins) in [
            ("0.99.0", true),
            ("0.156.1", true),
            ("0.174.0", true),
            (CODEX_VERSION, false),
            ("0.180.0", false),
            ("1.0.0", false),
        ] {
            downloaded(dir.path(), version.into());
            assert_eq!(superseded_by_bundled(dir.path()), bundled_wins, "{version}");
        }
        // A damaged pointer is a real fallback and keeps saying so.
        downloaded(dir.path(), serde_json::Value::Null);
        assert!(!superseded_by_bundled(dir.path()));
    }

    #[test]
    fn the_descriptor_of_the_shipped_pack_is_the_version_the_app_names() {
        let shipped = super::super::packs::descriptor(codevalanche_engine_control::windows_packs::CODEX).unwrap();
        assert_eq!(shipped["engineVersion"], CODEX_VERSION);
        assert!(shipped["packRevision"].as_u64().unwrap() > 14, "newer than every list already on a computer");
    }
}
