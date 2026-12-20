use super::*;
use codevalanche_process_supervisor::windows_process::{output_hidden, windows_command_prompt};
use crate::{
    accounts::{codex_home, process},
    configured::{authentication::Target, identity},
    domain::AiConnections,
    flows::{
        http::SETUP_PATH,
        setup_sources::{CliLaunch, Qualifier, Row},
    },
    wire::WireRequest,
};
use std::time::{Duration, Instant};

#[path = "codex_reconnect_r3_test.rs"]
mod r3_settings;

struct Qualified;
impl Qualifier for Qualified {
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

#[test]
fn settings_reconnect_only_selects_the_same_account_after_retry() {
    let mut fixture = Fixture::new();
    write_codex_auth(&fixture.app, "acct-a");
    let rules = fixture.app.join("rules");
    let terminal_rules = fixture.personal.join("rules");
    fs::create_dir(&terminal_rules).unwrap();
    let terminal = snapshot(&fixture.personal);
    let mut command = windows_command_prompt().unwrap();
    command
        .args(["/D", "/C", "mklink", "/J"])
        .arg(&rules)
        .arg(&terminal_rules);
    let junction = output_hidden(&mut command).unwrap();
    assert!(junction.status.success(), "{junction:?}");
    let old_auth = fs::read(fixture.app.join("auth.json")).unwrap();
    let response = fixture._temp.path().join("synthetic-sign-in");
    let response_file = response.join("auth.json");
    let launches = response.join("auth.json.launches");
    write_codex_auth(&response, "acct-b");
    fixture.ctx.env.insert(
        "FN2_FIXTURE_LOGIN_RESPONSE".into(),
        response_file.display().to_string(),
    );
    let Target::Slot { connection_id, .. } = primary_target(&fixture.ctx) else {
        unreachable!()
    };
    let owner = AiConnections::new(&fixture.ctx).with_flow_qualifier(Arc::new(Qualified));
    let request = |method: &str, query: &str, data: &Value| {
        let body = serde_json::to_vec(data).unwrap();
        let response = owner.flow_route(
            &fixture.ctx,
            &WireRequest {
                method,
                path: SETUP_PATH,
                raw_query: query,
                headers: &[],
                body: &body,
            },
            "offline-setup-session",
        );
        serde_json::from_slice::<Value>(&response.body).unwrap()
    };
    let settle = |started: Value| {
        println!("Settings start: {started}");
        if started["setup"]["error"] == "native_setup_source_requires_repair" {
            return started;
        }
        let flow = started["setup"]["flowId"].as_str().expect("setup flow");
        let query = format!("flowId={flow}&configuredConnectionId={connection_id}");
        let deadline = Instant::now() + Duration::from_secs(6);
        loop {
            let status = request("GET", &query, &Value::Null);
            let setup = &status["setup"];
            if setup["state"] == "failed"
                || setup["state"] == "observed"
                || setup["error"] == "native_setup_source_requires_repair"
            {
                println!("Settings settled: {status}");
                return status;
            }
            assert!(
                Instant::now() < deadline,
                "Settings did not settle: {status}"
            );
            std::thread::sleep(Duration::from_millis(20));
        }
    };
    let rejected = settle(request(
        "POST",
        "",
        &json!({
            "action":"start","requestId":uuid::Uuid::new_v4().to_string(),
            "source":"codex-primary","intent":"login","configuredConnectionId":connection_id,
        }),
    ));
    assert_eq!(
        rejected["setup"]["state"], "failed",
        "Settings must attempt login and reject the mismatched account: {rejected}"
    );
    assert_eq!(rejected["setup"]["error"], "native_setup_readback_failed");
    let rejected_login = fs::read_to_string(&launches).expect("child wrote the synthetic login");
    let rejected_home = PathBuf::from(rejected_login.trim_end());
    assert_ne!(rejected_home, fixture.app);
    assert_eq!(
        codex_home::ready_account(&rejected_home).as_deref(),
        Some("acct-b")
    );
    assert_eq!(process::codex_account_home(&fixture.ctx, None), fixture.app);
    write_codex_auth(&response, "acct-a");
    let recovered = settle(request(
        "POST",
        "",
        &json!({
            "action":"retry","requestId":uuid::Uuid::new_v4().to_string(),
            "flowId":rejected["setup"]["flowId"],"configuredConnectionId":connection_id,
        }),
    ));
    assert_eq!(
        recovered["setup"]["observation"], "authenticated",
        "{recovered}"
    );
    let clean = process::codex_account_home(&fixture.ctx, None);
    assert_ne!(clean, fixture.app);
    assert_ne!(clean, rejected_home);
    let completed_logins = fs::read_to_string(&launches).unwrap();
    assert_eq!(
        completed_logins
            .lines()
            .map(PathBuf::from)
            .collect::<Vec<_>>(),
        [rejected_home, clean.clone()]
    );
    assert_eq!(codex_home::ready_account(&clean).as_deref(), Some("acct-a"));
    assert_eq!(
        codex_home::write_home(&fixture.ctx, &fixture.app).unwrap(),
        clean
    );
    assert_eq!(
        identity::read_slot(
            &identity::Env::new(fixture.ctx.env("CODEVALANCHE_DESKTOP_USER_DATA_DIR")),
            "codex-primary"
        ),
        Some(connection_id)
    );
    assert_eq!(fs::read(fixture.app.join("auth.json")).unwrap(), old_auth);
    assert_eq!(
        crate::configured::fsx::realpath(&rules).unwrap(),
        crate::configured::fsx::realpath(&terminal_rules).unwrap()
    );
    assert_eq!(snapshot(&fixture.personal), terminal);
}
