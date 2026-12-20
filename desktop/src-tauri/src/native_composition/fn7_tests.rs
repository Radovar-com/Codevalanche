use super::*;
use codevalanche_desktop_domain_api::Domain;

fn environment(profile: &std::path::Path) -> BTreeMap<String, String> {
    [
        (FLAG, "1"),
        ("CODEVALANCHE_DESKTOP_CURRENT_VERSION", "1.2.3"),
        ("CODEVALANCHE_DESKTOP_LAUNCH_TOKEN", "fn7-composition"),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_owned(), v.to_owned()))
    .chain([(
        "CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(),
        profile.to_string_lossy().into_owned(),
    )])
    .collect()
}

#[test]
fn installed_factory_without_fn6_owner_keeps_local_servers_on_node() {
    let temp = tempfile::tempdir().unwrap();
    let profile = dunce::canonicalize(temp.path()).unwrap();
    let values = environment(&profile);
    let refs: HashMap<&str, &str> = values
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    // The production factory reads the process's FN-6 owner, which no test
    // installs, so installing it here changes no other test's row.
    let _ = crate::native_route_fn7::install_collaborators(Box::new(live_collaborators));
    assert!(web::local_servers().is_none());
    let built = crate::fn7_host::build_with_collaborators(&refs, collaborators(None, None)).unwrap();
    assert_eq!(built.bound_domains, [Domain::FeatureFlags, Domain::Updates]);
    let row = crate::native_route_extensions::REGISTERED
        .iter()
        .find(|row| row.name == "fn7")
        .unwrap();
    assert_eq!(row.flag, FLAG);
    let handler = (row.build)(&refs).expect("fn7 row builds under its flag");
    assert!(handler.matches("/api/codevalanche-desktop/update/status"));
    assert!(!handler.matches("/api/codevalanche-desktop/local-servers"));
    assert!(!handler.matches("/api/codevalanche-desktop/settings"));
    let mut off = refs.clone();
    off.remove(FLAG);
    assert!((row.build)(&off).is_none(), "flag off composes nothing");
}

#[test]
fn the_cleanup_owner_reaches_node_only_once_installed() {
    let temp = tempfile::tempdir().unwrap();
    let profile = dunce::canonicalize(temp.path()).unwrap();
    let mut values = environment(&profile);
    cleanup::release();
    // The cleanup flag is its own: FN-7 alone installs nothing and Node keeps
    // its timer.
    install_cleanup(&mut values);
    assert!(!values.contains_key(cleanup::NODE_OWNER_ENV));
    assert!(cleanup::service().is_none());
    values.insert(cleanup::FLAG.into(), "1".into());
    install_cleanup(&mut values);
    assert_eq!(
        values.get(cleanup::NODE_OWNER_ENV).map(String::as_str),
        Some("rust")
    );
    let refs: HashMap<&str, &str> = values
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    let row = crate::native_route_extensions::REGISTERED
        .iter()
        .find(|row| row.name == "fn7_disk_cleanup")
        .unwrap();
    let handler = (row.build)(&refs).expect("the manual route joins the owner");
    assert!(handler.matches("/api/codevalanche-desktop/disk-cleanup"));
    // A second composition never installs a second owner or a stale switch.
    let mut again = environment(&profile);
    again.insert(cleanup::FLAG.into(), "1".into());
    cleanup::release();
    assert!(
        (row.build)(&refs).is_none(),
        "no owner, no row: Node answers"
    );
    install_cleanup(&mut again);
    assert!(again.contains_key(cleanup::NODE_OWNER_ENV));
    cleanup::release();
}

#[test]
fn terminal_command_binds_the_launcher_or_leaves_the_route_to_node() {
    let temp = tempfile::tempdir().unwrap();
    let profile = dunce::canonicalize(temp.path()).unwrap();
    let values = environment(&profile);
    let mut refs: HashMap<&str, &str> = values
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    let ports = terminal_command(&refs);
    if cfg!(windows) {
        // No packaged launcher in a test profile: Node keeps the route.
        assert!(ports.is_none());
        return;
    }
    let ports = ports.expect("off Windows the owner answers Node's fixed replies");
    assert!(crate::fn7_host::valid_terminal_launcher(&ports.executable));
    assert!(
        ports.user_path.read().is_err(),
        "no PATH is ever edited off Windows"
    );
    let built = crate::fn7_host::build_with_collaborators(
        &refs,
        Collaborators {
            terminal_command: Some(ports),
            ..Collaborators::default()
        },
    )
    .unwrap();
    assert!(built.bound_domains.contains(&Domain::TerminalCommand));
    let context = codevalanche_desktop_domain_api::Context {
        tenant_id: "local-dev".into(),
        session_id: "s".into(),
        user_id: "u".into(),
        source: "local-dev".into(),
    };
    let request = |method: &str, body: &str| codevalanche_desktop_domain_api::Request {
        method: method.into(),
        path: "/api/codevalanche-desktop/terminal-command".into(),
        query: vec![],
        body: body.into(),
        headers: Default::default(),
        now_ms: 1,
    };
    // Node's non-win32 answers: GET not available, POST 503.
    let get = built
        .router
        .dispatch(&request("GET", ""), &context)
        .unwrap()
        .unwrap();
    assert_eq!(
        (get.status, get.encoded_body()),
        (
            200,
            br#"{"ok":true,"installed":false,"available":false}"#.to_vec()
        )
    );
    let post = built
        .router
        .dispatch(&request("POST", r#"{"action":"install"}"#), &context)
        .unwrap()
        .unwrap();
    assert_eq!(
        (post.status, post.encoded_body()),
        (503, br#"{"ok":false}"#.to_vec())
    );
    assert!(!profile.join("terminal-bin").exists());
    // Without a launch token the owner cannot bind to this launch.
    refs.insert("CODEVALANCHE_DESKTOP_LAUNCH_TOKEN", "");
    assert!(terminal_command(&refs).is_none());
}

/// Windows acceptance, 26 Nov 2026: "Restart to update" said "could not check
/// what is running" three times and install at quit was never armed
/// (`update_activity_unavailable`), because the shipped composition left the
/// update census unbound and `/update/idle` answered `unknown` forever. The
/// composed table must answer a real census, and a table built again for the
/// same profile must keep building (it carries the same census).
#[test]
fn composed_update_census_is_idle_not_unknown_and_survives_a_rebuild() {
    let temp = tempfile::tempdir().unwrap();
    let profile = dunce::canonicalize(temp.path()).unwrap();
    let values = environment(&profile);
    let refs: HashMap<&str, &str> = values
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    let built = crate::fn7_host::build_with_collaborators(&refs, collaborators(None, None)).unwrap();
    let context = codevalanche_desktop_domain_api::Context {
        tenant_id: "local-dev".into(),
        session_id: "s".into(),
        user_id: "u".into(),
        source: "local-dev".into(),
    };
    let request = codevalanche_desktop_domain_api::Request {
        method: "GET".into(),
        path: "/api/codevalanche-desktop/update/idle".into(),
        query: vec![],
        body: String::new(),
        headers: Default::default(),
        now_ms: 1,
    };
    let idle = built.router.dispatch(&request, &context).unwrap().unwrap();
    assert_eq!(idle.status, 200);
    assert_eq!(idle.body["status"], "idle", "the census must not be unknown: {}", idle.body);
    assert_eq!(idle.body["unknownSources"], 0);
    // The same reading the update authority applies before a restart.
    assert_eq!(native_update_idle()["status"], "idle");
    let again = crate::fn7_host::build_with_collaborators(&refs, collaborators(None, None));
    assert!(again.is_ok(), "a rebuilt table must reuse the owner and its census");
    // A wakeup in progress makes the census busy, then idle again.
    let during = codevalanche_agent_runtime::workspace::queue_tick::with_wake_in_progress(native_update_idle);
    assert_eq!(during["status"], "busy");
    assert_eq!(during["runnableQueues"], 1);
    assert_eq!(native_update_idle()["status"], "idle");
}

#[test]
fn every_port_the_bare_composition_leaves_empty_is_written_down() {
    // No FN-6 owner and no FN-2 runtime: what this composition binds by itself
    // and what it leaves to `live_collaborators` or to the route's own row. A
    // port that goes empty by accident (26 Nov 2026: `update_idle`) changes this
    // list, and a port added to the struct does not compile until it is named.
    let census = collaborators(None, None).census();
    let empty: Vec<&str> = census
        .iter()
        .filter(|(_, bound)| !bound)
        .map(|(name, _)| *name)
        .collect();
    assert_eq!(
        empty,
        [
            "settings",
            "computer_use",
            "local_servers",
            "sandbox",
            "automations",
            "automations_bound",
            "terminal",
            "terminal_command",
            "account_provider",
            "adoption",
            "cleanup",
        ]
    );
    assert!(census
        .iter()
        .any(|(name, bound)| *name == "update_idle" && *bound));
}
