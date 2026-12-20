#[path = "../src/playlist_mode/config.rs"]
mod config;

fn parse(args: &[String], app_data: std::path::PathBuf) -> Result<Option<config::Config>, &'static str> {
    config::parse(args, app_data, false)
}

#[test]
fn normal_launch_does_not_select_test_profile_or_accept_stray_test_switches() {
    assert!(parse(
        &["Codevalanche.exe".into()],
        r"C:\Users\Fixture\AppData\Roaming".into()
    )
    .unwrap()
    .is_none());
    assert!(parse(
        &["app".into(), "--test-cdp-port=9222".into()],
        r"C:\Users\Fixture\AppData\Roaming".into()
    )
    .is_err());
}

#[test]
fn test_launch_has_only_owned_paths_and_bounded_loopback_port() {
    let plan = parse(
        &[
            "app".into(),
            "--test-mode".into(),
            "--test-run-id=fixture-001".into(),
            "--test-cdp-port=49222".into(),
        ],
        r"C:\Users\Fixture\AppData\Roaming".into(),
    )
    .unwrap()
    .unwrap();
    assert_eq!(
        plan.root,
        std::path::PathBuf::from(r"C:\Users\Fixture\AppData\Roaming\creator-desktop-test")
    );
    assert_eq!(plan.profile, plan.root.join("live"));
    assert_eq!(plan.run_id, "fixture-001");
    assert_eq!(plan.cdp_port, 49222);
    assert!(plan
        .browser_arguments()
        .contains("--remote-debugging-address=127.0.0.1"));
}

#[test]
fn lanes_have_fixed_names_and_distinct_ports_and_reject_wrong_ports() {
    let appdata = std::path::PathBuf::from(r"C:\Users\Fixture\AppData\Roaming");
    for lane in 1..=4 {
        let mut args = vec!["app".into(), "--test-mode".into(), format!("--test-lane={lane}")];
        assert!(parse(&args, appdata.clone()).is_err());
        args.push(format!("--test-cdp-port={}", 49220 + lane));
        let mode = parse(&args, appdata.clone()).unwrap().unwrap();
        assert_eq!(mode.lane, Some(lane));
        assert_eq!(mode.profile_name, format!("creator-desktop-test-{lane}"));
        assert_eq!(mode.root, appdata.join(mode.profile_name));
        assert_eq!(mode.profile, mode.root.join("live"));
        assert!(parse(&args, mode.root.clone()).is_err());
        args.push("--test-lane=1".into());
        assert!(parse(&args, appdata.clone()).is_err());
    }
}

#[test]
fn qa_projects_the_agent_home_without_modifying_the_windows_host_profile() {
    use std::collections::BTreeMap;
    let base = std::path::PathBuf::from(r"C:\Users\Fixture\AppData\Roaming");
    let ambient = BTreeMap::from([
        ("UserProfile".into(), r"C:\Users\Fixture".into()),
        ("PATH".into(), "test-tools".into()),
        ("openai_api_key".into(), "fixture-denied".into()),
        ("ANTHROPIC_AUTH_TOKEN".into(), "fixture-denied".into()),
        ("GOOGLE_APPLICATION_CREDENTIALS".into(), "fixture-denied".into()),
        ("CODEVALANCHE_DESKTOP_CODEX_RUN_AUTH_SOURCE_HOME".into(), "fixture-denied".into()),
    ]);
    let mut child = ambient.clone();
    let serial = parse(&["app".into(), "--test-mode".into()], base.clone()).unwrap().unwrap();
    serial.project_agent_user_profile(&mut child);
    let agent_home = serial.root.join("agent-home");
    assert_eq!(child["USERPROFILE"], agent_home.to_str().unwrap());
    assert_eq!(child["HOME"], agent_home.to_str().unwrap());
    assert_eq!(child["PATH"], "test-tools");
    assert!(!child.contains_key("UserProfile"));

    for key in ["openai_api_key", "ANTHROPIC_AUTH_TOKEN", "GOOGLE_APPLICATION_CREDENTIALS",
        "CODEVALANCHE_DESKTOP_CODEX_RUN_AUTH_SOURCE_HOME"] {
        assert!(!child.contains_key(key));
        assert_eq!(ambient[key], "fixture-denied");
    }

    let lane = parse(&["app".into(), "--test-mode".into(), "--test-lane=3".into(),
        "--test-cdp-port=49223".into()], base).unwrap().unwrap();
    child = ambient.clone();
    lane.project_agent_user_profile(&mut child);
    for key in ["openai_api_key", "ANTHROPIC_AUTH_TOKEN", "GOOGLE_APPLICATION_CREDENTIALS",
        "CODEVALANCHE_DESKTOP_CODEX_RUN_AUTH_SOURCE_HOME"] {
        assert!(!child.contains_key(key));
    }
    assert_eq!(child["USERPROFILE"], lane.root.join("agent-home").to_str().unwrap());
    assert_eq!(child["PATH"], "test-tools");
    assert!(!child.contains_key("UserProfile"));
    assert_eq!(ambient["UserProfile"], r"C:\Users\Fixture");
}

#[test]
fn rejects_ambient_personal_profile_unc_paths_unknown_switches_and_path_run_ids() {
    let appdata = std::path::PathBuf::from(r"C:\Users\Fixture\AppData\Roaming");
    for extra in [
        "--test-cdp-port=3000",
        "--test-cdp-port=1",
        "--test-cdp-port=65536",
        "--test-run-id=../personal",
        "--test-profile=C:/real",
        "--test-lane=0",
        "--test-lane=5",
        "--test-lane=01",
        "--test-mode",
    ] {
        assert!(
            parse(
                &["app".into(), "--test-mode".into(), extra.into()],
                appdata.clone()
            )
            .is_err(),
            "accepted invalid test-mode argument"
        );
    }
    for root in [
        r"relative",
        r"\\server\share",
        r"C:\Users\Fixture\AppData\Roaming\creator-desktop",
        r"C:\Users\Fixture\AppData\Roaming\creator-desktop-test",
    ] {
        assert!(
            parse(&["app".into(), "--test-mode".into()], root.into()).is_err(),
            "accepted invalid profile root"
        );
    }
}

#[test]
fn missions_require_rehearsal_and_an_owned_numbered_fixture_run() {
    let base = std::path::PathBuf::from(r"C:\Users\Fixture\AppData\Roaming");
    let args = |lane: &str, code: &str| -> Vec<String> {
        vec!["app".into(), "--test-mode".into(), "--test-run-id=fixture".into(),
             format!("--test-lane={lane}"), format!("--test-cdp-port={}", 49220 + lane.parse::<u16>().unwrap()),
             format!("--test-missions={code}")]
    };
    for lane in ["3", "4"] {
        for number in 401..=420 {
            let code = format!("T{number}");
            let mode = config::parse(&args(lane, &code), base.clone(), true).unwrap().unwrap();
            assert_eq!(mode.mission_scenario.as_deref(), Some(code.as_str()));
        }
    }
    for (lane, code) in [("1", "T401"), ("2", "T420"), ("3", "T400"), ("4", "T421"),
                         ("3", "t401"), ("4", "T0401"), ("3", "../T401")] {
        assert!(config::parse(&args(lane, code), base.clone(), true).is_err());
    }
    let valid = args("3", "T401");
    assert!(config::parse(&valid, base.clone(), false).is_err());
    for rejected in [
        valid.iter().filter(|arg| !arg.starts_with("--test-lane")).cloned().collect::<Vec<_>>(),
        valid.iter().filter(|arg| !arg.starts_with("--test-run-id")).cloned().collect(),
        valid.iter().filter(|arg| *arg != "--test-mode").cloned().collect(),
        [valid.clone(), vec!["--test-missions=T402".into()]].concat(),
    ] {
        assert!(config::parse(&rejected, base.clone(), true).is_err());
    }
}

#[test]
fn chaos_admits_only_attested_rehearsal_cases_on_lanes_three_and_four() {
    let base = std::path::PathBuf::from(r"C:\Users\Fixture\AppData\Roaming");
    let args = |lane: u16, code: &str| -> Vec<String> {
        vec!["app".into(), "--test-mode".into(), "--test-run-id=fixture".into(),
            format!("--test-lane={lane}"), format!("--test-cdp-port={}", 49220 + lane),
            format!("--test-chaos={code}")]
    };
    for lane in [3, 4] {
        for code in ["T801", "T802", "T803"] {
            assert!(config::parse(&args(lane, code), base.clone(), true).unwrap().is_some());
            assert!(config::parse(&args(lane, code), base.clone(), false).is_err());
        }
    }
    for (lane, code) in [(1, "T801"), (2, "T802"), (3, "T804"), (4, "../T801")] {
        assert!(config::parse(&args(lane, code), base.clone(), true).is_err());
    }
    for flag in ["--test-missions=T401", "--test-chaos=T802"] {
        let mut invalid = args(3, "T801");
        invalid.push(flag.into());
        assert!(config::parse(&invalid, base.clone(), true).is_err());
    }
}

#[test]
fn s4_codex_home_overrides_are_owned_in_serial_and_numbered_qa() {
    let base = std::path::PathBuf::from(r"C:\Users\Fixture\AppData\Roaming");
    let person = std::path::PathBuf::from(r"C:\Users\Fixture\.codex");
    let serial = parse(&["app".into(), "--test-mode".into()], base.clone()).unwrap().unwrap();
    let lane = parse(&["app".into(), "--test-mode".into(), "--test-lane=2".into(),
        "--test-cdp-port=49222".into()], base).unwrap().unwrap();
    for mode in [serial, lane] {
        let home = mode.root.join("agent-home").join(".codex");
        assert_ne!(home, person);
        assert_eq!(
            mode.codex_environment(),
            [
                ("CODEX_HOME", home.clone()),
                ("CODEVALANCHE_DESKTOP_CODEX_HOME", home.clone()),
                ("CODEVALANCHE_IMPORT_CODEX_SESSIONS_DIR", home.join("sessions")),
                ("CODEVALANCHE_NATIVE_FN4_HOME_DIR", mode.root.join("agent-home")),
            ]
        );
    }
}
