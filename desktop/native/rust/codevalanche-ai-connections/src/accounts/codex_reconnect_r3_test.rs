//! Use the Settings route with the actual R3 profile and the existing offline login child.
use super::*;

#[path = "../../../../../../tests/fixtures/fn3-agent-runtime/f7-reconnect-r3.rs"]
mod r3;
use r3::R3;

#[test]
#[ignore = "requires Sol14's approved writable synthetic R3"]
fn f7_m14_r3_settings_reconnect() {
    let r3 = R3::open();
    let app = r3.root.join("app");
    let old = r3.root.join("app/providers/codex-subscription");
    let terminal = r3.root.join("terminal");
    let system = PathBuf::from(std::env::var_os("SystemRoot").unwrap());
    let executable = r3.witness.join("codex-login.exe");
    let source = r3.witness.join("codex-login.cs");
    fs::write(&source, include_str!("codex_auxiliary_fixture.cs")).unwrap();
    let compiled = Command::new(system.join("Microsoft.NET/Framework64/v4.0.30319/csc.exe"))
        .arg("/nologo")
        .arg(format!("/out:{}", executable.display()))
        .arg(source)
        .output()
        .unwrap();
    assert!(
        compiled.status.success(),
        "login fixture compiler: {}",
        String::from_utf8_lossy(&compiled.stdout)
    );

    let response_root = r3.witness.join("response");
    write_codex_auth(&response_root, "acct-b");
    let response_file = response_root.join("auth.json");
    let before_login = response_root.join("auth.json.before-login");
    fs::File::create_new(&before_login).unwrap();
    let text = |p: &Path| p.to_str().unwrap().to_owned();
    let env = BTreeMap::from([
        ("SystemRoot".into(), text(&system)),
        ("HOME".into(), text(&terminal)),
        ("USERPROFILE".into(), text(&terminal)),
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(), text(&app)),
        ("FN2_CODEX_EXECUTABLE".into(), text(&executable)),
        ("FN2_FIXTURE_R3_PROTECTED_HOME".into(), text(&old)),
        ("FN2_FIXTURE_LOGIN_RESPONSE".into(), text(&response_file)),
    ]);
    let now = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    let ctx = Context::new(app, env, now, Arc::new(Offline), Arc::new(Offline)).unwrap();
    assert_eq!(process::codex_account_home(&ctx, None), old);
    assert_eq!(codex_home::ready_account(&old).as_deref(), Some("acct-a"));
    assert!(
        fs::symlink_metadata(old.join("rules"))
            .unwrap()
            .file_type()
            .is_symlink()
            || fs::read_link(old.join("rules")).is_ok()
    );

    // R3 predates the configured ID. Use the same ID materialization that
    // Settings' normal identity migration uses.
    let slot = identity::Env::new(ctx.env("CODEVALANCHE_DESKTOP_USER_DATA_DIR"));
    let id = identity::read_slot(&slot, "codex-primary")
        .or_else(|| identity::ensure_slot(&slot, "codex-primary"))
        .expect("primary connection identity");
    let owner = AiConnections::new(&ctx)
        .with_flow_qualifier(Arc::new(Qualified))
        .with_flow_cwd(r3.root.clone());
    let route = |method: &str, query: &str, body: Value| {
        let body = serde_json::to_vec(&body).unwrap();
        let response = owner.flow_route(
            &ctx,
            &WireRequest {
                method,
                path: SETUP_PATH,
                raw_query: query,
                headers: &[],
                body: &body,
            },
            "f7-r3-offline-session",
        );
        let result: Value = serde_json::from_slice(&response.body).unwrap();
        assert!(
            (200..300).contains(&response.status)
                || (response.status == 409 && result["setup"].is_object()),
            "Settings {method}: {result}"
        );
        result
    };
    let settle = |started: Value| {
        println!("F7 R3 Settings start {started}");
        let started = &started["setup"];
        assert_eq!(started["configuredConnectionId"], id);
        let flow = started["flowId"].as_str().unwrap();
        let query = format!("flowId={flow}&configuredConnectionId={id}");
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            let status = route("GET", &query, Value::Null);
            let state = &status["setup"];
            assert_eq!(state["configuredConnectionId"], id);
            if state["state"] == "failed" || state["state"] == "observed" {
                return status;
            }
            assert!(
                state["error"].is_null() && Instant::now() < deadline,
                "{status}"
            );
            std::thread::sleep(Duration::from_millis(20));
        }
    };
    let started = route(
        "POST",
        "",
        json!({
            "action":"start", "source":"codex-primary", "intent":"login",
            "requestId":uuid::Uuid::new_v4().to_string(), "configuredConnectionId":id,
        }),
    );
    let rejected = settle(started);
    assert_eq!(rejected["setup"]["state"], "failed", "{rejected}");
    assert_eq!(rejected["setup"]["error"], "native_setup_readback_failed");
    assert_eq!(process::codex_account_home(&ctx, None), old);
    let launch_witness = response_root.join("auth.json.launches");
    let rejected_launch = fs::read_to_string(&launch_witness).unwrap();
    let rejected_home = PathBuf::from(rejected_launch.trim_end());
    assert_ne!(rejected_home, old);
    assert_eq!(
        codex_home::ready_account(&rejected_home).as_deref(),
        Some("acct-b")
    );
    let rejected_flow = rejected["setup"]["flowId"].as_str().unwrap();
    println!("F7 R3 Settings rejected acct-b while keeping the original account and connection");
    write_codex_auth(&response_root, "acct-a");
    let settled = settle(route(
        "POST",
        "",
        json!({
            "action":"retry", "flowId":rejected_flow,
            "requestId":uuid::Uuid::new_v4().to_string(), "configuredConnectionId":id,
        }),
    ));
    assert_eq!(
        settled["setup"]["observation"], "authenticated",
        "{settled}"
    );

    let clean = process::codex_account_home(&ctx, None);
    assert_ne!(clean, old);
    assert_ne!(clean, rejected_home);
    assert!(clean.starts_with(&ctx.user_data));
    assert_eq!(codex_home::ready_account(&clean).as_deref(), Some("acct-a"));
    assert!(codex_home::validate_write_home(&ctx.user_data, &clean).is_ok());
    assert_eq!(
        identity::read_slot(&slot, "codex-primary").as_deref(),
        Some(id.as_str())
    );
    let launch = fs::read_to_string(launch_witness).unwrap();
    assert_eq!(
        launch.lines().map(PathBuf::from).collect::<Vec<_>>(),
        [rejected_home.clone(), clean.clone()]
    );
    let before = fs::read_to_string(before_login).unwrap();
    assert_eq!(
        before.lines().collect::<Vec<_>>(),
        [
            format!("{}\tabsent", rejected_home.display()),
            format!("{}\tabsent", clean.display())
        ]
    );
    serde_json::to_writer(
        fs::File::create_new(r3.witness.join("settings.json")).unwrap(),
        &json!({"flowId":settled["setup"]["flowId"],"rejectedFlowId":rejected_flow,"connectionId":id,"cleanHome":clean}),
    )
    .unwrap();
    println!("F7 R3 Settings authenticated acct-a and selected the new app home");
}
