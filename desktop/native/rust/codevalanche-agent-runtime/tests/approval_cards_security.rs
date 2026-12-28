//! Security audit 7 Nov 2026: what an approval card shows must cover what
//! Allow grants.
use codevalanche_agent_runtime::runtime::native_controls::{approval_response, codex_approval_card};
use serde_json::json;

const MORE_ACCESS: &str = "item/permissions/requestApproval";

/// Codex `item/permissions/requestApproval` asks to widen the turn's sandbox
/// (network, folders outside the project). Allow hands the requested blocks
/// back verbatim, so the card has to name them; it showed only "Allow more
/// access" and the cwd, and a network request hid write roots behind it.
#[test]
fn codex_more_access_card_names_every_grant_allow_returns() {
    let params = json!({"threadId":"t","turnId":"u","itemId":"i","reason":"Needs the shared folder",
        "permissions":{"network":{"enabled":true},
            "fileSystem":{"read":["C:\\Users\\me\\.ssh"],"write":["C:\\"]}}});
    let (scope, card) = codex_approval_card("codex", MORE_ACCESS, &params, &json!("C:\\ws"));
    assert_eq!(scope, "network");
    assert_eq!(card["title"], "Allow more access");
    let preview = card["commandPreview"].as_str().expect("the card must show the access Allow grants");
    assert_eq!(preview, "Network access\nRead C:\\Users\\me\\.ssh\nWrite C:\\");
    let granted = approval_response("codex", MORE_ACCESS, &params, "auto");
    assert_eq!(granted["permissions"]["fileSystem"], params["permissions"]["fileSystem"]);
    assert_eq!(granted["permissions"]["network"], params["permissions"]["network"]);
}

/// The newer entry list (`{path:{path|pattern|value}, access}`) reads the same
/// way as Node's `describeCodexPermissionsRequest`, duplicates once.
#[test]
fn codex_more_access_entries_are_listed_like_node() {
    let params = json!({"permissions":{"fileSystem":{"write":["/home/me"],"entries":[
        {"path":{"path":"/home/me"},"access":"write"},
        {"path":{"pattern":"/etc/**"},"access":"read"},
        {"path":{"value":"/srv"},"access":"deny"},
        {"path":{},"access":"write"}]}}});
    let (scope, card) = codex_approval_card("codex", MORE_ACCESS, &params, &json!("/ws"));
    assert_eq!(scope, "fs.write");
    assert_eq!(card["commandPreview"], "Write /home/me\nRead /etc/**\nDeny /srv");
}

/// A grant shape this build does not know is still shown, never granted unseen.
#[test]
fn codex_more_access_of_an_unknown_shape_is_shown_raw() {
    let params = json!({"permissions":{"fileSystem":{"mounts":[{"root":"D:\\"}]}}});
    let (_, card) = codex_approval_card("codex", MORE_ACCESS, &params, &json!("C:\\ws"));
    let preview = card["commandPreview"].as_str().expect("an unknown grant is still shown");
    assert!(preview.contains("D:\\\\"), "{preview}");
    let granted = approval_response("codex", MORE_ACCESS, &params, "auto");
    assert_eq!(granted["permissions"]["fileSystem"], params["permissions"]["fileSystem"]);
}

/// Command and file approvals keep their own preview.
#[test]
fn codex_command_card_keeps_the_command() {
    let params = json!({"command":"npm test","cwd":"C:\\ws\\app","availableDecisions":["accept","decline"]});
    let (scope, card) = codex_approval_card("codex", "item/commandExecution/requestApproval", &params, &json!("C:\\ws"));
    assert_eq!(scope, "terminal.exec");
    assert_eq!(card["commandPreview"], "npm test");
    assert_eq!(card["cwd"], "C:\\ws\\app");
    assert!(card.get("allowAlways").is_none());
}

/// Codex names some places by kind (`{type:"special",value:{kind:"root"}}` in
/// its app-server schema): the whole disk was granted with no line on the card
/// as soon as another folder was listed beside it.
#[test]
fn codex_more_access_card_names_the_special_places_it_grants() {
    let params = json!({"permissions":{"fileSystem":{"entries":[
        {"path":{"type":"path","path":"/a"},"access":"read"},
        {"path":{"type":"special","value":{"kind":"root"}},"access":"write"},
        {"path":{"type":"special","value":{"kind":"project_roots","subpath":"docs"}},"access":"write"}]}}});
    let (_, card) = codex_approval_card("codex", MORE_ACCESS, &params, &json!("/ws"));
    let preview = card["commandPreview"].as_str().unwrap();
    let lines: Vec<&str> = preview.lines().collect();
    assert_eq!(lines.len(), 3, "{preview}");
    assert_eq!(lines[..2], ["Read /a", "Write root"]);
    assert!(lines[2].starts_with("Write ") && lines[2].contains("project_roots") && lines[2].contains("docs"), "{preview}");
    let granted = approval_response("codex", MORE_ACCESS, &params, "auto");
    assert_eq!(granted["permissions"]["fileSystem"], params["permissions"]["fileSystem"]);
}

/// An access word this build does not know is not called "Read".
#[test]
fn codex_more_access_card_does_not_call_an_unknown_access_read() {
    let params = json!({"permissions":{"fileSystem":{"entries":[{"path":{"type":"path","path":"/a"},"access":"execute"}]}}});
    let (_, card) = codex_approval_card("codex", MORE_ACCESS, &params, &json!("/ws"));
    assert_eq!(card["commandPreview"], "execute /a");
}

/// A grant shown raw and cut says that it was cut.
#[test]
fn codex_more_access_card_says_when_it_is_cut() {
    let params = json!({"permissions":{"fileSystem":{"mounts":["x".repeat(4000)]}}});
    let (_, card) = codex_approval_card("codex", MORE_ACCESS, &params, &json!("/ws"));
    assert!(card["commandPreview"].as_str().unwrap().ends_with('…'));
}

/// A managed-network prompt (`networkApprovalContext`) asks for a host, with or
/// without a command: the card said only "Run command".
#[test]
fn codex_network_prompt_names_the_host() {
    let ask = |command: serde_json::Value| {
        let params = json!({"command":command,"cwd":"/ws","networkApprovalContext":{"host":"example.test","protocol":"https"}});
        codex_approval_card("codex", "item/commandExecution/requestApproval", &params, &json!("/ws")).1["commandPreview"].clone()
    };
    assert_eq!(ask(json!(null)), "Network access example.test (https)");
    assert_eq!(ask(json!("npm ci")), "Network access example.test (https)\nnpm ci");
}

/// Allow once hands back what was asked, for this turn; a switched-off network
/// is no access, on the card or in the grant.
#[test]
fn codex_more_access_grants_no_more_than_was_asked_and_shows_no_invented_access() {
    let files = json!({"read":["C:\\a"],"write":null});
    let params = json!({"permissions":{"network":null,"fileSystem":files}});
    assert_eq!(approval_response("codex", MORE_ACCESS, &params, "accept"), json!({"permissions":{"fileSystem":files},"scope":"turn"}));
    let none = json!({"permissions":{"network":{"enabled":false},"fileSystem":null}});
    let (_, card) = codex_approval_card("codex", MORE_ACCESS, &none, &json!("C:\\ws"));
    assert!(card.get("commandPreview").is_none(), "{card}");
}
