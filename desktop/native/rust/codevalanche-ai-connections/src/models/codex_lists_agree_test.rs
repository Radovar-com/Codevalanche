//! 1.1.77.4 (28 Nov 2026): on a new profile the model list said Codex was
//! ready, read from the person's `~/.codex`, while the permission list answered
//! `codex_cli_not_signed_in`, because a run needs a home the app owns. A new
//! conversation opened on "Permissions unavailable".
//!
//! The rule kept here: what the model list calls ready can start a request,
//! in every sign-in state. A Codex CLI sign-in found outside the app is shown
//! as found and to be connected once; it is never ready on its own.
use super::evidence;
use crate::accounts::{codex_home, profiles::Provider};
use crate::{Context, HttpRequest, HttpResponse, HttpTransport, SecretCustody, TransportError};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    sync::Arc,
};

pub(crate) struct Offline;
impl HttpTransport for Offline {
    fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
        panic!("fixture must stay offline")
    }
}
impl SecretCustody for Offline {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        panic!("fixture must stay offline")
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        panic!("fixture must stay offline")
    }
}

fn signed_in(home: &Path, account: &str) {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    let claims = json!({ "exp": 2000000000, "https://api.openai.com/auth": { "chatgpt_account_id": account, "chatgpt_user_id": "fixture-user" } });
    let token = format!("e30.{}.c2ln", URL_SAFE_NO_PAD.encode(claims.to_string()));
    fs::create_dir_all(home).unwrap();
    fs::write(home.join("auth.json"), json!({ "auth_mode": "chatgpt", "tokens": { "id_token": token, "access_token": token, "refresh_token": "fixture", "account_id": account } }).to_string()).unwrap();
    // The Codex CLI keeps its sign-in private to the person; one that others
    // could read is refused, which is another test's subject.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(home.join("auth.json"), fs::Permissions::from_mode(0o600)).unwrap();
    }
}

struct Profile {
    _temp: tempfile::TempDir,
    ctx: Context,
    /// The home the Codex CLI itself uses on this computer, outside the app.
    person: PathBuf,
    /// The app's own Codex home, inside its user data.
    app: PathBuf,
}

fn profile() -> Profile {
    let temp = tempfile::tempdir().unwrap();
    let base = crate::configured::fsx::realpath(temp.path()).unwrap();
    let user = base.join("user");
    let app_data = base.join("app-data");
    fs::create_dir_all(&user).unwrap();
    fs::create_dir_all(&app_data).unwrap();
    let env = BTreeMap::from([
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(), app_data.display().to_string()),
        ("HOME".to_owned(), user.display().to_string()),
        ("USERPROFILE".to_owned(), user.display().to_string()),
    ]);
    let ctx = Context::new(app_data.clone(), env, 1_800_000_000_000, Arc::new(Offline), Arc::new(Offline)).unwrap();
    Profile { _temp: temp, ctx, person: user.join(".codex"), app: codex_home::OWN_HOME_SEGMENTS.iter().fold(app_data, |p, s| p.join(s)) }
}

/// What the model list publishes for Codex.
fn listed(ctx: &Context) -> Value {
    evidence::runtime(ctx, &json!({ "id": "codex" }))["connection"].clone()
}

/// What the permission list and a new request need: an app-owned home signed
/// in to the account the list shows (`feed/default_run.rs`, `snapshot`).
fn can_start_a_request(ctx: &Context) -> bool {
    let Some(home) = Provider::Codex.home(ctx) else { return false };
    let Some(account) = codex_home::sign_in(Some(&home)).account_id else { return false };
    codex_home::write_home_for_account(ctx, &home, |candidate| candidate == account).is_ok()
}

fn the_two_lists_agree(ctx: &Context, state: &str) {
    assert_eq!(listed(ctx)["kind"] == "runnable", can_start_a_request(ctx), "{state}: the model list and the permission list answer differently");
}

#[test]
fn what_the_model_list_calls_ready_can_start_a_request() {
    let nothing = profile();
    the_two_lists_agree(&nothing.ctx, "nothing signed in");

    let cli_only = profile();
    signed_in(&cli_only.person, "acct-person");
    the_two_lists_agree(&cli_only.ctx, "Codex CLI signed in, app never connected");

    let connected = profile();
    signed_in(&connected.app, "acct-person");
    the_two_lists_agree(&connected.ctx, "app connected");
    assert_eq!(listed(&connected.ctx)["kind"], "runnable");

    let both = profile();
    signed_in(&both.person, "acct-person");
    signed_in(&both.app, "acct-person");
    the_two_lists_agree(&both.ctx, "CLI and app both signed in");
    assert_eq!(listed(&both.ctx)["kind"], "runnable");
}

#[test]
fn a_codex_cli_sign_in_outside_the_app_is_found_not_ready() {
    let p = profile();
    signed_in(&p.person, "acct-person");
    let connection = listed(&p.ctx);
    assert_eq!(connection["kind"], "needs-auth", "a sign-in the app does not own cannot run");
    assert_eq!(connection["found"], "this-computer", "the list says Codex was found and is connected once");
    assert!(!p.app.join("auth.json").exists(), "nothing is copied into the app");
}

#[test]
fn nothing_found_stays_a_plain_sign_in() {
    let p = profile();
    let connection = listed(&p.ctx);
    assert_eq!(connection["kind"], "needs-auth");
    assert!(connection.get("found").is_none());
}

#[test]
fn a_connected_app_no_longer_mentions_the_cli_sign_in() {
    let p = profile();
    signed_in(&p.person, "acct-person");
    signed_in(&p.app, "acct-person");
    assert!(listed(&p.ctx).get("found").is_none());
}

#[test]
fn the_cli_home_named_by_the_environment_is_the_one_looked_at() {
    // A test profile names its own Codex home; the person's `~/.codex` is then never opened.
    let p = profile();
    signed_in(&p.person, "acct-person");
    let mut ctx = p.ctx.clone();
    ctx.env.insert("CODEX_HOME".into(), p.person.parent().unwrap().join("probe-home").display().to_string());
    assert!(!codex_home::cli_sign_in_outside_app(&ctx));
}

/// The retired Node response builder used to carry this contract. Exercise
/// the actual model response consumed by the composer with offline evidence.
#[test]
fn ready_subscription_rows_keep_their_exact_native_submit_choice() {
    let p = profile();
    signed_in(&p.app, "acct-model");
    let catalog: Value = crate::json_compat::from_str(include_str!("shipped-catalog.json")).unwrap();
    for (driver, harness, prefix) in [("codex", "codex", "codex:"), ("anthropic-cli", "claude-code", "claude:")] {
        let def = catalog["providers"].as_array().unwrap().iter().find(|d| d["id"] == driver).unwrap();
        let mut settings = evidence::Settings::load(&p.ctx);
        let runtime = if driver == "codex" {
            evidence::runtime(&p.ctx, def)
        } else {
            json!({"connection":{"kind":"runnable","authMode":"subscription"},"capabilities":{"textChat":true}})
        };
        let observed = evidence::observe(&p.ctx, &settings, def, &catalog, false, false, Some(runtime), false, None);
        let proofs = BTreeMap::from([(harness.into(), json!({"harnessId":harness,"executable":true}))]);
        let response = |settings: &evidence::Settings| super::projection::models(
            &p.ctx, settings, std::slice::from_ref(&observed), &catalog, false, None, Some(proofs.clone())
        );
        let answer = response(&settings);
        let rows = answer["models"].as_array().unwrap();
        assert!(rows.iter().any(|m| m["modelChoice"]["modelId"] != "codevalanche-harness-default"), "{driver}");
        for row in rows {
            let id = row["id"].as_str().unwrap();
            let choice = &row["modelChoice"];
            assert_eq!(row["providerStatus"], "ready", "{id}");
            assert_eq!(row["modelSource"]["kind"], "subscription", "{id}");
            assert_eq!(choice["driverId"], driver);
            assert_eq!(choice["harnessId"], harness);
            assert_eq!(choice["modelId"], id.strip_prefix(prefix).unwrap());
            assert_eq!(choice["connectionId"], answer["connections"][0]["connectionId"]);
            assert!(!choice["connectionId"].as_str().unwrap().is_empty());
            settings.value["defaultModelId"] = json!(id);
            assert_eq!(&response(&settings)["selectedModelChoice"], choice, "{id}");
        }
        settings.value["defaultModelId"] = json!("missing:retired");
        assert!(response(&settings)["selectedModelChoice"].is_null());
    }
}
