//! Owner, 12 Oct 2026: each conversation keeps its own live tabs, and its run
//! keeps browsing in them while another conversation is on screen.
//!
//! The Studio gives every tab of a conversation the same opaque `owner` when it
//! creates it, and names that owner on the agent requests of that
//! conversation's run. A request that names an owner sees and works exactly
//! that owner's tabs, on screen or hidden; it never sees another owner's tab,
//! the one on screen included. A request without an owner keeps the rule from
//! before conversations had their own tabs: unowned tabs, and only on screen.

use serde_json::Value;

use super::{is_tab_id, LifecycleIndex, LifecycleState};

/// The owner a request names, if any; a malformed one is refused (the command
/// adapter refuses it first, `commands/user_browser.rs`).
pub(super) fn request_owner(request: &Value) -> Result<Option<&str>, &'static str> {
    match request.get("owner") {
        None => Ok(None),
        Some(value) => value
            .as_str()
            .filter(|owner| is_tab_id(owner))
            .map(Some)
            .ok_or("user_browser_tab_id_invalid"),
    }
}

/// Whether a request for `owner` in the workspace `digest` may see this tab.
pub(super) fn sees(state: &LifecycleState, digest: &str, owner: Option<&str>) -> bool {
    !state.profile.secondary && state.profile.digest == digest && state.owner.as_deref() == owner
}

impl LifecycleIndex {
    /// The tab an agent request may act on. Another conversation's tab answers
    /// exactly as a tab that does not exist: a run learns nothing about it.
    pub(super) fn agent_tab(&self, tab_id: &str, workspace_digest: &str, owner: Option<&str>) -> Result<&LifecycleState, &'static str> {
        let state = self.tabs.get(tab_id).ok_or("user_browser_tab_not_found")?;
        if state.profile.digest != workspace_digest { return Err("user_browser_agent_workspace_mismatch"); }
        if !sees(state, workspace_digest, owner) { return Err("user_browser_tab_not_found"); }
        // A conversation's own tab works hidden; an unowned one only on screen.
        if owner.is_none() && !state.visible { return Err("user_browser_agent_tab_hidden"); }
        Ok(state)
    }
}

#[cfg(test)]
mod tests {
    use std::path::Path;
    use std::sync::{atomic::AtomicBool, Arc};

    use serde_json::json;

    use super::super::{BrowserBounds, UserBrowserWebViews, WorkspaceProfile};
    use super::*;

    #[test]
    fn second_sign_in_keeps_its_own_cookies_and_is_not_an_agent_target() {
        let root = Path::new(r"C:\fixture");
        let primary = WorkspaceProfile::derive(root, "first").unwrap();
        assert_eq!(WorkspaceProfile::for_tab(root, "first", "normal").unwrap(), primary);
        let second = WorkspaceProfile::for_tab(root, "first", "cv2-one").unwrap();
        assert_eq!(second, WorkspaceProfile::for_tab(root, "first", "cv2-pop").unwrap());
        assert_ne!(second, WorkspaceProfile::for_tab(root, "other", "cv2-one").unwrap());
        assert_eq!(second.digest, primary.digest);
        assert_ne!(second.partition, primary.partition);
        assert_ne!(second.data_directory, primary.data_directory);
        assert_eq!(second.data_directory.parent(), primary.data_directory.parent());
        let mut index = LifecycleIndex::default();
        index.insert("cv2-one", second, BrowserBounds::new(0, 0, 800, 600).unwrap(), true, Some("cvo-a".into())).unwrap();
        assert!(!sees(index.tabs.get("cv2-one").unwrap(), &primary.digest, Some("cvo-a")));
        assert_eq!(index.agent_tab("cv2-one", &primary.digest, Some("cvo-a")).err(), Some("user_browser_tab_not_found"));
    }

    fn owned_index() -> (LifecycleIndex, WorkspaceProfile) {
        let profile = WorkspaceProfile::derive(Path::new(r"C:\fixture"), "workspace-a").unwrap();
        let bounds = BrowserBounds::new(0, 0, 800, 600).unwrap();
        let mut index = LifecycleIndex::default();
        index.insert("tab-a-hidden", profile.clone(), bounds, false, Some("cvo-a".to_owned())).unwrap();
        index.insert("tab-b-on-screen", profile.clone(), bounds, true, Some("cvo-b".to_owned())).unwrap();
        index.insert("tab-unowned", profile.clone(), bounds, true, None).unwrap();
        (index, profile)
    }

    /// A run of conversation A works A's hidden tab; it never reaches B's tab
    /// on screen, nor an unowned one, and a request without an owner keeps
    /// the on-screen rule.
    #[test]
    fn a_conversation_works_its_own_hidden_tab_and_never_another_conversations() {
        let (index, profile) = owned_index();
        assert!(index.agent_tab("tab-a-hidden", &profile.digest, Some("cvo-a")).is_ok());
        assert_eq!(index.agent_tab("tab-b-on-screen", &profile.digest, Some("cvo-a")).err(), Some("user_browser_tab_not_found"));
        assert_eq!(index.agent_tab("tab-unowned", &profile.digest, Some("cvo-a")).err(), Some("user_browser_tab_not_found"));
        assert_eq!(index.agent_tab("tab-a-hidden", &profile.digest, Some("cvo-b")).err(), Some("user_browser_tab_not_found"));
        assert_eq!(index.agent_tab("tab-a-hidden", &profile.digest, None).err(), Some("user_browser_tab_not_found"));
        assert!(index.agent_tab("tab-unowned", &profile.digest, None).is_ok());
        let other = WorkspaceProfile::derive(Path::new(r"C:\fixture"), "workspace-b").unwrap();
        assert_eq!(index.agent_tab("tab-a-hidden", &other.digest, Some("cvo-a")).err(), Some("user_browser_agent_workspace_mismatch"));
    }

    /// The list a run gets is its own conversation's tabs, hidden ones
    /// included; another conversation's are not in it.
    #[test]
    fn the_list_a_run_gets_is_its_own_conversations_tabs_only() {
        let (index, profile) = owned_index();
        let listed = |owner: Option<&str>| index.tabs.iter()
            .filter(|(_, state)| sees(state, &profile.digest, owner))
            .map(|(tab_id, _)| tab_id.as_str()).collect::<Vec<_>>();
        assert_eq!(listed(Some("cvo-a")), vec!["tab-a-hidden"]);
        assert_eq!(listed(Some("cvo-b")), vec!["tab-b-on-screen"]);
        assert_eq!(listed(None), vec!["tab-unowned"]);
        assert_eq!(listed(Some("cvo-c")), Vec::<&str>::new());
    }

    #[test]
    fn an_owner_is_one_bounded_identity() {
        assert_eq!(request_owner(&json!({})), Ok(None));
        assert_eq!(request_owner(&json!({ "owner": "cvo-a.1:x_y" })), Ok(Some("cvo-a.1:x_y")));
        for hostile in [json!({ "owner": "" }), json!({ "owner": "a b" }), json!({ "owner": 1 }), json!({ "owner": "x".repeat(129) })] {
            assert!(request_owner(&hostile).is_err(), "accepted {hostile}");
        }
    }

    /// Through the native owner's `agent`: the owner a request names decides
    /// which tabs it lists (a conversation's hidden tab is in its own list,
    /// and in no other) and which it may act on.
    #[test]
    fn the_agent_entry_point_reads_the_owner_from_the_request() {
        let root = Path::new(r"C:\profile");
        let profile = WorkspaceProfile::derive(root, "workspace-alpha").unwrap();
        let bounds = BrowserBounds::new(0, 0, 800, 600).unwrap();
        let mut views = UserBrowserWebViews::default();
        views.index.insert("tab-a", profile.clone(), bounds, false, Some("cvo-a".to_owned())).unwrap();
        views.index.insert("tab-b", profile.clone(), bounds, true, Some("cvo-b".to_owned())).unwrap();
        views.index.insert("tab-nobody-hidden", profile, bounds, false, None).unwrap();
        let mut ask = |request: Value| {
            let (answer, answered) = std::sync::mpsc::channel();
            views.agent(root, &request, Arc::new(AtomicBool::new(false)), 0, move |value| { let _ = answer.send(value); })
                .map(|()| answered.recv().expect("answer"))
        };
        let list = |owner: &str| json!({ "workspaceId": "workspace-alpha", "action": "list", "owner": owner });
        let empty = json!({ "ok": true, "result": { "tabs": [], "screenshotSupported": true } });
        // C has no tab: an empty list, though A's and B's tabs exist.
        assert_eq!(ask(list("cvo-c")), Ok(empty));
        // A's list reaches A's HIDDEN tab (whose WebView this test never created).
        assert_eq!(ask(list("cvo-a")), Err("user_browser_tab_not_found"));
        let act = |owner: Option<&str>, tab: &str| {
            let mut request = json!({ "workspaceId": "workspace-alpha", "action": "snapshot", "tabId": tab });
            if let Some(owner) = owner { request["owner"] = json!(owner); }
            request
        };
        assert_eq!(ask(act(Some("cvo-a"), "tab-b")), Err("user_browser_tab_not_found"), "A never reaches B's tab on screen");
        assert_eq!(ask(act(None, "tab-a")), Err("user_browser_tab_not_found"), "an owned tab is nobody else's");
        assert_eq!(ask(act(None, "tab-nobody-hidden")), Err("user_browser_agent_tab_hidden"), "without an owner, on screen only");
        assert_eq!(ask(json!({ "workspaceId": "workspace-alpha", "action": "list", "owner": "a b" })), Err("user_browser_tab_id_invalid"));
    }
}
