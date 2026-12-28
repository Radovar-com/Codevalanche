use super::*;

/// A connected test profile, with no executable, network or personal data.
pub(crate) fn arm(scope: &codevalanche_agent_runtime::runtime::RunScope) {
    let subject = Subject {
        tenant_id: scope.tenant_id.clone(),
        user_id: scope.actor_id.clone(),
    };
    let mut grant = Grant::new(subject, "test-profile".into(), "Example".into());
    grant.ready = true;
    assert!(sessions()
        .insert(
            (scope.workspace_id.clone(), scope.conversation_id.clone()),
            grant
        )
        .is_none());
}

fn subject() -> Subject {
    Subject {
        tenant_id: "tenant".into(),
        user_id: "owner".into(),
    }
}

fn admission(workspace: &str, conversation: &str, run: &str) -> bool {
    available(
        &codevalanche_agent_runtime::runtime::RunScope {
            tenant_id: subject().tenant_id,
            actor_id: subject().user_id,
            workspace_id: workspace.into(),
            conversation_id: conversation.into(),
            workspace_root: ".".into(),
        },
        run,
    )
}

#[test]
fn explicit_arm_one_run_and_stop_are_scoped() {
    let a = ("work".into(), "first".into());
    let b = ("work".into(), "second".into());
    let mut grant = Grant::new(subject(), "one".into(), "Example".into());
    assert!(!grant.bind("run1"));
    grant.ready = true;
    grant.current = Some("call".into());
    let t = grant.target.clone();
    sessions().insert(a.clone(), grant);
    let mut other = Grant::new(subject(), "one".into(), "Other".into());
    other.ready = true;
    sessions().insert(b.clone(), other);
    assert!(!admission("wrong", "first", ""));
    assert!(admission("work", "first", ""));
    assert!(!owns("work", "first", "run1"));
    assert!(admission("work", "first", "run1"));
    assert!(admission("work", "first", ""));
    assert!(owns("work", "first", "run1"));
    assert!(!admission("work", "first", "run2"));
    assert_eq!(
        request("work", "first", "run2", "tabs_list", json!({}), &|| false)["ok"],
        false
    );
    let mut data = json!({"type":"pending","token":t.token,"id":"call","session":t.session});
    event("other", data.clone());
    assert!(!sessions()[&a].pending);
    event("one", data.clone());
    assert!(sessions()[&a].pending);
    assert!(!sessions()[&a].login);
    data["reason"] = json!("login");
    event("one", data.clone());
    assert_eq!(sessions()[&a].status(None)["login"], true);
    data["type"] = json!("stop");
    data["token"] = json!("wrong");
    event("one", data.clone());
    assert!(owns("work", "first", "run1"));
    assert!(!sessions()[&a].status(None).to_string().contains(&t.token));
    data["token"] = json!(t.token);
    event("one", data);
    assert!(!owns("work", "first", "run1"));
    assert!(admission("work", "second", "run2"));
    finish("run1");
    assert!(owns("work", "second", "run2"));
    finish("run2");
    finish("run2");
    assert!(!sessions().contains_key(&b));
}

#[test]
fn different_account_cannot_inherit_the_armed_turn_or_see_progress() {
    let mut scope = codevalanche_agent_runtime::runtime::RunScope {
        tenant_id: "one".into(),
        actor_id: "alice".into(),
        workspace_id: "shared-workspace".into(),
        conversation_id: "shared-chat".into(),
        workspace_root: ".".into(),
    };
    arm(&scope);
    scope.actor_id = "bob".into();
    assert!(!available(&scope, "second-account"));
    let request = Control::Status {
        subject: Subject {
            tenant_id: scope.tenant_id.clone(),
            user_id: scope.actor_id.clone(),
        },
        workspace_id: scope.workspace_id.clone(),
        conversation_id: scope.conversation_id.clone(),
        image_id: None,
    };
    assert!(control(request, Path::new(".")).unwrap()["active"].is_null());
    scope.actor_id = "alice".into();
    scope.tenant_id = "two".into();
    assert!(!available(&scope, "second-tenant"));
    scope.tenant_id = "one".into();
    assert!(available(&scope, "owner-run"));
    finish("owner-run");
}

#[test]
fn idle_grant_expires_and_renderer_cannot_submit_commands() {
    let mut g = Grant::new(subject(), "profile".into(), "".into());
    g.ready = true;
    g.armed = Instant::now() - ARM_TIMEOUT;
    assert!(!g.bind("late"));
    for input in [
        json!({"op":"execute","action":"click"}),
        json!({"op":"install","browser":"chrome","path":"not allowed"}),
        json!({"op":"start","subject":{"tenantId":"t","userId":"u"},"workspaceId":"w","conversationId":"c","profile":"p","task":"x","token":"invalid"}),
    ] {
        assert!(serde_json::from_value::<Control>(input).is_err());
    }
    assert!(serde_json::from_value::<Control>(
        json!({"op":"status","workspaceId":"w","conversationId":"c","subject":{"tenantId":"t","userId":"u"}})
    )
    .is_ok());
}

#[test]
fn bundled_extension_matches_the_native_origin() {
    use base64::Engine;
    use sha2::{Digest, Sha256};
    let temp = tempfile::tempdir().unwrap();
    let path = unpack(temp.path()).unwrap();
    let manifest: Value =
        serde_json::from_slice(&std::fs::read(path.join("manifest.json")).unwrap()).unwrap();
    let key = base64::engine::general_purpose::STANDARD
        .decode(manifest["key"].as_str().unwrap())
        .unwrap();
    let id: String = Sha256::digest(key)[..16]
        .iter()
        .flat_map(|b| [b >> 4, b & 15])
        .map(|b| (b'a' + b) as char)
        .collect();
    assert_eq!(transport::ORIGIN, format!("chrome-extension://{id}/"));
    assert!(
        path.join("service-worker.js").is_file()
            && path.join("_locales/en/messages.json").is_file()
    );
    assert!(!path.join("tests").exists());
}
