use super::AccountService;
use crate::models::codex_lists_agree_test::Offline;
use crate::{Context, Request};
use serde_json::json;
use std::{collections::BTreeMap, fs, os::unix::fs::PermissionsExt, sync::Arc, time::Duration};

/// The browser page of a sign-in opened before Sign out can be finished after it.
#[test]
fn a_sign_in_left_open_cannot_undo_a_sign_out() {
    let temp = tempfile::tempdir().unwrap();
    let base = crate::configured::fsx::realpath(temp.path()).unwrap();
    let (app, person, codex) = (base.join("app"), base.join("person"), base.join("codex"));
    fs::create_dir_all(&app).unwrap();
    fs::create_dir_all(&person).unwrap();
    fs::write(
        &codex,
        r#"#!/bin/sh
case "$*" in
  *logout*) rm -f "$CODEX_HOME/auth.json";;
  *status*) [ -f "$CODEX_HOME/auth.json" ] && echo "Logged in using ChatGPT" || echo "Not logged in";;
  *login*)
    echo "https://auth.openai.com/fixture"
    while [ ! -f "$HOME/finished" ]; do sleep 0.02; done
    echo '{}' > "$CODEX_HOME/auth.json";;
esac
"#,
    )
    .unwrap();
    fs::set_permissions(&codex, fs::Permissions::from_mode(0o755)).unwrap();
    let env = BTreeMap::from([
        (
            "CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(),
            app.display().to_string(),
        ),
        ("HOME".into(), person.display().to_string()),
        ("PATH".into(), std::env::var("PATH").unwrap()),
        ("FN2_CODEX_EXECUTABLE".into(), codex.display().to_string()),
    ]);
    let ctx = Context::new(
        app.clone(),
        env,
        1_800_000_000_000,
        Arc::new(Offline),
        Arc::new(Offline),
    )
    .unwrap();
    let service = AccountService::default();
    let act = |action: &str| {
        super::codex::handle(
            &ctx,
            &Request::new("POST", "/codex-auth", json!({"action":action})),
            &service.logins,
        )
    };
    assert_eq!(act("login").status, 202);
    assert_eq!(act("logout").status, 200);
    fs::write(person.join("finished"), b"").unwrap();
    let auth = app.join("providers/codex-subscription/auth.json");
    for _ in 0..50 {
        assert!(!auth.exists(), "the account came back after Sign out");
        std::thread::park_timeout(Duration::from_millis(20));
    }
}
