use super::*;
use codevalanche_process_supervisor::windows_process::{output_hidden, windows_command_prompt};
use crate::{
    accounts::{codex_home, process},
    configured::{
        authentication::{describe, resolve_source, Observer, Target},
        identity,
        observation::Catalog,
    },
    domain::AiConnections,
    flows::{
        http::{LOGIN_PATH, SETUP_PATH},
        setup::{Action, Outcome, SetupService, Target as FlowTarget},
        setup_sources::{CliLaunch, Qualifier, Row, SetupSources},
    },
    wire::WireRequest,
};
use std::time::{Duration, Instant};

struct QualifiedCodex;
impl Qualifier for QualifiedCodex {
    fn row(&self, ctx: &Context, _: &str) -> Result<Option<Row>, ()> {
        Ok(Some(Row {
            state: "auth_required".into(),
            executable_path: ctx.env("FN2_CODEX_EXECUTABLE").map(str::to_owned),
            ..Row::default()
        }))
    }

    fn kimi_launch(&self, _: &Context, _: &Row) -> Option<CliLaunch> {
        None
    }
}

fn auth(home: &Path, account: &str, label: &str) -> Vec<u8> {
    write_codex_auth(home, account);
    let path = home.join("auth.json");
    let mut value: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    value["tokens"]["refresh_token"] = json!(label);
    let bytes = serde_json::to_vec(&value).unwrap();
    fs::write(path, &bytes).unwrap();
    bytes
}

struct Reconnect {
    fixture: Fixture,
    owner: AiConnections,
    connection: String,
    other_home: PathBuf,
    synthetic_auth: PathBuf,
    login_witness: PathBuf,
    history: PathBuf,
    old_snapshot: Vec<(PathBuf, SystemTime, Vec<u8>)>,
    terminal_snapshot: Vec<(PathBuf, SystemTime, Vec<u8>)>,
    other_history: PathBuf,
    registry: PathBuf,
}

impl Reconnect {
    fn new(other_account: &str) -> Self {
        let mut fixture = Fixture::new();
        auth(&fixture.app, "acct-a", "historical-auth-must-not-be-copied");
        let rules = fixture.app.join("rules");
        let terminal_rules = fixture.personal.join("rules");
        fs::create_dir(&terminal_rules).unwrap();
        fs::write(terminal_rules.join("terminal"), b"terminal rules sentinel").unwrap();
        let mut command = windows_command_prompt().unwrap();
        command
            .args(["/D", "/C", "mklink", "/J"])
            .arg(&rules)
            .arg(&terminal_rules);
        let linked = output_hidden(&mut command).unwrap();
        assert!(linked.status.success(), "{linked:?}");
        assert!(
            process::validate_codex_auxiliary_home(&fixture.ctx.user_data, &fixture.app).is_err()
        );

        fs::create_dir_all(fixture.app.join("sessions")).unwrap();
        fs::write(
            fixture.app.join("sessions/older.jsonl"),
            b"historical native thread",
        )
        .unwrap();
        let history = fixture.ctx.user_data.join("fixture-visible-history.json");
        fs::write(&history, br#"[{"role":"user","body":"Earlier question"},{"role":"assistant","body":"Earlier answer"}]"#).unwrap();
        let registry = fixture.ctx.user_data.join("codex-threads.json");
        fs::write(&registry, br#"{"fixture":"older-thread"}"#).unwrap();

        let other_home = fixture
            .ctx
            .user_data
            .join("codex-account-profiles/acct_0a0b0c0d");
        auth(&other_home, other_account, "existing-owned-session");
        assert_eq!(
            codex_home::ready_account(&other_home).as_deref(),
            Some(other_account)
        );
        let other_history = other_home.join("sessions/another-thread.jsonl");
        fs::create_dir_all(other_history.parent().unwrap()).unwrap();
        fs::write(&other_history, b"existing clean profile history").unwrap();

        let synthetic_auth = fixture._temp.path().join("synthetic-login");
        fs::create_dir(&synthetic_auth).unwrap();
        let response = synthetic_auth.join("auth.json");
        let login_witness = synthetic_auth.join("auth.json.before-login");
        fs::write(&login_witness, b"").unwrap();
        fixture.ctx.env.insert(
            "FN2_FIXTURE_LOGIN_RESPONSE".into(),
            response.display().to_string(),
        );
        let Target::Slot {
            connection_id: connection,
            ..
        } = primary_target(&fixture.ctx)
        else {
            unreachable!()
        };
        let owner = AiConnections::new(&fixture.ctx).with_flow_qualifier(Arc::new(QualifiedCodex));
        let old_snapshot = snapshot(&fixture.app);
        let terminal_snapshot = snapshot(&fixture.personal);
        Self {
            fixture,
            owner,
            connection,
            other_home,
            synthetic_auth,
            login_witness,
            history,
            old_snapshot,
            terminal_snapshot,
            other_history,
            registry,
        }
    }

    fn request(&self, method: &str, query: &str, data: &Value) -> Value {
        self.request_at(SETUP_PATH, method, query, data)
    }

    fn request_at(&self, path: &str, method: &str, query: &str, data: &Value) -> Value {
        let body = serde_json::to_vec(data).unwrap();
        let response = self.owner.flow_route(
            &self.fixture.ctx,
            &WireRequest {
                method,
                path,
                raw_query: query,
                headers: &[],
                body: &body,
            },
            "f7-reconnect-edges-session",
        );
        serde_json::from_slice(&response.body).unwrap()
    }

    fn reconnect_saved_profile(&self, connection: &str, account: &str) {
        let expected = auth(
            &self.synthetic_auth,
            account,
            "written-by-saved-profile-login",
        );
        let started = self.request_at(
            LOGIN_PATH,
            "POST",
            "",
            &json!({
                "action": "start",
                "requestId": uuid::Uuid::new_v4().to_string(),
                "harnessId": "codex",
                "configuredConnectionId": connection,
            }),
        );
        let flow = started["flow"]["flowId"]
            .as_str()
            .expect("saved profile login flow");
        let query = format!("flowId={flow}&configuredConnectionId={connection}");
        let deadline = Instant::now() + Duration::from_secs(12);
        loop {
            let status = self.request_at(LOGIN_PATH, "GET", &query, &Value::Null);
            assert_eq!(
                status["flow"]["configuredConnectionId"], connection,
                "{status}"
            );
            match status["flow"]["state"].as_str() {
                Some("completed") => break,
                Some("pending" | "waiting") => assert!(Instant::now() < deadline, "{status}"),
                _ => panic!("saved profile login did not complete: {status}"),
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(
            fs::read(self.other_home.join("auth.json")).unwrap(),
            expected
        );
    }

    fn settle(&self, receipt: Value) -> Value {
        let setup = &receipt["setup"];
        assert_eq!(
            setup["configuredConnectionId"], self.connection,
            "{receipt}"
        );
        let flow = setup["flowId"].as_str().expect("native Settings flow");
        let query = format!("flowId={flow}&configuredConnectionId={}", self.connection);
        let deadline = Instant::now() + Duration::from_secs(12);
        loop {
            let status = self.request("GET", &query, &Value::Null);
            let setup = &status["setup"];
            assert_eq!(setup["configuredConnectionId"], self.connection, "{status}");
            if matches!(
                setup["state"].as_str(),
                Some("failed" | "observed" | "cancelled")
            ) && setup["canCancel"] == false
            {
                return status;
            }
            assert!(
                Instant::now() < deadline,
                "native Settings flow did not settle: {status}"
            );
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn start(&self) -> Value {
        self.settle(self.request(
            "POST",
            "",
            &json!({
                "action":"start","requestId":uuid::Uuid::new_v4().to_string(),
                "source":"codex-primary","intent":"login","configuredConnectionId":self.connection
            }),
        ))
    }

    fn retry(&self, previous: &Value) -> Value {
        let retry = self.settle(self.request(
            "POST",
            "",
            &json!({
                "action":"retry","requestId":uuid::Uuid::new_v4().to_string(),
                "flowId":previous["setup"]["flowId"],"configuredConnectionId":self.connection
            }),
        ));
        assert_ne!(retry["setup"]["flowId"], previous["setup"]["flowId"]);
        retry
    }

    fn check_history_and_identity(&self) {
        assert_eq!(snapshot(&self.fixture.app), self.old_snapshot);
        assert_eq!(snapshot(&self.fixture.personal), self.terminal_snapshot);
        assert_eq!(fs::read(&self.history).unwrap(), br#"[{"role":"user","body":"Earlier question"},{"role":"assistant","body":"Earlier answer"}]"#);
        assert_eq!(
            fs::read(&self.other_history).unwrap(),
            b"existing clean profile history"
        );
        assert_eq!(
            fs::read(&self.registry).unwrap(),
            br#"{"fixture":"older-thread"}"#
        );
        assert_eq!(
            identity::read_slot(
                &identity::Env::new(self.fixture.ctx.env("CODEVALANCHE_DESKTOP_USER_DATA_DIR")),
                "codex-primary"
            ),
            Some(self.connection.clone())
        );
    }

    fn login_attempts(&self) -> Vec<(PathBuf, bool)> {
        fs::read_to_string(&self.login_witness)
            .unwrap()
            .lines()
            .map(|line| {
                let (home, state) = line
                    .split_once('\t')
                    .expect("contained login entry witness");
                let home = PathBuf::from(home);
                assert_ne!(home, self.fixture.app);
                assert_ne!(home, self.fixture.personal);
                assert!(
                    process::validate_codex_auxiliary_home(&self.fixture.ctx.user_data, &home)
                        .is_ok()
                );
                let had_auth = match state {
                    "present" => true,
                    "absent" => false,
                    _ => panic!("malformed login witness"),
                };
                (home, had_auth)
            })
            .collect()
    }

    fn authenticated_home(&self, receipt: &Value) -> PathBuf {
        assert_eq!(receipt["setup"]["state"], "observed", "{receipt}");
        assert_eq!(
            receipt["setup"]["observation"], "authenticated",
            "{receipt}"
        );
        let ctx = &self.fixture.ctx;
        let selected = process::codex_account_home(ctx, None);
        assert_ne!(selected, self.fixture.app);
        assert_ne!(selected, self.fixture.personal);
        assert_eq!(
            codex_home::ready_account(&selected).as_deref(),
            Some("acct-a")
        );
        assert_eq!(
            codex_home::write_home(ctx, &self.fixture.app).unwrap(),
            selected
        );
        selected
    }
}

#[test]
fn f7_reconnect_edges_native_refusal_and_retry_preserve_the_other_account() {
    let test = Reconnect::new("acct-b");
    let unrelated = snapshot(&test.other_home);
    assert!(codex_home::write_home(&test.fixture.ctx, &test.fixture.app).is_err());
    let refused = test.start();
    assert_eq!(refused["setup"]["state"], "failed", "{refused}");
    assert_eq!(
        refused["setup"]["error"], "native_setup_launch_failed",
        "{refused}"
    );
    assert_ne!(refused["setup"]["observation"], "authenticated");
    let attempts = test.login_attempts();
    assert_eq!(attempts.len(), 1);
    assert_ne!(attempts[0].0, test.other_home);
    assert!(
        !attempts[0].1,
        "no auth entered the refused child's destination"
    );
    assert_eq!(
        process::codex_account_home(&test.fixture.ctx, None),
        test.fixture.app
    );
    assert!(codex_home::write_home(&test.fixture.ctx, &test.fixture.app).is_err());
    test.check_history_and_identity();
    assert_eq!(snapshot(&test.other_home), unrelated);

    let fresh = auth(
        &test.synthetic_auth,
        "acct-a",
        "written-only-by-native-fixture-on-retry",
    );
    let retried = test.retry(&refused);
    let selected = test.authenticated_home(&retried);
    assert_ne!(selected, test.other_home);
    let attempts = test.login_attempts();
    assert_eq!(attempts.as_slice().get(1), Some(&(selected.clone(), false)));
    assert_eq!(attempts.len(), 2);
    assert_eq!(fs::read(selected.join("auth.json")).unwrap(), fresh);
    assert_eq!(snapshot(&test.other_home), unrelated);
    test.check_history_and_identity();
    println!("F7_RECONNECT_EDGES native refusal then Retry retained A and left ready B untouched");
}

#[test]
fn f7_reconnect_edges_an_existing_same_account_cannot_replace_its_history() {
    let test = Reconnect::new("acct-a");
    let clean_auth = fs::read(test.other_home.join("auth.json")).unwrap();
    let fresh = auth(
        &test.synthetic_auth,
        "acct-a",
        "written-only-by-native-fixture",
    );
    let observed = test.start();
    let selected = test.authenticated_home(&observed);
    assert_eq!(
        selected, test.other_home,
        "verified clean A should take priority"
    );
    let attempts = test.login_attempts();
    assert!(
        attempts.len() <= 1,
        "one explicit reconnect must not start multiple logins"
    );
    let expected_auth = match attempts.first() {
        None => clean_auth,
        Some((destination, had_auth)) => {
            assert_eq!(destination, &selected);
            assert!(*had_auth, "the probe already had its own ready session");
            fresh
        }
    };
    assert_eq!(fs::read(selected.join("auth.json")).unwrap(), expected_auth);

    test.check_history_and_identity();
    println!(
        "F7_RECONNECT_EDGES an owned same-account session did not replace any historical data"
    );
}

#[test]
fn f7_reconnect_edges_primary_selection_stays_with_the_verified_account() {
    let test = Reconnect::new("acct-a");
    let ctx = &test.fixture.ctx;
    let env = identity::Env::new(ctx.env("CODEVALANCHE_DESKTOP_USER_DATA_DIR"));
    let profile = test.other_home.file_name().unwrap().to_str().unwrap();
    let saved = identity::ensure_account(&env, "codex", profile).unwrap();
    assert_ne!(saved, test.connection);
    let observed = test.start();
    assert_eq!(test.authenticated_home(&observed), test.other_home);

    let target = Target::Slot {
        slot: "codex-primary",
        connection_id: test.connection.clone(),
    };
    let initial = resolve_source(ctx, &target).unwrap();
    assert_eq!(initial.home, test.other_home);
    assert_eq!(initial.source.subject.as_deref(), Some("acct-a"));
    test.reconnect_saved_profile(&saved, "acct-a");
    let renewed = resolve_source(ctx, &target).unwrap();
    assert_eq!(renewed.home, test.other_home);
    assert_eq!(renewed.source.subject.as_deref(), Some("acct-a"));
    assert_ne!(renewed.source.fingerprint, initial.source.fingerprint);

    test.reconnect_saved_profile(&saved, "acct-b");
    let primary = resolve_source(ctx, &target).unwrap();
    assert_eq!(primary.source.subject.as_deref(), Some("acct-a"));
    assert_eq!(primary.home, test.fixture.app);
    assert!(codex_home::write_home(ctx, &primary.home).is_err());
    let managed = Target::Managed {
        harness: "codex",
        profile_id: profile.to_owned(),
        connection_id: saved,
    };
    assert_eq!(
        resolve_source(ctx, &managed)
            .unwrap()
            .source
            .subject
            .as_deref(),
        Some("acct-b")
    );
    test.check_history_and_identity();
}

#[test]
fn f7_reconnect_edges_retry_confirms_an_already_published_login() {
    confirm_published_login(PendingReconnect::Retry);
}

#[test]
fn f7_reconnect_edges_new_start_confirms_an_already_published_login() {
    confirm_published_login(PendingReconnect::Start);
}

#[test]
fn f7_reconnect_edges_reauthenticates_rejected_pending_session() {
    confirm_published_login(PendingReconnect::Reauthenticate);
}

#[test]
fn f7_reconnect_edges_reauthenticates_rejected_saved_profile_during_first_migration() {
    let test = Reconnect::new("acct-a");
    let ctx = &test.fixture.ctx;
    let saved_auth = fs::read(test.other_home.join("auth.json")).unwrap();
    fs::write(
        test.other_home.join("fixture-reconnect-required"),
        b"reauthenticate",
    )
    .unwrap();
    assert_eq!(
        codex_home::ready_account(&test.other_home).as_deref(),
        Some("acct-a")
    );
    assert_eq!(
        codex_home::write_home(ctx, &test.fixture.app).unwrap(),
        test.other_home
    );

    auth(
        &test.synthetic_auth,
        "acct-b",
        "wrong-account-during-first-migration",
    );
    let rejected = test.start();
    assert_eq!(rejected["setup"]["state"], "failed", "{rejected}");
    assert_eq!(rejected["setup"]["error"], "native_setup_readback_failed");
    let launches = test.login_attempts();
    assert_eq!(
        launches.len(),
        1,
        "Reconnect must launch when the locally identified saved session is rejected by Codex"
    );
    let (refused_home, had_auth) = &launches[0];
    assert_ne!(refused_home, &test.other_home);
    assert!(!had_auth);
    assert_eq!(
        codex_home::ready_account(refused_home).as_deref(),
        Some("acct-b")
    );
    assert_eq!(process::codex_account_home(ctx, None), test.fixture.app);
    assert_eq!(
        fs::read(test.other_home.join("auth.json")).unwrap(),
        saved_auth
    );

    let expected = auth(
        &test.synthetic_auth,
        "acct-a",
        "native-reauthentication-during-first-migration",
    );
    let renewed = test.authenticated_home(&test.retry(&rejected));
    assert_ne!(renewed, test.other_home);
    assert_eq!(fs::read(renewed.join("auth.json")).unwrap(), expected);
    assert_eq!(
        fs::read(test.other_home.join("auth.json")).unwrap(),
        saved_auth
    );
    let launches = test.login_attempts();
    assert_eq!(launches.len(), 2);
    assert_eq!(launches[1], (renewed, false));
    test.check_history_and_identity();
}

enum PendingReconnect {
    Retry,
    Start,
    Reauthenticate,
}

fn confirm_published_login(reconnect: PendingReconnect) {
    let test = Reconnect::new("acct-b");
    auth(
        &test.synthetic_auth,
        "acct-a",
        "native-login-awaiting-inventory",
    );
    let ctx = &test.fixture.ctx;
    let catalog = Catalog::new(
        60_000,
        3_000,
        Arc::new(|| crate::configured::fsx::now_ms() as i64),
    );
    let observer = Observer::new(catalog.clone());
    let target = Target::Slot {
        slot: "codex-primary",
        connection_id: test.connection.clone(),
    };
    let original = resolve_source(ctx, &target).unwrap();
    let mut blocking_ticket = describe(&target, Some(&original.source)).unwrap();
    blocking_ticket.explicit_scope.connection_id = format!("cvconn_{}", uuid::Uuid::new_v4());
    // Exhaust the observer's safe ticket range for this one attempt. The real
    // observer sees this unrelated ticket, but retiring it leaves the primary
    // slot free to receive a normal ticket on Retry.
    const MAX_TICKET: u64 = 9_007_199_254_740_991;
    assert!(catalog.begin(&blocking_ticket, MAX_TICKET));
    let sources = Arc::new(SetupSources::new(
        ctx.clone(),
        observer.clone(),
        Arc::new(QualifiedCodex),
        Some(ctx.user_data.clone()),
    ));
    let service = SetupService::new(
        sources,
        ctx.env("CODEVALANCHE_DESKTOP_USER_DATA_DIR").unwrap(),
        Arc::new(|| crate::configured::fsx::now_ms() as u64),
    )
    .unwrap();
    let session = "f7-reconnect-catalog-unavailable";
    let settle = |started: Outcome| {
        let started = started.setup.expect("setup flow");
        let target = FlowTarget {
            flow_id: started.flow_id,
            connection_id: test.connection.clone(),
        };
        let deadline = Instant::now() + Duration::from_secs(12);
        loop {
            let status = service.read(&target, session);
            let setup = status.setup.expect("setup readback");
            assert_eq!(setup.connection_id, test.connection);
            if matches!(setup.state, "failed" | "observed" | "cancelled") {
                return setup;
            }
            assert!(Instant::now() < deadline, "{setup:?}");
            std::thread::sleep(Duration::from_millis(20));
        }
    };
    let start = || Action::Start {
        request_id: uuid::Uuid::new_v4().to_string(),
        source: "codex-primary",
        intent: "login",
        connection_id: Some(test.connection.clone()),
    };
    let attempted = settle(service.execute(&start(), session));
    let selected = process::codex_account_home(ctx, None);
    assert_ne!(selected, test.fixture.app);
    assert_eq!(
        codex_home::ready_account(&selected).as_deref(),
        Some("acct-a")
    );
    assert_eq!(test.login_attempts(), [(selected.clone(), false)]);
    assert!(observer.evidence(ctx, &target).is_none());
    assert_eq!(attempted.state, "failed");
    assert_eq!(attempted.observation, "unknown");
    assert_eq!(attempted.error, Some("native_setup_readback_failed"));

    assert!(catalog.retire(&blocking_ticket.explicit_scope.connection_id, MAX_TICKET));
    let action = match reconnect {
        PendingReconnect::Retry => Action::Retry {
            request_id: uuid::Uuid::new_v4().to_string(),
            flow_id: attempted.flow_id.clone(),
            connection_id: test.connection.clone(),
        },
        PendingReconnect::Start => start(),
        PendingReconnect::Reauthenticate => {
            // The CLI has rejected A, but its local identity and the pending
            // selection are still present when the person clicks Reconnect.
            fs::write(
                selected.join("fixture-reconnect-required"),
                b"reauthenticate",
            )
            .unwrap();
            let previous_auth = fs::read(selected.join("auth.json")).unwrap();
            auth(
                &test.synthetic_auth,
                "acct-b",
                "wrong-account-while-inventory-is-pending",
            );
            let rejected = settle(service.execute(&start(), session));
            assert_eq!(rejected.state, "failed");
            assert_eq!(rejected.error, Some("native_setup_readback_failed"));
            assert_eq!(process::codex_account_home(ctx, None), selected);
            assert_eq!(fs::read(selected.join("auth.json")).unwrap(), previous_auth);
            let launches = test.login_attempts();
            assert_eq!(
                launches.len(),
                2,
                "an explicit Reconnect must launch when the pending session is rejected by Codex"
            );
            let (refused_home, had_auth) = &launches[1];
            assert_ne!(refused_home, &selected);
            assert!(!had_auth);
            assert_eq!(
                codex_home::ready_account(refused_home).as_deref(),
                Some("acct-b")
            );

            let renewed_auth = auth(
                &test.synthetic_auth,
                "acct-a",
                "native-reauthentication-while-inventory-is-pending",
            );
            let recovered = settle(service.execute(&start(), session));
            assert_eq!(recovered.observation, "authenticated", "{recovered:?}");
            let new_home = process::codex_account_home(ctx, None);
            assert_ne!(new_home, selected);
            assert_eq!(observer.evidence(ctx, &target).unwrap().state, "verified");
            assert_eq!(fs::read(new_home.join("auth.json")).unwrap(), renewed_auth);
            assert_eq!(fs::read(selected.join("auth.json")).unwrap(), previous_auth);
            let launches = test.login_attempts();
            assert_eq!(launches.len(), 3);
            assert_eq!(launches[2], (new_home, false));
            test.check_history_and_identity();
            return;
        }
    };
    let retried = settle(service.execute(&action, session));
    assert_ne!(retried.flow_id, attempted.flow_id);
    assert_eq!(retried.observation, "authenticated");
    assert_eq!(observer.evidence(ctx, &target).unwrap().state, "verified");
    assert_eq!(process::codex_account_home(ctx, None), selected);
    assert_eq!(test.login_attempts(), [(selected, false)]);
    test.check_history_and_identity();
}

#[test]
fn f7_reconnect_edges_new_start_reauthenticates_after_confirmation() {
    let test = Reconnect::new("acct-b");
    let ctx = &test.fixture.ctx;
    auth(&test.synthetic_auth, "acct-a", "initial-confirmed-login");
    let first = test.authenticated_home(&test.start());
    assert_eq!(test.login_attempts(), [(first.clone(), false)]);

    auth(
        &test.synthetic_auth,
        "acct-a",
        "explicit-reconnect-of-ready-session",
    );
    let ready = test.authenticated_home(&test.start());
    assert_eq!(
        test.login_attempts(),
        [(first, false), (ready.clone(), false)],
        "a new Reconnect after confirmation must launch the native login"
    );

    // The local identity still names A even when the native CLI no longer accepts it.
    fs::write(ready.join("fixture-reconnect-required"), b"reauthenticate").unwrap();
    assert_eq!(codex_home::ready_account(&ready).as_deref(), Some("acct-a"));
    let active_auth = fs::read(ready.join("auth.json")).unwrap();
    auth(
        &test.synthetic_auth,
        "acct-b",
        "wrong-account-at-fresh-reconnect",
    );
    let rejected = test.start();
    assert_eq!(rejected["setup"]["state"], "failed", "{rejected}");
    assert_eq!(rejected["setup"]["error"], "native_setup_readback_failed");
    let after_rejection = test.login_attempts();
    assert_eq!(after_rejection.len(), 3);
    let (rejected_home, had_auth) = &after_rejection[2];
    assert!(!had_auth);
    assert_eq!(
        codex_home::ready_account(rejected_home).as_deref(),
        Some("acct-b")
    );
    assert_eq!(process::codex_account_home(ctx, None), ready);
    assert_eq!(fs::read(ready.join("auth.json")).unwrap(), active_auth);

    let new_auth = auth(
        &test.synthetic_auth,
        "acct-a",
        "completed-native-reauthentication",
    );
    let renewed = test.authenticated_home(&test.start());
    assert_ne!(renewed, ready);
    assert_eq!(fs::read(renewed.join("auth.json")).unwrap(), new_auth);
    let attempts = test.login_attempts();
    assert_eq!(attempts.len(), 4);
    assert_eq!(attempts[3], (renewed, false));
    test.check_history_and_identity();
}
