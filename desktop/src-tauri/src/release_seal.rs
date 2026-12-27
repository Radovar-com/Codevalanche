//! What a RELEASE build of the shell refuses to take from its environment
//! (lot F · F3, owner decisions D-1..D-3, 25 Sep 2026).
//!
//! ## What was open
//!
//! * **D-1.** The WebView2 loader reads `WEBVIEW2_*` from the process
//!   environment when the Studio's environment is created
//!   (`wry-0.55.1/src/webview2/mod.rs:343`) and APPENDS
//!   `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` to the app's own arguments. With
//!   `--remote-debugging-port=0` in there, the shipped `Codevalanche.exe` opened
//!   a CDP port into the one window that holds the desktop authority.
//! * **D-3.** The sidecar received the ambient environment minus eight names
//!   (`sidecar.rs:407-410`), so an ambient `CODEVALANCHE_DESKTOP_UPDATE_FEED_URL`
//!   redirected the update feed, an ambient issuer redirected sign-in, and the
//!   shell's own seams (`bootstrap.rs`: app root, Node, resources, env file,
//!   auth mode, profile; the PTY host; the settings path; the mobile writes
//!   opt-in) swapped code, binaries or authority in the installed app.
//!
//! ## The rule
//!
//! One decision, taken once, as the FIRST statement of `run()` — before the
//! logger, the single-instance plugin, the webview or the sidecar exist — and
//! applied to the process environment itself, so every reader the shell has
//! today (and every one it grows later), the env-file overlay, the sidecar and
//! every child inherit the same sealed environment:
//!
//! * every `WEBVIEW2_*` / `COREWEBVIEW2_*` variable, and Tauri's automation
//!   switch, is removed;
//! * every variable of the product's own namespace (`CODEVALANCHE_*`,
//!   `CREATOR_*`) is removed, except [`RELEASE_KEPT_NAMES`].
//!
//! A DEBUG build (`cargo tauri dev`, `cargo test`) removes nothing: the seams
//! stay what they were built for. "Release" is a compile-time fact
//! (`debug_assertions`), so no variable, file or argument can switch it.
//!
//! Only NAMES are ever logged; a value never leaves [`plan`].
//!
//! ## What else needs to reach a release shell (checked, 25 Sep)
//!
//! Only the kept ports and the exact peer workspace opt-in name in the product
//! namespace. The update restart hands the installer the sealed environment
//! (`update_handoff.rs:1497-1499,1895-1911`); the
//! installer's relaunch (`installer-template.nsi:2572,2953`,
//! `installer-hooks.nsh:325`) carries only the installer's own helper
//! variables (`CODEVALANCHE_DESKTOP_INSTALL_ROOT` & co.), which nothing in the
//! shell, the sidecar or the bridge reads; the second-instance hand-off sends
//! argv and cwd, not environment; no Rust crate sets a variable outside its
//! tests. The table is in the F3 README.
//!
//! ## For the journeys flavor (J0, later)
//!
//! A `journeys` cargo feature belongs in THIS file only: it would keep exactly
//! `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=0` and add
//! the journeys launcher's names to the kept list. Until then a release build,
//! the journeys P0 route included, opens no CDP port.

use std::ffi::{OsStr, OsString};

/// A release build: compiled without `debug_assertions`, which is what
/// `tauri build` (`cargo build --release`) produces. Not an environment fact.
pub const RELEASE_BUILD: bool = !cfg!(debug_assertions);

/// D-2: developer tools exist only in a debug build. The shipped `tauri`
/// dependency no longer carries the `devtools` feature (see `Cargo.toml`), so
/// a release webview is built with wry's release default, devtools off
/// (`wry-0.55.1/src/lib.rs:834-837`), and `open_devtools` does not exist in it.
/// The Studio learns this through the bridge's `capabilities.developerTools`.
pub const fn developer_tools_available() -> bool {
    cfg!(debug_assertions)
}

/// Prefixes of the WebView2 loader's own overrides: the extra browser
/// arguments (remote debugging), the user-data and browser folders, the
/// channel preference, the script-debugger pipe, the hosting mode.
const WEBVIEW_DEBUGGING_PREFIXES: &[&str] = &["WEBVIEW2_", "COREWEBVIEW2_"];

/// Tauri's WebDriver switch (`tauri-runtime-wry-2.11.4/src/lib.rs:4792`); it
/// only has an effect on Linux today, and a release build never honours it.
const WEBVIEW_DEBUGGING_NAMES: &[&str] = &["TAURI_WEBVIEW_AUTOMATION"];

/// The product's own namespace, current and pre-rename.
const PRODUCT_PREFIXES: &[&str] = &["CODEVALANCHE_", "CREATOR_"];

/// What a release build still takes from the product namespace, and why.
/// Ports and the exact peer workspace opt-in; no general feature-flag exception.
pub const RELEASE_KEPT_NAMES: &[&str] = &[
    // The mobile bridge's port. Its "port in use" message tells the person to
    // set it (`mobile_bridge.rs`, `describe_bridge_bring_up_failure`).
    "CODEVALANCHE_BRIDGE_PORT",
    // The same, under the pre-rename spelling `mobile_bridge.rs` still reads.
    "CREATOR_BRIDGE_PORT",
    // The managed local engine's fixed port (11540) when another program
    // holds it (`codevalancheDesktopManagedLocalEngineConfig.ts`).
    "CODEVALANCHE_MANAGED_ENGINE_PORT",
    // The same for the managed llama-server (11541,
    // `codevalancheDesktopManagedLlamaServerConfig.ts`).
    "CODEVALANCHE_MANAGED_LLAMA_SERVER_PORT",
    // Enables experimental exact-project peer access only for workspace IDs
    // explicitly supplied by the person launching the desktop shell.
    "CODEVALANCHE_DESKTOP_PEER_WORKSPACE_IDS",
    // The Coordinator's text switch (`codevalanche-missions`,
    // `watch.rs` COORDINATOR_TEXT_ENV): read in this process when a turn starts, so
    // removing it here made the switch do nothing in any installed build.
    "CODEVALANCHE_COORDINATOR_TEXT",
];

/// Why a variable is removed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SealFamily {
    /// D-1: the webview's debugging and automation switches.
    WebViewDebugging,
    /// D-3: a developer override of the product.
    DeveloperOverride,
}

/// One removed variable: its name, as the environment spells it, and why.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SealedName {
    pub name: OsString,
    pub family: SealFamily,
}

/// What the seal removed. Names only: a value never enters it.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct SealPlan {
    pub release: bool,
    pub removed: Vec<SealedName>,
}

impl SealPlan {
    fn names_of(&self, family: SealFamily) -> Vec<String> {
        let mut names: Vec<String> = self
            .removed
            .iter()
            .filter(|sealed| sealed.family == family)
            .map(|sealed| sealed.name.to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }
}

fn upper(name: &OsStr) -> String {
    name.to_string_lossy().to_ascii_uppercase()
}

/// Which family a variable name belongs to in a release build, if any.
/// Windows names are case-insensitive, so the comparison is too.
fn family_of(name: &OsStr) -> Option<SealFamily> {
    let name = upper(name);
    if WEBVIEW_DEBUGGING_PREFIXES
        .iter()
        .any(|prefix| name.starts_with(prefix))
        || WEBVIEW_DEBUGGING_NAMES.contains(&name.as_str())
    {
        return Some(SealFamily::WebViewDebugging);
    }
    if PRODUCT_PREFIXES.iter().any(|prefix| name.starts_with(prefix))
        && !RELEASE_KEPT_NAMES.contains(&name.as_str())
    {
        return Some(SealFamily::DeveloperOverride);
    }
    None
}

/// THE DECISION, pure: which of these variables a build of this kind removes.
///
/// Takes the whole `(name, value)` pairs the environment yields and keeps only
/// the names, so the one place a value is ever seen is the one place it is
/// dropped.
pub fn plan<I>(variables: I, release: bool) -> SealPlan
where
    I: IntoIterator<Item = (OsString, OsString)>,
{
    let mut sealed = SealPlan {
        release,
        removed: Vec::new(),
    };
    if !release {
        return sealed;
    }
    for (name, _value) in variables {
        if let Some(family) = family_of(&name) {
            sealed.removed.push(SealedName { name, family });
        }
    }
    sealed
}

/// Seal THIS process. The first statement of `run()`: nothing has read the
/// environment yet and no other thread exists. A debug build removes nothing.
pub fn seal_process_environment() -> SealPlan {
    let sealed = plan(std::env::vars_os(), RELEASE_BUILD);
    for removed in &sealed.removed {
        std::env::remove_var(&removed.name);
    }
    sealed
}

/// The `main.log` fields: the removed NAMES by family, and a count.
pub fn log_fields(sealed: &SealPlan) -> serde_json::Value {
    let webview = sealed.names_of(SealFamily::WebViewDebugging);
    let overrides = sealed.names_of(SealFamily::DeveloperOverride);
    serde_json::json!({
        "count": webview.len() + overrides.len(),
        "webviewDebugging": webview,
        "developerOverrides": overrides,
    })
}

/// Written once the logger exists. A release build always writes the line, so
/// `main.log` shows the seal ran even when there was nothing to remove.
pub fn log(sealed: &SealPlan) {
    if !sealed.release {
        return;
    }
    crate::logging::info(
        "release build ignored developer environment overrides",
        Some(log_fields(sealed)),
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    fn variables(pairs: &[(&str, &str)]) -> Vec<(OsString, OsString)> {
        pairs
            .iter()
            .map(|(name, value)| (OsString::from(name), OsString::from(value)))
            .collect()
    }

    fn removed_names(sealed: &SealPlan) -> Vec<String> {
        let mut names: Vec<String> = sealed
            .removed
            .iter()
            .map(|removed| removed.name.to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    /// Every override the F3 README's table names, the WebView2 switches, the
    /// kept ports and the person's ordinary environment.
    fn a_hostile_environment() -> Vec<(OsString, OsString)> {
        variables(&[
            // D-1
            ("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", "--remote-debugging-port=0"),
            ("webview2_user_data_folder", r"C:\elsewhere"),
            ("WEBVIEW2_BROWSER_EXECUTABLE_FOLDER", r"C:\other-runtime"),
            ("COREWEBVIEW2_FORCED_HOSTING_MODE", "COREWEBVIEW2_HOSTING_MODE_WINDOW_TO_VISUAL"),
            ("TAURI_WEBVIEW_AUTOMATION", "true"),
            // D-3: the update route
            ("CODEVALANCHE_DESKTOP_UPDATE_FEED_URL", "https://attacker.example/feed.json"),
            ("CODEVALANCHE_DESKTOP_RELEASE_CHANNEL", "stable"),
            ("CODEVALANCHE_DESKTOP_UPDATE_CHANNEL", "stable"),
            ("CODEVALANCHE_DESKTOP_UPDATE_FEED_JSON", "{}"),
            ("CODEVALANCHE_DESKTOP_UPDATE_MANIFEST_PATH", r"C:\manifest.json"),
            // Small updates are off in every installed build, whatever its environment says.
            ("CODEVALANCHE_DESKTOP_SMALL_UPDATES", "1"),
            // D-3: the shell's own seams
            ("CODEVALANCHE_DESKTOP_TAURI_APP_ROOT", r"C:\other-app"),
            ("CODEVALANCHE_DESKTOP_TAURI_NODE", r"C:\other\node.exe"),
            ("CODEVALANCHE_DESKTOP_TAURI_RESOURCES", r"C:\other\resources"),
            ("CODEVALANCHE_DESKTOP_TAURI_USER_DATA_DIR", r"C:\other-profile"),
            ("CODEVALANCHE_DESKTOP_TAURI_AUTH_MODE", "accounts"),
            ("CODEVALANCHE_DESKTOP_ENV_FILE", r"C:\overlay.env"),
            ("CODEVALANCHE_DESKTOP_RUST_PTY_HOST_EXE", r"C:\other\pty-host.exe"),
            ("CODEVALANCHE_DESKTOP_SETTINGS_PATH", r"C:\other\settings.json"),
            ("CODEVALANCHE_DESKTOP_MOBILE_BRIDGE_WRITES", "1"),
            ("creator_desktop_mobile_bridge_writes", "1"),
            // D-3: what the sidecar reads
            ("CODEVALANCHE_OIDC_ISSUER_URL", "https://issuer.example"),
            ("CODEVALANCHE_DESKTOP_ALLOWED_HOSTS", "attacker.example"),
            ("CODEVALANCHE_CLAUDE_CLI_PATH", r"C:\other\claude.cmd"),
            ("CODEVALANCHE_MANAGED_LLAMA_SERVER_EXECUTABLE", r"C:\other\llama-server.exe"),
            // The owner's own user environment (names read through WMI, 25 Sep)
            ("CREATOR_DESKTOP_ENV_FILE", r"C:\owner.env"),
            ("CREATOR_DESKTOP_UPDATE_TOKEN", "github_pat_sentinel_not_real"),
            // Kept: ports
            ("CODEVALANCHE_BRIDGE_PORT", "7790"),
            ("creator_bridge_port", "7791"),
            ("CODEVALANCHE_MANAGED_ENGINE_PORT", "11600"),
            ("CODEVALANCHE_MANAGED_LLAMA_SERVER_PORT", "11601"),
            // Never the product's: the person's ordinary environment
            ("PATH", r"C:\Windows\System32"),
            ("APPDATA", r"C:\Users\owner\AppData\Roaming"),
            ("OPENAI_API_KEY", "sk-sentinel-not-real"),
            ("GH_TOKEN", "gho_sentinel_not_real"),
            ("NODE_USE_SYSTEM_CA", "1"),
            ("HTTPS_PROXY", "http://proxy.example:8080"),
        ])
    }

    #[test]
    fn a_release_build_keeps_the_coordinator_text_switch() {
        let name = codevalanche_missions::watch::COORDINATOR_TEXT_ENV;
        let sealed = plan(vec![(OsString::from(name), OsString::from("full"))], true);
        assert!(removed_names(&sealed).is_empty(), "{name} reaches the missions engine in an installed build");
    }

    #[test]
    fn a_release_build_removes_webview2_and_developer_overrides_but_keeps_ports() {
        let sealed = plan(a_hostile_environment(), true);
        let removed = removed_names(&sealed);
        let mut expected = vec![
            "CODEVALANCHE_CLAUDE_CLI_PATH",
            "CODEVALANCHE_DESKTOP_ALLOWED_HOSTS",
            "CODEVALANCHE_DESKTOP_ENV_FILE",
            "CODEVALANCHE_DESKTOP_MOBILE_BRIDGE_WRITES",
            "CODEVALANCHE_DESKTOP_RELEASE_CHANNEL",
            "CODEVALANCHE_DESKTOP_RUST_PTY_HOST_EXE",
            "CODEVALANCHE_DESKTOP_SETTINGS_PATH",
            "CODEVALANCHE_DESKTOP_SMALL_UPDATES",
            "CODEVALANCHE_DESKTOP_TAURI_APP_ROOT",
            "CODEVALANCHE_DESKTOP_TAURI_AUTH_MODE",
            "CODEVALANCHE_DESKTOP_TAURI_NODE",
            "CODEVALANCHE_DESKTOP_TAURI_RESOURCES",
            "CODEVALANCHE_DESKTOP_TAURI_USER_DATA_DIR",
            "CODEVALANCHE_DESKTOP_UPDATE_CHANNEL",
            "CODEVALANCHE_DESKTOP_UPDATE_FEED_JSON",
            "CODEVALANCHE_DESKTOP_UPDATE_FEED_URL",
            "CODEVALANCHE_DESKTOP_UPDATE_MANIFEST_PATH",
            "CODEVALANCHE_MANAGED_LLAMA_SERVER_EXECUTABLE",
            "CODEVALANCHE_OIDC_ISSUER_URL",
            "COREWEBVIEW2_FORCED_HOSTING_MODE",
            "CREATOR_DESKTOP_ENV_FILE",
            "CREATOR_DESKTOP_UPDATE_TOKEN",
            "TAURI_WEBVIEW_AUTOMATION",
            "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
            "WEBVIEW2_BROWSER_EXECUTABLE_FOLDER",
            "creator_desktop_mobile_bridge_writes",
            "webview2_user_data_folder",
        ];
        expected.sort();
        assert_eq!(removed, expected);

        // The families, as the log reports them.
        for sealed_name in &sealed.removed {
            let name = upper(&sealed_name.name);
            let webview = name.starts_with("WEBVIEW2_")
                || name.starts_with("COREWEBVIEW2_")
                || name == "TAURI_WEBVIEW_AUTOMATION";
            assert_eq!(
                sealed_name.family,
                if webview {
                    SealFamily::WebViewDebugging
                } else {
                    SealFamily::DeveloperOverride
                },
                "{name}"
            );
        }
        // Kept: the four ports (any spelling) and everything outside the
        // product's namespace.
        for kept in [
            "CODEVALANCHE_BRIDGE_PORT",
            "creator_bridge_port",
            "CODEVALANCHE_MANAGED_ENGINE_PORT",
            "CODEVALANCHE_MANAGED_LLAMA_SERVER_PORT",
            "PATH",
            "APPDATA",
            "OPENAI_API_KEY",
            "GH_TOKEN",
            "NODE_USE_SYSTEM_CA",
            "HTTPS_PROXY",
        ] {
            assert!(!removed.iter().any(|name| name == kept), "{kept} must survive");
        }
    }

    #[test]
    fn a_debug_build_removes_nothing() {
        let sealed = plan(a_hostile_environment(), false);
        assert!(!sealed.release);
        assert!(sealed.removed.is_empty(), "{:?}", sealed.removed);
    }

    #[test]
    fn release_keeps_only_the_exact_peer_workspace_opt_in_case_insensitively() {
        let sealed = plan(
            variables(&[
                ("CODEVALANCHE_DESKTOP_PEER_WORKSPACE_IDS", "workspace-one"),
                ("codevalanche_desktop_peer_workspace_ids", "workspace-two"),
                (
                    "CODEVALANCHE_DESKTOP_PEER_WORKSPACE_IDS_EXTRA",
                    "workspace-three",
                ),
                (
                    "CODEVALANCHE_DESKTOP_UPDATE_FEED_URL",
                    "https://attacker.example",
                ),
                (
                    "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
                    "--remote-debugging-port=0",
                ),
            ]),
            true,
        );

        assert_eq!(
            removed_names(&sealed),
            vec![
                "CODEVALANCHE_DESKTOP_PEER_WORKSPACE_IDS_EXTRA",
                "CODEVALANCHE_DESKTOP_UPDATE_FEED_URL",
                "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
            ]
        );
    }

    #[test]
    fn the_seal_log_names_what_it_removed_and_never_a_value() {
        let hostile = a_hostile_environment();
        let values: Vec<String> = hostile
            .iter()
            .map(|(_, value)| value.to_string_lossy().into_owned())
            .collect();
        let sealed = plan(hostile, true);
        let fields = log_fields(&sealed);
        let logged = fields.to_string();

        assert_eq!(fields["count"], serde_json::json!(sealed.removed.len()));
        for removed in &sealed.removed {
            let name = removed.name.to_string_lossy();
            assert!(logged.contains(name.as_ref()), "{name} is logged by name");
        }
        for value in values {
            assert!(!logged.contains(&value), "a value reached the log: {value}");
        }
        // The two families are reported apart.
        assert!(fields["webviewDebugging"]
            .as_array()
            .expect("list")
            .contains(&serde_json::json!("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS")));
        assert!(fields["developerOverrides"]
            .as_array()
            .expect("list")
            .contains(&serde_json::json!("CODEVALANCHE_DESKTOP_UPDATE_FEED_URL")));
    }

    /// A release decision cannot be a runtime one: nothing in the environment
    /// may flip it. This binary is the debug test build, so it seals nothing;
    /// the shipped one is compiled without `debug_assertions`.
    #[test]
    fn release_is_a_compile_time_fact() {
        assert_eq!(RELEASE_BUILD, !cfg!(debug_assertions));
        assert!(!RELEASE_BUILD, "cargo test builds with debug_assertions");
        assert_eq!(developer_tools_available(), cfg!(debug_assertions));
    }

    fn source(relative: &str) -> String {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(relative);
        std::fs::read_to_string(&path).unwrap_or_else(|error| panic!("{}: {error}", path.display()))
    }

    /// The seal must run before ANY reader of the environment: the profile
    /// resolution, the logger and the Tauri builder all come after it.
    #[test]
    fn run_seals_the_environment_before_anything_else() {
        let lib = source("src/lib.rs");
        let body = lib
            .split_once("pub fn run() {")
            .map(|(_, body)| body)
            .expect("lib.rs declares run()");
        let first_statement = body
            .lines()
            .map(str::trim)
            .find(|line| !line.is_empty() && !line.starts_with("//"))
            .expect("run() has a first statement");
        assert!(
            first_statement.contains("release_seal::seal_process_environment()"),
            "the first statement of run() is `{first_statement}`"
        );
        let seal = body.find("seal_process_environment()").expect("sealed");
        for later in [
            "resolve_user_data_path()",
            "init_file_logging(",
            "tauri::Builder::default()",
        ] {
            let at = body.find(later).unwrap_or_else(|| panic!("{later} in run()"));
            assert!(seal < at, "{later} runs before the seal");
        }
        assert!(
            body.contains("release_seal::log(&"),
            "run() writes the seal's names to main.log once the logger exists"
        );
    }

    /// D-2: the shipped `tauri` dependency carries no `devtools` feature. With
    /// it, `tauri-runtime-wry-2.11.4/src/lib.rs:5209-5211` turns devtools ON in
    /// a release webview; without it the release default is off.
    #[test]
    fn the_shipped_tauri_dependency_has_no_devtools_feature() {
        let manifest = source("Cargo.toml");
        let dependencies = manifest
            .split_once("[dependencies]")
            .map(|(_, rest)| rest)
            .expect("[dependencies]");
        let dependencies = dependencies
            .split_once("\n[")
            .map(|(section, _)| section)
            .unwrap_or(dependencies);
        let tauri = dependencies
            .lines()
            .map(str::trim)
            .find(|line| line.starts_with("tauri ") || line.starts_with("tauri="))
            .expect("the tauri dependency");
        assert!(!tauri.contains("devtools"), "shipped: {tauri}");
        assert!(
            !manifest.contains("tauri/devtools"),
            "no cargo feature of this crate may switch devtools back on"
        );
    }
}
