//! Item 23 (`deepLinks`): `codevalanche://` links.
//!
//! THE VOCABULARY, CLOSED:
//!
//! | link | does |
//! |---|---|
//! | `codevalanche://open` (also `codevalanche:`, `…//signed-in`, `…//auth`) | brings the app forward |
//! | `codevalanche://new` | a new conversation in the project on screen |
//! | `codevalanche://project/<workspaceId>` | opens that project |
//! | `codevalanche://conversation/<workspaceId>/<conversationId>` | opens that conversation |
//! | `codevalanche://open?workspaceId=…[&conversationId=…]` | the same two, as a query |
//!
//! Anything else only brings the app forward. Ids follow the notification
//! router's rule (`[A-Za-z0-9_.:-]`, 1–160), and the Studio href is built by
//! the same encoder the notifications use
//! (`commands::authorities::app_shell::studio_href`). A link can therefore
//! choose WHICH Studio page is on screen and nothing else: it cannot start a
//! run, carry text into a composer, reach another origin or name a file.
//!
//! THE RETURN FROM THE WEBSITE. Sign-in does not come back through a link: it
//! comes back through the loopback callback (RFC 8252), which keeps the
//! authorization code out of every URL a browser or another application can
//! see. What the site's "you are signed in" page can do is offer
//! `codevalanche://signed-in`, which brings the app forward and carries no
//! credential at all.
//!
//! HOW A LINK ARRIVES. Windows starts `Codevalanche.exe "<link>"`. If the app
//! is not running, that IS the launch, and the link waits in the Studio inbox
//! until the Studio has loaded. If it is, the single-instance plugin hands the
//! arguments to the running instance and exits.

use tauri::{AppHandle, Runtime};

use super::studio_inbox::{deliver, InboxMessage};

mod launch_arguments;
pub use launch_arguments::{collect_launch_arguments, find_in_arguments, is_deep_link, SCHEME};
const MAX_LINK_LENGTH: usize = 2048;
const MAX_ID_LENGTH: usize = 160;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeepLink {
    Focus,
    NewConversation,
    Project { workspace_id: String },
    Conversation { workspace_id: String, conversation_id: String },
}

impl DeepLink {
    pub fn kind(&self) -> &'static str {
        match self {
            DeepLink::Focus => "focus",
            DeepLink::NewConversation => "new",
            DeepLink::Project { .. } => "project",
            DeepLink::Conversation { .. } => "conversation",
        }
    }

    /// The Studio page a link opens, when it opens one.
    pub fn studio_href(&self) -> Option<String> {
        match self {
            DeepLink::Project { workspace_id } => Some(format!(
                "/studio?workspaceId={}",
                encode(workspace_id)
            )),
            DeepLink::Conversation { workspace_id, conversation_id } => Some(
                crate::commands::authorities::app_shell::studio_href(workspace_id, conversation_id),
            ),
            DeepLink::Focus | DeepLink::NewConversation => None,
        }
    }
}

fn encode(value: &str) -> String {
    const QUERY: &percent_encoding::AsciiSet = &percent_encoding::NON_ALPHANUMERIC
        .remove(b'-')
        .remove(b'_')
        .remove(b'.')
        .remove(b'~');
    percent_encoding::utf8_percent_encode(value, QUERY).to_string()
}

fn is_id(value: &str) -> bool {
    (1..=MAX_ID_LENGTH).contains(&value.len())
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b':' | b'-'))
}

/// Read a link. `None` for something that is not one of ours.
pub fn parse(raw: &str) -> Option<DeepLink> {
    let raw = raw.trim();
    if raw.len() > MAX_LINK_LENGTH || !is_deep_link(raw) {
        return None;
    }
    let url = url::Url::parse(raw).ok()?;
    if !url.scheme().eq_ignore_ascii_case(SCHEME) {
        return None;
    }
    // `codevalanche://project/ws` has host `project`; `codevalanche:project/ws`
    // has none and the whole thing in the path. Both read the same.
    let mut segments: Vec<String> = Vec::new();
    if let Some(host) = url.host_str().filter(|host| !host.is_empty()) {
        segments.push(host.to_ascii_lowercase());
    }
    for segment in url.path().split('/').filter(|segment| !segment.is_empty()) {
        let decoded = percent_encoding::percent_decode_str(segment).decode_utf8().ok()?;
        segments.push(decoded.into_owned());
    }
    if let Some(first) = segments.first_mut() {
        *first = first.to_ascii_lowercase();
    }
    let query: std::collections::BTreeMap<String, String> = url.query_pairs().into_owned().collect();
    let from_query = || -> Option<DeepLink> {
        let workspace_id = query.get("workspaceId")?.clone();
        if !is_id(&workspace_id) {
            return Some(DeepLink::Focus);
        }
        match query.get("conversationId") {
            None => Some(DeepLink::Project { workspace_id }),
            Some(conversation_id) if is_id(conversation_id) => Some(DeepLink::Conversation {
                workspace_id,
                conversation_id: conversation_id.clone(),
            }),
            Some(_) => Some(DeepLink::Focus),
        }
    };
    let link = match segments.iter().map(String::as_str).collect::<Vec<_>>().as_slice() {
        [] | ["open"] => from_query().unwrap_or(DeepLink::Focus),
        ["signed-in"] | ["auth", ..] => DeepLink::Focus,
        ["new"] => DeepLink::NewConversation,
        ["project", workspace] if is_id(workspace) => DeepLink::Project {
            workspace_id: (*workspace).to_owned(),
        },
        ["conversation", workspace, conversation] if is_id(workspace) && is_id(conversation) => {
            DeepLink::Conversation {
                workspace_id: (*workspace).to_owned(),
                conversation_id: (*conversation).to_owned(),
            }
        }
        _ => DeepLink::Focus,
    };
    Some(link)
}

/// Act on a link handed to the running instance. The hand-over has already
/// brought the window forward, as it always has; a switched-off feature stops
/// here, which is exactly what the build before links did.
pub fn handle<R: Runtime>(app: &AppHandle<R>, user_data_path: &std::path::Path, raw: &str) {
    act(app, user_data_path, raw, true);
}

/// Act on the link that launched this instance. The Studio is not loaded yet
/// and reveals itself the way every launch does, so nothing is brought forward
/// early (a window shown before its first paint is the white flash the
/// window-first boot removed); the page waits in the Studio inbox.
pub fn handle_at_launch<R: Runtime>(app: &AppHandle<R>, user_data_path: &std::path::Path, raw: &str) {
    act(app, user_data_path, raw, false);
}

fn act<R: Runtime>(app: &AppHandle<R>, user_data_path: &std::path::Path, raw: &str, bring_forward: bool) {
    if super::feature_disabled(user_data_path, super::FEATURE_DEEP_LINKS) {
        crate::logging::info("deep link ignored: switched off by the signed feed", None);
        return;
    }
    let Some(link) = parse(raw) else {
        return;
    };
    // The kind only: ids are the person's, and a link is not logged.
    crate::logging::info("deep link", Some(serde_json::json!({ "kind": link.kind() })));
    if bring_forward {
        super::show_studio(app);
    }
    match &link {
        DeepLink::Focus => {}
        DeepLink::NewConversation => deliver(app, InboxMessage::NewConversation),
        DeepLink::Project { .. } | DeepLink::Conversation { .. } => {
            if let Some(href) = link.studio_href() {
                deliver(app, InboxMessage::Open { href });
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_vocabulary_reads_as_documented() {
        assert_eq!(parse("codevalanche://open"), Some(DeepLink::Focus));
        assert_eq!(parse("codevalanche:"), Some(DeepLink::Focus));
        assert_eq!(parse("codevalanche"), None, "no colon is not a link");
        assert_eq!(parse("CODEVALANCHE://Open/"), Some(DeepLink::Focus));
        assert_eq!(parse("codevalanche://signed-in"), Some(DeepLink::Focus));
        assert_eq!(parse("codevalanche://auth/callback?code=abc"), Some(DeepLink::Focus));
        assert_eq!(parse("codevalanche://new"), Some(DeepLink::NewConversation));
        assert_eq!(
            parse("codevalanche://project/ws_1"),
            Some(DeepLink::Project { workspace_id: "ws_1".into() })
        );
        assert_eq!(
            parse("codevalanche://conversation/ws_1/conv_2"),
            Some(DeepLink::Conversation { workspace_id: "ws_1".into(), conversation_id: "conv_2".into() })
        );
        assert_eq!(
            parse("codevalanche://open?workspaceId=ws_1&conversationId=conv_2"),
            Some(DeepLink::Conversation { workspace_id: "ws_1".into(), conversation_id: "conv_2".into() })
        );
        assert_eq!(
            parse("codevalanche:project/ws_1"),
            Some(DeepLink::Project { workspace_id: "ws_1".into() })
        );
    }

    #[test]
    fn a_hostile_link_only_brings_the_app_forward() {
        for raw in [
            "codevalanche://project/..%2F..%2Fetc",
            "codevalanche://conversation/ws_1/conv&evil=1",
            "codevalanche://project/ws%20space",
            "codevalanche://open?workspaceId=ws&conversationId=%3Cscript%3E",
            "codevalanche://run?prompt=rm%20-rf",
            "codevalanche://open?workspaceId=",
        ] {
            assert_eq!(parse(raw), Some(DeepLink::Focus), "{raw}");
        }
        assert_eq!(parse("https://codevalanche.com/open"), None);
        assert_eq!(parse("codevalanchex://open"), None);
        assert_eq!(parse(&format!("codevalanche://project/{}", "a".repeat(3000))), None);
        assert_eq!(parse(&format!("codevalanche://project/{}", "a".repeat(161))), Some(DeepLink::Focus));
    }

    #[test]
    fn the_href_is_the_notification_routers_href() {
        let link = parse("codevalanche://conversation/ws_1/conv_2").unwrap();
        assert_eq!(link.studio_href().as_deref(), Some("/studio?workspaceId=ws_1&conversationId=conv_2"));
        let link = parse("codevalanche://project/ws.1:a").unwrap();
        assert_eq!(link.studio_href().as_deref(), Some("/studio?workspaceId=ws.1%3Aa"));
        assert_eq!(DeepLink::Focus.studio_href(), None);
        assert_eq!(DeepLink::NewConversation.studio_href(), None);
    }

    #[test]
    fn a_launch_finds_its_link_among_its_arguments() {
        let arguments = |items: &[&str]| items.iter().map(|item| (*item).to_owned()).collect::<Vec<_>>();
        assert_eq!(
            find_in_arguments(&arguments(&["C:\\Codevalanche.exe", "codevalanche://new"])),
            Some("codevalanche://new")
        );
        assert_eq!(find_in_arguments(&arguments(&["codevalanche://new"])), None, "argv[0] is the program");
        assert_eq!(find_in_arguments(&arguments(&["C:\\Codevalanche.exe", "--flag"])), None);
        assert!(is_deep_link(" Codevalanche:open "));
        assert!(!is_deep_link("codevalanche"));
        assert!(is_deep_link("codevalanche:"));
        // A multi-byte character where the colon should be is not a panic.
        assert!(!is_deep_link("codevalanchéé:open"));
        assert_eq!(parse("codevalanché://open"), None);
    }
}
