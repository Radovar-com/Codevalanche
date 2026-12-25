use super::*;
use crate::steering::SteerOutcome;

/// n10-NATIV T6c (SOL-B, RV1 N2): a native steering refusal arrives after the
/// poll observed the end of the turn. The queued words start the next turn
/// by themselves, once, with no retry by the owner.
/// No threads/sleeps: the nested real engine poll fixes the interleaving.
#[test]
fn n10_t6c_finished_during_steer_starts_queued_words_without_owner_retry() {
    struct Racing {
        fake: Fake,
        store: MissionsStore,
        fired: std::sync::atomic::AtomicBool,
    }
    impl Ports for Racing {
        fn now_ms(&self) -> i64 { self.fake.now_ms() }
        fn create_conversation(&self,p:&Project,t:&str,k:&str)->MissionsResult<String>{self.fake.create_conversation(p,t,k)}
        fn create_worktree(&self,p:&Project,c:&str)->MissionsResult<String>{self.fake.create_worktree(p,c)}
        fn worktrees_supported(&self,p:&Project)->bool{self.fake.worktrees_supported(p)}
        fn start_run(&self,p:&Project,s:&RunStart)->MissionsResult<String>{self.fake.start_run(p,s)}
        fn observe(&self,r:&str)->Option<Observation>{self.fake.observe(r)}
        fn steer(&self,r:&str,m:&str)->bool{self.fake.steer(r,m)}
        fn steer_outcome(&self,r:&str,_:&str,_:&str,reconcile:bool)->SteerOutcome {
            if reconcile { return SteerOutcome::Unknown; }
            if !self.fired.swap(true,std::sync::atomic::Ordering::SeqCst) {
                self.fake.finish(r);
                // The in-flight receipt is still unknown to the polling engine.
                self.fake.w().steer_outcome = Some(SteerOutcome::Unknown);
                Missions::new(self.store.clone(),Arc::new(self.fake.clone())).tick(WS).unwrap();
            }
            SteerOutcome::Refused
        }
        fn cancel(&self,r:&str){self.fake.cancel(r)}
        fn post(&self,p:&Project,k:&str,b:&str)->MissionsResult<()>{self.fake.post(p,k,b)}
        fn append_memory(&self,p:&Project,f:&str,l:&str)->MissionsResult<String>{self.fake.append_memory(p,f,l)}
    }
    let dir = tempfile::tempdir().unwrap();
    let (initial,fake) = setup(&dir);
    let started = start(&initial,"sol_b_initial",1);
    let id = started["agents"][0]["id"].as_str().unwrap().to_owned();
    let before = fake.w().started.iter().filter(|(_,s)|s.role==Role::Agent).count();
    let ports = Arc::new(Racing { fake:fake.clone(),store:initial.store.clone(),fired:Default::default() });
    let missions = Missions::new(initial.store.clone(),ports);
    let (_,delivery) = missions.message_agent_identified(WS,&id,"RV1 N2 exact next words",true,Some("sol_b_race")).unwrap();
    assert_eq!(delivery,Delivery::Queued);
    for _ in 0..3 { missions.tick(WS).unwrap(); }
    let agent_starts = ||fake.w().started.iter().filter(|(_,s)|s.role==Role::Agent).cloned().collect::<Vec<_>>();
    assert_eq!(agent_starts().len(),before+1,"the refused message must automatically start an AGENT turn; coordinator wakes do not count");
    assert!(agent_starts().last().unwrap().1.prompt.contains("RV1 N2 exact next words"));
    assert!(missions.store.pending_inbox(WS,&id).unwrap().is_empty());
    missions.tick(WS).unwrap();
    assert_eq!(agent_starts().len(),before+1,"later polls must not duplicate the next turn");
}

#[test]
fn refused_correction_tool_replay_keeps_one_durable_queue_row() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = start(&missions, "call_1", 1);
    let id = started["agents"][0]["id"].as_str().unwrap();
    fake.w().steer_outcome = Some(SteerOutcome::Refused);
    for _ in 0..2 {
        let (_, delivery) = missions
            .message_agent_identified(WS, id, "Use blue.", true, Some("same_native_tool_call"))
            .unwrap();
        assert_eq!(delivery, Delivery::Queued);
    }
    assert_eq!(missions.store.pending_inbox(WS, id).unwrap().len(), 1);
    assert_eq!(
        fake.w().steers.len(),
        1,
        "a refused row is not steered again on tool replay"
    );
    fake.finish("run_1");
    missions.tick(WS).unwrap();
    let steers = fake.w().steers.len();
    let (_, delivery) = missions
        .message_agent_identified(WS, id, "Use blue.", true, Some("same_native_tool_call"))
        .unwrap();
    assert_eq!(delivery, Delivery::Handled);
    assert!(missions.store.pending_inbox(WS, id).unwrap().is_empty());
    assert_eq!(
        fake.w().steers.len(),
        steers,
        "queue completion keeps the original tool identity"
    );
}

#[test]
fn unknown_correction_survives_reopen_without_queue_cancel_restart_or_resend() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = start(&missions, "call_1", 1);
    let id = started["agents"][0]["id"].as_str().unwrap().to_owned();
    fake.w().steer_ok = true;
    fake.w().steer_outcome = Some(SteerOutcome::Unknown);
    let (_, delivery) = missions
        .message_agent_identified(WS, &id, "Use blue.", true, Some("same_native_tool_call"))
        .unwrap();
    assert_eq!(delivery, Delivery::Unconfirmed);
    assert!(missions.store.pending_inbox(WS, &id).unwrap().is_empty());
    let starts = fake.started_len();
    drop(missions);
    let missions = Missions::new(open(&dir), Arc::new(fake.clone()));
    fake.advance(10 * 60 * 60_000);
    missions.tick(WS).unwrap();
    let (_, delivery) = missions
        .message_agent_identified(WS, &id, "Use blue.", true, Some("same_native_tool_call"))
        .unwrap();
    assert_eq!(delivery, Delivery::Unconfirmed);
    assert_eq!(fake.w().steers.len(), 1);
    assert!(!fake.w().steer_lookups.is_empty());
    assert_eq!(fake.started_len(), starts);
    assert!(fake.w().cancels.is_empty());
    fake.w().steer_outcome = Some(SteerOutcome::Accepted);
    missions.tick(WS).unwrap();
    assert!(missions.store.pending_inbox(WS, &id).unwrap().is_empty());
    assert_eq!(fake.w().steers.len(), 1);
}

#[test]
fn an_unconfirmed_watchdog_nudge_never_cancels_or_restarts_the_work() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 1);
    fake.w().steer_outcome = Some(SteerOutcome::Unknown);
    fake.advance(60 * 60_000);
    missions.tick(WS).unwrap();
    fake.advance(60 * 60_000);
    missions.tick(WS).unwrap();
    assert!(fake.w().cancels.is_empty());
    assert_eq!(fake.started_len(), 1);
    assert_eq!(fake.w().steers.len(), 1);
}

/// F03 (23 Dec 2026): the end of a turn is no answer about the words sent into
/// it. Its receipt decides: words that surely did not arrive wait for the next
/// turn, once, and never enter the turn that took its place.
#[test]
fn words_a_replaced_turn_surely_did_not_get_wait_for_the_next_one() {
    for outcome in [SteerOutcome::Refused, SteerOutcome::NotSent] {
        let dir = tempfile::tempdir().unwrap();
        let (missions, fake) = setup(&dir);
        let started = start(&missions, "call_1", 1);
        let id = started["agents"][0]["id"].as_str().unwrap();
        fake.w().steer_outcome = Some(SteerOutcome::Unknown);
        missions.message_agent_identified(WS, id, "Old words.", true, Some("same_call")).unwrap();
        missions.store.update_agent(id, None, |a| {
            a.run_id = Some("fresh_native_run".into());
            Ok(())
        }).unwrap();
        fake.set("fresh_native_run", Phase::Running, "", 1);
        fake.w().steer_outcome = Some(outcome);
        missions.tick(WS).unwrap();
        assert_eq!(missions.store.pending_inbox(WS, id).unwrap().len(), 1);
        let (_, delivery) = missions.message_agent_identified(WS, id, "Old words.", true, Some("same_call")).unwrap();
        assert_eq!(delivery, Delivery::Queued);
        assert_eq!(fake.w().steers.len(), 1, "never handed to the turn that took its place");
        fake.finish("fresh_native_run");
        for _ in 0..3 {
            missions.tick(WS).unwrap();
        }
        assert_eq!(fake.w().started.iter().filter(|(_, s)| s.prompt.contains("Old words.")).count(), 1);
    }
}

/// F03: a turn that ended without a receipt leaves one card, across restarts;
/// "Try again" sends the words once, unless the receipt came after all.
#[test]
fn an_unconfirmed_message_to_an_agent_waits_on_one_card() {
    for arrived in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let (missions, fake) = setup(&dir);
        let started = start(&missions, "call_1", 1);
        let id = started["agents"][0]["id"].as_str().unwrap().to_owned();
        fake.w().steer_outcome = Some(SteerOutcome::Unknown);
        missions.message_agent_identified(WS, &id, "Use blue.", true, Some("c1")).unwrap();
        missions.tick(WS).unwrap();
        assert!(missions.store.open_owner_cards(WS).unwrap().is_empty(), "the turn still runs: its receipt may come");
        fake.finish("run_1");
        missions.tick(WS).unwrap();
        drop(missions);
        let missions = Missions::new(open(&dir), Arc::new(fake.clone()));
        for _ in 0..3 {
            missions.tick(WS).unwrap();
        }
        let cards = missions.store.open_owner_cards(WS).unwrap();
        assert_eq!(cards.len(), 1);
        let shown = missions.open_owner_cards_json(WS).unwrap().remove(0);
        assert_eq!((shown["words"].as_str(), shown["agent"]["conversationId"].is_string()), (Some("Use blue."), true), "{shown}");
        assert!(missions.store.steer_unconfirmed(WS, &id, "run_1").unwrap());
        fake.w().steer_outcome = Some(if arrived { SteerOutcome::Accepted } else { SteerOutcome::Unknown });
        missions.retry_owner_card(WS, cards[0].id).unwrap();
        assert!(missions.retry_owner_card(WS, cards[0].id).is_err(), "a second press does nothing");
        for _ in 0..3 {
            missions.tick(WS).unwrap();
        }
        assert!(missions.store.open_owner_cards(WS).unwrap().is_empty());
        assert_eq!(fake.w().started.iter().filter(|(_, s)| s.prompt.contains("Use blue.")).count(), usize::from(!arrived));
        assert_eq!(fake.w().agent_posts.iter().filter(|(_, id, _)| id.starts_with("missions-delivered:")).count(), usize::from(arrived));
    }
}

/// The card is about work that goes on: it leaves with an agent that is stopped.
#[test]
fn the_card_of_an_unconfirmed_message_goes_when_the_agent_is_stopped() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = start(&missions, "call_1", 1);
    let id = started["agents"][0]["id"].as_str().unwrap().to_owned();
    fake.w().steer_outcome = Some(SteerOutcome::Unknown);
    missions.message_agent_identified(WS, &id, "Use blue.", true, Some("c1")).unwrap();
    fake.finish("run_1");
    for _ in 0..2 {
        missions.tick(WS).unwrap();
    }
    assert_eq!(missions.store.open_owner_cards(WS).unwrap().len(), 1);
    missions.store.update_agent(&id, None, |a| {
        a.state = crate::AgentState::Cancelled;
        Ok(())
    }).unwrap();
    let starts = fake.started_len();
    missions.tick(WS).unwrap();
    assert!(missions.store.open_owner_cards(WS).unwrap().is_empty());
    assert_eq!(fake.started_len(), starts);
}

#[test]
fn ten_and_a_hundred_refused_corrections_keep_fifo_and_one_row_per_tool_call() {
    for count in [10, 100] {
        let dir = tempfile::tempdir().unwrap();
        let (missions, fake) = setup(&dir);
        let started = start(&missions, "call_1", 1);
        let id = started["agents"][0]["id"].as_str().unwrap().to_owned();
        for n in 0..count {
            let body = format!("Correction {n:03}.");
            let intent = format!("tool_call_{n}");
            for _ in 0..2 {
                assert_eq!(
                    missions
                        .message_agent_identified(WS, &id, &body, true, Some(&intent))
                        .unwrap()
                        .1,
                    Delivery::Queued
                );
            }
        }
        drop(missions);
        let store = open(&dir);
        let rows = store.pending_inbox(WS, &id).unwrap();
        assert_eq!(rows.len(), count);
        assert_eq!(
            rows.iter().map(|r| r.body.clone()).collect::<Vec<_>>(),
            (0..count).map(|n| format!("Correction {n:03}.")).collect::<Vec<_>>()
        );
        assert_eq!(fake.w().steers.len(), count);
        assert!(fake.w().cancels.is_empty());
    }
}

#[test]
fn the_tool_calls_an_unknown_delivery_unconfirmed_and_same_identity_rejects_new_words() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = start(&missions, "call_1", 1);
    let id = started["agents"][0]["id"].as_str().unwrap();
    fake.w().steer_outcome = Some(SteerOutcome::Unknown);
    let answer = tools::call(
        &missions,
        WS,
        "same_call",
        "missions_message_agent",
        &args(json!({"agent":id,"message":"Use blue.","mode":"correction"})),
    );
    assert_eq!(answer["ok"], false);
    assert_eq!(answer["unconfirmed"], true);
    // n10 F1.3: never "delivered_now" before the CLI confirms it.
    assert_eq!(answer["delivery"], "queued_next_turn");
    assert!(answer["note"].as_str().unwrap().contains("not confirmed"));
    assert!(!answer.to_string().contains("steered into"));
    let conflict = tools::call(
        &missions,
        WS,
        "same_call",
        "missions_message_agent",
        &args(json!({"agent":id,"message":"Different words.","mode":"correction"})),
    );
    assert_eq!(conflict["ok"], false);
    assert_eq!(fake.w().steers.len(), 1);
}

#[test]
fn a_hundred_unknown_receipts_advance_in_bounded_slices_without_starving_later_messages() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = start(&missions, "call_1", 1);
    let id = started["agents"][0]["id"].as_str().unwrap();
    fake.w().steer_outcome = Some(SteerOutcome::Unknown);
    for n in 0..100 {
        missions
            .message_agent_identified(WS, id, &format!("Correction {n}."), true, Some(&format!("tool_{n}")))
            .unwrap();
    }
    missions.tick(WS).unwrap();
    assert_eq!(fake.w().steer_lookups.len(), 64);
    missions.tick(WS).unwrap();
    let looked_up: std::collections::HashSet<_> = fake.w().steer_lookups.clone().into_iter().collect();
    assert_eq!(
        looked_up.len(),
        100,
        "unresolved first-page rows cannot starve the next page"
    );
    assert_eq!(fake.w().steers.len(), 100);
    assert!(missions.store.pending_inbox(WS, id).unwrap().is_empty());
    assert!(fake.w().cancels.is_empty());
}

#[test]
fn a_confirmed_correction_clears_an_older_watchdog_nudge_before_the_next_poll() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = start(&missions, "call_1", 1);
    let id = started["agents"][0]["id"].as_str().unwrap();
    missions
        .store
        .update_agent(id, None, |a| {
            a.nudged_at_ms = Some(1);
            Ok(())
        })
        .unwrap();
    fake.w().steer_outcome = Some(SteerOutcome::Accepted);
    assert_eq!(
        missions
            .message_agent_identified(WS, id, "Use blue.", true, Some("new_correction"))
            .unwrap()
            .1,
        Delivery::Steered
    );
    missions.tick(WS).unwrap();
    assert!(
        fake.w().cancels.is_empty(),
        "new confirmed words cannot inherit an expired older watchdog nudge"
    );
    assert_eq!(fake.started_len(), 1);
}

#[test]
fn a_pending_receipt_blocks_only_its_exact_run_identity() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = start(&missions, "call_1", 1);
    let id = started["agents"][0]["id"].as_str().unwrap();
    missions
        .store
        .update_agent(id, None, |a| {
            a.run_id = Some("runA1".into());
            Ok(())
        })
        .unwrap();
    fake.w().steer_outcome = Some(SteerOutcome::Unknown);
    missions
        .message_agent_identified(WS, id, "Use blue.", true, Some("call"))
        .unwrap();
    assert!(missions.store.steer_unconfirmed(WS, id, "runA1").unwrap());
    assert!(
        !missions.store.steer_unconfirmed(WS, id, "run_1").unwrap(),
        "an underscore in a run ID is literal, not a SQL wildcard"
    );
}

#[test]
fn concurrent_same_intent_calls_through_shared_store_dispatch_only_once() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = start(&missions, "call_1", 1);
    let id = started["agents"][0]["id"].as_str().unwrap().to_owned();
    fake.w().steer_outcome = Some(SteerOutcome::Unknown);
    let barrier = Arc::new(std::sync::Barrier::new(2));
    let mut threads = vec![];
    for _ in 0..2 {
        let engine = Missions::new(missions.store.clone(), Arc::new(fake.clone()));
        let (barrier, id) = (barrier.clone(), id.clone());
        threads.push(std::thread::spawn(move || {
            barrier.wait();
            assert_eq!(
                engine
                    .message_agent_identified(WS, &id, "Use blue.", true, Some("same_native_call"))
                    .unwrap()
                    .1,
                Delivery::Unconfirmed
            );
        }));
    }
    for thread in threads {
        thread.join().unwrap();
    }
    assert_eq!(fake.w().steers.len(), 1);
    assert!(!fake.w().steer_lookups.is_empty());
}

/// P05: the same words asked for twice, on purpose, are two messages; the same request sent again is one.
#[test]
fn two_requests_with_the_same_words_are_both_carried_out() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = start(&missions, "call_1", 1);
    let id = started["agents"][0]["id"].as_str().unwrap().to_owned();
    fake.w().steer_ok = true;
    for call in ["first", "second", "second"] {
        let answer = tools::call(&missions, WS, call, "missions_message_agent", &args(json!({"agent": id, "message": "Run the tests again.", "mode": "correction"})));
        assert_eq!(delivery_of(&answer), "delivered_now", "{call}: {answer}");
    }
    assert_eq!(fake.w().steers.len(), 2);
}

fn delivery_of(answer: &Value) -> &str {
    answer["delivery"].as_str().unwrap_or("")
}

/// n10 F1.3 / F1.4 (probe 15): `missions_message_agent` says exactly one of
/// delivered_now (the CLI confirmed it in the running turn), queued_next_turn
/// (it comes at the start of the next turn) or failed (with a reason). A
/// correction the CLI did not confirm is never delivered_now.
#[test]
fn n10_p15_message_agent_answers_one_of_three_deliveries() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = start(&missions, "call_1", 1);
    let id = started["agents"][0]["id"].as_str().unwrap().to_owned();
    let send = |call: &str, message: &str, mode: &str| tools::call(&missions, WS, call, "missions_message_agent", &args(json!({"agent": id, "message": message, "mode": mode})));
    fake.w().steer_ok = true;
    let now = send("c1", "Use blue.", "correction");
    assert_eq!(delivery_of(&now), "delivered_now", "{now}");
    fake.w().steer_ok = false;
    let refused = send("c2", "Use red.", "correction");
    assert_eq!(delivery_of(&refused), "queued_next_turn", "{refused}");
    let queued = send("c3", "Then add tests.", "queue");
    assert_eq!(delivery_of(&queued), "queued_next_turn", "{queued}");
    fake.w().steer_outcome = Some(SteerOutcome::Unknown);
    let unknown = send("c4", "Use green.", "correction");
    assert_eq!(delivery_of(&unknown), "queued_next_turn", "not confirmed, so not delivered_now: {unknown}");
    assert_eq!(unknown["unconfirmed"], true);
    fake.w().steer_outcome = None;
    fake.set("run_coord_1", Phase::Running, "", 1);
    fake.set("run_1", Phase::Finished, "done", 3);
    missions.tick(WS).unwrap();
    fake.set("run_2", Phase::Finished, "done", 4);
    missions.tick(WS).unwrap();
    let idle = send("c5", "One more thing.", "queue");
    assert_eq!(delivery_of(&idle), "queued_next_turn", "{idle}");
    for answer in [&now, &refused, &queued, &unknown, &idle] {
        assert!(["delivered_now", "queued_next_turn"].contains(&delivery_of(answer)), "{answer}");
    }
}

/// n10 F1.7: words that cannot reach the agent are `failed`, with the reason:
/// its conversation was deleted by the owner (also after it had finished),
/// or the project is archived. Nothing is queued and no turn starts.
/// An agent the coordinator closed still reopens with a message, as before.
#[test]
fn n10_f1_07_failed_delivery_has_reason() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = start(&missions, "call_1", 3);
    let ids: Vec<String> = (0..3).map(|i| started["agents"][i]["id"].as_str().unwrap().to_owned()).collect();
    let send = |call: &str, id: &str| tools::call(&missions, WS, call, "missions_message_agent", &args(json!({"agent": id, "message": "Go on."})));
    let working = missions.store.agent(&ids[0]).unwrap().unwrap();
    missions.on_conversation_deleted(WS, &working.conversation_id).unwrap();
    let starts = fake.started_len();
    let gone = send("c1", &ids[0]);
    assert_eq!(gone["ok"], false, "{gone}");
    assert_eq!(delivery_of(&gone), "failed", "{gone}");
    assert!(gone["reason"].as_str().unwrap().contains("deleted"), "{gone}");
    assert!(missions.store.pending_inbox(WS, &ids[0]).unwrap().is_empty());
    let closed = tools::call(&missions, WS, "c2", "missions_close_agents", &args(json!({"agents": [ids[1]], "stop_running": true})));
    assert_eq!(closed["closed"][0]["state"], "done", "{closed}");
    let ended = missions.store.agent(&ids[1]).unwrap().unwrap();
    missions.on_conversation_deleted(WS, &ended.conversation_id).unwrap();
    assert_eq!(missions.store.agent(&ids[1]).unwrap().unwrap().state, AgentState::Done, "an ended agent keeps how it ended");
    let after = send("c3", &ids[1]);
    assert_eq!(delivery_of(&after), "failed", "{after}");
    assert!(after["reason"].as_str().unwrap().contains("deleted"), "{after}");
    assert_eq!(fake.started_len(), starts, "nothing restarts into a deleted conversation");
    fake.set("run_coord_1", Phase::Finished, "", 1);
    missions.archive(WS).unwrap();
    let archived = send("c4", &ids[2]);
    assert_eq!(delivery_of(&archived), "failed", "{archived}");
    assert!(archived["reason"].as_str().unwrap().contains("archived"), "{archived}");
    assert_eq!(fake.started_len(), starts);
}

/// n10 F1-06 (K4.3): a correction the running turn could not take stays in
/// the queue; that turn keeps the old revision. The turn that delivers it
/// starts on the new one, and the agent's requirement moves with it.
#[test]
fn n10_f1_06_queued_correction_gets_new_revision_at_delivery() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = start(&missions, "call_1", 1);
    let id = started["agents"][0]["id"].as_str().unwrap().to_owned();
    fake.set("run_coord_1", Phase::Running, "", 1);
    fake.set("run_1", Phase::Running, "", 1);
    missions.tick(WS).unwrap();
    let turn_of = |run: &str| missions.store.agent_turns(WS, &id).unwrap().into_iter().find(|t| t.run_id == run);
    let old = turn_of("run_1").expect("the running turn is in the ledger");
    let rev = missions.store.agent(&id).unwrap().unwrap().requirement_rev;
    assert_eq!(old.requirement_rev, rev);
    fake.w().steer_ok = false;
    let sent = tools::call(&missions, WS, "c1", "missions_message_agent", &args(json!({"agent": id, "message": "Also handle the empty case."})));
    assert_eq!(delivery_of(&sent), "queued_next_turn", "{sent}");
    assert_eq!(missions.store.agent(&id).unwrap().unwrap().requirement_rev, rev, "queued: no new revision yet");
    assert_eq!(turn_of("run_1").unwrap().requirement_rev, rev);
    fake.set("run_1", Phase::Finished, "first answer", 2);
    missions.tick(WS).unwrap();
    let next = missions.store.agent(&id).unwrap().unwrap();
    let run = next.run_id.clone().unwrap();
    assert_ne!(run, "run_1", "the queued correction started the next turn");
    let (_, start) = fake.w().started.iter().find(|(r, _)| *r == run).cloned().unwrap();
    assert!(start.prompt.contains("Also handle the empty case."), "{}", start.prompt);
    assert_eq!(next.requirement_rev, rev + 1, "delivered: the requirement moves on");
    assert_eq!(turn_of("run_1").unwrap().requirement_rev, rev, "the old turn keeps the old revision");
    assert_eq!(turn_of(&run).expect("the new turn is in the ledger").requirement_rev, rev + 1, "the new turn has the new one");
}

/// 1.1.73.9 (Maintainer's retest P5, 23 Nov 2026): the Coordinator forwarded one
/// message to two working agents; the app took it into both running turns,
/// but neither agent's chat kept it, so nothing showed it had arrived. Each
/// accepted delivery is now a row in that agent's own chat, written once,
/// and a refused one is not (it starts the next turn, which shows it).
#[test]
fn a_message_taken_into_a_running_turn_is_kept_in_each_agents_chat() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = start(&missions, "call_1", 2);
    let ids: Vec<String> = started["agents"].as_array().unwrap().iter().map(|a| a["id"].as_str().unwrap().to_owned()).collect();
    assert_eq!(ids.len(), 2);
    fake.w().steer_outcome = Some(SteerOutcome::Accepted);
    for (n, id) in ids.iter().enumerate() {
        let (_, delivery) = missions.message_agent_identified(WS, id, &format!("partea ta: P5-{n}"), true, Some(&format!("p5_{n}"))).unwrap();
        assert_eq!(delivery, Delivery::Steered);
        // The same tool call replayed is not a second row.
        missions.message_agent_identified(WS, id, &format!("partea ta: P5-{n}"), true, Some(&format!("p5_{n}"))).unwrap();
    }
    let rows = fake.w().agent_posts.clone();
    assert_eq!(rows.len(), 2, "one row per agent: {rows:?}");
    for (n, id) in ids.iter().enumerate() {
        let agent = missions.store.agent(id).unwrap().unwrap();
        assert!(rows.iter().any(|(conversation, _, body)| *conversation == agent.conversation_id && body == &format!("partea ta: P5-{n}")), "{rows:?}");
    }
    fake.w().steer_outcome = Some(SteerOutcome::Refused);
    missions.message_agent_identified(WS, &ids[0], "refused words", true, Some("p5_refused")).unwrap();
    // SOL-24n 0012: a refused delivery waits for the next turn and shows at once as
    // "for its next turn" (`missions-queued:`), never as a delivered row.
    let posts = fake.w().agent_posts.clone();
    assert_eq!(posts.len(), 3, "{posts:?}");
    assert!(posts[2].1.starts_with(crate::engine::MISSIONS_QUEUED) && posts[2].2 == "refused words", "{posts:?}");
}

/// SOL-24n (1.1.74.15 drum-12): the Coordinator left out the mode and its
/// correction waited for the agent's next turn while the agent worked 80 steps.
/// With no mode, words for a working agent go into its running turn, as typing
/// into its CLI while it works does; `queue` still waits for the next turn.
#[test]
fn sol_24n_a_message_without_mode_reaches_a_working_agents_running_turn() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = start(&missions, "call_1", 1);
    let id = started["agents"][0]["id"].as_str().unwrap().to_owned();
    assert_eq!(missions.store.agent(&id).unwrap().unwrap().state, AgentState::Working);
    fake.w().steer_ok = true;
    let sent = tools::call(&missions, WS, "c1", "missions_message_agent", &args(json!({"agent": id, "message": "Keep going exactly as before."})));
    assert_eq!(sent["delivery"], "delivered_now", "{sent}");
    assert_eq!(fake.w().steers.len(), 1);
    // An explicit queue still waits for the next turn and is not steered.
    let queued = tools::call(&missions, WS, "c2", "missions_message_agent", &args(json!({"agent": id, "message": "After this, add tests.", "mode": "queue"})));
    assert_eq!(queued["delivery"], "queued_next_turn", "{queued}");
    assert_eq!(fake.w().steers.len(), 1, "a queued message is never steered");
    // A turn that cannot take it: the words wait for the next turn, never lost.
    fake.w().steer_ok = false;
    let refused = tools::call(&missions, WS, "c3", "missions_message_agent", &args(json!({"agent": id, "message": "Use red."})));
    assert_eq!(refused["delivery"], "queued_next_turn", "{refused}");
    assert!(missions.store.pending_inbox(WS, &id).unwrap().iter().any(|r| r.body == "Use red."));
    // What waits shows in the agent's chat at once, as the Coordinator's; what
    // reached the turn shows as delivered, never as waiting.
    let posts = fake.w().agent_posts.clone();
    let waiting: Vec<&str> = posts.iter().filter(|(_, id, _)| id.starts_with(crate::engine::MISSIONS_QUEUED)).map(|(_, _, body)| body.as_str()).collect();
    assert_eq!(waiting, ["After this, add tests.", "Use red."], "{posts:?}");
    assert!(posts.iter().any(|(_, id, body)| id.starts_with("missions-delivered:") && body == "Keep going exactly as before."), "{posts:?}");
}

/// 23 Dec 2026: "no receipt" means "never sent" only once the first call has
/// come back. While it is still on its way nobody may ask, or the words would
/// be queued and arrive twice.
#[test]
fn nobody_asks_about_a_delivery_while_its_first_call_is_still_on_its_way() {
    use std::sync::mpsc;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst};
    struct Slow {
        fake: Fake,
        entered: Mutex<mpsc::Sender<()>>,
        release: Mutex<mpsc::Receiver<()>>,
        on_its_way: AtomicBool,
        sent: AtomicUsize,
        asked_too_early: AtomicUsize,
    }
    impl Ports for Slow {
        fn now_ms(&self) -> i64 { self.fake.now_ms() }
        fn create_conversation(&self, p: &Project, t: &str, k: &str) -> MissionsResult<String> { self.fake.create_conversation(p, t, k) }
        fn create_worktree(&self, p: &Project, c: &str) -> MissionsResult<String> { self.fake.create_worktree(p, c) }
        fn start_run(&self, p: &Project, s: &RunStart) -> MissionsResult<String> { self.fake.start_run(p, s) }
        fn observe(&self, r: &str) -> Option<Observation> { self.fake.observe(r) }
        fn steer(&self, _: &str, _: &str) -> bool { panic!("typed delivery only") }
        fn steer_outcome(&self, _: &str, _: &str, _: &str, reconcile: bool) -> SteerOutcome {
            if reconcile {
                // What the runtime answers before the receipt exists.
                if self.on_its_way.load(SeqCst) {
                    self.asked_too_early.fetch_add(1, SeqCst);
                    return SteerOutcome::NotSent;
                }
                return SteerOutcome::Accepted;
            }
            self.sent.fetch_add(1, SeqCst);
            self.on_its_way.store(true, SeqCst);
            self.entered.lock().unwrap().send(()).unwrap();
            self.release.lock().unwrap().recv_timeout(std::time::Duration::from_secs(30)).unwrap();
            self.on_its_way.store(false, SeqCst);
            SteerOutcome::Unknown
        }
        fn cancel(&self, r: &str) { self.fake.cancel(r) }
        fn post(&self, p: &Project, k: &str, b: &str) -> MissionsResult<()> { self.fake.post(p, k, b) }
        fn append_memory(&self, p: &Project, f: &str, l: &str) -> MissionsResult<String> { self.fake.append_memory(p, f, l) }
    }
    let dir = tempfile::tempdir().unwrap();
    let (initial, fake) = setup(&dir);
    let started = start(&initial, "call_1", 1);
    let id = started["agents"][0]["id"].as_str().unwrap().to_owned();
    let starts = fake.started_len();
    let ((entered, has_entered), (let_go, release)) = (mpsc::channel(), mpsc::channel());
    let ports = Arc::new(Slow { fake: fake.clone(), entered: Mutex::new(entered), release: Mutex::new(release),
        on_its_way: Default::default(), sent: Default::default(), asked_too_early: Default::default() });
    let missions = Missions::new(initial.store.clone(), ports.clone());
    let say = || missions.message_agent_identified(WS, &id, "Use blue.", true, Some("one_call")).unwrap().1;
    std::thread::scope(|s| {
        let first = s.spawn(say);
        has_entered.recv_timeout(std::time::Duration::from_secs(30)).unwrap();
        // The same words again and the poll, both while the first call waits.
        let again = s.spawn(say);
        let poll = s.spawn(|| missions.tick(WS).unwrap());
        assert!(has_entered.recv_timeout(std::time::Duration::from_millis(300)).is_err(), "nobody else sends it meanwhile");
        let_go.send(()).unwrap();
        assert_eq!(first.join().unwrap(), Delivery::Unconfirmed);
        assert_eq!(again.join().unwrap(), Delivery::Steered);
        poll.join().unwrap();
    });
    assert_eq!((ports.sent.load(SeqCst), ports.asked_too_early.load(SeqCst)), (1, 0));
    assert!(missions.store.pending_inbox(WS, &id).unwrap().is_empty(), "nothing waits to be told a second time");
    assert_eq!(fake.started_len(), starts);
}

/// F03: the app may close between two writes of one delivery; the next start finishes it.
#[test]
fn a_close_in_the_middle_of_a_delivery_loses_neither_the_words_nor_their_chat_row() {
    for (phase, waits) in [("refused", true), ("accepted", false)] {
        let dir = tempfile::tempdir().unwrap();
        let (missions, fake) = setup(&dir);
        let started = start(&missions, "call_1", 1);
        let id = started["agents"][0]["id"].as_str().unwrap().to_owned();
        fake.w().steer_outcome = Some(SteerOutcome::Unknown);
        missions.message_agent_identified(WS, &id, "Use blue.", true, Some("c1")).unwrap();
        fake.finish("run_1");
        missions.tick(WS).unwrap();
        // What the first of the two writes leaves.
        let to = format!("missions-steer:{phase}:");
        let changed = missions.store.transaction(move |c, _| Ok(c.execute(
            "UPDATE missions_inbox SET delivered_run_id = replace(delivered_run_id, 'missions-steer:pending:', ?1), delivered_at_ms = CASE WHEN ?2 THEN NULL ELSE delivered_at_ms END \
             WHERE delivered_run_id LIKE 'missions-steer:pending:%'", rusqlite::params![to, waits])?)).unwrap();
        assert_eq!(changed, 1);
        drop(missions);
        let missions = Missions::new(open(&dir), Arc::new(fake.clone()));
        for _ in 0..3 {
            missions.tick(WS).unwrap();
        }
        assert_eq!(fake.w().started.iter().filter(|(_, s)| s.prompt.contains("Use blue.")).count(), usize::from(waits), "{phase}");
        assert_eq!(fake.w().agent_posts.iter().filter(|(_, id, _)| id.starts_with("missions-delivered:")).count(), usize::from(!waits), "{phase}");
    }
}

/// F03: a tool request is one message, whatever its mode and whatever the agent does when it comes again.
#[test]
fn the_same_tool_request_is_answered_from_its_record_also_when_the_agent_does_not_work() {
    for correction in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let (missions, fake) = setup(&dir);
        let started = start(&missions, "call_1", 1);
        let id = started["agents"][0]["id"].as_str().unwrap().to_owned();
        fake.finish("run_1");
        missions.tick(WS).unwrap();
        missions.pause_project(WS).unwrap();
        let say = |words: &str, correction| missions.message_agent_identified(WS, &id, words, correction, Some("one_call")).map(|(_, delivery)| delivery);
        assert_eq!(say("Use blue.", correction).unwrap(), Delivery::HeldPaused);
        assert_eq!(say("Use blue.", !correction).unwrap(), Delivery::Queued, "still waiting, once");
        assert_eq!(say("Use red.", correction).unwrap_err().code, "missions_message_identity_conflict");
        assert_eq!(missions.store.pending_inbox(WS, &id).unwrap().len(), 1);
        missions.resume_project(WS, &[]).unwrap();
        missions.tick(WS).unwrap();
        let run = missions.store.agent(&id).unwrap().unwrap().run_id.unwrap();
        assert_ne!(run, "run_1");
        assert_eq!(missions.store.delivered_by(&run).unwrap().len(), 1, "the turn that took the words is known");
        assert_eq!(say("Use blue.", correction).unwrap(), Delivery::Handled, "while that turn works");
        fake.finish(&run);
        missions.tick(WS).unwrap();
        assert_eq!(say("Use blue.", correction).unwrap(), Delivery::Handled, "and after it");
        assert_eq!(fake.w().started.iter().filter(|(_, s)| s.prompt.contains("Use blue.")).count(), 1);
        assert_eq!(missions.message_agent_identified(WS, &id, "Use blue.", false, Some("next_call")).unwrap().1, Delivery::Started, "a new request is a new message");
    }
}

/// F03: words kept for an agent the owner stopped do not start it when the app opens again.
#[test]
fn words_waiting_for_an_agent_the_owner_stopped_start_nothing_after_a_restart() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = start(&missions, "call_1", 1);
    let id = started["agents"][0]["id"].as_str().unwrap().to_owned();
    missions.message_agent_identified(WS, &id, "Then the docs.", false, Some("c1")).unwrap();
    fake.set("run_1", Phase::Cancelled, "", 9);
    missions.tick(WS).unwrap();
    // The owner wrote to the Coordinator about something else since: that alone starts no agent.
    fake.w().owner = Some(crate::engine::OwnerMessage { text: "How is it going?".into(), at_ms: Some(i64::MAX / 2), replies_since: 0 });
    drop(missions);
    let missions = Missions::new(open(&dir), Arc::new(fake.clone()));
    for _ in 0..3 {
        missions.tick(WS).unwrap();
    }
    assert_eq!(missions.store.agent(&id).unwrap().unwrap().state, AgentState::Idle);
    assert_eq!(missions.store.pending_inbox(WS, &id).unwrap().len(), 1, "the words are kept");
}

fn one_agent(dir: &tempfile::TempDir) -> (Missions, Fake, String) {
    let (missions, fake) = setup(dir);
    let started = start(&missions, "call_1", 1);
    let id = started["agents"][0]["id"].as_str().unwrap().to_owned();
    (missions, fake, id)
}

/// Words refused by the running turn wait; the owner stops the agent; the owner writes
/// anything to the coordinator; the app is opened again.
#[test]
fn words_held_by_a_stop_do_not_start_the_agent_at_the_next_start_of_the_app() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, id) = one_agent(&dir);
    fake.w().steer_outcome = Some(SteerOutcome::Refused);
    missions.message_agent_identified(WS, &id, "Use blue.", true, Some("c1")).unwrap();
    fake.set("run_1", Phase::Cancelled, "", 9);
    for _ in 0..2 { missions.tick(WS).unwrap(); }
    let agent = missions.store.agent(&id).unwrap().unwrap();
    assert_eq!((agent.state, agent.waiting_reason.as_deref()), (crate::AgentState::Idle, Some(crate::model::STOPPED_IN_TURN)));
    fake.w().owner = Some(OwnerMessage { text: "How much did this cost?".into(), at_ms: Some(agent.updated_at_ms + 60_000), replies_since: 0 });
    fake.advance(120_000);
    let before = fake.w().started.len();
    for _ in 0..3 { missions.tick(WS).unwrap(); }
    assert_eq!(fake.agent_starts_since(before), 0, "while the app stays open it stays stopped");
    drop(missions);
    let missions = Missions::new(open(&dir), Arc::new(fake.clone()));
    for _ in 0..3 { missions.tick(WS).unwrap(); }
    assert_eq!(fake.agent_starts_since(before), 0, "nobody asked for the stopped agent to go on");
    assert_eq!(missions.store.pending_inbox(WS, &id).unwrap().len(), 1);
}

/// The receipt of words sent before the owner's Stop is read after it.
#[test]
fn a_refusal_read_after_the_owners_stop_does_not_start_the_agent() {
    for restart in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let (mut missions, fake, id) = one_agent(&dir);
        fake.w().steer_outcome = Some(SteerOutcome::Unknown);
        missions.message_agent_identified(WS, &id, "Use blue.", true, Some("c1")).unwrap();
        fake.set("run_1", Phase::Cancelled, "", 9);
        missions.tick(WS).unwrap();
        if restart {
            missions.tick(WS).unwrap();
            drop(missions);
            missions = Missions::new(open(&dir), Arc::new(fake.clone()));
        }
        let before = fake.w().started.len();
        fake.w().steer_outcome = Some(SteerOutcome::NotSent);
        for _ in 0..3 { missions.tick(WS).unwrap(); }
        assert_eq!(fake.agent_starts_since(before), 0, "restart={restart}: the owner's Stop holds");
        assert_eq!(missions.store.pending_inbox(WS, &id).unwrap().len(), 1, "restart={restart}: the words wait");
    }
}

/// The agent's work went to another one; the old one's card is still there.
#[test]
fn try_again_after_a_takeover_does_not_put_the_old_agent_to_work_beside_the_new_one() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, id) = one_agent(&dir);
    fake.w().steer_outcome = Some(SteerOutcome::Unknown);
    missions.message_agent_identified(WS, &id, "Use blue.", true, Some("c1")).unwrap();
    fake.finish("run_1");
    for _ in 0..2 { missions.tick(WS).unwrap(); }
    assert_eq!(missions.take_over(WS, &id, None, None, None).unwrap()["state"], "started");
    for _ in 0..2 { missions.tick(WS).unwrap(); }
    let new = missions.store.agents(WS).unwrap().into_iter().find(|a| a.agent_id != id).unwrap();
    assert_eq!(new.state, crate::AgentState::Working);
    if let Some(card) = missions.store.open_owner_cards(WS).unwrap().into_iter().find(|c| c.kind == crate::wake_batches::OwnerCardKind::DeliveryUnconfirmed) {
        missions.retry_owner_card(WS, card.id).unwrap();
        for _ in 0..3 { missions.tick(WS).unwrap(); }
    }
    let old = missions.store.agent(&id).unwrap().unwrap();
    assert_eq!(old.state, crate::AgentState::Idle, "two authors never work on the same thing");
}

/// Unconfirmed words of a working agent whose work another one takes over.
#[test]
fn a_takeover_does_not_lose_unconfirmed_words_in_silence() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, id) = one_agent(&dir);
    fake.w().steer_outcome = Some(SteerOutcome::Unknown);
    missions.message_agent_identified(WS, &id, "Use blue.", true, Some("c1")).unwrap();
    // Its chat can be read and holds the task; the words are not in it, as nobody confirmed them.
    let chat = missions.store.agent(&id).unwrap().unwrap().conversation_id;
    fake.w().chats.insert(chat, vec![crate::engine::ChatRow { role: "user".into(), text: "Do it.".into(), at: String::new() }]);
    missions.take_over(WS, &id, None, None, None).unwrap();
    for _ in 0..4 { missions.tick(WS).unwrap(); }
    let told = missions.store.agents(WS).unwrap().iter().any(|a| a.agent_id != id && a.instructions.contains("Use blue."));
    let card = missions.open_owner_cards_json(WS).unwrap().iter().any(|c| c["words"] == "Use blue.");
    assert!(told || card, "neither the new agent nor the owner knows");
}

/// A receipt that comes after another turn took over; two passes at once; order of many.
#[test]
fn late_receipts_two_passes_and_order() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, id) = one_agent(&dir);
    fake.w().steer_outcome = Some(SteerOutcome::Unknown);
    for n in 0..5 { missions.message_agent_identified(WS, &id, &format!("Words {n}."), true, Some(&format!("c{n}"))).unwrap(); }
    fake.finish("run_1");
    missions.tick(WS).unwrap();
    fake.w().steer_outcome = Some(SteerOutcome::Refused);
    let before = fake.w().started.len();
    std::thread::scope(|s| { for _ in 0..4 { s.spawn(|| missions.tick(WS).unwrap()); } });
    for _ in 0..3 { missions.tick(WS).unwrap(); }
    let prompts: Vec<String> = fake.w().started[before..].iter().filter(|(_, s)| s.role == Role::Agent).map(|(_, s)| s.prompt.clone()).collect();
    let all = prompts.join("\n");
    let at: Vec<_> = (0..5).map(|n| { let w = format!("Words {n}."); assert_eq!(all.matches(&w).count(), 1, "{w}"); all.find(&w).unwrap() }).collect();
    assert!(at.windows(2).all(|p| p[0] < p[1]), "in order");
}

/// Unknown words of a replaced turn never go to a new run by themselves, however long and across restarts.
#[test]
fn unknown_words_of_a_replaced_turn_never_enter_a_new_run() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, id) = one_agent(&dir);
    fake.w().steer_outcome = Some(SteerOutcome::Unknown);
    missions.message_agent_identified(WS, &id, "Old words.", true, Some("c1")).unwrap();
    missions.store.update_agent(&id, None, |a| { a.run_id = Some("fresh_native_run".into()); Ok(()) }).unwrap();
    fake.set("fresh_native_run", Phase::Running, "", 1);
    fake.finish("run_1");
    for _ in 0..3 { missions.tick(WS).unwrap(); }
    fake.finish("fresh_native_run");
    missions.message_agent(WS, &id, "Next task.", false).unwrap();
    for _ in 0..3 { missions.tick(WS).unwrap(); }
    drop(missions);
    let missions = Missions::new(open(&dir), Arc::new(fake.clone()));
    for _ in 0..3 { missions.tick(WS).unwrap(); }
    assert_eq!(fake.w().steers.len(), 1);
    assert!(missions.store.pending_inbox(WS, &id).unwrap().is_empty());
    assert_eq!(fake.w().started.iter().filter(|(_, s)| s.prompt.contains("Old words.")).count(), 0);
    assert_eq!(missions.store.open_owner_cards(WS).unwrap().iter().filter(|c| c.kind == crate::wake_batches::OwnerCardKind::DeliveryUnconfirmed).count(), 1);
}
