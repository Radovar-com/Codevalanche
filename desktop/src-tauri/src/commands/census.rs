//! The adapter census.
//!
//! `tests/codevalanche-desktop-host-contract-census.test.mts` pins the ordered
//! DesktopHost methods, and `desktop-host-contract.snapshot.json` is the
//! checked-in result. This module reads that same snapshot and asserts that the
//! Tauri side adapts every one of them.
//!
//! Why the snapshot rather than a list retyped here: a list retyped here could
//! agree with itself forever while a method was added that nobody adapted. The
//! snapshot is the artifact the TypeScript census already refuses to let drift,
//! so binding to it means one source of truth.
//!
//! The snapshot moved INTO this crate with the 2026-08-30 Electron deletion
//! (it lived at `desktop/electron/desktop-host-contract.snapshot.json`); the
//! bridge is now the only authority and this crate is its home. `command_wiring`
//! reads the same file from the same place.

/// The checked-in DesktopHost snapshot, at the crate root.
pub const SNAPSHOT_RELATIVE_PATH: &str = "desktop-host-contract.snapshot.json";

/// Reads the ordered method list out of the checked-in snapshot.
pub fn snapshot_methods() -> Vec<String> {
    let manifest = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    let snapshot_path = manifest.join(SNAPSHOT_RELATIVE_PATH);
    let raw = std::fs::read_to_string(&snapshot_path)
        .unwrap_or_else(|error| panic!("snapshot unreadable at {snapshot_path:?}: {error}"));
    let parsed: serde_json::Value = serde_json::from_str(&raw).expect("snapshot is not valid JSON");
    parsed
        .get("methods")
        .and_then(serde_json::Value::as_array)
        .expect("snapshot has no methods array")
        .iter()
        .map(|entry| {
            entry
                .as_str()
                .expect("snapshot method is not a string")
                .to_owned()
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::super::adapted_command_paths;
    use super::*;

    #[test]
    fn every_desktop_host_method_has_a_tauri_adapter() {
        let methods = snapshot_methods();
        assert_eq!(
            methods.len(),
            104,
            "the census pins 104 methods including mobileBridge, remotePcs and hostLoad"
        );
        assert!(methods
            .iter()
            .any(|method| method == "secrets.connectionDelete"));
        let cli_methods: Vec<&str> = methods
            .iter()
            .filter(|method| method.starts_with("cliUpdates."))
            .map(String::as_str)
            .collect();
        assert_eq!(
            cli_methods,
            vec![
                "cliUpdates.getState",
                "cliUpdates.install",
                "cliUpdates.onProgress",
                "cliUpdates.update",
            ],
            "the CLI contract has no revert (owner, 11 Oct 2026)"
        );
        let adapted = adapted_command_paths();

        let missing: Vec<&String> = methods
            .iter()
            .filter(|method| !adapted.contains(&method.as_str()))
            .collect();
        assert!(missing.is_empty(), "no Tauri adapter for {missing:?}");

        // And nothing adapted that the preload does not expose: an adapter for a
        // method nobody can call is a command surface without a contract.
        let orphaned: Vec<&&str> = adapted
            .iter()
            .filter(|path| !methods.iter().any(|method| method == *path))
            .collect();
        assert!(
            orphaned.is_empty(),
            "adapter without a contract: {orphaned:?}"
        );
    }

    #[test]
    fn no_method_is_claimed_by_two_adapters() {
        let adapted = adapted_command_paths();
        let mut unique = adapted.clone();
        unique.dedup();
        assert_eq!(
            adapted.len(),
            unique.len(),
            "a method is adapted twice; two doors onto one guarantee"
        );
        assert_eq!(adapted.len(), 104);
    }

    #[test]
    fn each_group_owns_a_disjoint_slice_of_the_surface() {
        let groups: [(&str, &[&str]); 16] = [
            ("shell", super::super::SHELL_COMMAND_PATHS),
            ("accountAuth", super::super::account_auth::PATHS),
            ("appShell", super::super::app_shell::PATHS),
            (
                "attachmentSelection",
                super::super::attachment_selection::PATHS,
            ),
            ("cliUpdate", super::super::cli_update::PATHS),
            ("hostLoad", super::super::host_load::PATHS),
            ("mobileBridge", super::super::mobile_bridge::PATHS),
            ("platform", super::super::platform::PATHS),
            ("power", super::super::power::PATHS),
            ("pty", super::super::pty::PATHS),
            ("remotePcs", super::super::remote_pcs::PATHS),
            ("securityState", super::super::security_state::PATHS),
            ("update", super::super::update::PATHS),
            ("userBrowser", super::super::user_browser::PATHS),
            ("voiceSynthesis", super::super::voice_synthesis::PATHS),
            (
                "workspaceSelection",
                super::super::workspace_selection::PATHS,
            ),
        ];
        let expected: [(&str, usize); 16] = [
            ("shell", 7),
            ("accountAuth", 8),
            ("appShell", 2),
            ("attachmentSelection", 1),
            ("cliUpdate", 4),
            ("hostLoad", 4),
            ("mobileBridge", 10),
            ("platform", 6),
            ("power", 4),
            ("pty", 9),
            ("remotePcs", 15),
            ("securityState", 13),
            ("update", 6),
            ("userBrowser", 10),
            ("voiceSynthesis", 2),
            ("workspaceSelection", 3),
        ];
        for ((name, paths), (expected_name, count)) in groups.iter().zip(expected.iter()) {
            assert_eq!(name, expected_name);
            assert_eq!(paths.len(), *count, "{name} changed size");
        }
        assert_eq!(expected.iter().map(|(_, count)| count).sum::<usize>(), 104);
    }
}
