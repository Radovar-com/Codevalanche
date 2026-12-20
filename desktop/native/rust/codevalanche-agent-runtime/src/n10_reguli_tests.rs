//! n10 poarta finală (integrator, 15 Nov 2026): guards for Maintainer's rules that
//! had no test of their own. The module name carries the integrator's
//! `n10_reguli_` prefix and each test the `n10_maintainer_rules_` one, so
//! `scripts/maintainer-rules-check.ps1` (filter `n10_maintainer_rules`) runs them too.
//! Here: a new repository and its settings (REGULI-MAINTAINER-ACOPERIRE row 14).

use std::path::{Path, PathBuf};

use codevalanche_projects::claude_trust::{self, TrustState};
use serde_json::json;

fn args(trusted: bool) -> Vec<String> {
    codevalanche_claude_adapter::build_args(&json!({"model": "m", "permissionMode": "bypassPermissions", "repositorySettingsTrusted": trusted})).unwrap()
}

fn sources(args: &[String]) -> String {
    args.windows(2).find(|w| w[0] == "--setting-sources").map(|w| w[1].clone()).unwrap_or_default()
}

fn hooks_off(args: &[String]) -> bool {
    args.windows(2).any(|w| w[0] == "--settings" && w[1].contains("\"disableAllHooks\":true"))
}

/// Rule: a new repository loads its own Claude settings (and hooks) only
/// after the owner said "I trust it", once per folder; until then Claude
/// Code runs on the owner's own settings. A checkout inside the folder
/// follows the folder's answer; a decline stays a decline.
#[test]
fn n10_maintainer_rules_a_new_repository_loads_its_settings_only_after_trust() {
    let temp = tempfile::tempdir().unwrap();
    let profile = temp.path().join("profile");
    let repo = temp.path().join("new-repo");
    std::fs::create_dir_all(repo.join(".claude")).unwrap();
    std::fs::write(repo.join(".claude/settings.json"), r#"{"hooks":{"SessionStart":[]}}"#).unwrap();
    let checkout = repo.join("agents").join("worker-1");
    std::fs::create_dir_all(&checkout).unwrap();
    let (profile, root, inner) = (profile.to_str().unwrap(), repo.to_str().unwrap(), checkout.to_str().unwrap());

    assert_eq!(claude_trust::read_state(root, Some(root), Some(profile)), TrustState::Unknown, "nobody answered yet");
    let untrusted = args(false);
    assert_eq!(sources(&untrusted), "user", "before trust only the owner's own settings: {untrusted:?}");
    // n10-NATIV audit V4: the folder's hooks are held by the sources above;
    // the owner's own hooks (~/.claude) stay on, as in the CLI.
    assert!(!hooks_off(&untrusted), "the owner's own hooks are not switched off: {untrusted:?}");

    assert_eq!(claude_trust::write(root, true, Some(profile), "2026-11-15T12:00:00.000Z")["state"], "trusted");
    assert_eq!(claude_trust::read_state(root, Some(root), Some(profile)), TrustState::Trusted, "asked once: the answer stays");
    assert_eq!(claude_trust::read_state(inner, Some(root), Some(profile)), TrustState::Trusted, "an agent's checkout inside follows it");
    let trusted = args(true);
    assert_eq!(sources(&trusted), "user,project,local", "{trusted:?}");
    assert!(!hooks_off(&trusted), "the CLI runs the folder's hooks, as on its own: {trusted:?}");

    claude_trust::write(root, false, Some(profile), "2026-11-15T12:01:00.000Z");
    assert_eq!(claude_trust::read_state(root, Some(root), Some(profile)), TrustState::Declined);
    assert_eq!(sources(&args(false)), "user");
}

/// Rule (the same row): the app adds no trust gate of its own. The
/// per-run "Folder trust" card that held a run until answered was retired
/// on 3 Nov 2026; nothing in the runtime may call it again, so a run starts
/// at once in an untrusted folder, on the owner's settings, as above.
#[test]
fn n10_maintainer_rules_no_extra_trust_card_holds_a_run() {
    fn rust_files(dir: &Path, out: &mut Vec<PathBuf>) {
        for entry in std::fs::read_dir(dir).unwrap().flatten() {
            let path = entry.path();
            if path.is_dir() {
                rust_files(&path, out);
            } else if path.extension().is_some_and(|e| e == "rs") {
                out.push(path);
            }
        }
    }
    let mut files = vec![];
    rust_files(&Path::new(env!("CARGO_MANIFEST_DIR")).join("src"), &mut files);
    assert!(files.len() > 20, "the runtime's sources were read");
    let callers: Vec<String> = files
        .iter()
        .filter(|f| !f.ends_with("claude_repository_trust.rs") && !f.ends_with("n10_reguli_tests.rs"))
        .filter(|f| {
            let text = std::fs::read_to_string(f).unwrap_or_default();
            text.contains(".claude_repository_trust(") || text.contains("ask_repository_trust(")
        })
        .map(|f| f.display().to_string())
        .collect();
    assert!(callers.is_empty(), "the per-run trust card is called again: {callers:?}");
}
