//! No process, installation, transcript or real terminal is needed here.
use super::super::pty_plan::{
    build_invocation,
    fields::{
        probe::{emit, Fault},
        Field,
    },
    mint_user_owner, Owner,
};
use super::*;
use codevalanche_projects::studio::history::parse_schema;

fn verify(shape: &Value, write: impl Fn() -> Value) -> usize {
    let (baseline, keys) = emit(&write, None);
    assert!(!keys.is_empty(), "writer bypassed SerializeMap");
    assert_eq!(parse_schema(shape, &baseline).unwrap(), baseline);
    for (index, key) in keys.iter().enumerate() {
        for fault in [Fault::Rename, Fault::Omit, Fault::Type] {
            let (changed, _) = emit(&write, Some((index, fault)));
            assert_ne!(changed, baseline, "{key} {fault:?}");
            assert!(
                !parse_schema(shape, &changed).is_ok_and(|parsed| parsed == changed),
                "accepted member {index} {key} {fault:?}"
            );
        }
    }
    keys.len() * 3
}

fn drops() -> wire::Drops {
    wire::Drops {
        dropped_bytes: 3,
        dropped_chunks: 1,
    }
}

#[test]
fn pty_wire_mutations() {
    let schemas = wire::schemas();
    let route = &schemas["routes"];
    let host = PtyAuthorityImpl::new(PtyConfig {
        transcript_root: None,
        packaged_native_dir: None,
        frame_sink: null_frame_sink(),
        redactor_factory: fail_closed_redactor_factory(),
        workspace_roots: Arc::new(super::super::workspace_roots::WorkspaceRootRegistry::new(
            std::env::temp_dir(),
        )),
    });
    let mut count = 0;
    for (method, request, variant) in [
        ("pty.write", json!({"sessionId":"missing","data":"x"}), 0_usize),
        (
            "pty.resize",
            json!({"sessionId":"missing","cols":0,"rows":24}),
            0,
        ),
        ("pty.interrupt", json!({"sessionId":"missing"}), 0),
        ("pty.close", json!({"sessionId":"missing"}), 1),
        (
            "pty.replay",
            json!({"sessionId":"missing","fromOffset":7,"maxBytes":1}),
            0,
        ),
        ("pty.list", Value::Null, 0),
    ] {
        count += verify(&route[method][variant], || host.invoke(method, &request));
    }
    count += verify(&schemas["failure"], || {
        host.invoke("pty.start", &json!({"sessionId":"missing"}))
    });
    count += verify(&schemas["unauthorized"], unauthorized);
    count += verify(&route["pty.start"][1], || {
        host_failure(HostProcessError::StartupOrderingUnavailable)
    });

    let id = "pty_1";
    let at = "2026-01-02T03:04:05.000Z";
    let plan = SpawnPlan {
        workspace_root: "root".into(),
        cwd: "root".into(),
        shell: "bash".into(),
        invocation: build_invocation("bash"),
        risk: "allow",
        reason: None,
        cols: 80,
        rows: 24,
        owner: mint_user_owner(),
        workspace_id: Some("project".into()),
    };
    assert_eq!(json!(wire::PlanView::from(&plan)), json!(plan));
    count += verify(&route["pty.plan"][0], || {
        Writer::<wire::Plan>::send(wire::Planned {
            ok: Yes,
            session_id: id,
            plan: (&plan).into(),
        })
    });
    count += verify(&route["pty.start"][0], || {
        Writer::<wire::Start>::send(wire::Started {
            ok: Yes,
            session_id: id,
            pid: 0,
            started_at: at,
            owner: wire::Stamp(&plan.owner),
            environment: wire::Environment {
                allowed_names: &["NAME".into()],
                refused_names: &[],
                withheld_count: 7,
            },
        })
    });
    count += verify(&route["pty.close"][0], || {
        Writer::<wire::Close>::send(wire::Closed {
            ok: Yes,
            cancelled_before_spawn: false,
            session_id: id,
            closed: Yes,
            pid: 0,
        })
    });
    let agent = Owner::Agent {
        kind: "agent",
        seam: "agent_run",
        agent_id: "agent".into(),
        agent_label: "Agent".into(),
        agent_run_id: "run".into(),
    };
    assert_eq!(json!(wire::Stamp(&agent)), json!(agent));
    count += verify(&route["pty.list"][0], || {
        let ended = VecDeque::from([json!(wire::Ended {
            session_id: "pty_2",
            state: wire::EndedState,
            owner: wire::Stamp(&agent),
            shell: wire::Shell("bash"),
            cwd: "root",
            workspace_root: "",
            workspace_id: None,
            pid: 0,
            started_at: at,
            ended_at: None,
            exit_code: Some(-1),
            signal: (),
            closed_by_user: false,
            produced_bytes: 5,
            total_drops: drops(),
            redacted_spans: 0,
            native_operation_results: [],
        })]);
        Writer::<wire::List>::send(wire::Directory {
            ok: Yes,
            supports_bounded_replay: Yes,
            ended: wire::EndedRows(&ended),
            sessions: vec![wire::Live {
                session_id: id,
                pid: 11,
                cwd: "root",
                workspace_root: "root",
                workspace_id: Some("project"),
                shell: wire::Shell("bash"),
                owner: wire::Stamp(&plan.owner),
                started_at: at,
                scrollback_bytes: 4,
                produced_bytes: 5,
                retained_from_offset: 1,
                total_drops: drops(),
                redacted_spans: 0,
                native_operation_results: [],
                redaction_fingerprints: [],
                redaction_failed_bytes: 0,
            }],
        })
    });
    count += verify(&route["pty.subscribe"][0], || {
        Writer::<wire::Subscribe>::send(wire::Data {
            tag: wire::DataTag,
            session_id: id,
            data: "😀",
            from_offset: 3,
            to_offset: 7,
            drops: Some(drops()),
        })
    });
    count += verify(&route["pty.subscribe"][1], || {
        Writer::<wire::Subscribe>::send(wire::Exit {
            tag: wire::ExitTag,
            session_id: id,
            exit_code: None,
            signal: (),
            ended_at: at,
            closed_by_user: true,
            total_drops: drops(),
            redacted_spans: 1,
            native_operation_results: [],
            redaction_failed_bytes: 0,
        })
    });
    assert_eq!(count, 429);
    println!("PTY member mutations rejected: {count}");
}

#[test]
fn pty_replay_statuses_use_the_same_serializer() {
    let mut log = ReplayLog::new(4);
    log.append("abcd");
    log.append("efgh");
    for (offset, status) in [
        (0, "gap"),
        (4, "exact"),
        (5, "unaligned_cursor"),
        (9, "ahead_of_production"),
    ] {
        let answer = log.resolve(offset);
        let value = answer.to_value();
        assert_eq!(value["status"], status);
        assert_eq!(
            parse_schema(&ReplayResult::schema(), &value).unwrap(),
            value
        );
    }
}
