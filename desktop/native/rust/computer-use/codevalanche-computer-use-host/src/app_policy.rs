//! Lot G — G3 (SEC-05): ONE table of what an agent may do with an application.
//!
//! Before, two lists answered overlapping questions and disagreed: the control
//! tiers (`classify_application`, by executable) and the launch blocklist
//! (`is_blocked_launch_name`, by the name a person uses). Registry Editor could
//! not be opened, yet a window of it got the Full tier, and `launch_app`
//! consulted neither. Every question is now answered from the rows below:
//!
//! - the tier a window of the app gets (first row whose executable fragment
//!   matches wins; no row means Full);
//! - whether an agent may open it, by the name a person uses or by the
//!   executable of a running copy.
//!
//! An app that can never be controlled can never be opened either
//! (`denied_rows_are_never_opened`).

use codevalanche_computer_use_protocol::{ComputerUseError, ComputerUseErrorCode, ControlTier};

/// The refusal an agent reads when it asks to open an app it may not open.
pub(crate) fn refused_launch(name: &str) -> ComputerUseError {
    ComputerUseError::new(
        ComputerUseErrorCode::TargetDenied,
        format!("Codevalanche does not open {name} for an agent. Ask the user to open it if it is needed."),
        false,
    )
}

pub(crate) struct AppPolicyRow {
    /// Lower-case fragments of the executable's file name (`regedit.exe`).
    executables: &'static [&'static str],
    /// Lower-case fragments of the name a person would say (`registry editor`).
    names: &'static [&'static str],
    /// The most an agent may do with a window of this app.
    tier: ControlTier,
    /// Whether an agent may open the app at all.
    may_open: bool,
}

/// Blocked apps are Codevalanche itself (outside Full access), password
/// managers and system security or settings apps; everything else is full.
///
/// CU2-24n (Maintainer, 24 Nov 2026): other AI apps (Claude, ChatGPT/Codex,
/// Antigravity and the rest) are ordinary apps an agent may open, click and
/// type into when asked. Only Codevalanche's own window stays off limits, so
/// an agent can never press its own Allow.
pub(crate) const APP_POLICY: &[AppPolicyRow] = &[
    // Codevalanche itself.
    AppPolicyRow {
        executables: &["codevalanche"],
        names: &["codevalanche"],
        tier: ControlTier::Denied,
        may_open: false,
    },
    // Password managers and authenticators.
    AppPolicyRow {
        executables: &["1password", "bitwarden", "keepass", "lastpass", "dashlane", "authenticator"],
        names: &["1password", "bitwarden", "keepass", "lastpass", "dashlane", "authenticator"],
        tier: ControlTier::Denied,
        may_open: false,
    },
    // System security and credentials.
    AppPolicyRow {
        executables: &[
            "securityhealth",
            "sechealthui",
            "msmpeng",
            "consent.exe",
            "credentialuibroker",
            "lockapp",
            "logonui",
        ],
        names: &["windows security", "credential"],
        tier: ControlTier::Denied,
        may_open: false,
    },
    // A Store app's window belongs to ApplicationFrameHost.exe, whatever app
    // it frames. The Windows backend judges such a window by the app it
    // frames (CU-24n: Calculator is Full, Settings and Windows Security stay
    // Denied through their own rows). This row is the fallback for a frame
    // whose app cannot be read, for example while Windows has it suspended.
    AppPolicyRow {
        executables: &["applicationframehost"],
        names: &[],
        tier: ControlTier::Denied,
        may_open: false,
    },
    // System settings.
    AppPolicyRow {
        executables: &["systemsettings", "regedit", "control.exe"],
        names: &["settings", "registry editor", "regedit", "control panel", "uninstall"],
        tier: ControlTier::Denied,
        may_open: false,
    },
    // CU3-26n (Maintainer, 26 Nov 2026: "TOT ce îi cer"): browsers, terminals and
    // code editors used to be view only or click only, so an agent could not
    // even close Chrome. They are ordinary apps now, like Calculator or File
    // Explorer: an agent opens them, clicks and types in them when asked.
];

/// CU2-24n: whether this executable is refused only because it is
/// Codevalanche itself (the row a Full access run may pass), and not because
/// of any other row.
pub(crate) fn is_codevalanche_only(executable_name: &str) -> bool {
    codevalanche_computer_use_protocol::is_codevalanche_itself(executable_name)
        && row_for_executable(executable_name).is_some_and(|row| row.executables.contains(&"codevalanche"))
}

fn row_for_executable(executable_name: &str) -> Option<&'static AppPolicyRow> {
    let name = executable_name.to_ascii_lowercase();
    APP_POLICY
        .iter()
        .find(|row| row.executables.iter().any(|token| name.contains(token)))
}

/// The tier a window of this executable gets (the Windows backend asks by executable).
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn tier_for_executable(executable_name: &str) -> ControlTier {
    row_for_executable(executable_name).map_or(ControlTier::Full, |row| row.tier)
}

/// Whether an agent may open an app by the name a person uses (a Start menu
/// entry), matched against the names and the executables of every row.
pub(crate) fn may_open_by_name(name: &str) -> bool {
    let name = name.to_lowercase();
    !APP_POLICY.iter().any(|row| {
        !row.may_open
            && (row.names.iter().any(|token| name.contains(token))
                || row.executables.iter().any(|token| name.contains(token)))
    })
}

/// Whether an agent may start another copy of a running app, by its
/// executable's file name (and the name it is shown under).
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn may_open_executable(executable_name: &str, display_name: &str) -> bool {
    row_for_executable(executable_name).is_none_or(|row| row.may_open)
        && tier_for_executable(executable_name) != ControlTier::Denied
        && may_open_by_name(display_name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn denied_rows_are_never_opened() {
        for row in APP_POLICY {
            if row.tier == ControlTier::Denied {
                assert!(!row.may_open, "{:?} is never controlled, so it is never opened", row.executables);
            }
        }
    }

    #[test]
    fn every_row_answers_for_its_own_executables() {
        // No earlier row shadows a later one: each fragment reaches its own tier.
        for row in APP_POLICY {
            for token in row.executables {
                assert_eq!(tier_for_executable(token), row.tier, "{token}");
            }
        }
    }

    #[test]
    fn every_name_an_agent_may_not_open_is_refused_by_executable_too() {
        for (executable, display) in [
            ("regedit.exe", "regedit.exe"),
            ("SystemSettings.exe", "SystemSettings.exe"),
            ("control.exe", "control.exe"),
            ("1Password.exe", "1Password.exe"),
            ("Codevalanche.exe", "Codevalanche.exe"),
        ] {
            assert!(!may_open_executable(executable, display), "{executable}");
        }
        for executable in [
            "Notepad.exe", "mspaint.exe", "msedge.exe", "chrome.exe", "Code.exe", "EXCEL.EXE",
            "explorer.exe", "powershell.exe", "cmd.exe", "WindowsTerminal.exe",
        ] {
            assert!(may_open_executable(executable, executable), "{executable}");
        }
    }

    /// CU2-24n: an agent may open and fully drive other AI apps; only
    /// Codevalanche itself stays refused.
    #[test]
    fn other_ai_apps_are_ordinary_apps_and_only_codevalanche_is_refused() {
        for executable in ["Claude.exe", "ChatGPT.exe", "Codex.exe", "Antigravity.exe"] {
            assert_eq!(tier_for_executable(executable), ControlTier::Full, "{executable}");
            assert!(may_open_executable(executable, executable), "{executable}");
        }
        for name in ["Claude", "ChatGPT", "Codex", "Antigravity"] {
            assert!(may_open_by_name(name), "{name}");
        }
        assert_eq!(tier_for_executable("Codevalanche.exe"), ControlTier::Denied);
        assert!(!may_open_by_name("Codevalanche"));
    }

    #[test]
    fn only_codevalanche_itself_is_lifted_by_full_access() {
        assert!(is_codevalanche_only("Codevalanche.exe"));
        for executable in ["1Password.exe", "SystemSettings.exe", "SecHealthUI.exe", "regedit.exe", "Notepad.exe"] {
            assert!(!is_codevalanche_only(executable), "{executable}");
        }
    }

    /// Security audit 7 Nov 2026: a Store app's top-level window belongs to
    /// ApplicationFrameHost.exe, not to the app it frames. Settings and Windows
    /// Security are such apps, so their Denied rows never matched a real window
    /// and the frame fell through to Full.
    #[test]
    fn a_store_app_frame_is_never_controlled_because_its_app_is_unknown() {
        assert_eq!(tier_for_executable("ApplicationFrameHost.exe"), ControlTier::Denied);
        assert!(!may_open_executable("ApplicationFrameHost.exe", "Calculator"));
    }

    /// CU3-26n (Maintainer, 26 Nov 2026): an agent does everything it is asked on
    /// the PC. Browsers, terminals, code editors and File Explorer are fully
    /// controllable and may be opened; only the Denied rows stay refused.
    #[test]
    fn browsers_terminals_and_editors_are_ordinary_apps() {
        for exe in [
            "chrome.exe", "msedge.exe", "firefox.exe", "explorer.exe", "WindowsTerminal.exe",
            "powershell.exe", "cmd.exe", "wsl.exe", "bash.exe", "Code.exe", "idea64.exe",
        ] {
            assert_eq!(tier_for_executable(exe), ControlTier::Full, "{exe}");
            assert!(may_open_executable(exe, exe), "{exe}");
        }
        for name in ["Google Chrome", "File Explorer", "Terminal", "PowerShell", "Command Prompt", "Git Bash", "Visual Studio Code"] {
            assert!(may_open_by_name(name), "{name}");
        }
        for name in ["Settings", "Windows Security", "1Password", "Registry Editor"] {
            assert!(!may_open_by_name(name), "{name}");
        }
    }
}
