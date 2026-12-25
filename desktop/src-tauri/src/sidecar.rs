use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

use rand::{thread_rng, RngCore};
use thiserror::Error;

const FORBIDDEN_ENV: [&str; 10] = [
    // The shell ships a native runtime. A leftover switch cannot select a backend it lacks.
    "CODEVALANCHE_DESKTOP_API_BACKEND",
    "CODEVALANCHE_DESKTOP_NODE_EXECUTABLE",
    "NODE_OPTIONS",
    "NODE_EXTRA_CA_CERTS",
    "NODE_ENV",
    "NODE_REPL_EXTERNAL_MODULE",
    "NODE_V8_COVERAGE",
    "ELECTRON_RUN_AS_NODE",
    crate::update_publisher::SUBJECT_ENV,
    crate::update_publisher::THUMBPRINT_ENV,
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SidecarConfig {
    pub app_root: PathBuf,
    pub user_data_path: PathBuf,
    pub port: u16,
    pub launch_token: String,
    /// Second factor for private shell-to-sidecar account admission/OIDC calls.
    /// Unlike the launch token, the proxy never adds this to renderer traffic.
    pub admission_secret: String,
    pub session_secret: String,
    pub session_cookie: String,
    /// `settingsCompatibilityPath`. `None` when the profile has its own
    /// `settings.json`, exactly as the `.cjs` omits the variable then.
    pub settings_path: Option<PathBuf>,
    /// `<exe>/resources` in a packaged install, `None` from a source run.
    ///
    /// Every packaged native authority the SIDECAR resolves hangs off this one
    /// root. Without it the sidecar falls back to checkout paths that do not
    /// exist on an installed machine, which is why the owner saw "Workspace
    /// atomic-write Rust authority is unavailable" and "No agent detected" on a
    /// build that shipped all of those binaries.
    pub packaged_resources: Option<PathBuf>,
    /// `runtimeEnvFiles.env` — the lowest-precedence base layer.
    pub env_file_overlay: BTreeMap<String, String>,
    /// `"local-owner"` or `"accounts"` — which identity this launch runs under.
    pub session_mode: &'static str,
    /// Compile-time publisher authority projected by the shell, never ambient.
    pub update_publisher_pins: Option<crate::update_publisher::PublisherPins>,
    /// R05 / H-L5-01: names (never values) of the provider keys the shell put
    /// into the sidecar from its OWN store because the user's environment did
    /// not carry them (`overlay_app_provided_credentials`). They are declared
    /// in the runtime delta, so a subscription harness child is never handed
    /// a key the user did not put in their own environment.
    pub app_provided_credentials: Vec<String>,
}

fn same_env_name(left: &str, right: &str) -> bool {
    if codevalanche_platform::WINDOWS {
        left.eq_ignore_ascii_case(right)
    } else {
        left == right
    }
}

/// Boot-time provider key injection with the precedence `main.cjs` shipped: a
/// stored key sits UNDER the user's ambient environment, so a key the user
/// exported wins and stays theirs. Returns the names the store actually
/// supplied — the APP's keys, not the user's. Windows names are
/// case-insensitive: a user's `Anthropic_Api_Key` already counts as present,
/// and the store does not add a second spelling of it beside the user's.
pub fn overlay_app_provided_credentials(
    ambient: &mut BTreeMap<String, String>,
    stored: BTreeMap<String, String>,
) -> Vec<String> {
    let mut provided = Vec::new();
    for (name, value) in stored {
        if ambient.keys().any(|key| same_env_name(key, &name)) {
            continue;
        }
        ambient.insert(name.clone(), value);
        provided.push(name);
    }
    provided
}

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum SidecarError {
    #[error("launch_token_missing")]
    LaunchTokenMissing,
    #[error("admission_secret_invalid")]
    AdmissionSecretInvalid,
    #[error("session_secret_invalid")]
    SessionSecretInvalid,
    #[error("port_invalid")]
    PortInvalid,
    #[error("sidecar_path_invalid")]
    SidecarPathInvalid,
    #[error("readiness_plan_invalid")]
    ReadinessPlanInvalid,
    /// A packaged install is missing a native authority its resources root is
    /// supposed to carry. The names are IN the error: a packaging gap must be
    /// diagnosable from the failure alone, not from a log somebody has to find.
    #[error("packaged_authority_missing:{0}")]
    PackagedAuthorityMissing(String),
}

pub fn random_secret_hex() -> String {
    let mut bytes = [0_u8; 32];
    thread_rng().fill_bytes(&mut bytes);
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

// MEASURED, not assumed (Agent 0 correction, 2026-08-30, mandate commit
// db6f4f9b7): the installed Electron app's package.json has `name:
// "creator-desktop"` and NO productName field, so Electron derives userData
// from the NAME. The live profile on the reference system is
// `%APPDATA%\creator-desktop` (its main.log rotates today); `Codevalanche
// Desktop` and `Creator Desktop` are stale legacy folders. Pinning anything
// else silently orphans every existing profile with all tests green.
pub const CODEVALANCHE_USER_DATA_DIR_NAME: &str = crate::install_identity::USER_DATA_DIR_NAME;

pub fn resolve_codevalanche_user_data_path(
    platform: &str,
    app_data: Option<&str>,
    home: Option<&str>,
) -> Result<PathBuf, SidecarError> {
    codevalanche_platform::paths::profile(
        platform, app_data, home, CODEVALANCHE_USER_DATA_DIR_NAME,
        crate::install_identity::HOME_DATA_DIR_NAME,
    ).ok_or(SidecarError::SidecarPathInvalid)
}

/// One packaged native authority the sidecar resolves from `resources/`.
struct PackagedExecutable {
    env_name: &'static str,
    segments: &'static [&'static str],
    /// The LAST segment takes the platform's executable suffix.
    executable: bool,
    /// Not shipped off Windows at all, so the entry is skipped rather than
    /// resolved — the payload was correctly never packaged.
    windows_only: bool,
}

/// `CODEVALANCHE_DESKTOP_PACKAGED_EXECUTABLE_ENVIRONMENT`, ported entry for
/// entry. These are the paths the SIDECAR needs — it is where the workspace,
/// search, inventory and engine routes actually run, and it cannot see
/// `resourcesPath` on its own.
const PACKAGED_EXECUTABLE_ENVIRONMENT: &[PackagedExecutable] = &[
    PackagedExecutable {
        env_name: "CODEVALANCHE_DESKTOP_COMPUTER_USE_HOST_EXE",
        segments: &["runtime", "computer-use", "codevalanche-computer-use-host"],
        executable: true,
        windows_only: false,
    },
    PackagedExecutable {
        env_name: "CODEVALANCHE_ENGINE_CONTROL_EXECUTABLE",
        segments: &["runtime", "engine-control", "codevalanche-engine-control"],
        executable: true,
        windows_only: false,
    },
    PackagedExecutable {
        env_name: "CODEVALANCHE_RUST_ENGINE_HOST_EXECUTABLE",
        segments: &["runtime", "engine-host", "codevalanche-engine-host"],
        executable: true,
        windows_only: false,
    },
    PackagedExecutable {
        env_name: "CODEVALANCHE_DESKTOP_RUST_DOWNLOADER_EXE",
        segments: &["native", "codevalanche-downloader"],
        executable: true,
        windows_only: false,
    },
    // The kernel host behind the index and inventory engines AND behind every
    // workspace atomic write. Its absence is the "Workspace atomic-write Rust
    // authority is unavailable" banner.
    PackagedExecutable {
        env_name: "CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH",
        segments: &["runtime", "kernel-host", "codevalanche-native-host"],
        executable: true,
        windows_only: false,
    },
    PackagedExecutable {
        env_name: "CODEVALANCHE_VOICE_WHISPER_SERVER",
        segments: &["runtime", "whisper-server", "whisper-server"],
        executable: true,
        windows_only: true,
    },
    PackagedExecutable {
        env_name: "CODEVALANCHE_VOICE_WHISPER_PACKAGE_MANIFEST",
        segments: &[
            "runtime",
            "whisper-server",
            "creator-whisper-server-package.json",
        ],
        executable: false,
        windows_only: true,
    },
];

/// What the packaged projection produced, and what it could not find.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct PackagedProjection {
    pub env: BTreeMap<String, String>,
    /// Entries whose file was missing or refused validation, by env name.
    pub missing: Vec<String>,
}

/// `projectCodevalancheDesktopPackagedExecutableEnvironment`.
///
/// Each candidate is resolved lexically, then checked: a regular file, not a
/// symlink before or after resolution, and still INSIDE the resources root
/// after canonicalization. A path that escapes the root is refused rather than
/// exported — the sidecar executes these.
///
/// ## One deliberate divergence, named
///
/// The `.cjs` is FAIL-CLOSED: a missing entry throws and the app does not
/// start. This SKIPS it and records the name instead. The reason is which
/// failure the owner meets: refusing to boot because one optional payload
/// (whisper) is absent from a bundle we do not control yet turns a missing
/// dictation feature into a dead application. A skipped entry reproduces
/// exactly today's behaviour for that one capability and is reported loudly at
/// boot, so nothing is silent. Tighten this to a hard refusal once the Tauri
/// bundle's contents are pinned.
pub fn project_packaged_environment(resources_root: &Path) -> PackagedProjection {
    let mut projection = PackagedProjection::default();
    let Ok(root) = dunce::canonicalize(resources_root) else {
        return projection;
    };
    if !root.is_dir() {
        return projection;
    }
    projection.env.insert(
        "CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH".into(),
        root.to_string_lossy().into_owned(),
    );
    // `projectCodevalancheDesktopAutomationDeliverySidecarEnvironment`, which
    // projects the same root under its own name.
    projection.env.insert(
        "CODEVALANCHE_DESKTOP_AUTOMATION_DELIVERY_RESOURCES_PATH".into(),
        root.to_string_lossy().into_owned(),
    );

    for definition in PACKAGED_EXECUTABLE_ENVIRONMENT {
        if definition.windows_only && !codevalanche_platform::WINDOWS {
            continue;
        }
        let mut candidate = root.clone();
        for (index, segment) in definition.segments.iter().enumerate() {
            let last = index + 1 == definition.segments.len();
            if last && definition.executable && codevalanche_platform::WINDOWS {
                candidate.push(format!("{segment}.exe"));
            } else {
                candidate.push(segment);
            }
        }
        match verify_packaged_file(&root, &candidate) {
            Some(resolved) => {
                projection
                    .env
                    .insert(definition.env_name.to_owned(), resolved);
            }
            None => projection.missing.push(definition.env_name.to_owned()),
        }
    }
    projection
}

/// A regular file, reached without a link, still inside the resources root.
fn verify_packaged_file(root: &Path, candidate: &Path) -> Option<String> {
    let before = std::fs::symlink_metadata(candidate).ok()?;
    if before.file_type().is_symlink() || !before.is_file() {
        return None;
    }
    let canonical = dunce::canonicalize(candidate).ok()?;
    let after = std::fs::symlink_metadata(&canonical).ok()?;
    if after.file_type().is_symlink() || !after.is_file() {
        return None;
    }
    // Containment: a canonical path outside the root is refused, not exported.
    if !canonical.starts_with(root) {
        return None;
    }
    Some(canonical.to_string_lossy().into_owned())
}

/// The public STABLE feed, the one every user-facing build reads (APP-03):
/// `releases/latest/download` on the artifacts repository resolves to the
/// newest published non-prerelease, the publisher marks only stable releases
/// Latest, and it creates each one as a draft that it publishes after the feed
/// is uploaded, so a half-published release stays invisible rather than
/// half-visible.
///
/// S2-UPDATE: the artifacts repository lives under the Radovar-com
/// organization; the personal-account repository is retired.
#[cfg(not(all(windows, target_arch = "aarch64")))]
pub const CODEVALANCHE_STABLE_UPDATE_FEED_URL: &str =
    "https://github.com/Radovar-com/codevalanche-desktop-releases/releases/latest/download/codevalanche-desktop-update-feed-stable.json";
#[cfg(all(windows, target_arch = "aarch64"))]
pub const CODEVALANCHE_STABLE_UPDATE_FEED_URL: &str =
    "https://github.com/Radovar-com/codevalanche-desktop-releases/releases/latest/download/codevalanche-desktop-update-feed-stable-arm64.json";

/// The dev-channel feed, read only by a build stamped `dev` (the owner's
/// explicit build switch). It lives on the rolling `update-feed-dev`
/// prerelease, never on `releases/latest`, so a dev publish cannot move what a
/// stable client reads (scripts/codevalanche-desktop-release-destination.mjs).
#[cfg(not(all(windows, target_arch = "aarch64")))]
pub const CODEVALANCHE_DEV_UPDATE_FEED_URL: &str =
    "https://github.com/Radovar-com/codevalanche-desktop-releases/releases/download/update-feed-dev/codevalanche-desktop-update-feed-dev.json";
#[cfg(all(windows, target_arch = "aarch64"))]
pub const CODEVALANCHE_DEV_UPDATE_FEED_URL: &str =
    "https://github.com/Radovar-com/codevalanche-desktop-releases/releases/download/update-feed-dev/codevalanche-desktop-update-feed-dev-arm64.json";

/// The feed a packaged build's stamped channel compiles to, or none: an
/// unknown or other channel keeps update delivery off. There is no fallback
/// from one channel's feed to another's.
///
/// Linux has no published feed or installer yet (the first .deb is a local
/// test package): both feeds carry the Windows installer, so a Linux build
/// keeps update delivery off instead of offering it.
pub fn update_feed_url_for_channel(channel: Option<&str>) -> Option<&'static str> {
    if cfg!(target_os = "linux") {
        return None;
    }
    match channel {
        Some("stable") => Some(CODEVALANCHE_STABLE_UPDATE_FEED_URL),
        Some("dev") => Some(CODEVALANCHE_DEV_UPDATE_FEED_URL),
        _ => None,
    }
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct PackagedBuildIdentity {
    pub artifact_version: Option<String>,
    pub channel: Option<String>,
}

/// Reads `resources/build-info/creator-desktop-build-info.json`, the file the
/// build stamps into every packaged artifact. Anything missing or malformed
/// reads as "unknown" and the callers fall back to compile-time values.
pub fn read_packaged_build_identity(packaged_resources: Option<&Path>) -> PackagedBuildIdentity {
    let Some(resources) = packaged_resources else {
        return PackagedBuildIdentity::default();
    };
    let path = resources
        .join("build-info")
        .join("creator-desktop-build-info.json");
    let Ok(text) = std::fs::read_to_string(&path) else {
        return PackagedBuildIdentity::default();
    };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(&text) else {
        return PackagedBuildIdentity::default();
    };
    let field = |key: &str| {
        value
            .get(key)
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|candidate| {
                !candidate.is_empty()
                    && candidate.len() <= 96
                    && candidate.bytes().all(|byte| {
                        byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-' | b'_' | b'+')
                    })
            })
            .map(str::to_owned)
    };
    PackagedBuildIdentity {
        artifact_version: field("artifactVersion"),
        channel: field("channel"),
    }
}

/// `resolveCodevalancheDesktopWorkspaceStorageRoot`: an explicit override wins,
/// otherwise `<userData>/.creator-workspaces`.
///
/// THE ONE ANSWER. Three places need it and used to compute it separately: the
/// sidecar environment (which is what the workspaces are actually stored
/// under), the Safe Reset target set, and the PTY workspace-root admission.
/// Safe Reset hardcoded `<userData>/.creator-workspaces` and would therefore
/// have offered to delete a directory the running product was not using
/// (`HANDOFF-EXE-DEEP-BUGHUNT-20260902` item 15). A second resolver is a second
/// answer waiting to disagree, and here the disagreement is a deletion plan
/// pointed at the wrong tree.
pub fn resolve_workspace_storage_root(
    user_data_path: &Path,
    env: &BTreeMap<String, String>,
) -> PathBuf {
    env.get("CODEVALANCHE_WORKSPACE_ROOT")
        .map(|value| value.trim())
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .filter(|value| value.is_absolute())
        .unwrap_or_else(|| user_data_path.join(".creator-workspaces"))
}

/// Project only public identity settings; database credentials never belong in
/// the desktop package. Explicit operator settings continue to take precedence.
fn project_account_defaults(app_root: &Path, env: &mut BTreeMap<String, String>) {
    let config_path = env.get("CODEVALANCHE_DESKTOP_AUTH_CONFIG_PATH")
        .map(PathBuf::from)
        .unwrap_or_else(|| app_root.join("lib/desktop/runtime-shared/creator-desktop-auth-config.json"));
    let Some(config) = std::fs::read(&config_path).ok()
        .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok()) else { return; };
    if config.get("enabled").and_then(serde_json::Value::as_bool) != Some(true) { return; }
    if matches!(env.get("CODEVALANCHE_ACCOUNTS_ENABLED").map(String::as_str), Some("0" | "false")) { return; }
    // Next standalone changes cwd to .next/standalone before handlers run.
    env.entry("CODEVALANCHE_DESKTOP_AUTH_CONFIG_PATH".into()).or_insert_with(|| config_path.to_string_lossy().into_owned());
    let configured_issuer = config.get("oidc").and_then(|oidc| oidc.get("issuerUrl")).and_then(serde_json::Value::as_str);
    let explicit_other_issuer = env.get("CODEVALANCHE_OIDC_ISSUER_URL").is_some_and(|value| Some(value.trim()) != configured_issuer);
    if let Some(oidc) = config.get("oidc") {
        for (field, key) in [("issuerUrl", "CODEVALANCHE_OIDC_ISSUER_URL"), ("clientId", "CODEVALANCHE_OIDC_CLIENT_ID")] {
            if let Some(value) = oidc.get(field).and_then(serde_json::Value::as_str) {
                env.entry(key.into()).or_insert_with(|| value.into());
            }
        }
    }
    env.entry("CODEVALANCHE_ACCOUNTS_ENABLED".into()).or_insert_with(|| "1".into());
    env.entry("CODEVALANCHE_ACCOUNTS_MODE".into()).or_insert_with(|| "oidc".into());
    if !explicit_other_issuer {
        // Offline lifetime is always a whole number of days; the retired
        // "unlimited" is not projected, so the sidecar applies its finite default.
        if let Some(days) = config.get("offline")
            .and_then(|offline| offline.get("graceDays"))
            .and_then(serde_json::Value::as_u64)
        {
            env.entry("CODEVALANCHE_ACCOUNTS_OFFLINE_GRACE_DAYS".into())
                .or_insert_with(|| days.to_string());
        }
        if let Some(supabase) = config.get("supabase") {
            env.entry("CODEVALANCHE_ACCOUNTS_BACKEND".into()).or_insert_with(|| "supabase".into());
            for (field, key) in [("url", "CODEVALANCHE_SUPABASE_URL"), ("publishableKey", "CODEVALANCHE_SUPABASE_PUBLISHABLE_KEY")] {
                if let Some(value) = supabase.get(field).and_then(serde_json::Value::as_str) {
                    env.entry(key.into()).or_insert_with(|| value.into());
                }
            }
        }
    }
}

pub fn build_sidecar_environment(
    config: &SidecarConfig,
    ambient: BTreeMap<String, String>,
) -> Result<BTreeMap<String, String>, SidecarError> {
    if config.launch_token.trim().is_empty() {
        return Err(SidecarError::LaunchTokenMissing);
    }
    if config.admission_secret.len() != 64
        || !config
            .admission_secret
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    {
        return Err(SidecarError::AdmissionSecretInvalid);
    }
    if config.session_secret.len() < 32 {
        return Err(SidecarError::SessionSecretInvalid);
    }
    if config.port == 0 {
        return Err(SidecarError::PortInvalid);
    }
    let ambient_runtime_original: BTreeMap<String, String> = ambient.iter()
        .filter(|(key, _)| ["NODE_ENV", "PORT", "HOSTNAME"].iter().any(|name| key.eq_ignore_ascii_case(name)))
        .map(|(key, value)| (key.clone(), value.clone())).collect();
    let mut env: BTreeMap<String, String> = ambient
        .into_iter()
        .filter(|(key, _)| !FORBIDDEN_ENV.contains(&key.to_ascii_uppercase().as_str()))
        .collect();

    // `runtimeEnvFiles.env` is the BASE layer: `{...runtimeEnvFiles.env,
    // ...process.env}`, so an exported variable still wins over a file.
    for (name, value) in &config.env_file_overlay {
        if FORBIDDEN_ENV.contains(&name.to_ascii_uppercase().as_str()) {
            continue;
        }
        env.entry(name.clone()).or_insert_with(|| value.clone());
    }

    project_account_defaults(&config.app_root, &mut env);

    let mut delta_added: Vec<String> = Vec::new();
    let delta_original = ambient_runtime_original;
    for name in ["NODE_ENV", "PORT", "HOSTNAME"] {
        if !delta_original.keys().any(|key| same_env_name(key, name)) {
            delta_added.push(name.into());
        }
    }
    // App-owned provider keys (R05 / H-L5-01): only those that really reached
    // this environment, each once. Their values never enter the delta.
    for name in &config.app_provided_credentials {
        if env.keys().any(|key| same_env_name(key, name))
            && !delta_added.iter().any(|added| same_env_name(added, name))
        {
            delta_added.push(name.clone());
        }
    }
    #[cfg(windows)]
    if !env.keys().any(|key| key.eq_ignore_ascii_case("NoDefaultCurrentDirectoryInExePath")) {
        env.insert("NoDefaultCurrentDirectoryInExePath".into(), "1".into());
        delta_added.push("NoDefaultCurrentDirectoryInExePath".into());
    }
    env.insert("CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA".into(), serde_json::json!({
        "v": 1, "added": delta_added, "original": delta_original,
    }).to_string());
    env.insert("PORT".into(), config.port.to_string());
    env.insert("HOSTNAME".into(), "127.0.0.1".into());
    env.insert("NODE_ENV".into(), "production".into());
    env.insert(
        "CODEVALANCHE_IDENTITY_ADAPTER".into(),
        "desktop-cookie".into(),
    );
    env.insert(
        "CODEVALANCHE_DESKTOP_LAUNCH_TOKEN".into(),
        config.launch_token.clone(),
    );
    env.insert(
        "CODEVALANCHE_DESKTOP_ADMISSION_SECRET".into(),
        config.admission_secret.clone(),
    );
    env.insert(
        "CODEVALANCHE_SESSION_SECRET".into(),
        config.session_secret.clone(),
    );
    env.insert(
        "CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(),
        config.user_data_path.to_string_lossy().into_owned(),
    );
    env.insert("CODEVALANCHE_AUDIT_LOCAL_CHAIN".into(), "1".into());
    env.insert(
        "CODEVALANCHE_AUDIT_LOCAL_CHAIN_ROOT".into(),
        config
            .user_data_path
            .join("audit-chain")
            .to_string_lossy()
            .into_owned(),
    );
    env.insert(
        "CODEVALANCHE_AGENT_EVENT_LOG_ROOT".into(),
        config
            .user_data_path
            .join("agent-events-v2")
            .to_string_lossy()
            .into_owned(),
    );
    env.insert("CODEVALANCHE_PREVIEW_INSPECTOR".into(), "1".into());
    env.insert("AI_USAGE_DIGEST_SECRET".into(), random_secret_hex());
    if let Some(pins) = &config.update_publisher_pins {
        env.insert(
            crate::update_publisher::SUBJECT_ENV.into(),
            pins.subject_sha256.clone(),
        );
        env.insert(
            crate::update_publisher::THUMBPRINT_ENV.into(),
            pins.thumbprint_sha256.clone(),
        );
    }

    // WHERE THE WORKSPACES LIVE. Without this the sidecar resolves its own
    // default and the Studio opens on an empty world while every existing
    // workspace sits unread in the profile — the "empty world / no sidebar"
    // report.
    let workspace_root = resolve_workspace_storage_root(&config.user_data_path, &env);
    env.insert(
        "CODEVALANCHE_WORKSPACE_ROOT".into(),
        workspace_root.to_string_lossy().into_owned(),
    );

    // WHICH SETTINGS FILE. Set only when the compatibility path resolved, as
    // the `.cjs` does. Without it a profile whose settings live at the legacy
    // location reads as a brand-new install, and onboarding fires over a rich
    // profile.
    if let Some(settings_path) = &config.settings_path {
        env.insert(
            "CODEVALANCHE_DESKTOP_SETTINGS_PATH".into(),
            settings_path.to_string_lossy().into_owned(),
        );
    }

    // Identity the Studio shows and the sidecar reports. `COMMIT` and
    // `BUILD_LABEL` are deliberately NOT set: they come from the packaged
    // build-info the Tauri bundle does not stage yet, and a wrong commit on a
    // support screen is worse than an absent one.
    env.insert(
        "CODEVALANCHE_DESKTOP_APP_NAME".into(),
        "Codevalanche".into(),
    );
    // The running build's identity, read from the staged build-info. Every dev
    // build shares CARGO_PKG_VERSION (0.2.0); the artifact version carries the
    // build stamp, which is what lets the dev update feed tell a newer dev
    // build from the one running. A stable or dev build learns its own
    // channel's feed here (APP-03); other channels keep the feed URL they were
    // configured with (none, by default: delivery stays off).
    let build_identity = read_packaged_build_identity(config.packaged_resources.as_deref());
    env.insert(
        "CODEVALANCHE_DESKTOP_CURRENT_VERSION".into(),
        build_identity
            .artifact_version
            .clone()
            .unwrap_or_else(|| env!("CARGO_PKG_VERSION").into()),
    );
    let channel = build_identity.channel.as_deref();
    if crate::install_identity::REHEARSAL {
        // A rehearsal build never updates: the feed would install the product.
        env.remove("CODEVALANCHE_DESKTOP_UPDATE_FEED_URL");
        env.remove("CODEVALANCHE_DESKTOP_UPDATE_FEED_JSON");
        env.remove("CODEVALANCHE_DESKTOP_UPDATE_CHANNEL");
    } else if let Some(channel @ ("stable" | "dev")) = channel {
        // Lot F — F3 (D-3): the build's OWN feed and channel, always. These used
        // to be `or_insert_with`, so an ambient or env-file value won: a
        // `CODEVALANCHE_DESKTOP_UPDATE_FEED_URL` pointed the installed app's
        // update check at another feed. The sidecar reads the update channel
        // before the release channel (`codevalancheDesktopUpdateFeedSource.ts`),
        // so an inherited one is dropped too.
        env.insert("CODEVALANCHE_DESKTOP_RELEASE_CHANNEL".into(), channel.into());
        match update_feed_url_for_channel(Some(channel)) {
            Some(feed_url) => {
                env.insert("CODEVALANCHE_DESKTOP_UPDATE_FEED_URL".into(), feed_url.into());
            }
            // No feed of its own (Linux) means no updates, not somebody else's.
            None => {
                env.remove("CODEVALANCHE_DESKTOP_UPDATE_FEED_URL");
                env.remove("CODEVALANCHE_DESKTOP_UPDATE_FEED_JSON");
            }
        }
        env.remove("CODEVALANCHE_DESKTOP_UPDATE_CHANNEL");
    }
    env.insert(
        "CODEVALANCHE_DESKTOP_PLATFORM".into(),
        if cfg!(windows) {
            "win32".into()
        } else if cfg!(target_os = "macos") {
            "darwin".into()
        } else {
            "linux".to_owned()
        },
    );

    // Which identity the sidecar's background beat may run as.
    //
    // Set ONLY in local-owner mode, exactly as `buildCodevalancheDesktopRuntimeAuthPlan`
    // does. In `accounts` mode the identity belongs to a person and is backed by
    // the account store, so minting one for a background beat would be forging a
    // user session — that branch deliberately omits the key and the beat refuses
    // with a typed reason.
    if config.session_mode == "local-owner" {
        env.insert(
            "CODEVALANCHE_DESKTOP_SCHEDULER_IDENTITY".into(),
            "local-owner".into(),
        );
    }

    // The packaged native authorities, projected LAST so they win over anything
    // ambient — these name files inside the install and an inherited value
    // would point the sidecar at another build's binaries.
    // FAIL-CLOSED, now that the artifact is the only shipping line.
    //
    // A resources root present means this IS the packaged product, so a native
    // authority the sidecar needs is either there or the install is broken. It
    // refuses to boot rather than starting an app whose workspace writes, engine
    // detection and search are all dead — which is exactly the round-2 sitting,
    // where every gate was green and the owner met red banners.
    //
    // A source checkout has no resources root, projects nothing, and is
    // unaffected: the four hosts nobody builds in a checkout cannot brick a dev
    // run. That is the dev/packaged split.
    //
    // The names travel IN the error, not only in the log: a packaging gap has to
    // be diagnosable from the failure itself.
    if let Some(resources) = &config.packaged_resources {
        let projected = project_packaged_environment(resources);
        if !projected.missing.is_empty() {
            for name in &projected.missing {
                crate::shell_log!(Warn, "packaged_authority_missing {name}");
            }
            return Err(SidecarError::PackagedAuthorityMissing(
                projected.missing.join(","),
            ));
        }
        env.extend(projected.env);
    }

    Ok(env)
}

/// The bounded readiness poll, unchanged from the shipped Electron contract:
/// same endpoint, same interval, same deadline, same accepted status range.
///
/// The authority and path are carried separately from the URL because the probe
/// speaks to the socket directly (see `bootstrap::probe_health`) and needs the
/// request line, not a parsed URL.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReadinessPlan {
    pub health_url: String,
    pub health_authority: String,
    pub health_path: String,
    pub timeout: Duration,
    pub interval: Duration,
    pub max_attempts: usize,
    /// The admission secret the sidecar was started with. When set, a probe
    /// only counts as ready if the answer proves it knows this secret (HMAC of
    /// a fresh challenge). A process that took the port while Node slept
    /// cannot answer, so no secret is ever sent to it (security review 1.1.17,
    /// finding 1).
    pub proof_key: Option<String>,
}

impl ReadinessPlan {
    pub fn new(port: u16, timeout: Duration, interval: Duration) -> Result<Self, SidecarError> {
        if port == 0 || interval.is_zero() || timeout.is_zero() {
            return Err(SidecarError::ReadinessPlanInvalid);
        }
        let max_attempts = usize::try_from(timeout.as_nanos().div_ceil(interval.as_nanos()))
            .map_err(|_| SidecarError::ReadinessPlanInvalid)?;
        Ok(Self {
            health_url: format!("http://127.0.0.1:{port}/api/health"),
            health_authority: format!("127.0.0.1:{port}"),
            health_path: "/api/health".to_owned(),
            timeout,
            interval,
            max_attempts: max_attempts.max(1),
            proof_key: None,
        })
    }

    /// Require the answer to prove it knows `secret` (see `proof_key`).
    pub fn with_proof_key(mut self, secret: &str) -> Self {
        self.proof_key = Some(secret.to_owned()).filter(|value| !value.is_empty());
        self
    }

    pub fn accepts_status(&self, status: u16) -> bool {
        (200..300).contains(&status)
    }
}

#[cfg(test)]
mod account_defaults_tests {
    use super::*;
    #[test]
    fn offline_grace_projects_only_nonnegative_integer_configuration() {
        let nonce = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let config_path = std::env::temp_dir().join(format!("cv-offline-config-{}-{nonce}.json", std::process::id()));
        for (offline, expected) in [
            (serde_json::json!({"graceDays": 0}), Some("0")),
            (serde_json::json!({"graceDays": "unlimited"}), None),
            (serde_json::json!({"graceDays": 3}), Some("3")),
            (serde_json::json!({}), None),
            (serde_json::json!({"graceDays": -1}), None),
            (serde_json::json!({"graceDays": "invalid"}), None),
        ] {
            let config = serde_json::json!({"enabled": true, "offline": offline});
            std::fs::write(&config_path, config.to_string()).unwrap();
            let mut env = BTreeMap::from([("CODEVALANCHE_DESKTOP_AUTH_CONFIG_PATH".into(), config_path.to_string_lossy().into_owned())]);
            project_account_defaults(Path::new("unused"), &mut env);
            assert_eq!(env.get("CODEVALANCHE_ACCOUNTS_OFFLINE_GRACE_DAYS").map(String::as_str), expected);
        }
        std::fs::remove_file(config_path).unwrap();
    }
    #[test]
    fn public_account_defaults_enable_packaged_login_without_database_credentials() {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");
        let mut env = BTreeMap::new();
        project_account_defaults(&root, &mut env);
        assert_eq!(env.get("CODEVALANCHE_ACCOUNTS_BACKEND").map(String::as_str), Some("supabase"));
        assert_eq!(env.get("CODEVALANCHE_OIDC_CLIENT_ID").map(String::as_str), Some("dbc345e9-8821-43a3-b912-93ab74f8b548"));
        assert!(!env.contains_key("CODEVALANCHE_DATABASE_URL"));
        assert_eq!(env.get("CODEVALANCHE_ACCOUNTS_OFFLINE_GRACE_DAYS").map(String::as_str), Some("30"));
        let mut grace_override = BTreeMap::from([("CODEVALANCHE_ACCOUNTS_OFFLINE_GRACE_DAYS".into(), "3".into())]);
        project_account_defaults(&root, &mut grace_override);
        assert_eq!(grace_override.get("CODEVALANCHE_ACCOUNTS_OFFLINE_GRACE_DAYS").map(String::as_str), Some("3"));
        let mut explicit = BTreeMap::from([("CODEVALANCHE_OIDC_ISSUER_URL".into(), "http://127.0.0.1:8080/realms/test".into())]);
        project_account_defaults(&root, &mut explicit);
        assert!(!explicit.contains_key("CODEVALANCHE_ACCOUNTS_BACKEND"));
        assert_eq!(explicit.get("CODEVALANCHE_OIDC_ISSUER_URL").unwrap(), "http://127.0.0.1:8080/realms/test");
        let mut disabled = BTreeMap::from([("CODEVALANCHE_ACCOUNTS_ENABLED".into(), "0".into())]);
        project_account_defaults(&root, &mut disabled);
        assert!(!disabled.contains_key("CODEVALANCHE_ACCOUNTS_MODE"));
    }
}
