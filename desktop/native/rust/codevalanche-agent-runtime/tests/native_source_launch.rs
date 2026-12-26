//! L5e: a run over a native source (a subscription account, a managed account
//! profile, Gemini, ZCode) is admitted by the managed configuration of its
//! source (`captureCodevalancheDesktopManagedConnectionRunGuard`, replayed
//! against Node's real guard in the connections crate). Here: the launch
//! refuses a source that no longer allows new tasks, with Node's code and
//! sentence; a source that allows them yields a run that is admitted at its
//! first turn and refused there when the configuration changed meanwhile.
//! Everything is synthetic; nothing signs in.
use codevalanche_agent_runtime::{
    ports::ModelChoice,
    provider_routes::{
        engine::AdoptOnly,
        launch::{self, LaunchInput},
    },
};
use codevalanche_ai_connections::{connections_runtime::RuntimeAuthority, Context, HttpRequest, HttpResponse, HttpTransport, SecretCustody, TransportError};
use serde_json::json;
use std::{collections::BTreeMap, path::Path, sync::Arc};

#[path = "support/private_platform_fixture.rs"]
mod private_platform_fixture;

#[cfg(unix)]
#[path = "support/child_witness.rs"]
mod child_witness;

struct NoNetwork;
impl HttpTransport for NoNetwork {
    fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
        Err(TransportError::Upstream)
    }
}
struct NoCustody;
impl SecretCustody for NoCustody {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        Err("none".into())
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        Err("none".into())
    }
}

const SLOT: &str = "cvconn_00000001-0000-4000-8000-000000000001";
const ACCOUNT: &str = "cvconn_00000001-0000-4000-8000-000000000002";
const SIBLING: &str = "cvconn_00000001-0000-4000-8000-000000000003";
const CHANGED: &str = "The AI app's account changed or is no longer available. Check the account under AI Providers, then try again.";
const SENTENCE: &str = "This connection cannot start a new task. Open AI Connections to check or enable it, then try again.";

fn private(path: &Path, mode: u32) {
    private_platform_fixture::permissions(path, mode);
}
fn write(path: &Path, text: &str) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
    private(path, 0o600);
}
/// Names the slot's connection and signs its home in (a cvconn_ choice is only
/// offered, with a reference, for a signed-in source).
fn slot(profile: &Path, slot: &str, id: &str) {
    let home = profile.parent().unwrap().join(slot);
    write(&home.join(".claude.json"), &json!({"oauthAccount": {"emailAddress": "primary@example.test"}}).to_string());
    write(&home.join(".credentials.json"), "{\"synthetic\":true}");
    let folder = profile.join("configured-connection-identities");
    std::fs::create_dir_all(&folder).unwrap();
    private(&folder, 0o700);
    write(&folder.join(format!("{slot}.json")), &format!("{{\"schemaVersion\":1,\"slot\":\"{slot}\",\"configuredConnectionId\":\"{id}\"}}\n"));
}
fn account(profile: &Path, profile_id: &str, id: &str) {
    let folder = profile.join("claude-account-profiles");
    let home = folder.join(profile_id);
    std::fs::create_dir_all(&home).unwrap();
    private(&folder, 0o700);
    private(&home, 0o700);
    write(&home.join("codevalanche-connection.json"), &format!("{{\"schemaVersion\":1,\"harnessId\":\"claude-code\",\"profileId\":\"{profile_id}\",\"configuredConnectionId\":\"{id}\"}}\n"));
}
/// The managed configuration: (connection, source, enabledForNewRuns).
fn policy(profile: &Path, rows: &[(&str, &str, bool)]) {
    let store = profile.join("managed-connection-configuration");
    std::fs::create_dir_all(&store).unwrap();
    private(&store, 0o700);
    let id = "11111111-1111-4111-8111-111111111111";
    write(&profile.join("managed-connection-configuration.anchor.json"), &format!("{{\"schemaVersion\":1,\"storeId\":\"{id}\"}}\n"));
    let entries: Vec<_> = rows
        .iter()
        .map(|(connection, source, enabled)| json!({"connectionId": connection, "sourceKey": source, "revision": 1, "label": null, "enabledForNewRuns": enabled, "detached": false}))
        .collect();
    write(&store.join("state.json"), &format!("{}\n", json!({"schemaVersion": 1, "storeId": id, "entries": entries, "requests": []})));
}

struct World {
    _dir: tempfile::TempDir,
    profile: std::path::PathBuf,
    raw: BTreeMap<String, String>,
    ctx: Context,
    /// The reference the feed last published per connection, as the picker holds it.
    published: std::cell::RefCell<BTreeMap<String, String>>,
}
fn world() -> World {
    let dir = private_platform_fixture::temporary();
    let profile = dir.path().join("profile");
    std::fs::create_dir_all(&profile).unwrap();
    private(&profile, 0o700);
    let raw = BTreeMap::from([
        ("PATH".to_owned(), "/usr/bin".to_owned()),
        ("HOME".to_owned(), dir.path().join("home").to_string_lossy().into_owned()),
        ("CLAUDE_CONFIG_DIR".to_owned(), dir.path().join("claude-primary").to_string_lossy().into_owned()),
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(), profile.to_string_lossy().into_owned()),
    ]);
    let ctx = Context::new(profile.clone(), raw.clone(), 1_800_000_000_000, Arc::new(NoNetwork), Arc::new(NoCustody)).unwrap();
    World { _dir: dir, profile, raw, ctx, published: Default::default() }
}

#[test]
fn private_fixture_files_and_directories_have_verified_platform_permissions() {
    let owned = private_platform_fixture::temporary();
    let directory = owned.path().join("private-policy");
    std::fs::create_dir(&directory).unwrap();
    private(&directory, 0o700);
    let file = directory.join("synthetic.json");
    std::fs::write(&file, "{}").unwrap();
    #[cfg(windows)]
    {
        use codevalanche_ai_connections::native_custody::private_acl::inspect_path;
        assert!(
            !inspect_path(&file).unwrap().dacl_protected,
            "new files inherit the private directory ACL before explicit protection"
        );
    }
    private(&file, 0o600);
    #[cfg(windows)]
    {
        use codevalanche_ai_connections::native_custody::private_acl::{
            inspect_path, is_owner_only, CurrentUserSid,
        };
        let owner = CurrentUserSid::open().unwrap();
        for (path, is_directory) in [(&directory, true), (&file, false)] {
            // Independent readback: inspecting must never secure the fixture.
            let observed = inspect_path(path).unwrap();
            assert!(is_owner_only(&observed, &owner.text, is_directory));
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&directory).unwrap().permissions().mode() & 0o777, 0o700);
        assert_eq!(std::fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o600);
    }
}
fn choice(harness: &str, driver: &str, connection: &str) -> ModelChoice {
    ModelChoice { connection_id: connection.into(), driver_id: driver.into(), model_id: "model".into(), harness_id: harness.into() }
}
/// The feed observes the choice: the reference it publishes now, else the one
/// it published last (a picker keeps the choice it was offered).
fn observed(world: &World, choice: &ModelChoice) -> serde_json::Value {
    use codevalanche_ai_connections::feed::run_source::NativeRunSource;
    let mut scoped = world.ctx.clone();
    scoped.env = world.raw.clone();
    let mut published = world.published.borrow_mut();
    if let Ok(source) = NativeRunSource::capture(&scoped, &choice.connection_id, &choice.driver_id, None) {
        published.insert(choice.connection_id.clone(), source.source_reference().to_owned());
    }
    published.get(&choice.connection_id).map_or(serde_json::Value::Null, |reference| with_reference(reference))
}
/// Launches as the shell's picker does: the run's model choice carries the
/// reference the feed published for the choice.
fn launched(world: &World, choice: &ModelChoice) -> codevalanche_agent_runtime::AgentResult<launch::Launched> {
    let request = observed(world, choice);
    launched_with(world, choice, &request)
}
fn launched_with(world: &World, choice: &ModelChoice, request: &serde_json::Value) -> codevalanche_agent_runtime::AgentResult<launch::Launched> {
    let input = LaunchInput {
        ctx: &world.ctx,
        raw_env: &world.raw,
        choice,
        workspace_id: "ws",
        conversation_id: "conversation",
        run_id: "run",
        request,
        projects: None,
        starter: Arc::new(AdoptOnly),
        cancelled: &|| false,
        connections: RuntimeAuthority::new().into(),
        notice: None,
        cache_authority: None,
    };
    launch::launch(launch::route_of(&choice.harness_id, &choice.driver_id), &input)
}

#[test]
fn a_subscription_run_is_admitted_by_its_slots_managed_configuration() {
    let world = world();
    slot(&world.profile, "claude-primary", SLOT);
    let claude = choice("claude-code", "anthropic-cli", SLOT);
    // No managed configuration: the slot keeps its legacy behaviour.
    assert!(launched(&world, &claude).unwrap().connection.is_some());
    // Disabled: refused before anything is launched. The observed source is
    // captured first, as Node's factory does, and a source that cannot take a
    // new prompt is no longer the one observed.
    policy(&world.profile, &[(SLOT, "slot:claude-primary", false)]);
    let refused = launched(&world, &claude).err().unwrap();
    assert_eq!((refused.code.as_str(), refused.message.as_str()), ("native_source_context_changed", CHANGED));
    // Allowed: the run is admitted at its first turn ...
    policy(&world.profile, &[(SLOT, "slot:claude-primary", true)]);
    let run = launched(&world, &claude).unwrap().connection.expect("the source's run");
    // ... and refused there when the configuration changed while it was
    // preparing: the observed source is checked first and no longer holds.
    policy(&world.profile, &[(SLOT, "slot:claude-primary", false)]);
    let refused = run.admit_turn().unwrap_err();
    assert_eq!((refused.code.as_str(), run.message(&refused.code).as_deref()), ("native_source_context_changed", Some(CHANGED)));
    // A sibling slot's policy never decides this one.
    policy(&world.profile, &[(SIBLING, "slot:codex-primary", false)]);
    assert!(launched(&world, &claude).unwrap().connection.unwrap().admit_turn().is_ok());
    // The Anthropic API-key route keeps its own custody, whatever the slot's policy says.
    policy(&world.profile, &[(SLOT, "slot:claude-primary", false)]);
    assert!(launched(&world, &choice("claude-code", "anthropic", "c")).is_ok());
}

#[test]
fn a_managed_account_is_admitted_by_its_own_profile_configuration() {
    let world = world();
    slot(&world.profile, "claude-primary", SLOT);
    account(&world.profile, "acct_0000000b", ACCOUNT);
    account(&world.profile, "acct_0000000c", SIBLING);
    sign_in(&world.profile, "acct_0000000b", "synthetic@example.test");
    sign_in(&world.profile, "acct_0000000c", "sibling@example.test");
    for connection in [ACCOUNT, SIBLING, SLOT] {
        observed(&world, &choice("claude-code", "anthropic-cli", connection));
    }
    policy(&world.profile, &[(ACCOUNT, "profile:claude-code:acct_0000000b", false), (SIBLING, "profile:claude-code:acct_0000000c", true)]);
    let refused = launched(&world, &choice("claude-code", "anthropic-cli", ACCOUNT)).err().unwrap();
    assert_eq!(refused.code, "native_source_context_changed");
    // The sibling account and the slot are untouched by it.
    assert!(launched(&world, &choice("claude-code", "anthropic-cli", SIBLING)).is_ok());
    assert!(launched(&world, &choice("claude-code", "anthropic-cli", SLOT)).is_ok());
    // n10 native rule: an unreadable store is no owner decision, so the CLI
    // starts as in its terminal (it used to allow nothing); a missing one too.
    write(&world.profile.join("managed-connection-configuration/state.json"), "{");
    assert!(launched(&world, &choice("claude-code", "anthropic-cli", SLOT)).is_ok());
    std::fs::remove_dir_all(world.profile.join("managed-connection-configuration")).unwrap();
    std::fs::remove_file(world.profile.join("managed-connection-configuration.anchor.json")).unwrap();
    assert!(launched(&world, &choice("claude-code", "anthropic-cli", ACCOUNT)).is_ok());
}

#[test]
fn a_prompt_is_written_under_the_sources_fence_and_only_while_the_source_allows_it() {
    let world = world();
    slot(&world.profile, "claude-primary", SLOT);
    let claude = choice("claude-code", "anthropic-cli", SLOT);
    policy(&world.profile, &[(SLOT, "slot:claude-primary", true)]);
    let run = launched(&world, &claude).unwrap().connection.expect("the source's run");
    // `managedGuard.send`: the write runs under the source's mutex, so a policy change and a prompt cannot cross.
    let hold = run.hold_prompt().expect("allowed");
    let overlapping = run.hold_prompt().err().expect("a second prompt cannot hold the same source");
    assert_eq!(overlapping.code, "managed_connection_new_run_unavailable");
    drop(hold);
    drop(run.hold_prompt().expect("released with the write"));
    // The configuration changed while the run was live: the next prompt is refused, with Node's sentence.
    policy(&world.profile, &[(SLOT, "slot:claude-primary", false)]);
    let refused = run.hold_prompt().err().expect("refused");
    assert_eq!((refused.code.as_str(), run.message(&refused.code).as_deref()), ("managed_connection_new_run_unavailable", Some(SENTENCE)));
    // The slot's identity changed (another account signed in): refused as well.
    policy(&world.profile, &[(SLOT, "slot:claude-primary", true)]);
    assert!(run.hold_prompt().is_ok());
    slot(&world.profile, "claude-primary", SIBLING);
    assert!(run.hold_prompt().is_err());
}

/// Signs a managed Claude account in: the metadata names the account, a credential file exists.
fn sign_in(profile: &Path, profile_id: &str, email: &str) {
    let home = profile.join("claude-account-profiles").join(profile_id);
    write(&home.join(".claude.json"), &json!({"oauthAccount": {"emailAddress": email}}).to_string());
    write(&home.join(".credentials.json"), "{\"synthetic\":true}");
}
fn with_reference(reference: &str) -> serde_json::Value {
    json!({"policyContext": {"modelChoice": {"options": {"nativeSourceRef": reference}}}})
}
fn input<'a>(world: &'a World, choice: &'a ModelChoice, request: &'a serde_json::Value) -> LaunchInput<'a> {
    LaunchInput {
        ctx: &world.ctx,
        raw_env: &world.raw,
        choice,
        workspace_id: "ws",
        conversation_id: "conversation",
        run_id: "run",
        request,
        projects: None,
        starter: Arc::new(AdoptOnly),
        cancelled: &|| false,
        connections: RuntimeAuthority::new().into(),
        notice: None,
        cache_authority: None,
    }
}

#[test]
fn a_run_over_a_managed_account_is_held_to_the_account_its_model_choice_was_observed_under() {
    use codevalanche_ai_connections::feed::run_source::NativeRunSource;
    let world = world();
    account(&world.profile, "acct_0000000b", ACCOUNT);
    sign_in(&world.profile, "acct_0000000b", "synthetic@example.test");
    let claude = choice("claude-code", "anthropic-cli", ACCOUNT);
    // The reference the feed publishes for this account.
    let reference = NativeRunSource::capture(&world.ctx, ACCOUNT, "anthropic-cli", None).unwrap().source_reference().to_owned();
    assert!(reference.starts_with("ns1_") && reference.len() == 68);
    // The reference of the observation: the run is admitted, and again at its first turn.
    let run = launched_with(&world, &claude, &with_reference(&reference)).unwrap().connection.expect("the account's run");
    assert!(run.admit_turn().is_ok());
    // A reference taken under another account, or one that is not a reference at all: refused with Node's code and sentence.
    for wrong in [format!("ns1_{}", "0".repeat(64)), "ns1_short".to_owned(), "other".to_owned()] {
        let refused = launched_with(&world, &claude, &with_reference(&wrong)).err().unwrap();
        assert_eq!((refused.code.as_str(), refused.message.as_str()), ("native_source_context_changed", CHANGED), "{wrong}");
    }
    // A choice that carries none is refused, as Node refuses it (the shell's
    // picker copies the reference into the run's model choice).
    let request = serde_json::Value::Null;
    assert_eq!(launched_with(&world, &claude, &request).err().unwrap().code, "native_source_context_changed");
    let strict = launch::native_run_source(&input(&world, &claude, &request), "anthropic-cli", true).err().unwrap();
    assert_eq!(strict.code, "native_source_context_changed");
    let codex = choice("codex", "codex", ACCOUNT);
    let strict = launch::native_run_source(&input(&world, &codex, &request), "codex", true).err().unwrap();
    assert_eq!((strict.code.as_str(), strict.message.as_str()), ("native_source_reference_required", CHANGED));
    // Codex files a reference that no sign-in answers as an unavailable configuration.
    let unavailable = launch::native_run_source(&input(&world, &codex, &with_reference(&reference)), "codex", true).err().unwrap();
    assert_eq!((unavailable.code.as_str(), unavailable.message.as_str()), ("native_default_configuration_unavailable", SENTENCE));
    // A route that is not a cvconn_ subscription binds nothing.
    let api = choice("claude-code", "anthropic", "c");
    assert!(launch::native_run_source(&input(&world, &api, &request), "anthropic-cli", true).unwrap().is_none());
    // The account signed in as someone else while the run was preparing: refused at the first turn.
    let run = launched_with(&world, &claude, &with_reference(&reference)).unwrap().connection.expect("the account's run");
    sign_in(&world.profile, "acct_0000000b", "someone-else@example.test");
    let refused = run.admit_turn().unwrap_err();
    assert_eq!((refused.code.as_str(), run.message(&refused.code).as_deref()), ("native_source_context_changed", Some(CHANGED)));
    // And a launch under the old reference no longer finds its account.
    assert_eq!(launched_with(&world, &claude, &with_reference(&reference)).err().unwrap().code, "native_source_context_changed");
}

/// n10 native rule (Maintainer, 15 Nov 2026): a policy file the app cannot read is
/// not the owner's decision, so Claude Code over its own sign-in starts and
/// takes turns as in its CLI. A source the owner turned off stays refused.
#[test]
fn an_unreadable_policy_is_not_an_owner_decision_and_the_cli_starts() {
    let world = world();
    slot(&world.profile, "claude-primary", SLOT);
    let claude = choice("claude-code", "anthropic-cli", SLOT);
    policy(&world.profile, &[(SLOT, "slot:claude-primary", true)]);
    write(&world.profile.join("managed-connection-configuration").join("state.json"), "{ not json");
    let run = launched(&world, &claude).expect("the CLI starts").connection.expect("the source's run");
    assert!(run.admit_turn().is_ok(), "its turns go on");
    // Readable again and turned off by the owner: refused, as before.
    policy(&world.profile, &[(SLOT, "slot:claude-primary", false)]);
    assert!(launched(&world, &claude).is_err());
}

/// v2 (integrator, 15 Nov 2026): a source the owner turned off stays off when
/// the policy file is broken afterwards; the last readable policy decides.
#[test]
fn a_source_the_owner_turned_off_stays_refused_when_the_policy_breaks() {
    let world = world();
    slot(&world.profile, "claude-primary", SLOT);
    let claude = choice("claude-code", "anthropic-cli", SLOT);
    assert!(launched(&world, &claude).is_ok());
    policy(&world.profile, &[(SLOT, "slot:claude-primary", false)]);
    assert!(launched(&world, &claude).is_err(), "turned off");
    write(&world.profile.join("managed-connection-configuration").join("state.json"), "{ broken");
    assert!(launched(&world, &claude).is_err(), "a broken file does not undo the owner's decision");
}

/// Never readable: no owner decision is known, the CLI starts as in its terminal.
#[test]
fn a_policy_never_readable_leaves_the_cli_as_in_its_terminal() {
    let world = world();
    slot(&world.profile, "claude-primary", SLOT);
    policy(&world.profile, &[(SLOT, "slot:claude-primary", false)]);
    write(&world.profile.join("managed-connection-configuration").join("state.json"), "{ broken");
    assert!(launched(&world, &choice("claude-code", "anthropic-cli", SLOT)).is_ok());
}

#[test]
fn claude_subscription_uses_only_its_selected_sign_in() {
    let mut world = world();
    slot(&world.profile, "claude-primary", SLOT);
    let names = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"];
    for name in names {
        world.raw.insert(name.into(), "external-fixture".into());
        if cfg!(windows) {
            world.raw.insert(name.to_ascii_lowercase(), "second-spelling".into());
        }
    }
    for provenance in [None, Some(Vec::new()), Some(names.to_vec())] {
        if let Some(keys) = provenance {
            let delta = json!({"v": 1, "added": keys, "original": {}});
            world.raw.insert("CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA".into(), delta.to_string());
        }
        let choice = choice("claude-code", "anthropic-cli", SLOT);
        let launched = launched(&world, &choice).unwrap();
        let mut ctx = world.ctx.clone();
        ctx.env = world.raw.clone();
        let status = codevalanche_ai_connections::accounts::environment::claude_auth_environment(&ctx);
        let automatic = codevalanche_agent_runtime::provider_routes::env::subscription_child(
            &choice.harness_id, &world.raw,
        );
        for child in [&launched.env, &automatic, &status] {
            assert_eq!(child.get("CLAUDE_CONFIG_DIR"), world.raw.get("CLAUDE_CONFIG_DIR"));
            assert_eq!(child.get("PATH"), world.raw.get("PATH"));
            for name in names {
                assert!(!child.keys().any(|key| key.eq_ignore_ascii_case(name)), "{name}");
            }
        }
    }
}

/// Claude Code sends the credential it is left with to `ANTHROPIC_BASE_URL`.
/// Without the person's own one, that server would get the subscription sign-in.
#[test]
fn rec_a_persons_own_server_gets_its_own_credential_not_the_subscriptions() {
    for name in ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"] {
        let mut world = world();
        slot(&world.profile, "claude-primary", SLOT);
        world.raw.insert("ANTHROPIC_BASE_URL".into(), "http://127.0.0.1:9".into());
        world.raw.insert(name.into(), "own-server-fixture".into());
        let run = launched(&world, &choice("claude-code", "anthropic-cli", SLOT)).unwrap();
        assert_eq!(run.env.get("ANTHROPIC_BASE_URL").map(String::as_str), Some("http://127.0.0.1:9"));
        assert_eq!(run.env.get(name).map(String::as_str), Some("own-server-fixture"), "{name}: the server would get the subscription sign-in");
        // The address may stand in Claude Code's own settings instead.
        world.raw.remove("ANTHROPIC_BASE_URL");
        let settings = Path::new(&world.raw["CLAUDE_CONFIG_DIR"]).join("settings.json");
        write(&settings, &json!({"env": {"ANTHROPIC_BASE_URL": "http://127.0.0.1:9"}}).to_string());
        let run = launched(&world, &choice("claude-code", "anthropic-cli", SLOT)).unwrap();
        assert_eq!(run.env.get(name).map(String::as_str), Some("own-server-fixture"), "{name}: address in the settings");
        // A key the app put in from its own store still never goes along.
        let delta = json!({"v": 1, "added": [name], "original": {}});
        world.raw.insert("CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA".into(), delta.to_string());
        let run = launched(&world, &choice("claude-code", "anthropic-cli", SLOT)).unwrap();
        assert!(!run.env.contains_key(name), "{name}");
    }
}

/// Subscription runs never inherit the app's key. Claude also excludes
/// the system's Anthropic key. An explicit API route still receives it.
#[test]
fn n11694_p0_a_subscription_run_is_never_handed_the_apps_own_key() {
    let mut world = world();
    slot(&world.profile, "claude-primary", SLOT);
    let delta = json!({"v": 1, "added": ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"], "original": {}}).to_string();
    world.raw.insert("CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA".into(), delta);
    world.raw.insert("ANTHROPIC_API_KEY".into(), "sk-ant-app-store".into());
    world.raw.insert("OPENAI_API_KEY".into(), "sk-openai-app-store".into());
    let claude = launched(&world, &choice("claude-code", "anthropic-cli", SLOT)).unwrap();
    assert!(!claude.env.keys().any(|k| k.eq_ignore_ascii_case("ANTHROPIC_API_KEY")), "the app's key reached the subscription run");
    assert_eq!(claude.env.get("PATH").map(String::as_str), Some("/usr/bin"), "the rest of the environment is untouched");
    let codex = launched(&world, &choice("codex", "codex", "codex-primary")).unwrap();
    assert!(!codex.env.keys().any(|k| k.eq_ignore_ascii_case("OPENAI_API_KEY")), "the app's key reached the Codex sign-in run");
    // An explicit subscription must keep using its own sign-in even with an exported key.
    world.raw.insert("CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA".into(), json!({"v": 1, "added": [], "original": {}}).to_string());
    let own = launched(&world, &choice("claude-code", "anthropic-cli", SLOT)).unwrap();
    assert!(!own.env.keys().any(|k| k.eq_ignore_ascii_case("ANTHROPIC_API_KEY")));
    let own = launched(&world, &choice("codex", "codex", "codex-primary")).unwrap();
    assert_eq!(own.env.get("OPENAI_API_KEY").map(String::as_str), Some("sk-openai-app-store"));
    // The Anthropic API-key route still gets the key it selected.
    world.raw.insert("CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA".into(), json!({"v": 1, "added": ["ANTHROPIC_API_KEY"], "original": {}}).to_string());
    let api = launched(&world, &choice("claude-code", "anthropic", "c")).unwrap();
    assert_eq!(api.env.get("ANTHROPIC_API_KEY").map(String::as_str), Some("sk-ant-app-store"));
}

/// The app runs with NODE_ENV=production and its own PORT and HOSTNAME. Handed
/// on, they made `npm install` in an agent's terminal delete the project's
/// development packages; the app's own secrets were handed on with them.
#[test]
fn an_agent_sees_the_persons_terminal_and_nothing_of_the_apps_own() {
    let mut world = world();
    slot(&world.profile, "claude-primary", SLOT);
    let own = [("NODE_ENV", "production"), ("PORT", "56963"), ("HOSTNAME", "127.0.0.1"), ("CODEVALANCHE_SESSION_SECRET", "app-secret"), ("CODEVALANCHE_DESKTOP_LAUNCH_TOKEN", "app-token")];
    for (name, value) in own.into_iter().chain([("ANTHROPIC_API_KEY", "sk-ant-app-store"), ("OPENAI_API_KEY", "sk-openai-app-store")]) {
        world.raw.insert(name.into(), value.into());
    }
    let added = json!(["NODE_ENV", "PORT", "HOSTNAME", "ANTHROPIC_API_KEY", "OPENAI_API_KEY"]);
    let routes = [("claude-code", "anthropic-cli", SLOT), ("codex", "codex", "codex-primary"), ("claude-code", "anthropic", "c"), ("codex", "openai", "codevalanche-secret://openai")];
    world.raw.insert("CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA".into(), json!({"v": 1, "added": added, "original": {}}).to_string());
    for (harness, driver, connection) in routes {
        let env = launched(&world, &choice(harness, driver, connection)).unwrap().env;
        for (name, _) in own {
            assert!(!env.contains_key(name), "{harness}/{driver} was handed {name}");
        }
        assert!(!env.keys().any(|name| name.starts_with("CODEVALANCHE_") && name != "CODEVALANCHE_DESKTOP_CODEX_HOME"), "{harness}/{driver}");
        assert_eq!(env.get("PATH").map(String::as_str), Some("/usr/bin"));
    }
    // What the person set in their own system stays theirs.
    world.raw.insert("CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA".into(), json!({"v": 1, "added": ["PORT", "HOSTNAME"], "original": {"NODE_ENV": "development"}}).to_string());
    for (harness, driver, connection) in routes {
        let env = launched(&world, &choice(harness, driver, connection)).unwrap().env;
        assert_eq!(env.get("NODE_ENV").map(String::as_str), Some("development"), "{harness}/{driver}");
    }
}

/// Audit of 22 Dec 2026: over its own sign-in a CLI was still handed the keys
/// the app holds for the other providers.
#[test]
fn a_sign_in_run_is_never_handed_another_providers_key_from_the_app() {
    const KEYS: [&str; 10] = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "DEEPSEEK_API_KEY", "XAI_API_KEY", "ZAI_API_KEY", "MOONSHOT_API_KEY", "META_API_KEY", "OPENROUTER_API_KEY", "GROQ_API_KEY"];
    let mut world = world();
    slot(&world.profile, "claude-primary", SLOT);
    for name in KEYS {
        world.raw.insert(name.into(), "synthetic".into());
    }
    let routes = [("claude-code", "anthropic-cli", SLOT, None), ("codex", "codex", "codex-primary", None), ("claude-code", "anthropic", "c", Some("ANTHROPIC_API_KEY")), ("codex", "openai", "codevalanche-secret://openai", Some("OPENAI_API_KEY"))];
    let delta = |added: &[&str]| json!({"v": 1, "added": added, "original": {}}).to_string();
    let held = |world: &World, (harness, driver, connection): (&str, &str, &str)| {
        let env = launched(world, &choice(harness, driver, connection)).unwrap().env;
        KEYS.into_iter().filter(|name| env.contains_key(*name)).collect::<Vec<_>>()
    };
    world.raw.insert("CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA".into(), delta(&KEYS));
    for (harness, driver, connection, own) in routes {
        assert_eq!(held(&world, (harness, driver, connection)), own.into_iter().collect::<Vec<_>>(), "{harness}/{driver}");
    }
    // Only the credential competing with the Claude subscription is withheld.
    world.raw.insert("CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA".into(), delta(&[]));
    let expected: Vec<_> = KEYS.into_iter().filter(|name| *name != "ANTHROPIC_API_KEY").collect();
    assert_eq!(held(&world, ("claude-code", "anthropic-cli", SLOT)), expected);
    assert_eq!(held(&world, ("codex", "codex", "codex-primary")), KEYS);
}

/// V16: the process a real launch starts, new and resumed, for each sign-in
/// and API-key route: the selected key and Codex's home, nothing else.
#[test]
#[cfg(unix)]
fn the_process_a_launch_starts_holds_only_what_its_route_was_given() {
    let mut world = world();
    slot(&world.profile, "claude-primary", SLOT);
    world.raw = child_witness::inside_the_app(&world.raw);
    world.ctx.env = world.raw.clone();
    assert_eq!(child_witness::reached(&world.raw, &[]).len(), 20, "the witness sees what it is handed");
    for (harness, driver, connection, resume, allowed) in [
        ("claude-code", "anthropic-cli", SLOT, &["--resume", "thread"][..], &[][..]),
        ("codex", "codex", "codex-primary", &["resume", "thread"], &["CODEVALANCHE_DESKTOP_CODEX_HOME"]),
        ("claude-code", "anthropic", "c", &["--resume", "thread"], &["ANTHROPIC_API_KEY"]),
        ("codex", "openai", "codevalanche-secret://openai", &["resume", "thread"], &["CODEVALANCHE_DESKTOP_CODEX_HOME", "OPENAI_API_KEY"]),
    ] {
        // A resumed conversation is launched anew, by the same owner.
        for args in [&[][..], resume] {
            let env = launched(&world, &choice(harness, driver, connection)).unwrap().env;
            assert!(env.contains_key("V16_PERSONS_OWN"), "{harness}/{driver} keeps the person's own");
            let held = child_witness::reached(&env, args);
            let extra: Vec<_> = held.iter().filter(|name| !allowed.contains(&name.as_str())).collect();
            assert!(extra.is_empty(), "{harness}/{driver} {args:?} was handed {extra:?}");
            for key in allowed.iter().filter(|name| name.ends_with("_API_KEY")) {
                assert!(held.iter().any(|name| name == key), "{harness}/{driver} is given {key}");
            }
        }
    }
}
