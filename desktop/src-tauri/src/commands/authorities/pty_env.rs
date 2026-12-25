//! The environment an interactive PTY is allowed to receive.
//!
//! Started as the retired Node PTY environment allow-list; the Linux desktop
//! session names were added on 23 Dec 2026. It is here rather than behind a host because the PTY host protocol
//! takes the environment as an EXPLICIT `(name, value)` list and treats the
//! empty list as an EMPTY child environment — never "inherit the host's". The
//! decision about what goes in that list is the client's, and this is it.
//!
//! The defect this closes, restated so it cannot be re-opened by accident: the
//! Electron runtime once spawned with `env || process.env` and main never
//! supplied an `env`, so every interactive terminal inherited the whole Electron
//! environment — `ANTHROPIC_API_KEY` included. Frame redaction hides such a
//! value on its way to the screen; it does not stop a program inside the shell
//! from READING it. Only not handing it over does that.
//!
//! It is an ALLOW-list. A deny-list has to predict every credential variable
//! that will ever exist and is wrong the first time a provider is added.

use std::collections::BTreeMap;

/// The names an interactive shell genuinely needs. Each entry is here because
/// removing it breaks something concrete, and none of them can carry a
/// credential.
pub const ENV_ALLOW_LIST: &[&str] = &[
    "ALLUSERSPROFILE",
    "APPDATA",
    "COMPUTERNAME",
    "COMSPEC",
    "DRIVERDATA",
    "HOMEDRIVE",
    "HOMEPATH",
    "LOCALAPPDATA",
    "LOGONSERVER",
    "NUMBER_OF_PROCESSORS",
    "OS",
    "PATH",
    "PATHEXT",
    "PROCESSOR_ARCHITECTURE",
    "PROCESSOR_IDENTIFIER",
    "PROCESSOR_LEVEL",
    "PROCESSOR_REVISION",
    "PROGRAMDATA",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "PROGRAMW6432",
    "PSMODULEPATH",
    "PUBLIC",
    "SESSIONNAME",
    "SYSTEMDRIVE",
    "SYSTEMROOT",
    "TEMP",
    "TMP",
    "USERDOMAIN",
    "USERNAME",
    "USERPROFILE",
    "WINDIR",
    // POSIX-shaped names git-bash needs.
    "HOME",
    "LANG",
    "LC_ALL",
    "MSYSTEM",
    "SHELL",
    "TERM",
    "COLORTERM",
    // The person's Linux desktop session: without these a command in the
    // Terminal cannot open a window or a browser, or reach the desktop keyring.
    // Addresses and names, never a credential. SSH_AUTH_SOCK stays withheld:
    // it lends the use of the person's SSH keys.
    "DBUS_SESSION_BUS_ADDRESS",
    "DESKTOP_SESSION",
    "DISPLAY",
    "LOGNAME",
    "USER",
    "WAYLAND_DISPLAY",
    "XAUTHORITY",
    "XDG_CONFIG_DIRS",
    "XDG_CURRENT_DESKTOP",
    "XDG_DATA_DIRS",
    "XDG_RUNTIME_DIR",
    "XDG_SESSION_DESKTOP",
    "XDG_SESSION_TYPE",
];

/// Windows environment names are case-insensitive; comparing raw would let
/// `path` slip past an allow-list containing `PATH`.
fn normalize_name(name: &str) -> String {
    name.trim().to_uppercase()
}

pub fn is_name_allowed(name: &str) -> bool {
    ENV_ALLOW_LIST.contains(&normalize_name(name).as_str())
}

/// Names and counts only — never a value (Law A4).
#[derive(Debug, Default, Clone)]
pub struct EnvironmentReceipt {
    pub allowed_names: Vec<String>,
    pub withheld_names: Vec<String>,
    pub refused_names: Vec<String>,
}

#[derive(Debug, Default)]
pub struct BuiltEnvironment {
    /// The `(name, value)` pairs handed to the PTY host's `open` frame.
    pub entries: Vec<(String, String)>,
    pub receipt: EnvironmentReceipt,
}

/// Builds the environment, plus a full accounting of what was withheld.
///
/// `extra_names` are checked against the SAME list. There is deliberately no
/// "trusted caller" branch: a bypass reachable by passing an option is a bypass
/// with the gate fully intact.
pub fn build_environment(
    source: &BTreeMap<String, String>,
    extra_names: &[String],
) -> BuiltEnvironment {
    let mut env: BTreeMap<String, String> = BTreeMap::new();
    let mut allowed_names = Vec::new();
    let mut withheld_names = Vec::new();

    for (name, value) in source {
        if is_name_allowed(name) {
            env.insert(name.clone(), value.clone());
            allowed_names.push(name.clone());
        } else {
            withheld_names.push(name.clone());
        }
    }

    let mut refused_names = Vec::new();
    for name in extra_names {
        if !is_name_allowed(name) {
            // Recorded and denied, so a future "just add it to the extras"
            // change is visible instead of being a quiet regression.
            refused_names.push(name.clone());
            continue;
        }
        if let Some(value) = source.get(name) {
            env.insert(name.clone(), value.clone());
            if !allowed_names.contains(name) {
                allowed_names.push(name.clone());
            }
        }
    }

    // xterm.js renders these frames; telling the shell so is what makes colour
    // and cursor addressing behave.
    env.insert("TERM".into(), "xterm-256color".into());
    env.insert("COLORTERM".into(), "truecolor".into());

    allowed_names.sort_unstable();
    withheld_names.sort_unstable();
    refused_names.sort_unstable();

    BuiltEnvironment {
        entries: env.into_iter().collect(),
        receipt: EnvironmentReceipt {
            allowed_names,
            withheld_names,
            refused_names,
        },
    }
}

/// The current process environment, as the source for a session.
pub fn current_environment() -> BTreeMap<String, String> {
    // Native environment strings need not be Unicode. The JSON host protocol
    // can only carry Unicode pairs; omit unrepresentable entries rather than
    // panicking during registration/start or changing their contents lossily.
    let mut environment = std::env::vars_os()
        .filter_map(|(name, value)| Some((name.into_string().ok()?, value.into_string().ok()?)))
        .collect();
    crate::playlist_mode::project_agent_user_profile(&mut environment);
    environment
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(any(unix, windows))]
    #[test]
    fn native_non_unicode_environment_does_not_panic_session_or_redactor_startup() {
        #[cfg(unix)]
        let invalid = {
            use std::os::unix::ffi::OsStringExt;
            std::ffi::OsString::from_vec(vec![0xff])
        };
        #[cfg(windows)]
        let invalid = {
            use std::os::windows::ffi::OsStringExt;
            std::ffi::OsString::from_wide(&[0xd800])
        };
        let mut invalid_name = std::ffi::OsString::from("CODEVALANCHE_PTY_BAD_NAME_");
        invalid_name.push(&invalid);
        const CHILD: &str = "CODEVALANCHE_PTY_NATIVE_ENV_TEST_CHILD";
        const KEPT: &str = "CODEVALANCHE_PTY_UTF8_NEIGHBOR";
        const INVALID_VALUE: &str = "CODEVALANCHE_PTY_NON_UTF8_VALUE";
        if std::env::var_os(CHILD).is_none() {
            let status = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    std::thread::current().name().unwrap(),
                    "--nocapture",
                ])
                .env(CHILD, "1")
                .env(KEPT, "kept")
                .env("ASTRA121_API_KEY", "native-valid-secret-value")
                .env(INVALID_VALUE, invalid)
                .env(invalid_name, "value")
                .status()
                .unwrap();
            assert!(
                status.success(),
                "native environment regression failed: {status}"
            );
            return;
        }
        // Execute BOTH production enumeration paths before asserting, so the
        // red run proves that either one independently used to panic.
        let environment = std::panic::catch_unwind(current_environment);
        let factory =
            std::panic::catch_unwind(super::super::pty_redaction::production_redactor_factory);
        assert!(
            environment.is_ok(),
            "session environment enumeration panicked"
        );
        assert!(factory.is_ok(), "production redactor registration panicked");
        let environment = environment.unwrap();
        assert_eq!(environment.get(KEPT).map(String::as_str), Some("kept"));
        assert!(!environment.contains_key(INVALID_VALUE));
        let mut redactor = factory.unwrap()();
        let mut published = redactor
            .redact("native-valid-secret-value\r\n")
            .unwrap()
            .text;
        published.push_str(&redactor.drain().unwrap().text);
        assert!(!published.contains("native-valid-secret-value"));
        assert!(published.contains(super::super::pty_redaction::PLACEHOLDER));
    }

    fn source() -> BTreeMap<String, String> {
        [
            ("PATH", "C:\\Windows"),
            ("SYSTEMROOT", "C:\\Windows"),
            ("ANTHROPIC_API_KEY", "sk-live-must-not-cross"),
            ("OPENAI_API_KEY", "sk-also-not"),
            ("CODEVALANCHE_DESKTOP_LAUNCH_TOKEN", "launch-secret"),
            ("path", "C:\\lower"),
        ]
        .into_iter()
        .map(|(name, value)| (name.to_owned(), value.to_owned()))
        .collect()
    }

    #[test]
    fn no_provider_credential_reaches_the_shell() {
        let built = build_environment(&source(), &[]);
        let names: Vec<&str> = built
            .entries
            .iter()
            .map(|(name, _)| name.as_str())
            .collect();
        assert!(names.contains(&"PATH"));
        assert!(names.contains(&"SYSTEMROOT"));
        assert!(!names.contains(&"ANTHROPIC_API_KEY"));
        assert!(!names.contains(&"OPENAI_API_KEY"));
        assert!(!names.contains(&"CODEVALANCHE_DESKTOP_LAUNCH_TOKEN"));

        // Withheld names are reported, and no VALUE appears anywhere in the
        // receipt — the whole point of counting rather than listing.
        assert!(built
            .receipt
            .withheld_names
            .contains(&"ANTHROPIC_API_KEY".to_owned()));
        let receipt = format!("{:?}", built.receipt);
        assert!(!receipt.contains("sk-live-must-not-cross"));
        assert!(!receipt.contains("launch-secret"));
    }

    /// 23 Dec 2026: the Terminal opened on Linux without the desktop session,
    /// so `xdg-open .` in it had no screen to open on.
    #[test]
    fn a_linux_shell_reaches_the_persons_desktop_session_but_not_their_ssh_agent() {
        let session = [
            ("DISPLAY", ":0"),
            ("WAYLAND_DISPLAY", "wayland-0"),
            ("XAUTHORITY", "/run/user/1000/xauth"),
            ("XDG_RUNTIME_DIR", "/run/user/1000"),
            ("XDG_CURRENT_DESKTOP", "ubuntu:GNOME"),
            ("DBUS_SESSION_BUS_ADDRESS", "unix:path=/run/user/1000/bus"),
            ("USER", "ana"),
            ("LOGNAME", "ana"),
        ];
        let mut desktop: BTreeMap<String, String> =
            session.iter().map(|(name, value)| ((*name).to_owned(), (*value).to_owned())).collect();
        desktop.insert("SSH_AUTH_SOCK".into(), "/run/user/1000/keyring/ssh".into());
        let built = build_environment(&desktop, &[]);
        assert_eq!(built.receipt.withheld_names, ["SSH_AUTH_SOCK"]);
        let env: BTreeMap<_, _> = built.entries.into_iter().collect();
        for (name, value) in session {
            assert_eq!(env.get(name).map(String::as_str), Some(value), "{name}");
        }
    }

    #[test]
    fn the_allow_list_is_case_insensitive_like_windows_itself() {
        assert!(is_name_allowed("PATH"));
        assert!(is_name_allowed("path"));
        assert!(is_name_allowed(" Path "));
        assert!(!is_name_allowed("ANTHROPIC_API_KEY"));
        // A lowercase duplicate is admitted under its own name rather than
        // slipping past a case-sensitive comparison.
        let built = build_environment(&source(), &[]);
        let names: Vec<&str> = built
            .entries
            .iter()
            .map(|(name, _)| name.as_str())
            .collect();
        assert!(names.contains(&"path"));
    }

    #[test]
    fn an_undeclared_extra_is_refused_and_recorded_not_silently_dropped() {
        let built = build_environment(
            &source(),
            &["ANTHROPIC_API_KEY".to_owned(), "TEMP".to_owned()],
        );
        assert_eq!(built.receipt.refused_names, vec!["ANTHROPIC_API_KEY"]);
        let names: Vec<&str> = built
            .entries
            .iter()
            .map(|(name, _)| name.as_str())
            .collect();
        assert!(!names.contains(&"ANTHROPIC_API_KEY"));
    }

    #[test]
    fn the_terminal_type_is_authored_here_not_inherited() {
        let mut hostile = source();
        hostile.insert("TERM".into(), "dumb".into());
        let built = build_environment(&hostile, &[]);
        let env: BTreeMap<_, _> = built.entries.into_iter().collect();
        assert_eq!(env.get("TERM").map(String::as_str), Some("xterm-256color"));
        assert_eq!(env.get("COLORTERM").map(String::as_str), Some("truecolor"));
    }

    #[test]
    fn an_empty_source_yields_only_the_authored_overrides_never_an_inherited_env() {
        let built = build_environment(&BTreeMap::new(), &[]);
        let names: Vec<&str> = built
            .entries
            .iter()
            .map(|(name, _)| name.as_str())
            .collect();
        assert_eq!(names, ["COLORTERM", "TERM"]);
        assert!(built.receipt.allowed_names.is_empty());
    }
}
