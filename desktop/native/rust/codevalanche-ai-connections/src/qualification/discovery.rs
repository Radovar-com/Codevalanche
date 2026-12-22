use super::timestamp;
use crate::{storage, Context};
use codevalanche_cli_discovery::{DiscoverySpec, QualificationInput, RuntimeAuthority};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
};
#[path = "discovery_runtime.rs"]
mod native_runtime;
#[path = "discovery_spec.rs"]
mod specs;
#[cfg(test)]
pub(super) fn discovery_spec(ctx: &Context, id: &str) -> Value {
    let trusted = (id == "codex")
        .then(|| resolve_trusted_codex(ctx).ok())
        .flatten();
    let (spec, role, note, unavailable) = specs::build(ctx, id, trusted.as_ref());
    let mut value = serde_json::to_value(spec).unwrap();
    value["executableRole"] = json!(role);
    value["runtimeRouteNote"] = json!(note);
    value["versionUnavailableReason"] = json!(unavailable);
    value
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
pub fn resolve_trusted_codex(ctx: &Context) -> Result<TrustedCodex, String> {
    if !codevalanche_engine_control::windows_packs::BUNDLED_CODEX_SUPPORTED {
        return Err("codex_runtime_target_unqualified".into());
    }
    // Runtime packs (signed downloads) exist for Windows only; Linux runs the
    // bundled Codex its build pinned (windows_packs::CODEX_SHA256).
    let active = if codevalanche_engine_control::windows_packs::SUPPORTED {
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
    let lease = crate::accounts::process::executable_lease(&path)
        .map_err(|_| "native_cli_identity_mismatch")?;
    let identity =
        crate::accounts::claude::fingerprint(&path).ok_or("native_cli_identity_mismatch")?;
    let metadata = fs::metadata(&path).map_err(|_| "native_cli_identity_mismatch")?;
    if metadata.len() == 0 || metadata.len() > 1024 * 1024 * 1024 {
        return Err("native_cli_identity_mismatch".into());
    }
    let key = format!("{}:{identity}:{CODEX_PIN}", path.display());
    static VERIFIED: std::sync::OnceLock<std::sync::Mutex<std::collections::BTreeSet<String>>> =
        std::sync::OnceLock::new();
    let verified = VERIFIED.get_or_init(Default::default);
    if !verified
        .lock()
        .map_err(|_| "native_cli_identity_mismatch")?
        .contains(&key)
    {
        if hash_file(&path)? != CODEX_PIN
            || crate::accounts::claude::fingerprint(&path).as_deref() != Some(identity.as_str())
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
    let fallback_reason = ctx
        .user_data
        .join(codevalanche_engine_control::windows_packs::CODEX_POINTER)
        .symlink_metadata()
        .is_ok()
        .then(|| "runtime_pack_verification_failed".into());
    Ok(TrustedCodex {
        path,
        sha256: CODEX_PIN.into(),
        version: "0.156.1".into(),
        source: "bundled".into(),
        fallback_reason,
        leases: vec![lease],
    })
}
fn hash_file(path: &Path) -> Result<String, String> {
    let mut file = crate::accounts::process::executable_lease(path)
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
pub(super) fn platform() -> &'static str {
    codevalanche_platform::node_platform()
}
fn home(ctx: &Context) -> PathBuf {
    ctx.env("USERPROFILE")
        .or_else(|| ctx.env("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|| ctx.user_data.join("cli-home"))
}
pub(super) fn runtime_path(ctx: &Context, id: &str) -> Option<PathBuf> {
    if id == "codex" {
        return resolve_trusted_codex(ctx).ok().map(|t| t.path);
    }
    if id == "zcode" {
        return crate::accounts::zcode::installation(ctx)["bundlePath"]
            .as_str()
            .map(PathBuf::from)
            .filter(|p| p.is_absolute());
    }
    if id == "claude" {
        return crate::accounts::process::executable(
            ctx,
            crate::accounts::profiles::Provider::Claude,
        );
    }
    // The official rows select an explicit override or the declared npm
    // global launcher. PATH is diagnostic and cannot replace that authority.
    let command = if cfg!(windows) {
        format!("{id}.cmd")
    } else {
        id.into()
    };
    ctx.env(&format!(
        "CODEVALANCHE_{}_CLI_PATH",
        id.to_ascii_uppercase()
    ))
    .map(crate::trim_ecma)
    .filter(|s| Path::new(s).is_absolute())
    .map(PathBuf::from)
    .or_else(|| {
        ctx.env("APPDATA")
            .map(crate::trim_ecma)
            .filter(|s| !s.is_empty())
            .map(|p| Path::new(p).join("npm").join(command))
    })
}
fn evidence(ctx: &Context, id: &str) -> Value {
    let h = home(ctx);
    if ["gemini", "kimi"].contains(&id) {
        return super::official_auth::evidence(ctx, id, &h);
    }
    if id == "zcode" {
        let installation = crate::accounts::zcode::installation(ctx);
        let kind = if installation["ready"] == true {
            "credential_present"
        } else {
            match installation["reason"].as_str() {
                Some("provider_config_missing" | "bundle_missing") => "credential_absent",
                Some("provider_config_invalid") => "credential_rejected",
                _ => "none",
            }
        };
        return json!({"kind":kind,"detail":match installation["reason"].as_str(){None=>"the ZCode Coding Plan provider entry was found and validated in ZCode's own config. Nothing was asked of Z.ai.",Some("provider_config_missing")=>"ZCode is installed but has no provider config; sign in to the Coding Plan inside ZCode.",Some("provider_config_invalid")=>"ZCode's provider config does not contain a usable Coding Plan entry.",Some("provider_config_unreadable")=>"ZCode's Coding Plan configuration could not be read just now; Codevalanche will check again.",_=>"ZCode's Coding Plan subscription was not found."}});
    }
    if id == "claude" {
        let p = crate::accounts::profiles::Provider::Claude
            .home(ctx)
            .unwrap_or_else(|| h.join(".claude"));
        let status = crate::accounts::claude::detect(ctx, &p);
        let (kind, detail) = if !status.present {
            (
                "credential_absent",
                "no Claude Code credential file was found.",
            )
        } else if status.state == "verified" {
            (
                "local_verification_passed",
                "Claude Code passed Codevalanche's recorded live verification of the subscription.",
            )
        } else if status.state == "invalid" {
            ("credential_rejected", "Claude rejected the saved session.")
        } else if !status.recorded {
            ("none","the Claude Code credential changed since its last live check; Codevalanche checks it again before it counts as ready.")
        } else {
            ("credential_unverified","a Claude Code credential file exists but has not passed a live verification; Claude Code's own law requires that before it counts as ready.")
        };
        return json!({"kind":kind,"detail":detail});
    }
    if id == "codex" {
        return codex_evidence(ctx);
    }
    json!({"kind":"none","detail":"No readiness authority is available."})
}
fn refusal_path(ctx: &Context) -> PathBuf {
    ctx.env("CODEVALANCHE_DESKTOP_CODEX_THREADS_PATH")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .and_then(|p| p.parent().map(|p| p.join("codex-run-refusals.json")))
        .unwrap_or_else(|| ctx.user_data.join("codex-run-refusals.json"))
}
pub fn codex_run_refused(ctx: &Context, home: &Path) -> bool {
    crate::accounts::codex::run_refused(ctx, home)
}
fn codex_evidence(ctx: &Context) -> Value {
    let Some(home) = crate::accounts::profiles::Provider::Codex.home(ctx) else {
        return json!({"kind":"credential_rejected","detail":"Codex auth.json could not be validated safely."});
    };
    let raw = storage::read_json(&home.join("auth.json"));
    let (kind, detail) = match raw {
        Ok(None) => (
            "credential_absent",
            "no Codex auth.json was found on this machine.".to_owned(),
        ),
        Ok(Some(v)) => {
            if let Some(identity) = crate::accounts::profiles::codex_identity(&home, ctx.now_ms) {
                if codex_run_refused(ctx, &home) {
                    (
                        "credential_rejected",
                        "the saved Codex session requires reconnecting.".into(),
                    )
                } else if identity["renewable"] == true {
                    ("credential_present","Codex sign-in was found on disk; its access token can be renewed by Codex when a run starts. Nothing was asked of OpenAI.".into())
                } else {
                    ("credential_present","Codex auth.json was found and validated on disk. Nothing was asked of OpenAI, so this is not a remote health check.".into())
                }
            } else if v["auth_mode"] != "chatgpt" {
                ("credential_rejected",format!("the saved Codex login is {}; Codevalanche's Codex route requires a ChatGPT account sign-in.",if v["auth_mode"]=="apikey"||v["auth_mode"]=="api_key"{"an API key"}else{"an unsupported mode"}))
            } else {
                (
                    "credential_rejected",
                    "the saved Codex session requires reconnecting.".into(),
                )
            }
        }
        Err(_) => (
            "credential_rejected",
            "Codex auth.json could not be validated safely.".into(),
        ),
    };
    json!({"kind":kind,"detail":detail})
}
pub(crate) const REPORT_BUDGET: std::time::Duration = std::time::Duration::from_secs(20);

pub fn report(ctx: &Context) -> Result<Value, String> {
    report_with_cancellation(ctx, &crate::Cancellation::new())
}
pub fn report_with_cancellation(
    ctx: &Context,
    cancel: &crate::Cancellation,
) -> Result<Value, String> {
    report_with_budget(ctx, cancel, REPORT_BUDGET)
}
pub(super) fn report_with_budget(
    ctx: &Context,
    cancel: &crate::Cancellation,
    budget: std::time::Duration,
) -> Result<Value, String> {
    let checked = timestamp(ctx.now_ms);
    let deadline = std::time::Instant::now() + budget;
    let cancelled = std::sync::atomic::AtomicBool::new(cancel.is_cancelled());
    let complete = std::sync::atomic::AtomicBool::new(false);
    let rows = std::thread::scope(|scope| {
        scope.spawn(|| {
            while !complete.load(std::sync::atomic::Ordering::Acquire) {
                if cancel.is_cancelled() || std::time::Instant::now() >= deadline {
                    cancelled.store(true, std::sync::atomic::Ordering::Release);
                    return;
                }
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
        });
        let handles = [
            ("codex", "Codex CLI"),
            ("claude", "Claude Code CLI"),
            ("zcode", "ZCode"),
            ("gemini", "Google Gemini CLI"),
            ("kimi", "Moonshot/Kimi CLI"),
        ]
        .into_iter()
        .map(|(id, label)| {
            let at = checked.clone();
            let cancelled = &cancelled;
            (
                id,
                label,
                scope.spawn(move || qualify_row(ctx, id, label, &at, cancelled, deadline)),
            )
        })
        .collect::<Vec<_>>();
        let rows = handles
            .into_iter()
            .map(|(id, label, handle)| match handle.join() {
                Ok(Ok(row)) => row,
                Ok(Err(code)) => error_row(id, label, &checked, &code),
                Err(_) => error_row(id, label, &checked, "cli_qualification_failed"),
            })
            .collect::<Vec<_>>();
        complete.store(true, std::sync::atomic::Ordering::Release);
        rows
    });
    Ok(
        json!({"schema":"codevalanche.desktop.cli-qualification@2","platform":platform(),"checkedAt":checked,"clis":rows}),
    )
}
fn error_row(id: &str, label: &str, checked: &str, error: &str) -> Value {
    let compatibility = json!({"kind":"not_asserted","reason":"the check did not complete."});
    let readiness = json!({"kind":"none","detail":"the check did not complete."});
    json!({"cliId":id,"label":label,"state":"error","executablePath":null,"executableRole":"not determined: the check did not complete.","signInExecutablePath":null,"runtimeRouteNote":null,"discoverySource":null,"discoveryTrail":[],"detectedVersion":null,"compatibility":compatibility,"readiness":readiness,"remediation":remediation(id,label,"error",&readiness,&compatibility,Some(error),None),"checkedAt":checked,"error":error,"updateRoute":unavailable_update_route(id,None,None,"no_verified_update_authority","The qualification failed before update ownership could be established.")})
}
const QUALIFICATION_PASSES: usize = 3;
/// One CLI's fresh qualification row (the same row the qualification report
/// and the runtime inventory carry: `executablePath`, `permissionProfiles`,
/// ...), observed within the caller's budget. The permissions route's Gemini
/// catalogue reads it (`qualifyCodevalancheDesktopCliOs` for one spec).
pub fn qualify_cli(
    ctx: &Context,
    id: &str,
    cancelled: &std::sync::atomic::AtomicBool,
    deadline: std::time::Instant,
) -> Result<Value, String> {
    let label = match id {
        "codex" => "Codex CLI",
        "claude" => "Claude Code CLI",
        "zcode" => "ZCode",
        "gemini" => "Google Gemini CLI",
        "kimi" => "Moonshot/Kimi CLI",
        _ => return Err("cli_qualification_failed".into()),
    };
    qualify_row(ctx, id, label, &timestamp(ctx.now_ms), cancelled, deadline)
}
/// The executable the CLI's runtime authority selects before any discovery
/// (an explicit override or the declared launcher), or `None`.
pub fn runtime_executable(ctx: &Context, id: &str) -> Option<PathBuf> {
    runtime_path(ctx, id)
}
/// A CLI rewrites its credential file on every token refresh, so a check that overlaps one looks again.
fn qualify_row(
    ctx: &Context,
    id: &str,
    label: &str,
    checked: &str,
    cancelled: &std::sync::atomic::AtomicBool,
    deadline: std::time::Instant,
) -> Result<Value, String> {
    let mut row = qualify_row_once(ctx, id, label, checked, cancelled, deadline)?;
    for _ in 1..QUALIFICATION_PASSES {
        if row["error"] != "cli_readiness_authority_mismatch"
            || cancelled.load(std::sync::atomic::Ordering::Acquire)
            || std::time::Instant::now() >= deadline
        {
            break;
        }
        row = qualify_row_once(ctx, id, label, checked, cancelled, deadline)?;
    }
    Ok(row)
}
fn qualify_row_once(
    ctx: &Context,
    id: &str,
    label: &str,
    checked: &str,
    cancelled: &std::sync::atomic::AtomicBool,
    deadline: std::time::Instant,
) -> Result<Value, String> {
    let trusted = (id == "codex")
        .then(|| resolve_trusted_codex(ctx).ok())
        .flatten();
    let (spec, role, note, version_unavailable) = specs::build(ctx, id, trusted.as_ref());
    let before_path = spec
        .runtime_authority
        .executable_path
        .as_deref()
        .map(Path::new)
        .and_then(crate::accounts::claude::fingerprint);
    let before_credentials = credential_generation(ctx, id);
    let mut env = ctx.env.clone();
    env.insert(
        "CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(),
        ctx.user_data.to_string_lossy().into_owned(),
    );
    let os = codevalanche_cli_discovery::qualify_with(
        QualificationInput {
            platform: platform().into(),
            env,
            // The person's own `node` is found on their `PATH`; the app carries none to fall back to.
            process_exec_path: String::new(),
            searched_at: checked.to_string(),
            now_ms: ctx.now_ms,
            spec,
            codex_vendored_pinned_version: trusted.as_ref().map(|t| t.version.clone()),
            codex_vendored_binary: id == "codex",
        },
        &mut native_runtime::ScopedRuntime {
            ctx,
            cli_id: id,
            cancelled,
            deadline,
        },
    );
    if cancelled.load(std::sync::atomic::Ordering::Acquire) {
        return Err("cli_qualification_budget_exhausted".into());
    }
    let executable = os.discovery.executable_path.as_ref().map(PathBuf::from);
    let executable_string = os.discovery.executable_path.clone();
    let mut readiness = if executable.is_some() {
        evidence(ctx, id)
    } else {
        json!({"kind":"none","detail":"no readiness was evaluated because no executable was found."})
    };
    let mut compatibility =
        serde_json::to_value(&os.compatibility).map_err(|_| "cli_qualification_failed")?;
    if compatibility["kind"] == "not_asserted" && os.detected_version.is_none() {
        if let Some(refusal) = &os.version_refusal {
            let message=match refusal{codevalanche_cli_discovery::VersionRefusalCode::UnsafeExecutablePath=>"Codevalanche refused to run this executable because its path is not a shape it can invoke safely.",codevalanche_cli_discovery::VersionRefusalCode::ProbeTimedOut=>"the version check did not answer in time",codevalanche_cli_discovery::VersionRefusalCode::ProbeSpawnFailed=>"the executable could not be started",codevalanche_cli_discovery::VersionRefusalCode::ProbeExitNonzero=>"the executable rejected the version check",codevalanche_cli_discovery::VersionRefusalCode::NoVersionInOutput=>"the executable printed no recognizable version",codevalanche_cli_discovery::VersionRefusalCode::VersionProbeUnsupported=>version_unavailable.as_deref().unwrap_or("this tool does not expose a version Codevalanche can read")};
            compatibility["reason"] = json!(format!(
                "{} No version could be read either: {message}.",
                compatibility["reason"].as_str().unwrap_or("")
            ));
        }
    }
    let binary_changed = before_path
        != runtime_path(ctx, id)
            .as_deref()
            .and_then(crate::accounts::claude::fingerprint);
    let error = if !ctx.secret_authority_current()
        || binary_changed
        || before_credentials != credential_generation(ctx, id)
    {
        readiness = json!({"kind":"none","detail":"readiness could not be bound to the qualified executable."});
        Some("cli_readiness_authority_mismatch")
    } else {
        None
    };
    let state = if error.is_some() {
        "error"
    } else if executable.is_none() {
        "missing"
    } else if compatibility["kind"] == "unsupported" {
        "unsupported"
    } else {
        match readiness["kind"].as_str().unwrap_or("none") {
            "credential_present" | "local_verification_passed" => "ready",
            "credential_absent" | "credential_rejected" | "credential_unverified" => {
                "auth_required"
            }
            _ => "installed",
        }
    };
    let remediation = remediation(
        id,
        label,
        state,
        &readiness,
        &compatibility,
        error,
        serde_json::to_value(&os.discovery.source)
            .ok()
            .as_ref()
            .and_then(Value::as_str),
    );
    let route = update_route(
        ctx,
        id,
        executable.as_deref(),
        os.detected_version.as_deref(),
    );
    let mut row = json!({"cliId":id,"label":label,"state":state,"executablePath":executable_string,"executableRole":role,"signInExecutablePath":os.sign_in_executable_path,"runtimeRouteNote":note,"discoverySource":os.discovery.source,"discoveryTrail":os.discovery.trail,"detectedVersion":os.detected_version,"compatibility":compatibility,"readiness":readiness,"remediation":remediation,"checkedAt":checked,"error":error,"updateRoute":route});
    if id == "codex" {
        // The signed harness recommendation: the renderer's automatic update
        // and the Settings update button act only on these three fields.
        let (recommendation, target, newer) =
            super::manifest::codex_recommendation(ctx, os.detected_version.as_deref());
        row["recommendation"] = recommendation;
        row["qualifiedTarget"] = json!(target);
        // Off Windows no pack can be installed (see `update_route_on`).
        row["installableNewer"] = json!(newer && cfg!(windows));
    }
    #[cfg(feature = "connections")]
    if id == "claude" && executable.is_some() {
        // What the automatic update and the native update authority act on.
        row["update"] = super::claude_channel::availability(ctx, os.detected_version.as_deref());
    }
    if let Some(profiles) = os.permission_profiles {
        row["permissionProfiles"] = json!(profiles)
    }
    if let Some(trusted) = trusted {
        row["runtimeSource"] = json!(trusted.source);
        if let Some(reason) = trusted.fallback_reason {
            row["runtimeFallbackReason"] = json!(reason)
        }
    }
    Ok(row)
}
fn fnv(value: &Value) -> String {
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
fn credential_generation(ctx: &Context, id: &str) -> Vec<Option<String>> {
    let h = home(ctx);
    let paths = match id {
        "codex" => crate::accounts::profiles::Provider::Codex
            .home(ctx)
            .into_iter()
            .map(|home| home.join("auth.json"))
            .chain(std::iter::once(refusal_path(ctx)))
            .collect(),
        "claude" => {
            let root = ctx
                .env("CLAUDE_CONFIG_DIR")
                .map(PathBuf::from)
                .unwrap_or_else(|| h.join(".claude"));
            vec![
                root.join(".credentials.json"),
                crate::accounts::claude::marker_path(ctx, &root),
            ]
        }
        "gemini" => {
            let root = ctx
                .env("GEMINI_CLI_HOME")
                .map(PathBuf::from)
                .unwrap_or(h)
                .join(".gemini");
            vec![
                root.join("settings.json"),
                root.join("oauth_creds.json"),
                root.join(".env"),
            ]
        }
        "kimi" => {
            let root = ctx
                .env("KIMI_CODE_HOME")
                .map(PathBuf::from)
                .unwrap_or_else(|| h.join(".kimi-code"));
            vec![
                root.join("config.toml"),
                root.join("credentials/kimi-code.json"),
            ]
        }
        "zcode" => crate::accounts::zcode::installation(ctx)["providerConfigPath"]
            .as_str()
            .map(|p| vec![PathBuf::from(p)])
            .unwrap_or_default(),
        _ => vec![],
    };
    paths
        .iter()
        .map(|p| crate::accounts::claude::fingerprint(p))
        .collect()
}
/// Refresh the credential owner only; version, discovery and replacement observations remain bound.
pub fn refresh_readiness(ctx: &Context, existing: &Value) -> Option<Value> {
    let id = existing["cliId"].as_str()?;
    if existing["state"] == "blocked" || existing["executablePath"].is_null() {
        return Some(existing.clone());
    }
    if existing["state"] == "error" {
        return None;
    }
    if !["codex", "claude", "zcode", "gemini", "kimi"].contains(&id) {
        return None;
    }
    let mut readiness = json!(null);
    let mut changed = true;
    for _ in 0..QUALIFICATION_PASSES {
        let before = credential_generation(ctx, id);
        readiness = evidence(ctx, id);
        changed = !ctx.secret_authority_current() || before != credential_generation(ctx, id);
        if !changed {
            break;
        }
    }
    if changed {
        readiness = json!({"kind":"none","detail":"Credential evidence changed during qualification; check again."});
    }
    let mut row = existing.clone();
    let state = if changed {
        "error"
    } else if row["executablePath"].is_null() {
        "missing"
    } else if row["compatibility"]["kind"] == "unsupported" {
        "unsupported"
    } else {
        match readiness["kind"].as_str().unwrap_or("none") {
            "credential_present" | "local_verification_passed" => "ready",
            "credential_absent" | "credential_rejected" | "credential_unverified" => {
                "auth_required"
            }
            _ => "installed",
        }
    };
    row["readiness"] = readiness;
    row["state"] = json!(state);
    row["error"] = if changed {
        json!("cli_readiness_authority_mismatch")
    } else {
        Value::Null
    };
    row["remediation"] = remediation(
        id,
        row["label"].as_str().unwrap_or(id),
        state,
        &row["readiness"],
        &row["compatibility"],
        row["error"].as_str(),
        row["discoverySource"].as_str(),
    );
    Some(row)
}
/// Exact Q53 projection: a runtime rejection withdraws an otherwise-ready CLI badge.
pub fn reconcile_runtime_sign_in(existing: &Value, runtime: &Value) -> Value {
    if runtime["status"] != "not_signed_in" || existing["state"] != "ready" {
        return existing.clone();
    }
    let mut row = existing.clone();
    let label = row["label"].as_str().unwrap_or("");
    let detail = runtime["message"]
        .as_str()
        .map(crate::trim_ecma)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| format!("{label} is not signed in."));
    let readiness = json!({"kind":"credential_rejected","detail":detail});
    let state = if row["error"].as_str().is_some_and(|s| !s.is_empty()) {
        "error"
    } else if row["executablePath"].is_null() {
        "missing"
    } else if row["compatibility"]["kind"] == "unsupported" {
        "unsupported"
    } else {
        "auth_required"
    };
    let advice = remediation(
        row["cliId"].as_str().unwrap_or(""),
        label,
        state,
        &readiness,
        &row["compatibility"],
        row["error"].as_str(),
        row["discoverySource"].as_str(),
    );
    row["readiness"] = readiness;
    row["state"] = json!(state);
    row["remediation"] = advice;
    row
}
fn remediation(
    id: &str,
    label: &str,
    state: &str,
    readiness: &Value,
    compatibility: &Value,
    _error: Option<&str>,
    source: Option<&str>,
) -> Value {
    let install = match id {
        "claude" => Some("npm i -g @anthropic-ai/claude-code"),
        "gemini" => Some("npm i -g @google/gemini-cli"),
        "kimi" => Some("npm i -g @moonshot-ai/kimi-code"),
        _ => None,
    };
    let login = match id {
        "codex" => Some("codex login"),
        "claude" => Some("claude"),
        "gemini" => Some("gemini"),
        "kimi" => Some("kimi"),
        _ => None,
    };
    match state {
        "blocked" => {
            json!({"kind":"blocked","message":format!("Codevalanche can't safely run {label} here, so it offers no install or update for it."),"command":null})
        }
        "error" => {
            json!({"kind":"fix_path","message":format!("{label} could not be qualified. Re-run the check; if it repeats, set an explicit path for {label} and restart Codevalanche."),"command":null})
        }
        "missing" if id == "codex" => {
            json!({"kind":"repair_codevalanche","message":"The Codex binary that ships with Codevalanche is missing from this installation. Repair or reinstall Codevalanche — installing a Codex CLI yourself will not be used, because Codevalanche only runs its own pinned binary.","command":null})
        }
        "missing" => {
            json!({"kind":"install","message":if install.is_some(){format!("{label} was not found in any location Codevalanche searches. Install it, then re-run this check.")}else{format!("{label} was not found in any location Codevalanche searches. Install the {label} application, then re-run this check.")},"command":install})
        }
        "unsupported" if id == "codex" => {
            json!({"kind":"repair_codevalanche","message":format!("The Codex binary shipped with Codevalanche is {}, but this build requires {}. Repair or reinstall Codevalanche; installing a Codex CLI yourself will not change this.",compatibility["detectedVersion"].as_str().unwrap_or(""),compatibility["requirement"].as_str().unwrap_or("")),"command":null})
        }
        "unsupported" => {
            json!({"kind":"upgrade","message":format!("{label} {} does not satisfy {} required by {}. Update {label}, then re-run this check.",compatibility["detectedVersion"].as_str().unwrap_or(""),compatibility["requirement"].as_str().unwrap_or(""),compatibility["authority"].as_str().unwrap_or("")),"command":install})
        }
        "auth_required" => {
            let where_to = if login.is_some() {
                "in a terminal".into()
            } else {
                format!("in the {label} app")
            };
            let message=match readiness["kind"].as_str(){Some("credential_rejected")=>format!("{label} is installed but its saved session was rejected. Sign in again {where_to}, then re-run this check."),Some("credential_unverified")=>format!("{label} is installed and a saved session exists, but it has not been confirmed. Confirm the connection, then re-run this check."),_=>format!("{label} is installed but no signed-in session was found. Sign in {where_to}, then re-run this check.")};
            json!({"kind":"login","message":message,"command":login})
        }
        "installed" => {
            json!({"kind":"none","message":format!("{label} is installed and Codevalanche can reach it. No sign-in evidence is required for this CLI."),"command":null})
        }
        _ => {
            json!({"kind":"none","message":if source==Some("login_shell_path"){format!("{label} is ready. Codevalanche found it through a login shell, not the inherited PATH — if it ever disappears, add its directory to the PATH your desktop session uses.")}else{format!("{label} is ready.")},"command":null})
        }
    }
}
#[path = "discovery_routes.rs"]
mod routes;
pub use routes::{sign_in, unavailable_update_route};
pub(super) use routes::user_cli_entrypoint;
use routes::update_route;
#[cfg(test)]
pub(in crate::qualification) use routes::{sign_in_on, update_route_on};
