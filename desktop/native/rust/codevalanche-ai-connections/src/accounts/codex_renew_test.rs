//! A Codex sign-in left unused for days has an expired access token and a
//! valid renewal. The lists show it signed in, so a run must be able to start:
//! Codex itself renews it, in the home the run will use.
use crate::accounts::codex_home;
use crate::configured::{fsx, identity};
use crate::feed::default_run::{Input, NativeDefaultRun};
use crate::models::codex_lists_agree_test::Offline;
use crate::Context;
use serde_json::json;
use std::{
    collections::BTreeMap,
    fs,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    sync::Arc,
};

fn auth(account: &str, expires: i64) -> String {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    let claims = json!({"exp":expires,"https://api.openai.com/auth":{"chatgpt_account_id":account,"chatgpt_user_id":"fixture-user"}});
    let token = format!("e30.{}.c2ln", URL_SAFE_NO_PAD.encode(claims.to_string()));
    json!({"auth_mode":"chatgpt","tokens":{"id_token":token,"access_token":token,"refresh_token":"fixture","account_id":account}}).to_string()
}

fn write_private(path: &Path, bytes: &str, mode: u32) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, bytes).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
}

struct World {
    _temp: tempfile::TempDir,
    ctx: Context,
    input: Input,
    /// The app's own Codex home.
    home: PathBuf,
    /// The person's folder: what the fake Codex renews from and counts in.
    person: PathBuf,
}

/// The app signed in with an expired token, and a fake Codex that writes
/// `renewed` when it is asked to renew, as the official one does.
fn world(renewed: Option<&str>) -> World {
    let temp = tempfile::tempdir().unwrap();
    let base = fsx::realpath(temp.path()).unwrap();
    let (person, app) = (base.join("person"), base.join("app"));
    fs::create_dir_all(&person).unwrap();
    fsx::ensure_private_directory(&app).unwrap();
    let home = codex_home::OWN_HOME_SEGMENTS
        .iter()
        .fold(app.clone(), |p, s| p.join(s));
    write_private(
        &home.join("auth.json"),
        &auth("acct-a", 1_600_000_000),
        0o600,
    );
    if let Some(renewed) = renewed {
        write_private(&person.join("renewed.json"), renewed, 0o600);
    }
    let codex = base.join("codex");
    write_private(
        &codex,
        r#"#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"initialize"'*) echo '{"id":1,"result":{}}';;
    *'"account/read"'*)
      echo asked >> "$HOME/asked"
      case "$line" in *'"refreshToken":true'*) [ -f "$HOME/renewed.json" ] && cp "$HOME/renewed.json" "$CODEX_HOME/auth.json";; esac
      echo '{"id":2,"result":{"account":null}}';;
    *'"model/list"'*)
      echo '{"models":[{"slug":"fixture-renewed"}]}' > "$CODEX_HOME/models_cache.json"
      echo '{"id":3,"result":{"data":[{"id":"fixture-renewed"}]}}';;
  esac
done
"#,
        0o755,
    );
    let show = |path: &Path| path.to_string_lossy().into_owned();
    let connection =
        identity::ensure_slot(&identity::Env::new(Some(&show(&app))), "codex-primary").unwrap();
    let env = BTreeMap::from([
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(), show(&app)),
        ("HOME".into(), show(&person)),
        ("PATH".into(), std::env::var("PATH").unwrap()),
        ("FN2_CODEX_EXECUTABLE".into(), show(&codex)),
    ]);
    let ctx = Context::new(
        app,
        env,
        1_800_000_000_000,
        Arc::new(Offline),
        Arc::new(Offline),
    )
    .unwrap();
    let input = Input {
        choice: json!({"kind":"agent_default","connectionId":connection,"driverId":"codex","harnessId":"codex"}),
        driver_id: "codex".into(),
        harness_id: "codex".into(),
        workspace_root: None,
        command: Some(show(&codex)),
    };
    World {
        _temp: temp,
        ctx,
        input,
        home,
        person,
    }
}

impl World {
    fn start(&self) -> Result<PathBuf, &'static str> {
        NativeDefaultRun::capture(&self.ctx, &self.input)
            .map(|run| run.env()["CODEX_HOME"].clone().into())
    }
    fn asked(&self) -> usize {
        fs::read_to_string(self.person.join("asked")).map_or(0, |text| text.lines().count())
    }
}

#[test]
fn catalog_renews_a_matching_expired_app_session_before_listing() {
    use std::sync::atomic::{AtomicBool, Ordering};
    // A full catalog read also probes local providers. Deny every request and
    // surface unexpected callers here even if a probe worker catches a panic.
    struct NoNetwork(AtomicBool);
    impl crate::HttpTransport for NoNetwork {
        fn execute(&self, req: crate::HttpRequest) -> Result<crate::HttpResponse, crate::TransportError> {
            if req.purpose != "loopback_runtime" || !req.url.starts_with("http://127.0.0.1:") {
                self.0.store(true, Ordering::SeqCst);
            }
            Err(crate::TransportError::Upstream)
        }
    }
    let mut w = world(Some(&auth("acct-a", 3_000_000_000)));
    let denied = Arc::new(NoNetwork(AtomicBool::new(false)));
    w.ctx.transport = denied.clone();
    let service = crate::models::ModelsService::new();
    let mut request = crate::Request::new("GET", crate::models::MODELS_PATH, serde_json::Value::Null);
    request.query.insert("fresh".into(), "1".into());
    // Changing the credential invalidates the first generation, as on a run.
    let _ = service.handle(&w.ctx, &request).unwrap();
    let result = service.handle(&w.ctx, &request).unwrap();
    let answer: serde_json::Value = serde_json::from_slice(&result.body).unwrap();
    assert!(!denied.0.load(Ordering::SeqCst), "unexpected remote catalog probe");
    assert_eq!(w.asked(), 1);
    assert_eq!(codex_home::ready_account(&w.home).as_deref(), Some("acct-a"));
    assert!(answer["models"].as_array().unwrap().iter().any(|row| row["id"] == "codex:fixture-renewed"));
}

#[test]
fn an_expired_codex_sign_in_is_renewed_by_codex_when_a_run_starts() {
    let w = world(Some(&auth("acct-a", 2_000_000_000)));
    assert!(
        codex_home::sign_in(Some(&w.home)).usable,
        "the lists show this account signed in"
    );
    assert_eq!(w.start(), Ok(w.home.clone()));
    assert_eq!(w.start(), Ok(w.home.clone()));
    assert_eq!(w.asked(), 1, "a current sign-in is not renewed again");
}

#[test]
fn a_renewal_that_does_not_help_still_asks_for_a_sign_in() {
    let w = world(None);
    for _ in 0..2 {
        assert_eq!(w.start(), Err(codex_home::SIGN_IN_REQUIRED));
    }
    assert_eq!(w.asked(), 1, "an immediate retry does not ask again");
    // A renewal that names another account never starts this one's run.
    let other = world(Some(&auth("acct-b", 2_000_000_000)));
    assert_eq!(other.start(), Err(codex_home::SIGN_IN_REQUIRED));
}

#[test]
fn two_runs_starting_together_share_one_renewal() {
    let w = world(Some(&auth("acct-a", 2_000_000_000)));
    let start = std::sync::Barrier::new(2);
    let runs: Vec<_> = std::thread::scope(|scope| {
        let runs: Vec<_> = (0..2)
            .map(|_| {
                scope.spawn(|| {
                    start.wait();
                    codex_home::run_home_for_account(&w.ctx, &w.home, |id| id == "acct-a")
                })
            })
            .collect();
        runs.into_iter().map(|run| run.join().unwrap()).collect()
    });
    assert_eq!(runs, [Ok(w.home.clone()), Ok(w.home.clone())]);
    assert_eq!(w.asked(), 1, "a second renewal would spend the same refresh token");
}

#[test]
fn the_disabled_renewal_of_an_isolated_home_is_never_sent_to_codex() {
    let w = world(Some(&auth("acct-a", 2_000_000_000)));
    let placeholder = auth("acct-a", 1_600_000_000).replace(
        "\"refresh_token\":\"fixture\"",
        "\"refresh_token\":\"codevalanche-disabled-refresh-11111111-2222-4333-8444-555555555555\"",
    );
    assert!(placeholder.contains("codevalanche-disabled-refresh-"));
    write_private(&w.home.join("auth.json"), &placeholder, 0o600);
    let home = codex_home::run_home_for_account(&w.ctx, &w.home, |id| id == "acct-a");
    assert_eq!(home, Err(codex_home::SIGN_IN_REQUIRED));
    assert!(w.start().is_err());
    assert_eq!(w.asked(), 0);
}
