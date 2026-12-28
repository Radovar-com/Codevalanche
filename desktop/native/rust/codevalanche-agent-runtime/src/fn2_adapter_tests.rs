//! The tests of `fn2_adapter.rs`.
use super::*;
use serde_json::json;
#[test]
// FN2's qualified-program custody is the Windows immutable read lease
// (`artifact_lease::open_immutable_read`); other platforms refuse it.
#[cfg_attr(not(windows), ignore = "FN2 immutable program lease is Windows-only")]
fn metadata_claude_process_uses_read_only_lease_without_quota() {
    use std::sync::{atomic::AtomicBool, Arc};
    struct Transport;
    impl fn2::HttpTransport for Transport {
        fn execute(
            &self,
            _: fn2::HttpRequest,
        ) -> Result<fn2::HttpResponse, fn2::TransportError> {
            Err(fn2::TransportError::Upstream)
        }
    }
    struct Custody;
    impl fn2::SecretCustody for Custody {
        fn available(&self) -> bool {
            false
        }
        fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
            Err("unavailable".into())
        }
        fn decrypt(&self, _: &[u8]) -> Result<String, String> {
            Err("unavailable".into())
        }
    }
    struct NoInvocation;
    impl ModelInvocationAuthority for NoInvocation {
        fn reserve(
            &self,
            _: &AgentContext,
            _: &AcquireModel,
            _: &ModelFacts,
        ) -> AgentResult<InvocationAdmission> {
            panic!("metadata must not reserve quota")
        }
    }
    impl ThirdPartyMaterialPort for NoInvocation {
        fn acquire(
            &self,
            _: &fn2::Context,
            _: &AcquireModel,
            _: &ModelFacts,
        ) -> AgentResult<Box<dyn QualifiedProgram>> {
            panic!("metadata must not acquire a productive program")
        }
    }
    let root = std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT is required");
    let temp = tempfile::tempdir_in(root).unwrap();
    let home = temp.path().join("home");
    let profile = temp.path().join("profile");
    let workspace = temp.path().join("workspace");
    for path in [&home, &profile, &workspace] {
        std::fs::create_dir_all(path).unwrap();
    }
    let fixture = PathBuf::from(
        std::env::var_os("FN3_METADATA_FAKE_CLI").expect("FN3_METADATA_FAKE_CLI is required"),
    );
    let helper = PathBuf::from(
        std::env::var_os("FN3_AGENT_HELPER").expect("FN3_AGENT_HELPER is required"),
    );
    let home_text = home.to_str().unwrap().to_owned();
    let mut env = std::collections::BTreeMap::from([
        ("HOME".into(), home_text.clone()),
        ("USERPROFILE".into(), home_text.clone()),
        ("CODEX_HOME".into(), home_text.clone()),
        ("CLAUDE_CONFIG_DIR".into(), home_text),
        (
            "CODEVALANCHE_CLAUDE_CLI_PATH".into(),
            fixture.to_string_lossy().into_owned(),
        ),
    ]);
    #[cfg(windows)]
    env.insert(
        "SystemRoot".into(),
        std::env::var("FN3_SYSTEM_ROOT").expect("FN3_SYSTEM_ROOT is required"),
    );
    let context = fn2::Context::new(
        profile,
        env,
        1_800_000_000_000,
        Arc::new(Transport),
        Arc::new(Custody),
    )
    .unwrap();
    let owner = Arc::new(fn2::domain::AiConnections::new(&context));
    let authority = Arc::new(NoInvocation);
    let port = Fn2AiPort::new(owner, context, authority.clone(), authority).unwrap();
    let lease = port
        .metadata_program(&ProgramMetadataQuery {
            connection_id: String::new(),
            driver_id: "creator-local".into(),
            harness_id: "claude-code".into(),
            workspace,
            native_account_ref: None,
        })
        .unwrap();
    let cancel = AtomicBool::new(false);
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
    assert_eq!(
        lease.claude_permission_modes(&cancel, deadline).unwrap(),
        vec!["manual", "plan", "futureMode"]
    );
    let response = lease
        .claude_initialize_metadata(helper, &cancel, deadline)
        .unwrap();
    assert_eq!(response["commands"][0]["name"], "compact");
    assert_eq!(response["current_permission_mode"], "manual");
    assert_eq!(
        response["models"][0]["supportedEffortLevels"][0],
        "future-effort"
    );
}
#[test]
fn metadata_home_identity_survives_child_write_and_policy_revision_changes() {
    let root = std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT is required");
    let temp = tempfile::tempdir_in(root).unwrap();
    let home = temp.path().join("home");
    let workspace = temp.path().join("workspace");
    std::fs::create_dir(&home).unwrap();
    std::fs::create_dir(&workspace).unwrap();
    let before = metadata_home_generation(&home, "generation").unwrap();
    std::fs::write(home.join("unrelated"), "synthetic").unwrap();
    assert_eq!(
        before,
        metadata_home_generation(&home, "generation").unwrap()
    );
    let initial = metadata_codex_policy_revision(&workspace, &home).unwrap();
    std::fs::write(home.join("config.toml"), "mode='test'").unwrap();
    assert_ne!(
        initial,
        metadata_codex_policy_revision(&workspace, &home).unwrap()
    );
}
#[test]
fn named_connection_is_offered_only_on_the_exact_driver_model_harness() {
    use fn2::json::json;
    let metadata = json!({"models":[{"modelChoice":{"connectionId":"active","driverId":"codex","modelId":"future","harnessId":"codex"},"connections":[{"connectionId":"named","profileId":"p123456789abc"}]}],"connections":[{"connectionId":"active","driverId":"codex","accountRef":"active-account"}]});
    let choice = ModelChoice {
        connection_id: "named".into(),
        driver_id: "codex".into(),
        model_id: "future".into(),
        harness_id: "codex".into(),
    };
    let (_, connection) = offered_model(&metadata, &choice).unwrap();
    assert_eq!(connection["profileId"], "p123456789abc");
    let mut wrong = choice;
    wrong.harness_id = "other".into();
    assert!(offered_model(&metadata, &wrong).is_err());
}
#[test]
fn native_command_material_preserves_prefix_environment_removals_and_cwd() {
    let root = std::path::PathBuf::from(
        std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT must be an owned root"),
    );
    let temp = tempfile::tempdir_in(root).unwrap();
    let mut command = std::process::Command::new(temp.path().join("runtime"));
    command
        .arg("qualified-prefix")
        .arg("entry with spaces")
        .env("native-key", "synthetic")
        .env_remove("removed")
        .current_dir(temp.path().join("harness"));
    let material = command_material(
        command,
        &["productive-arg".into()],
        temp.path().into(),
        std::collections::BTreeMap::from([("removed".into(), "must-not-leak".into())]),
    )
    .unwrap();
    assert_eq!(
        material.args,
        vec!["qualified-prefix", "entry with spaces", "productive-arg"]
    );
    assert_eq!(
        material.environment.get("native-key").map(String::as_str),
        Some("synthetic")
    );
    assert!(!material.environment.contains_key("removed"));
    assert_eq!(material.cwd, temp.path().join("harness"));
}

/// Check of 1.1.56 (11 Nov 2026): a local model offered on Codex (the harness
/// last chosen for local models) was picked in a Claude Code conversation and
/// the run was refused `model_choice_not_offered`, ending with no answer.
/// Claude Code runs local models, so the choice is accepted on it; a harness
/// that cannot run the model here is refused in plain words.
#[test]
fn a_local_model_runs_on_any_harness_it_lists_as_executable_and_says_why_not_otherwise() {
    use fn2::json::json;
    let metadata = json!({"models":[{"label":"Gemma 4 26B-A4B","modelChoice":{"connectionId":"local","driverId":"creator-local","modelId":"gemma4:26b-a4b","harnessId":"codex"},
        "harnessAvailability":[{"harnessId":"claude-code","executable":true,"reason":null},{"harnessId":"codex","executable":true,"reason":null},{"harnessId":"gemini-cli","executable":false,"reason":"absent"}]}],
        "connections":[{"connectionId":"local","driverId":"creator-local"}]});
    let choice = |harness: &str| ModelChoice {
        connection_id: "local".into(),
        driver_id: "creator-local".into(),
        model_id: "gemma4:26b-a4b".into(),
        harness_id: harness.into(),
    };
    let (model, connection) = offered_model(&metadata, &choice("claude-code")).unwrap();
    assert_eq!(model["modelChoice"]["harnessId"], "claude-code", "the run keeps the conversation's harness");
    assert_eq!(connection["driverId"], "creator-local");
    assert_eq!(offered_model(&metadata, &choice("codex")).unwrap().0["modelChoice"]["harnessId"], "codex");
    let refused = offered_model(&metadata, &choice("gemini-cli")).unwrap_err();
    assert_eq!(refused.code, "model_harness_unavailable");
    assert!(refused.message.contains("Gemma 4 26B-A4B can't run with Gemini CLI on this computer"), "{}", refused.message);
    let mut other = choice("claude-code");
    other.model_id = "missing".into();
    assert_eq!(offered_model(&metadata, &other).unwrap_err().code, "model_choice_not_offered");
}

/// n10 S3: every run admitted through FN2 gets its own place on the app's
/// approval journal. n10 NATIV / B2-curat: the agent process is given
/// nothing from it (regula nativă: niciun paznic în mediul agentului).
#[test]
fn n10_s3_each_run_gets_its_own_channel_place_and_the_agent_gets_nothing() {
    use codevalanche_agent_process::approval::{self, ApprovalJournal, MemoryLedger};
    let ledger = std::sync::Arc::new(MemoryLedger::default());
    assert!(approval::install(ApprovalJournal::new(ledger)) || approval::installed().is_some());
    let request = |run: &str| crate::ports::AcquireModel {
        choice: crate::ports::ModelChoice { connection_id: "c".into(), driver_id: "codex".into(), model_id: "m".into(), harness_id: "codex".into() },
        native_default: None,
        effort: None,
        native_permission: None,
        workspace: std::path::PathBuf::from("/w"),
        workspace_id: "w".into(),
        conversation_id: "cv".into(),
        provider_request: serde_json::json!({"runId": run}),
        stop: Default::default(),
        notice: None,
    };
    assert!(super::run_approval(&request("")).is_none(), "no run id, no place");
    assert!(super::run_approval(&request("run-1")).is_some(), "registered");
    let source = include_str!("fn2_adapter.rs");
    assert!(!source.contains(&["a.", "environment()"].concat()), "B2-curat: agentul nu primește adresa și cheia canalului");
}

#[test]
fn n10_g3b_project_environment_is_read_before_native_admission() {
    struct Network;
    impl fn2::HttpTransport for Network {fn execute(&self,_:fn2::HttpRequest)->Result<fn2::HttpResponse,fn2::TransportError>{panic!("environment admission must not call network")}}
    struct Custody;
    impl fn2::SecretCustody for Custody {
        fn available(&self)->bool{false}
        fn encrypt(&self,_:&str)->Result<Vec<u8>,String>{Err("unavailable".into())}
        fn decrypt(&self,_:&[u8])->Result<String,String>{Err("unavailable".into())}
    }
    struct Authority;
    impl ModelInvocationAuthority for Authority {fn reserve(&self,_:&AgentContext,_:&AcquireModel,_:&ModelFacts)->AgentResult<InvocationAdmission>{panic!("environment refusal must precede reservation")}}
    impl ThirdPartyMaterialPort for Authority {fn acquire(&self,_:&fn2::Context,_:&AcquireModel,_:&ModelFacts)->AgentResult<Box<dyn QualifiedProgram>>{panic!("environment refusal must precede program acquisition")}}
    let dir=tempfile::tempdir().unwrap();let home=dir.path().join("private-home");std::fs::create_dir_all(&home).unwrap();
    let context=fn2::Context::new(dir.path().join("profile"),["HOME","USERPROFILE","CODEX_HOME","CLAUDE_CONFIG_DIR"].into_iter().map(|k|(k.into(),home.to_string_lossy().into_owned())).collect(),1_800_000_000_000,Arc::new(Network),Arc::new(Custody)).unwrap();
    let port=Fn2AiPort::new(Arc::new(AiConnections::new(&context)),context,Arc::new(Authority),Arc::new(Authority)).unwrap();
    let seen=Arc::new(std::sync::atomic::AtomicUsize::new(0));let copy=seen.clone();
    let port=port.with_project_environment(Arc::new(move|ctx,request,base|{
        assert_eq!(ctx.projects.owner_id,"fixture-owner");assert_eq!(request.conversation_id,"fixture-agent");assert!(base.contains_key("CODEX_HOME"));
        copy.fetch_add(1,std::sync::atomic::Ordering::SeqCst);
        Err(AgentError::new(409,"g3b_preparation_refused","The native launch must not start."))
    }));
    let ctx=AgentContext{projects:codevalanche_projects::ProjectsContext{storage_root:dir.path().join("workspaces"),profile_dir:dir.path().join("profile"),home_dir:home,tenant_id:"fixture-tenant".into(),owner_id:"fixture-owner".into(),now:"2026-11-15T10:00:00Z".into(),authorization:None},request_id:"fixture".into(),now:"2026-11-15T10:00:00Z".into()};
    let request=AcquireModel{choice:ModelChoice{connection_id:"fixture".into(),driver_id:"fixture".into(),model_id:"fixture".into(),harness_id:"fixture".into()},native_default:None,effort:None,native_permission:None,workspace:dir.path().into(),workspace_id:"fixture-workspace".into(),conversation_id:"fixture-agent".into(),provider_request:json!({}),stop:Arc::new(std::sync::atomic::AtomicBool::new(false)),notice:None};
    let error=match port.acquire(&ctx,&request){Err(e)=>e,Ok(_)=>panic!("preparation refusal must be returned")};
    assert_eq!(error.code,"g3b_preparation_refused");assert_eq!(seen.load(std::sync::atomic::Ordering::SeqCst),1);assert_eq!(request.provider_request,json!({}));
}

#[test]
fn n10_g3b_project_environment_keeps_native_absolute_home_validation() {
    struct Network;
    impl fn2::HttpTransport for Network {fn execute(&self,_:fn2::HttpRequest)->Result<fn2::HttpResponse,fn2::TransportError>{panic!("environment admission must not call network")}}
    struct Custody;
    impl fn2::SecretCustody for Custody {
        fn available(&self)->bool{false}
        fn encrypt(&self,_:&str)->Result<Vec<u8>,String>{Err("unavailable".into())}
        fn decrypt(&self,_:&[u8])->Result<String,String>{Err("unavailable".into())}
    }
    struct Authority;
    impl ModelInvocationAuthority for Authority {fn reserve(&self,_:&AgentContext,_:&AcquireModel,_:&ModelFacts)->AgentResult<InvocationAdmission>{panic!("environment refusal must precede reservation")}}
    impl ThirdPartyMaterialPort for Authority {fn acquire(&self,_:&fn2::Context,_:&AcquireModel,_:&ModelFacts)->AgentResult<Box<dyn QualifiedProgram>>{panic!("environment refusal must precede program acquisition")}}
    let dir=tempfile::tempdir().unwrap();let home=dir.path().join("private-home");std::fs::create_dir_all(&home).unwrap();
    let context=fn2::Context::new(dir.path().join("profile"),["HOME","USERPROFILE","CODEX_HOME","CLAUDE_CONFIG_DIR"].into_iter().map(|k|(k.into(),home.to_string_lossy().into_owned())).collect(),1_800_000_000_000,Arc::new(Network),Arc::new(Custody)).unwrap();
    let port=Fn2AiPort::new(Arc::new(AiConnections::new(&context)),context,Arc::new(Authority),Arc::new(Authority)).unwrap();
    let seen=Arc::new(std::sync::atomic::AtomicUsize::new(0));let copy=seen.clone();
    let port=port.with_project_environment(Arc::new(move|ctx,request,base|{
        assert_eq!(ctx.projects.owner_id,"fixture-owner");assert_eq!(request.conversation_id,"fixture-agent");assert!(base.contains_key("CODEX_HOME"));
        copy.fetch_add(1,std::sync::atomic::Ordering::SeqCst);
        let mut environment=base.clone();environment.insert("HOME".into(),"relative-private-home".into());
        Ok(Some(ProjectEnvironment{environment,private_values:vec!["relative-private-home".into()],own:Default::default()}))
    }));
    let ctx=AgentContext{projects:codevalanche_projects::ProjectsContext{storage_root:dir.path().join("workspaces"),profile_dir:dir.path().join("profile"),home_dir:home,tenant_id:"fixture-tenant".into(),owner_id:"fixture-owner".into(),now:"2026-11-15T10:00:00Z".into(),authorization:None},request_id:"fixture".into(),now:"2026-11-15T10:00:00Z".into()};
    let request=AcquireModel{choice:ModelChoice{connection_id:"fixture".into(),driver_id:"fixture".into(),model_id:"fixture".into(),harness_id:"fixture".into()},native_default:None,effort:None,native_permission:None,workspace:dir.path().into(),workspace_id:"fixture-workspace".into(),conversation_id:"fixture-agent".into(),provider_request:json!({}),stop:Arc::new(std::sync::atomic::AtomicBool::new(false)),notice:None};
    let error=match port.acquire(&ctx,&request){Err(e)=>e,Ok(_)=>panic!("preparation refusal must be returned")};
    assert_eq!(error.code,"native_explicit_home_required");assert_eq!(seen.load(std::sync::atomic::Ordering::SeqCst),1);assert_eq!(request.provider_request,json!({}));
}

/// Sol W14 follow-up A4: a project's `home` on Windows is `HOME`; a native
/// variable the app did not have, given in lower case, is found by its
/// name; one entry per name reaches the child. Elsewhere case still counts.
#[test]
fn n10_g3b_a4_windows_variable_names_have_no_case() {
    let map = |pairs: &[(&str, &str)]| pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect::<std::collections::BTreeMap<_, _>>();
    let base = map(&[("HOME", "C:/base"), ("Path", "C:/bin"), ("USERPROFILE", "C:/base")]);
    let composed = map(&[("HOME", "C:/base"), ("Path", "C:/bin"), ("USERPROFILE", "C:/base"), ("home", "C:/project-home"), ("claude_config_dir", "C:/project-claude"), ("UserProfile", "C:/project-profile")]);
    let windows = one_name_per_variable(&base, composed.clone(), true);
    assert_eq!(windows, map(&[("CLAUDE_CONFIG_DIR", "C:/project-claude"), ("HOME", "C:/project-home"), ("Path", "C:/bin"), ("USERPROFILE", "C:/project-profile")]));
    assert_eq!(one_name_per_variable(&base, composed.clone(), false), composed, "elsewhere names differing in case stay distinct");
    // The explicit-home rule still refuses a relative home, whatever its case.
    let relative = one_name_per_variable(&base, map(&[("HOME", "C:/base"), ("home", "relative")]), true);
    assert_eq!(relative.get("HOME").map(String::as_str), Some("relative"));
    assert!(!std::path::PathBuf::from(&relative["HOME"]).is_absolute());
}
#[test]
fn a_configured_native_slot_is_listed_for_metadata_only_when_its_slot_resolves() {
    let feed = fn2::json::json!({
        "connections": [{ "connectionId": "63f2ebec1c63e09a1fc10d73f9a2d71c", "driverId": "codex" }],
        "models": [{ "modelChoice": { "driverId": "codex" }, "connections": [{ "connectionId": "63f2ebec1c63e09a1fc10d73f9a2d71c" }] }],
    });
    let slot = "cvconn_d6dff3d6-84bb-4140-9321-7140b6201ae0";
    // The account-derived id the feed lists still passes, without asking the slot.
    assert!(verify_metadata_connection(&feed, "codex", "63f2ebec1c63e09a1fc10d73f9a2d71c", None, || panic!("not asked")).is_ok());
    // The configured slot the picker offers passes when the slot resolves.
    assert!(verify_metadata_connection(&feed, "codex", slot, None, || true).is_ok());
    // A configured id whose slot no longer resolves is refused.
    assert!(verify_metadata_connection(&feed, "codex", slot, None, || false).is_err());
    // An unknown account-derived id is refused and never treated as a slot.
    assert!(verify_metadata_connection(&feed, "codex", "ffffffffffffffffffffffffffffffff", None, || true).is_err());
    // A listed id on another driver is refused.
    assert!(verify_metadata_connection(&feed, "anthropic-cli", "63f2ebec1c63e09a1fc10d73f9a2d71c", None, || true).is_err());
    // No connection named: nothing to check.
    assert!(verify_metadata_connection(&feed, "codex", "", None, || false).is_ok());
}

/// SOL-24n 0018 (t22): the catalog answered for a moment without the model the
/// queued message named; the run was refused and the queue stopped behind it.
#[test]
fn a_choice_the_catalog_lacks_for_a_moment_is_read_again_before_the_refusal() {
    use fn2::json::json;
    let choice = ModelChoice {
        connection_id: "60b96aa1".into(),
        driver_id: "anthropic-cli".into(),
        model_id: "claude-haiku-5-5".into(),
        harness_id: "claude-code".into(),
    };
    let listed = json!({"models":[{"modelChoice":{"connectionId":"60b96aa1","driverId":"anthropic-cli","modelId":"claude-haiku-5-5","harnessId":"claude-code"}}],
        "connections":[{"connectionId":"60b96aa1","driverId":"anthropic-cli"}]});
    let rebuilding = json!({"models":[],"connections":[{"connectionId":"60b96aa1","driverId":"anthropic-cli"}]});
    // Two answers without it, then the rebuilt catalog: the run goes on the third read.
    let answers = std::cell::RefCell::new(vec![listed.clone(), rebuilding.clone(), rebuilding.clone()]);
    let waits = std::cell::Cell::new(0);
    let found = offered_after_catalog_settles(
        || Ok(answers.borrow_mut().pop().unwrap()),
        |metadata| offered_model(metadata, &choice),
        || OFFER_REREADS,
        || waits.set(waits.get() + 1),
    )
    .unwrap();
    assert_eq!(found.unwrap().0["modelChoice"]["modelId"], "claude-haiku-5-5");
    assert_eq!(waits.get(), 2, "read again once a second until it is listed");
    // A model that is really gone is refused as before, after the few reads.
    let waits = std::cell::Cell::new(0);
    let gone = offered_after_catalog_settles(
        || Ok(rebuilding.clone()),
        |metadata| offered_model(metadata, &choice),
        || OFFER_REREADS,
        || waits.set(waits.get() + 1),
    )
    .unwrap();
    assert_eq!(gone.unwrap_err().code, "model_choice_not_offered");
    assert_eq!(waits.get(), OFFER_REREADS);
    // A provider that is off says so at once: no reads again.
    let waits = std::cell::Cell::new(0);
    let off = offered_after_catalog_settles(|| Ok(rebuilding.clone()), |metadata| offered_model(metadata, &choice), || 0, || waits.set(waits.get() + 1)).unwrap();
    assert_eq!(off.unwrap_err().code, "model_choice_not_offered");
    assert_eq!(waits.get(), 0);
}

/// Bug 14 (5 Dec 2026, D's probes on 1.1.78.2/1.1.78.3): on a fresh profile the
/// signed-in Claude CLI first showed under one connection id that was then
/// replaced; a model picked meanwhile was refused at send with
/// `model_choice_not_offered` and the message got no answer. A choice whose
/// connection the catalog no longer knows at all is carried to the one primary
/// connection of the same provider; never to a second account, never when the
/// old connection is still listed.
#[test]
fn a_choice_on_a_replaced_primary_connection_runs_on_the_one_that_replaced_it() {
    use fn2::json::json;
    let metadata = json!({"models":[{"label":"Sonnet 5.5","modelChoice":{"connectionId":"cvconn_new","driverId":"anthropic-cli","modelId":"claude-sonnet-5-5","harnessId":"claude-code"}}],
        "connections":[{"connectionId":"cvconn_new","driverId":"anthropic-cli","accountRef":"primary"}]});
    let choice = ModelChoice { connection_id: "cvconn_transient".into(), driver_id: "anthropic-cli".into(), model_id: "claude-sonnet-5-5".into(), harness_id: "claude-code".into() };
    let (model, connection) = offered_model(&metadata, &choice).expect("the replaced connection's choice runs");
    assert_eq!(model["modelChoice"]["connectionId"], "cvconn_new");
    assert_eq!(connection["connectionId"], "cvconn_new");
    // A second account of the same provider: which one was meant is unknown, so the refusal stands.
    let mut two = metadata.clone();
    two["connections"].as_array_mut().unwrap().push(json!({"connectionId":"cvconn_second","driverId":"anthropic-cli","profileId":"acct_aaaaaaaa"}));
    two["models"].as_array_mut().unwrap().push(json!({"modelChoice":{"connectionId":"cvconn_second","driverId":"anthropic-cli","modelId":"claude-sonnet-5-5","harnessId":"claude-code"}}));
    let mut managed = choice.clone();
    managed.connection_id = "cvconn_gone_managed".into();
    assert_eq!(offered_model(&two, &managed).unwrap_err().code, "model_choice_not_offered");
    // The old connection is still listed (the model is simply not offered on it): refused as before.
    let mut listed = metadata.clone();
    listed["connections"].as_array_mut().unwrap().push(json!({"connectionId":"cvconn_transient","driverId":"anthropic-cli"}));
    assert_eq!(offered_model(&listed, &choice).unwrap_err().code, "model_choice_not_offered");
    // Another model on the replaced connection is still refused.
    let mut other = choice.clone();
    other.model_id = "missing".into();
    assert_eq!(offered_model(&metadata, &other).unwrap_err().code, "model_choice_not_offered");
}
/// Bug 14, the real shape (5 Dec 2026, sabotaj-4 red on 1.1.78.2 and 1.1.78.4,
/// profiles kept under E:/work/fixtures/cvw/sabotaj-d36/05142603 and 05143418):
/// on a fresh profile the signed-in Claude CLI is first offered under the
/// connection of an account not read yet (`connection_id(driver, None)`, the
/// "unnamed" hash eeb0d496...), then, once the CLI's account is read, under the
/// named one (`connection_id(driver, Some(account))`). The model menu still held
/// the unnamed id and the send was refused. The choice runs on the named
/// connection; with two named accounts it is still refused.
#[test]
fn a_choice_made_before_the_cli_account_was_read_runs_on_the_named_connection() {
    use fn2::json::json;
    use crate::runtime::plan_stores::codex_threads::connection_id;
    let unnamed = connection_id("anthropic-cli", None);
    assert_eq!(unnamed, "eeb0d496740d2b5f6508b494c3e80209", "the id the probe's model menu held");
    let named = connection_id("anthropic-cli", Some("owner@example.test"));
    let metadata = json!({"models":[{"label":"Haiku 5.5","modelChoice":{"connectionId":named,"driverId":"anthropic-cli","modelId":"claude-haiku-5-5","harnessId":"claude-code"}}],
        "connections":[{"connectionId":named,"driverId":"anthropic-cli","accountRef":"owner@example.test"}]});
    let choice = ModelChoice { connection_id: unnamed.clone(), driver_id: "anthropic-cli".into(), model_id: "claude-haiku-5-5".into(), harness_id: "claude-code".into() };
    let (model, connection) = offered_model(&metadata, &choice).expect("a choice made before the account was read runs");
    assert_eq!(model["modelChoice"]["connectionId"], named.as_str());
    assert_eq!(connection["connectionId"], named.as_str());
    let second = connection_id("anthropic-cli", Some("other@example.test"));
    let mut two = metadata.clone();
    two["connections"].as_array_mut().unwrap().push(json!({"connectionId":second,"driverId":"anthropic-cli","accountRef":"other@example.test"}));
    assert_eq!(offered_model(&two, &choice).unwrap_err().code, "model_choice_not_offered");
}

/// The id an account's connection has kept since before the Rust engine: saved
/// chats, automations and accounts hold it, so its bytes may not move. It names
/// the account to nobody and is not split back into an agent.
#[test]
fn an_accounts_connection_id_never_moves_and_tells_nothing_about_the_account() {
    use crate::runtime::plan_stores::codex_threads::connection_id;
    use fn2::{accounts::profiles, connections_runtime::legacy_alias};
    let alpha = connection_id("codex", Some("acct_alpha"));
    assert_eq!(alpha, "95ea49f37526e7f887ee9469bf539c2a");
    assert_eq!(connection_id("codex", Some("acct_alpha")), alpha);
    assert_eq!(profiles::connection_id("codex", "acct_alpha"), alpha, "both derivations give the saved id");
    let ids = [
        alpha,
        connection_id("codex", Some("acct_beta")),
        connection_id("codex", Some("")),
        connection_id("codex", None),
        connection_id("anthropic-cli", Some("acct_alpha")),
        connection_id("openai", None),
    ];
    assert_eq!(legacy_alias("openai").as_deref(), Some(ids[5].as_str()));
    assert_eq!(ids.iter().collect::<std::collections::BTreeSet<_>>().len(), ids.len());
    for id in &ids {
        assert!(id.len() == 32 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')), "{id}");
    }
}

/// A run is bound only to a model its own connection offers: another agent's
/// connection, a name in other letters, or a name that is no single model is refused.
#[test]
fn a_choice_that_names_another_agent_or_no_single_model_is_refused() {
    use fn2::json::json;
    let metadata = json!({"models":[{"label":"Local","modelChoice":{"connectionId":"local","driverId":"creator-local","modelId":"Qwen2.5:0.5B","harnessId":"codex"}}],
        "connections":[{"connectionId":"local","driverId":"creator-local"},{"connectionId":"claude","driverId":"anthropic-cli"}]});
    let choice = |connection: &str, driver: &str, model: &str| ModelChoice {
        connection_id: connection.into(), driver_id: driver.into(), model_id: model.into(), harness_id: "codex".into(),
    };
    let (model, _) = offered_model(&metadata, &choice("local", "creator-local", "Qwen2.5:0.5B")).unwrap();
    assert_eq!(model["modelChoice"]["modelId"], "Qwen2.5:0.5B");
    for (connection, driver, model) in [
        ("claude", "creator-local", "Qwen2.5:0.5B"), ("local", "anthropic-cli", "Qwen2.5:0.5B"),
        ("local", "creator-local", "qwen2.5:0.5b"), ("local", "creator-local", "auto"),
        ("local", "creator-local", "codevalanche-auto"), ("local", "creator-local", ""),
    ] {
        let refused = offered_model(&metadata, &choice(connection, driver, model)).unwrap_err();
        assert_eq!(refused.code, "model_choice_not_offered", "{connection} {driver} {model}");
    }
}

#[test]
fn metadata_requires_a_matching_account_on_the_selected_driver_and_connection() {
    let feed = fn2::json::json!({
        "connections": [
            {"driverId":"codex","connectionId":"one","accountRef":"a"},
            {"driverId":"anthropic-cli","connectionId":"two","accountRef":"a"}
        ],
        "models": [
            {"modelChoice":{"driverId":"codex"},"connections":[
                {"connectionId":"one","accountRef":"b"},
                {"connectionId":"two","accountRef":"c"}
            ]}
        ]
    });
    let check = |id, account| verify_metadata_connection(&feed, "codex", id, Some(account), || true);
    for (id, account) in [("one", "a"), ("one", "b"), ("two", "c")] {
        check(id, account).unwrap();
    }
    for (id, account) in [("two", "a"), ("one", "c"), ("cvconn_slot", "a"), ("", "b")] {
        assert_eq!(check(id, account).unwrap_err().code, "exact_native_account_unavailable");
    }
    assert_eq!(check("unknown", "a").unwrap_err().code, "native_connection_unavailable");
}

#[path = "fn2_acquire_models_tests.rs"]
mod acquisition_tests;

/// Audit of 22 Dec 2026: "Automatic" leaves by its own door, so it was handed
/// the app's whole environment while an exact model was not. The agent process
/// of either choice sees the person's terminal and nothing the app holds.
#[test]
fn an_automatic_run_is_handed_nothing_the_app_holds() {
    use codevalanche_ai_connections::{configured::{fsx, identity}, native_custody::private_acl::secure_private_path};
    struct Network;
    impl fn2::HttpTransport for Network { fn execute(&self, _: fn2::HttpRequest) -> Result<fn2::HttpResponse, fn2::TransportError> { Err(fn2::TransportError::Upstream) } }
    struct Custody;
    impl fn2::SecretCustody for Custody {
        fn available(&self) -> bool { false }
        fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> { Err("unavailable".into()) }
        fn decrypt(&self, _: &[u8]) -> Result<String, String> { Err("unavailable".into()) }
    }
    struct Held;
    impl InvocationLease for Held { fn assert_current(&self) -> AgentResult<()> { Ok(()) } }
    struct Authority;
    impl ModelInvocationAuthority for Authority {
        fn reserve(&self, _: &AgentContext, _: &AcquireModel, _: &ModelFacts) -> AgentResult<InvocationAdmission> { Ok(InvocationAdmission::Ready(Box::new(Held))) }
    }
    impl ThirdPartyMaterialPort for Authority {
        fn acquire(&self, _: &fn2::Context, _: &AcquireModel, _: &ModelFacts) -> AgentResult<Box<dyn QualifiedProgram>> { panic!("a native program") }
    }
    let dir = tempfile::tempdir().unwrap();
    let (profile, home, work) = (dir.path().join("profile"), dir.path().join("claude-home"), dir.path().join("work"));
    for path in [&profile, &home] { fsx::ensure_private_directory(path).unwrap(); }
    std::fs::create_dir(&work).unwrap();
    for (name, text) in [(".claude.json", r#"{"oauthAccount":{"emailAddress":"primary@example.test"}}"#), (".credentials.json", r#"{"synthetic":true}"#)] {
        std::fs::write(home.join(name), text).unwrap();
        secure_private_path(&home.join(name), false).unwrap();
    }
    let cli = dir.path().join("claude.exe");
    std::fs::write(&cli, b"synthetic").unwrap();
    #[cfg(unix)]
    std::fs::set_permissions(&cli, std::os::unix::fs::PermissionsExt::from_mode(0o700)).unwrap();
    let show = |path: &std::path::Path| path.to_str().unwrap().to_owned();
    let connection = identity::ensure_slot(&identity::Env::new(Some(&show(&profile))), "claude-primary").unwrap();
    let delta = json!({"v": 1, "original": {"NODE_ENV": "development"}, "added": ["PORT", "HOSTNAME", "ANTHROPIC_API_KEY", "OPENAI_API_KEY"]}).to_string();
    let env = [
        ("HOME", show(dir.path())), ("USERPROFILE", show(dir.path())), ("CODEX_HOME", show(dir.path())), ("CLAUDE_CONFIG_DIR", show(&home)),
        ("CODEVALANCHE_CLAUDE_CLI_PATH", show(&cli)), ("CODEVALANCHE_DESKTOP_USER_DATA_DIR", show(&profile)),
        ("CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA", delta), ("CODEVALANCHE_DESKTOP_LAUNCH_TOKEN", "app-token".into()),
        ("NODE_ENV", "production".into()), ("PORT", "56963".into()), ("HOSTNAME", "127.0.0.1".into()),
        ("ANTHROPIC_API_KEY", "app-anthropic".into()), ("OPENAI_API_KEY", "app-openai".into()),
        ("PERSONS_OWN", "kept".into()),
    ].into_iter().map(|(name, value)| (name.to_owned(), value)).chain(std::env::var("SystemRoot").map(|root| ("SystemRoot".to_owned(), root))).collect();
    let context = fn2::Context::new(profile.clone(), env, 1_800_000_000_000, Arc::new(Network), Arc::new(Custody)).unwrap();
    let port = Fn2AiPort::new(Arc::new(AiConnections::new(&context)), context, Arc::new(Authority), Arc::new(Authority)).unwrap();
    let ctx = AgentContext { projects: codevalanche_projects::ProjectsContext { storage_root: dir.path().join("workspaces"), profile_dir: profile, home_dir: dir.path().into(), tenant_id: "t".into(), owner_id: "o".into(), now: "2026-12-22T18:00:00Z".into(), authorization: None }, request_id: "r".into(), now: "2026-12-22T18:00:00Z".into() };
    let choice = json!({"kind": "agent_default", "connectionId": connection, "driverId": "anthropic-cli", "harnessId": "claude-code"});
    let request = AcquireModel {
        choice: ModelChoice { connection_id: connection, driver_id: "anthropic-cli".into(), model_id: String::new(), harness_id: "claude-code".into() },
        native_default: Some(NativeDefault { choice: choice.clone(), owned: choice, harness_turn: false, workspace_root: Some(show(&work)) }),
        effort: None, native_permission: None, workspace: work, workspace_id: "w".into(), conversation_id: "c".into(), provider_request: json!({}), stop: Default::default(), notice: None,
    };
    let run = match port.acquire(&ctx, &request) { Ok(ModelAdmission::Ready(run)) => run, Ok(_) => panic!("paused"), Err(_) => panic!("refused") };
    let env = run.launch_material(&[]).unwrap().environment;
    for name in ["CODEVALANCHE_DESKTOP_LAUNCH_TOKEN", "CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA", "PORT", "HOSTNAME", "ANTHROPIC_API_KEY", "OPENAI_API_KEY"] {
        assert!(!env.contains_key(name), "Automatic was handed {name}");
    }
    let has = |name: &str| env.get(name).map(String::as_str);
    assert_eq!((has("NODE_ENV"), has("PERSONS_OWN")), (Some("development"), Some("kept")));
    assert_eq!(has("MCP_TOOL_TIMEOUT"), Some("86400000"), "a card waits for the person");
    assert_eq!(has("CLAUDE_CONFIG_DIR"), home.to_str(), "still the account it was admitted under");

    // What the project sets for its agents is the project's, also under a name the app
    // holds a value for (and also when the two are the same); the subscription stays.
    let set = [("OPENAI_API_KEY", "app-openai"), ("GEMINI_API_KEY", "project-gemini"), ("PORT", "3000"), ("NODE_ENV", "test"), ("ANTHROPIC_API_KEY", "project-anthropic")];
    let of_project = port.clone().with_project_environment(Arc::new(move |_, _, base| {
        let own: std::collections::BTreeMap<_, _> = set.map(|(name, value)| (name.to_owned(), value.to_owned())).into();
        let mut environment = base.clone();
        environment.extend(own.clone());
        Ok(Some(ProjectEnvironment { environment, private_values: vec![], own }))
    }));
    let run = match of_project.acquire(&ctx, &request) { Ok(ModelAdmission::Ready(run)) => run, Ok(_) => panic!("paused"), Err(_) => panic!("refused") };
    let env = run.launch_material(&[]).unwrap().environment;
    let has = |name: &str| env.get(name).map(String::as_str);
    assert_eq!((has("OPENAI_API_KEY"), has("GEMINI_API_KEY"), has("PORT"), has("NODE_ENV")), (Some("app-openai"), Some("project-gemini"), Some("3000"), Some("test")));
    for name in ["ANTHROPIC_API_KEY", "CODEVALANCHE_DESKTOP_LAUNCH_TOKEN", "CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA", "HOSTNAME"] {
        assert!(!env.contains_key(name), "a project's agent was handed {name}");
    }

    // Settings kept through a link: the start names that file, not a general failure.
    let (kept, project) = (dir.path().join("kept-elsewhere.json"), request.workspace.join(".claude"));
    std::fs::write(&kept, b"{}").unwrap();
    std::fs::create_dir(&project).unwrap();
    std::fs::hard_link(&kept, project.join("settings.json")).unwrap();
    assert_eq!(port.acquire(&ctx, &request).err().unwrap().code, "native_default_claude_settings_linked");
}

/// V16: the Codex that lists permissions, and the Claude that lists its
/// commands, are the person's CLIs too: they hold none of the app's keys.
#[test]
fn a_metadata_process_is_never_handed_what_the_app_holds_for_itself() {
    use codevalanche_ai_connections::native_custody::secrets_store::PROVIDER_ENV_VARS;
    struct Offline;
    impl fn2::HttpTransport for Offline {
        fn execute(&self, _: fn2::HttpRequest) -> Result<fn2::HttpResponse, fn2::TransportError> {
            Err(fn2::TransportError::Upstream)
        }
    }
    impl fn2::SecretCustody for Offline {
        fn available(&self) -> bool { false }
        fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> { Err("unavailable".into()) }
        fn decrypt(&self, _: &[u8]) -> Result<String, String> { Err("unavailable".into()) }
    }
    let app: Vec<&str> = PROVIDER_ENV_VARS.iter().map(|(_, name)| *name).collect();
    let own = ["CODEVALANCHE_SESSION_SECRET", "CODEVALANCHE_DESKTOP_LAUNCH_TOKEN", "CODEVALANCHE_NEW_SECRET_NOBODY_LISTED"];
    let mut env: std::collections::BTreeMap<String, String> = app.iter().chain(&own).map(|name| ((*name).to_owned(), "synthetic".to_owned())).collect();
    env.insert("CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA".into(), json!({"v": 1, "added": app, "original": {}}).to_string());
    env.insert("CODEX_HOME".into(), "/homes/codex".into());
    env.insert("MY_OWN_VARIABLE".into(), "mine".into());
    let context = fn2::Context::new(std::env::temp_dir(), env, 0, std::sync::Arc::new(Offline), std::sync::Arc::new(Offline)).unwrap();
    for provider in [Provider::Codex, Provider::Claude] {
        let given = metadata_child_environment(provider, &mut context.clone());
        let leaked: Vec<&String> = given.keys().filter(|name| app.contains(&name.as_str()) || name.starts_with("CODEVALANCHE_")).collect();
        assert!(leaked.is_empty(), "{} was handed {leaked:?}", if provider == Provider::Codex { "Codex" } else { "Claude" });
        assert_eq!(given.get("MY_OWN_VARIABLE").map(String::as_str), Some("mine"));
        assert_eq!(given.get("CODEX_HOME").map(String::as_str), Some("/homes/codex"), "it still reads the same home");
    }
}

/// The project's key reaches the commands of its agents and never replaces, or
/// becomes, the one a run signs in with.
#[test]
fn a_projects_key_reaches_its_agents_and_changes_no_account() {
    use crate::provider_routes::env::{give_project_values, Env};
    let map = |pairs: &[(&str, &str)]| pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect::<Env>();
    let project = map(&[("DEEPSEEK_API_KEY", "project"), ("OPENAI_API_KEY", "project"), ("ANTHROPIC_API_KEY", "project"), ("ANTHROPIC_AUTH_TOKEN", "project"),
        ("CLAUDE_CODE_OAUTH_TOKEN", "project"), ("CODEX_API_KEY", "project"), ("PORT", "3000"), ("CODEVALANCHE_ANYTHING", "project"), ("MY_OWN", "project")]);
    let given = |harness: &str, launch: &[(&str, &str)]| {
        let mut env = map(launch);
        give_project_values(harness, &mut env, &project);
        env.into_iter().filter(|(_, value)| value == "project").map(|(name, _)| name).collect::<Vec<_>>()
    };
    assert_eq!(given("claude-code", &[]), ["CODEX_API_KEY", "DEEPSEEK_API_KEY", "OPENAI_API_KEY"]);
    assert_eq!(given("codex", &[]), ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "DEEPSEEK_API_KEY", "OPENAI_API_KEY"]);
    // A run on a saved key keeps that key.
    let selected = given("codex", &[("OPENAI_API_KEY", "selected"), ("DEEPSEEK_API_KEY", "selected")]);
    assert!(!selected.iter().any(|name| name == "OPENAI_API_KEY" || name == "DEEPSEEK_API_KEY"));
    // These sign in with whatever key their environment has: it stays the app's choice.
    for harness in ["opencode", "pi", "muse", "acp", "gemini-cli", "zcode", "deepseek-harness"] {
        assert!(given(harness, &[]).is_empty(), "{harness}");
    }
}

/// The door that hands a project's keys to its agents opens for nothing else: no
/// name that picks a program, a server or an account goes through it, in any case.
#[test]
fn a_projects_values_pick_no_program_server_or_account() {
    use crate::provider_routes::env::{give_project_values, Env};
    let names = ["PATH", "PATHEXT", "COMSPEC", "NODE_OPTIONS", "NODE_PATH", "NODE_EXTRA_CA_CERTS", "LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_INSERT_LIBRARIES",
        "BASH_ENV", "ENV", "SHELL", "PYTHONSTARTUP", "GIT_SSH_COMMAND", "GIT_ASKPASS", "GIT_CONFIG_GLOBAL", "GIT_EXEC_PATH", "HTTPS_PROXY", "HTTP_PROXY",
        "ALL_PROXY", "NO_PROXY", "SSL_CERT_FILE", "ANTHROPIC_BASE_URL", "ANTHROPIC_CUSTOM_HEADERS", "OPENAI_BASE_URL", "CODEX_HOME", "CLAUDE_CONFIG_DIR",
        "CLAUDE_CODE_USE_BEDROCK", "AWS_BEARER_TOKEN_BEDROCK", "HOME", "USERPROFILE", "APPDATA", "CODEVALANCHE_DESKTOP_LAUNCH_TOKEN"];
    let mixed = |name: &str| name.char_indices().map(|(i, c)| if i % 2 == 0 { c.to_ascii_lowercase() } else { c }).collect::<String>();
    let project: Env = names.iter().flat_map(|n| [n.to_string(), n.to_lowercase(), mixed(n)]).map(|n| (n, "project".to_owned())).collect();
    let sign_in: Env = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"].iter()
        .flat_map(|n| [n.to_string(), n.to_lowercase(), mixed(n)]).map(|n| (n, "project".to_owned())).collect();
    let launch: Env = [("PATH", "app"), ("CODEX_HOME", "app"), ("HTTPS_PROXY", "app")].map(|(k, v)| (k.to_owned(), v.to_owned())).into();
    for harness in ["claude-code", "codex", "gemini-cli", "opencode", "pi", "muse", "acp", "zcode", "deepseek-harness", ""] {
        let mut env = launch.clone();
        give_project_values(harness, &mut env, &project);
        assert_eq!(env, launch, "{harness}");
    }
    let mut env = launch.clone();
    give_project_values("claude-code", &mut env, &sign_in);
    assert_eq!(env, launch);
    give_project_values("codex", &mut env, &Env::from([("codex_api_key".to_owned(), "project".to_owned()), ("Codex_Api_Key".to_owned(), "project".to_owned())]));
    assert_eq!(env, launch);
}
