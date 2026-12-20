//! n10 NATIV / B2-curat (Maintainer, 15 Nov 2026: delete, don't switch off behind a
//! flag): the git guard, the owner's push/publish `ask` rules, the Stop sweep
//! and the read of the person's Claude config for MCP `ask` rules are gone
//! from the code that ships, not left in it off.
use std::path::{Path, PathBuf};

fn rust_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().to_path_buf()
}

/// Shipped source of a file: everything but its `#[cfg(test)]` items (a
/// `mod x;` line, or a block up to its closing brace).
fn shipped(path: &Path) -> String {
    let text = std::fs::read_to_string(path).unwrap_or_default();
    let mut out = String::new();
    let mut lines = text.lines();
    while let Some(line) = lines.next() {
        if line.trim() != "#[cfg(test)]" {
            out.push_str(line);
            out.push('\n');
            continue;
        }
        let mut depth = 0i32;
        let mut opened = false;
        for item in lines.by_ref() {
            depth += item.matches('{').count() as i32 - item.matches('}').count() as i32;
            opened |= item.contains('{');
            if (opened && depth <= 0) || (!opened && item.trim_end().ends_with(';')) {
                break;
            }
        }
    }
    out
}

fn sources(dir: &Path, out: &mut Vec<PathBuf>) {
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let path = entry.path();
        if path.is_dir() {
            sources(&path, out);
        } else if path.extension().is_some_and(|e| e == "rs") {
            out.push(path);
        }
    }
}

#[test]
fn n10_nativ_b2_curat_the_apps_own_git_and_stop_gates_are_deleted_not_left_off() {
    let root = rust_root();
    let crates = ["codevalanche-agent-runtime", "codevalanche-agent-process", "codevalanche-claude-adapter", "codevalanche-deepseek-launcher"];
    let forbidden = [
        "NATIVE_STOP",
        "OWNER_APPROVAL_RULES",
        "mcp_ask_rule",
        "mcpAskServers",
        "PUSH_BLOCKED_TRANSPORT",
        "pushInsteadOf",
        "git_guard_dir",
        "put_git_guard_first",
        "GIT_GUARD_DIR",
        "codevalanche-git-guard",
        "Sweep::End",
    ];
    let mut found = Vec::new();
    for krate in crates {
        let mut files = Vec::new();
        sources(&root.join(krate).join("src"), &mut files);
        files.push(root.join(krate).join("Cargo.toml"));
        for file in files {
            let text = if file.extension().is_some_and(|e| e == "toml") { std::fs::read_to_string(&file).unwrap_or_default() } else { shipped(&file) };
            for word in forbidden {
                if text.contains(word) {
                    found.push(format!("{}: {word}", file.strip_prefix(&root).unwrap().display()));
                }
            }
        }
    }
    assert!(found.is_empty(), "B2-curat: porțile aplicației se șterg, nu rămân oprite în cod:\n{}", found.join("\n"));
    for gone in ["codevalanche-agent-process/src/bin/codevalanche-git-guard.rs", "codevalanche-agent-process/src/git_gate.rs", "codevalanche-agent-process/tests/n10_s3_git_guard.rs"] {
        assert!(!root.join(gone).exists(), "B2-curat: paznicul de git e șters: {gone}");
    }
}

/// B2-curat 0002: the owner-only push and publish card (`NATIVE_PUSH` kept it
/// off), its git and registry target code, the push plan only the git guard
/// read, and the read of the person's Claude config for MCP `ask` rules are
/// deleted.
#[test]
fn n10_nativ_b2_curat_0002_the_owner_push_card_and_its_targets_are_deleted() {
    let root = rust_root();
    let checks: [(&str, &[&str]); 3] = [
        ("codevalanche-agent-runtime/src/runtime/owner_push.rs", &["NATIVE_PUSH", "const PUBLISH", "fn push_target", "fn publish_target", "fn refused_before_card", "PACKAGE_PUBLISH_REFUSED", "fn needs_owner", "fn moved_reason", "claude_configured_mcp_servers"]),
        ("codevalanche-claude-adapter/src/launch.rs", &["fn mcp_server_names", "ALL_MCP_SERVERS"]),
        ("codevalanche-agent-process/src/lib.rs", &["pub mod push_plan"]),
    ];
    let mut found = Vec::new();
    for (file, words) in checks {
        let text = shipped(&root.join(file));
        found.extend(words.iter().filter(|w| text.contains(**w)).map(|w| format!("{file}: {w}")));
    }
    assert!(found.is_empty(), "B2-curat 0002: cardul de push al proprietarului se șterge, nu rămâne oprit:\n{}", found.join("\n"));
    assert!(!root.join("codevalanche-agent-process/src/push_plan.rs").exists(), "B2-curat 0002: planul de push al paznicului e șters");
}

/// B2-curat 0003 (part one, independent of B1-curat): no agent process gets
/// the git guard's channel address and token any more (only the deleted
/// guard read them), and the deleted "target moved" answer has no class row.
#[test]
fn n10_nativ_b2_curat_0003_no_agent_gets_the_guards_channel_and_no_dead_class_row() {
    let root = rust_root();
    let checks: [(&str, &[&str]); 3] = [
        ("codevalanche-agent-runtime/src/fn2_adapter.rs", &[".environment()"]),
        ("codevalanche-agent-process/src/approval.rs", &["CODEVALANCHE_GIT_GUARD_CHANNEL", "CODEVALANCHE_GIT_GUARD_TOKEN", "pub fn environment"]),
        ("codevalanche-agent-runtime/src/runtime/failure_classes.rs", &["native_approval_target_changed"]),
    ];
    let mut found = Vec::new();
    for (file, words) in checks {
        let text = shipped(&root.join(file));
        found.extend(words.iter().filter(|w| text.contains(**w)).map(|w| format!("{file}: {w}")));
    }
    assert!(found.is_empty(), "B2-curat 0003: canalul paznicului nu mai ajunge la agenți:\n{}", found.join("\n"));
}

/// B2-curat 0003b (after B1-curat): the git guard's channel (a local listener
/// with no client left), the owner's push card the guard asked for (its
/// requests, the "approval_answer" route and the page's card) and the
/// owner-card plumbing behind the deleted app gate (`ownerApproval`, the
/// owner's yes on a harness command and the waits for its result) are
/// deleted. What stays: the journal of an app tool's own yes (K7.12) and the
/// card of an action of unknown outcome.
#[test]
fn n10_nativ_b2_curat_0003b_the_guards_channel_and_the_owner_push_card_are_deleted() {
    let root = rust_root();
    let app = root.join("../../..");
    assert!(!root.join("codevalanche-agent-runtime/src/runtime/owner_push.rs").exists(), "B2-curat 0003b: owner_push.rs (cardul proprietarului) e șters");
    let checks: [(&str, &[&str]); 7] = [
        ("codevalanche-agent-process/src/approval.rs", &["TcpListener", "TcpStream", "fn serve", "pub fn call", "pub fn consume", "pub fn report", "pub fn request", "OwnerRequest", "RequestSink", "pub fn address", "ApprovalChannel"]),
        ("codevalanche-agent-runtime/src/runtime/mod.rs", &["mod owner_push"]),
        ("codevalanche-agent-runtime/src/runtime/controls.rs", &["owner_answer", "owner_yes_action", "record_owner_yes", "note_codex_mcp_no"]),
        ("codevalanche-agent-runtime/src/runtime/execution.rs", &["take_tool_results", "take_codex_mcp_result", "owner_card", "app_may_allow"]),
        ("../../src-tauri/src/native_composition/missions_approvals.rs", &["OwnerRequest", "fn record_request", "fn open_requests", "fn owner_answers", "fn requests_stream", "ApprovalChannel"]),
        ("../../src-tauri/src/native_route_extensions/missions.rs", &["\"approval_answer\"", "open_requests"]),
        ("../../src-tauri/src/native_composition/missions.rs", &["owner_answers"]),
    ];
    let mut found = Vec::new();
    for (file, words) in checks {
        let text = shipped(&root.join(file));
        assert!(!text.is_empty() || !root.join(file).exists(), "{file}");
        found.extend(words.iter().filter(|w| text.contains(**w)).map(|w| format!("{file}: {w}")));
    }
    for (file, words) in [
        ("app/studio/_components/CodevalancheStudioSidebarDecisions.tsx", &["approval_answer", "codevalancheStudioOwnerApprovalCards"][..]),
        ("lib/projects/codevalancheProjectsErrors.ts", &["approval_request_closed"][..]),
    ] {
        let text = std::fs::read_to_string(app.join(file)).unwrap_or_default();
        found.extend(words.iter().filter(|w| text.contains(**w)).map(|w| format!("{file}: {w}")));
    }
    assert!(found.is_empty(), "B2-curat 0003b: canalul paznicului și cardul de push al aplicației se șterg, nu rămân oprite:\n{}", found.join("\n"));
}
