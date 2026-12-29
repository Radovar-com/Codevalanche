#[test]
fn a10_six_parked_without_another_start_release_two_and_protect_a_live_server() {
    let scope = RunScope {
        tenant_id: "t".into(), actor_id: "a".into(), workspace_id: "w".into(),
        workspace_root: PathBuf::from("workspace"), conversation_id: "chat".into(),
    };
    let now = std::time::Instant::now();
    let runs: Vec<_> = (0..7).map(|i| {
        let id = format!("run-{i}");
        let (handle, inbox) = control_channel(4);
        inbox.set_retained(true);
        inbox.set_turn_processes_left(Some(u32::from(i == 0)));
        let actor = Arc::new(physical(handle, &id));
        *actor.last_used_at.lock().unwrap_or_else(|e| e.into_inner()) = now.checked_sub(Duration::from_secs(8 - i)).unwrap_or(now);
        (id, actor, inbox)
    }).collect();
    let entries = runs.iter().map(|(id, actor, _)| (id.as_str(), &scope, false, Some(actor)));
    let selected = select_evictable_idle_actors(entries, None, MAX_RETAINED_IDLE_ACTORS);
    assert_eq!(selected.len(), 2);
    for actor in selected { actor.retire(); }
    for (i, (_, _, inbox)) in runs.iter().enumerate() {
        assert_eq!(inbox.retire_requested(), matches!(i, 1 | 2));
    }
}

#[test]
fn idle_codex_releases_only_its_own_server_and_requires_confirmed_closure() {
    for confirmed in [false, true] {
        let (handle, inbox) = control_channel(4);
        let mut actor = physical(handle, "owner");
        actor.choice.harness_id = "codex".into();
        inbox.set_retained(true);
        assert!(actor.idle_codex_for_update("owner").is_none());
        inbox.set_turn_processes_left(Some(1));
        assert!(actor.idle_codex_for_update("owner").is_none());
        inbox.set_turn_processes_left(Some(0));
        actor.note_tasks(&serde_json::json!([{"id":"task"}])).unwrap();
        assert!(actor.idle_codex_for_update("owner").is_none());
        actor.note_tasks(&serde_json::json!([])).unwrap();
        assert!(actor.idle_codex_for_update("owner").is_some());
        assert!(!actor.release_idle_codex_for_update("previous"));
        assert!(!inbox.end_cli_requested());
        let actor = Arc::new(actor);
        let end = actor.clone();
        let server = std::thread::spawn(move || {
            let start = std::time::Instant::now();
            while !inbox.end_cli_requested() {
                assert!(start.elapsed() < Duration::from_secs(5));
                std::thread::yield_now();
            }
            assert!(!inbox.stop_requested() && !inbox.retire_requested());
            assert!(end.handle.cli_ending(), "it takes no message meanwhile");
            inbox.set_retained(false);
            *end.closed.lock().unwrap() = Some(Closed { confirmed, answered: true, failure: None });
            end.changed.notify_all();
        });
        assert_eq!(actor.release_idle_codex_for_update("owner"), confirmed);
        server.join().unwrap();
    }
}

#[test]
fn a10_evicts_oldest_live_idle_actors_while_protecting_active_tasks_scope_and_ignoring_closed() {
    let now = std::time::Instant::now();
    let make_scope = |conv: &str| RunScope {
        tenant_id: "t".into(),
        actor_id: "a".into(),
        workspace_id: "ws".into(),
        workspace_root: PathBuf::from("C:\\repo"),
        conversation_id: conv.into(),
    };
    let make_retained = |owner: &str, age_secs: u64| {
        let (handle, inbox) = control_channel(4);
        inbox.set_retained(true);
        let actor = Arc::new(physical(handle, owner));
        *actor.last_used_at.lock().unwrap() = now.checked_sub(Duration::from_secs(age_secs)).unwrap_or(now);
        (actor, inbox)
    };

    // 1) Oldest live idle actors (conv-1: 50s, conv-2: 40s, conv-3: 30s, conv-4: 20s)
    let (a1, i1) = make_retained("run-1", 50);
    let (a2, i2) = make_retained("run-2", 40);
    let (a3, i3) = make_retained("run-3", 30);
    let (a4, i4) = make_retained("run-4", 20);
    // 2) Active turn (oldest at 100s, MUST NOT be evicted)
    let (a_exec, i_exec) = make_retained("run-exec", 100);
    // 3) Background tasks (oldest at 90s, MUST NOT be evicted)
    let (a_bg, i_bg) = make_retained("run-bg", 90);
    a_bg.note_tasks(&serde_json::json!([{"id":"bg-1"}])).unwrap();
    // 4) Same keep_scope (oldest at 80s, MUST NOT be evicted)
    let (a_same, i_same) = make_retained("run-same", 80);
    // 5) Already-closed actor (oldest at 70s, MUST NOT count toward cap or be retired)
    let (a_closed, i_closed) = make_retained("run-closed", 70);
    *a_closed.closed.lock().unwrap() = Some(Closed { confirmed: true, answered: true, failure: None });

    let s1 = make_scope("conv-1");
    let s2 = make_scope("conv-2");
    let s3 = make_scope("conv-3");
    let s4 = make_scope("conv-4");
    let s_exec = make_scope("conv-exec");
    let s_bg = make_scope("conv-bg");
    let keep_scope = make_scope("conv-keep");
    let s_closed = make_scope("conv-closed");

    let entries = vec![
        ("run-1", &s1, false, Some(&a1)),
        ("run-2", &s2, false, Some(&a2)),
        ("run-3", &s3, false, Some(&a3)),
        ("run-4", &s4, false, Some(&a4)),
        ("run-exec", &s_exec, true, Some(&a_exec)),
        ("run-bg", &s_bg, false, Some(&a_bg)),
        ("run-same", &keep_scope, false, Some(&a_same)),
        ("run-closed", &s_closed, false, Some(&a_closed)),
    ];

    // Cap at 2 idle live actors -> only oldest 2 (run-1, run-2) should be retired.
    let to_evict = select_evictable_idle_actors(entries, Some(&keep_scope), 2);
    assert_eq!(to_evict.len(), 2);
    for handle in to_evict {
        handle.retire();
    }
    assert!(i1.retire_requested(), "oldest live idle actor evicted");
    assert!(i2.retire_requested(), "second-oldest live idle actor evicted");
    assert!(!i3.retire_requested(), "newer live idle actor kept");
    assert!(!i4.retire_requested(), "newest live idle actor kept");
    assert!(!i_exec.retire_requested(), "executing actor protected");
    assert!(!i_bg.retire_requested(), "background-task actor protected");
    assert!(!i_same.retire_requested(), "keep_scope actor protected");
    assert!(!i_closed.retire_requested(), "closed actor ignored");
}

#[test]
fn stopped_adopted_turn_is_not_retired_on_the_previous_turns_zero() {
    let (handle, inbox) = control_channel(4);
    let actor = Arc::new(physical(handle, "a"));
    inbox.set_turn_scoped(true);
    inbox.set_turn_processes_left(Some(0));
    inbox.set_retained(true);
    actor.hand_to("b").unwrap();
    inbox.set_retained(false);
    inbox.adopted();
    actor.bound_handle("b").unwrap().stop();
    // Codex skips the normal process count on an interrupted turn.
    inbox.set_retained(true);
    assert!(inbox.stop_requested());

    let scope = |id: &str| RunScope {
        tenant_id: "t".into(), actor_id: "a".into(), workspace_id: "w".into(),
        workspace_root: PathBuf::from("workspace"), conversation_id: id.into(),
    };
    let b = scope("b");
    let peers: Vec<_> = (0..MAX_RETAINED_IDLE_ACTORS).map(|i| {
        let id = format!("newer-{i}");
        let (handle, inbox) = control_channel(4);
        inbox.set_turn_processes_left(Some(0));
        inbox.set_retained(true);
        (scope(&id), Arc::new(physical(handle, &id)), inbox)
    }).collect();
    let entries = std::iter::once(("b", &b, false, Some(&actor))).chain(
        peers.iter().map(|(scope, peer, _)| (scope.conversation_id.as_str(), scope, false, Some(peer))),
    );
    for handle in select_evictable_idle_actors(entries, None, MAX_RETAINED_IDLE_ACTORS) {
        handle.retire();
    }
    assert!(!inbox.retire_requested(), "B was retired using A's zero");
    assert!(peers.iter().all(|(_, _, peer)| !peer.retire_requested()));
    assert_eq!(actor.handle.turn_processes_left(), None);
}

#[test]
fn only_accepted_adoption_invalidates_the_previous_process_count() {
    let (handle, inbox) = control_channel(4);
    let actor = physical(handle, "a");
    inbox.set_turn_processes_left(Some(2));
    actor.hand_to("refused").unwrap();
    actor.hand_to("a").unwrap();
    assert_eq!(actor.bound_handle("a").unwrap().turn_processes_left(), Some(2));

    actor.hand_to("b").unwrap();
    inbox.adopted();
    let b = actor.bound_handle("b").unwrap();
    assert_eq!(b.turn_processes_left(), None);
    inbox.set_turn_processes_left(Some(1));
    assert_eq!(b.turn_processes_left(), Some(1));
}
