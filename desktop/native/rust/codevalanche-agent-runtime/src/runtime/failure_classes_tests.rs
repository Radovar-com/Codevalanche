//! n10 A2 step 2 (K9.1): red until the table is written.
use super::*;
use std::collections::BTreeSet;

/// The runtime's error enumeration: every literal code the runtime raises
/// (`fail("…")`, `refusal("…")`, `AgentError::new(_, "…"`, `failure: Some("…"`,
/// `Err("…"`), read from its own sources. Test code is not read: neither the
/// items behind `#[cfg(test)]`, nor the files of modules declared behind it.
fn runtime_error_codes() -> BTreeSet<String> {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut files = vec![root];
    let mut codes = BTreeSet::new();
    let mut sources = Vec::new();
    let mut test_modules = BTreeSet::new();
    while let Some(path) = files.pop() {
        let Ok(entries) = std::fs::read_dir(&path) else { continue };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                files.push(path);
                continue;
            }
            let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
            if !name.ends_with(".rs") || name.ends_with("_tests.rs") {
                continue;
            }
            let Ok(source) = std::fs::read_to_string(&path) else { continue };
            let (shipped, modules) = without_test_items(&source.replace('\r', ""));
            let children = match name {
                "mod.rs" | "lib.rs" | "main.rs" => path.with_file_name(""),
                _ => path.with_extension(""),
            };
            for module in modules {
                test_modules.insert(children.join(format!("{module}.rs")));
                test_modules.insert(children.join(module).join("mod.rs"));
            }
            sources.push((path, shipped));
        }
    }
    for (path, source) in sources {
        if !test_modules.contains(&path) {
            for opener in ["fail(\"", "refusal(\"", "failure: Some(\"", "Err(\""] {
                for (at, _) in source.match_indices(opener) {
                    push_code(&source[at + opener.len()..], &mut codes);
                }
            }
            for (at, _) in source.match_indices("AgentError::new(") {
                let rest = &source[at..];
                if let Some(quote) = rest.find('"').filter(|q| !rest[..*q].contains(')')) {
                    push_code(&rest[quote + 1..], &mut codes);
                }
            }
        }
    }
    codes
}

/// The source without its top-level `#[cfg(test)]` items, and the names of the
/// modules declared by them (`mod name;`), whose files hold only test code.
fn without_test_items(source: &str) -> (String, Vec<String>) {
    let mut shipped = String::new();
    let mut modules = Vec::new();
    let mut lines = source.lines();
    while let Some(line) = lines.next() {
        if line != "#[cfg(test)]" {
            shipped.push_str(line);
            shipped.push('\n');
            continue;
        }
        // The item is one whole line, or runs to its closing bracket at column 0.
        let Some(first) = lines.find(|line| !line.starts_with("#[") && !line.starts_with("//")) else { break };
        if let Some((_, name)) = first.strip_suffix(';').and_then(|line| line.split_once("mod ")) {
            modules.push(name.to_owned());
        }
        let count = |brackets: &[char]| first.matches(brackets).count();
        if count(&['{', '(', '[']) != count(&['}', ')', ']']) {
            lines.find(|line| line.starts_with(['}', ')', ']']) && !line.ends_with('{'));
        }
    }
    (shipped, modules)
}

fn push_code(rest: &str, codes: &mut BTreeSet<String>) {
    let Some(end) = rest.find('"') else { return };
    let code = &rest[..end];
    let shaped = code.contains('_')
        && code.starts_with(|c: char| c.is_ascii_lowercase())
        && code.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_');
    if shaped {
        codes.insert(code.to_owned());
    }
}

#[test]
fn n10_a2_02_every_runtime_error_code_has_one_class_in_the_table() {
    let codes = runtime_error_codes();
    assert!(codes.len() > 100, "the enumeration reads the runtime's errors ({} found)", codes.len());
    let missing: Vec<_> = codes.iter().filter(|code| class_of(code).is_none()).collect();
    assert!(missing.is_empty(), "{} codes have no class: {missing:?}", missing.len());
}

/// A code the runtime ships stays read wherever test code stands around it.
#[test]
fn n10_a2_02_only_test_code_is_left_out_of_the_enumeration() {
    let source = concat!(
        "fn a() { fail(\"one\") }\n#[cfg(test)]\nmod samples;\n",
        "#[cfg(test)]\npub(super) fn seam(\n    a: u8,\n) -> u8 {\n    fail(\"seam\")\n}\n",
        "fn b() {\n    #[cfg(test)]\n    seam();\n    fail(\"two\")\n}\n",
        "#[cfg(test)]\nuse x::{y, z};\nfn c() { fail(\"three\") }\n",
        "#[cfg(test)]\n#[path = \"c_tests.rs\"]\nmod tests;\nfn d() { fail(\"four\") }\n",
    );
    let (shipped, modules) = without_test_items(source);
    assert_eq!(modules, ["samples", "tests"]);
    assert!(["one", "two", "three", "four"].iter().all(|code| shipped.contains(&format!("\"{code}\""))), "{shipped}");
    assert!(!shipped.contains("\"seam\""), "{shipped}");
}

#[test]
fn n10_a2_02_the_table_names_each_code_once_and_only_codes_the_runtime_has() {
    // Some codes are raised indirectly (`return "…"`, `Some("….into())`),
    // which the enumeration above does not read: the table may hold them, as
    // long as the runtime's sources name them (no typo, no invented code).
    let sources = runtime_sources();
    let mut seen = BTreeSet::new();
    for (code, _) in TABLE {
        assert!(seen.insert(*code), "{code} is in the table twice");
        assert!(sources.contains(&format!("\"{code}\"")), "{code} is in the table but the runtime never names it");
    }
}

/// Every non-test runtime source, joined.
fn runtime_sources() -> String {
    let mut all = String::new();
    let mut files = vec![std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src")];
    while let Some(path) = files.pop() {
        let Ok(entries) = std::fs::read_dir(&path) else { continue };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                files.push(path);
            } else if path.extension().is_some_and(|e| e == "rs") && !path.to_string_lossy().ends_with("_tests.rs") {
                all.push_str(&std::fs::read_to_string(&path).unwrap_or_default());
            }
        }
    }
    all
}

#[test]
fn n10_a2_02_the_classes_follow_k9_1() {
    use FailureClass::*;
    for (code, class) in [
        // Signed out, or the account changed (M0-8).
        ("native_account_credentials_stale", Safe),
        ("acp_authentication_required", Safe),
        // Wrong configuration.
        ("codex_mcp_private_config_invalid", Safe),
        // A model that is not available.
        ("muse_model_unavailable", Safe),
        // A resumed project session rejected its requested access.
        ("msp_session_unconfirmed", Safe),
        // Stop, a busy CLI and an unresolved journal owner cannot authorize a restart.
        ("msp_cancelled", Safe),
        ("cli_update_cli_in_use", Safe),
        ("run_recovery_pending", Safe),
        // A bad frame may follow an accepted command. Never replay it.
        ("pi_frame_too_large", Safe),
        ("pi_invalid_frame", Safe),
        ("pi_invalid_utf8", Safe),
        // Network and timeouts.
        ("provider_timeout", Transient),
        ("pi_request_timeout", Transient),
        // The app went away under the run.
        ("actor_completion_lost", Transient),
        // A provider's usage limit: a pause, never a restart.
        ("claude_cli_rate_limited", Limit),
        ("codex_cli_rate_limited", Limit),
        ("subscription_quota_exhausted", Limit),
        // RV3 F2: a budget the owner set does not reset with time; waiting
        // and starting again every 30 minutes would loop for ever.
        ("run_budget_exhausted", Safe),
        ("workspace_budget_exhausted", Safe),
        // RV3 F3: also what the runtime says after a Stop was requested
        // (claude_filing, execution): never a restart.
        ("claude_cli_turn_cancelled_or_timed_out", Safe),
    ] {
        assert_eq!(class_of(code), Some(class), "{code}");
        assert_eq!(class_of(&format!("{code}: with its detail")), Some(class), "{code} with a detail");
    }
}

#[test]
fn search_step_projection_failure_never_restarts_the_provider() {
    assert_eq!(class_of("run_steps_fold_failed: Invalid time value"), Some(FailureClass::Safe));
}

#[test]
fn n10_a2_02_an_unknown_code_is_unclassified() {
    assert_eq!(code_of("never_raised_code: detail"), "never_raised_code");
    assert_eq!(class_of("never_raised_code"), None);
}

/// A Claude answer the run journal did not take whole, and a checker that must
/// run read-only on Codex: neither is cut off from outside, so neither restarts.
#[test]
fn an_incomplete_result_commit_and_a_verifier_off_codex_are_safe() {
    assert_eq!(class_of("claude_result_commit_incomplete"), Some(FailureClass::Safe));
    assert_eq!(class_of("verifier_read_only_unavailable"), Some(FailureClass::Safe));
}
