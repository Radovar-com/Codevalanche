//! What a Safe Reset stops before it deletes, through the hooks the product
//! installs and the production run host: an agent that answered and stays open,
//! and one still working.
use super::*;
use crate::commands::authorities::safe_reset::{executable_name, finish_at_start, SafeResetAuthorityImpl, SafeResetConfig, SafeResetRoots};

/// The processes of the fake CLI still alive.
fn agents_alive(world: &World) -> usize {
    let script = world.fake_dir.join("claude").to_string_lossy().into_owned();
    let processes = std::process::Command::new("ps").args(["-eo", "stat=,args="]).output().unwrap();
    String::from_utf8_lossy(&processes.stdout)
        .lines()
        .filter(|line| !line.trim_start().starts_with('Z') && line.contains(&script) && line.contains("--session-id"))
        .count()
}

#[test]
fn a_reset_stops_an_open_agent_and_a_working_one_and_they_start_again_when_refused() {
    if install_helper().is_none() {
        eprintln!("FN3_AGENT_HELPER is not set: build codevalanche-agent-process-host and set it to run the Safe Reset end-to-end test");
        return;
    }
    if std::env::var_os(CHILD).is_none() {
        let name = "native_composition::agents::e2e_tests::reset::a_reset_stops_an_open_agent_and_a_working_one_and_they_start_again_when_refused";
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", name, "--nocapture", "--test-threads=1"])
            .env(CHILD, "1")
            .status()
            .expect("child test process");
        assert!(status.success(), "the Safe Reset end-to-end run failed in its child process");
        return;
    }
    let world = world();
    // Boot's half: the reset finds the runtime where the app keeps it.
    assert_eq!(supply_seams(world.composed.as_ref().unwrap(), &world.values), "rust");
    let path = |key: &str| PathBuf::from(&world.values[key]);
    let reset = SafeResetConfig::around_the_agents(
        Some(path("HOME")),
        Arc::new(|| panic!("nothing was deleted: the app stays open")),
        SafeResetRoots {
            state_root: path("CODEVALANCHE_DESKTOP_USER_DATA_DIR"),
            workspace_storage_root: path("CODEVALANCHE_WORKSPACE_ROOT"),
            allowed_external_roots: vec![path("HOME")],
            legacy_settings: None,
        },
    );

    // An agent that answered keeps its process for the next message.
    set_mode(&world, "answer");
    let (answered, _) = start(&world, None, "reset-answered", "Say hello");
    let (finished, _) = stream_turn(&world, &answered, "answer");
    assert_eq!(finished["status"], "finished", "{finished}");
    assert!(agents_alive(&world) > 0, "the answered agent stays open, or this test proves nothing");
    assert!((reset.before_apply)().is_ok(), "an open agent must not refuse the reset");
    assert_eq!(agents_alive(&world), 0, "no agent is left while the app's data goes");

    // The reset deleted nothing: agents start again, and a working one is stopped too.
    (reset.on_refused)();
    set_mode(&world, "hang");
    let (hung, _) = start(&world, None, "reset-working", "Work on it");
    let before = turn_count(&world.fake_dir);
    std::thread::scope(|scope| {
        let (world, target) = (&world, format!("{RUNS}/{hung}/run/stream"));
        scope.spawn(move || post(world, &target, json!({})));
        settle(world, &hung, |_| turn_count(&world.fake_dir) > before);
        assert!((reset.before_apply)().is_ok(), "a working agent must not refuse the reset");
        assert_eq!(agents_alive(world), 0, "the working agent is stopped");
    });
    assert!(terminal(&state(&world, &hung)));
    (reset.on_refused)();

    // The whole reset, with the real program that deletes, while an agent is open.
    let program = PathBuf::from(std::env::var_os("FN3_AGENT_HELPER").unwrap()).with_file_name(executable_name());
    if !program.is_file() {
        eprintln!("{} is not built: only what runs before the deletion was checked", program.display());
        return;
    }
    set_mode(&world, "answer");
    let (open, _) = start(&world, None, "reset-whole", "Say hello again");
    stream_turn(&world, &open, "answer");
    let state_root = path("CODEVALANCHE_DESKTOP_USER_DATA_DIR");
    // Written by the app itself on this profile, never by the test.
    assert!(state_root.join("agent-events-v2").exists() && state_root.join("agent-turns").exists());
    // The app keeps its project store inside the profile, this world beside it:
    // there its project must stay.
    let store = state_root.join(".creator-workspaces");
    std::fs::create_dir_all(&store).unwrap();
    let closing = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let closed = closing.clone();
    let reset = SafeResetAuthorityImpl::new(SafeResetConfig {
        exe_path: Some(program),
        roots: SafeResetRoots { workspace_storage_root: store, ..reset.roots.clone() },
        on_applied: Arc::new(move |_| closed.store(true, std::sync::atomic::Ordering::SeqCst)),
        ..reset
    });
    let preview = reset.invoke("safeReset.preview", &json!({"selectedProjectPaths": []}));
    assert_eq!(preview["ok"], true, "{preview}");
    let answer = reset.invoke("safeReset.apply", &json!({"selectedProjectPaths": [], "confirmedPlanId": preview["plan"]["planId"]}));
    assert_eq!(answer["report"]["completed"], true, "{answer}");
    assert!(closing.load(std::sync::atomic::Ordering::SeqCst), "the app closes");
    assert_eq!(agents_alive(&world), 0);
    drop(world.composed);
    finish_at_start(&state_root);
    for name in ["agent-events-v2", "agent-turns", "settings.json", ".agent-events-v2.removing", ".safe-reset-pending.json"] {
        assert!(!state_root.join(name).exists(), "{name} is still there");
    }
    assert!(world.root.is_dir());
}
