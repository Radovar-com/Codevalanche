//! P35. Only the provider is simulated. The Send owner, delivery facts,
//! journal and conversation files survive a fresh runtime or worker exit.
use super::*;
use std::io::{BufRead, BufReader};
use std::net::{TcpListener, TcpStream};
use std::time::Duration;

const DROPPED: &str = "The connection dropped and the reply stopped. After reconnecting, check what the agent did before sending the request again.";
const PART: &str = "Un răspuns început — 你好!";
const LOST: &str = "claude_cli_connection_lost";

pub(super) fn start(resources: ActorResources, cut: &str) -> AgentResult<RunningActor> {
    let (handle, _inbox) = controls::control_channel(4);
    let (done, completion) = std::sync::mpsc::channel();
    let server = TcpListener::bind("127.0.0.1:0").unwrap();
    let client = TcpStream::connect(server.local_addr().unwrap()).unwrap();
    client
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    let after_fragment = cut.contains("fragment");
    let exit_on_eof = cut.ends_with("_eof");
    let restored = cut == "network_restored";
    std::thread::spawn(move || {
        let (mut socket, _) = server.accept().unwrap();
        if restored || after_fragment {
            writeln!(socket, "accepted").unwrap();
            writeln!(socket, "{}", if restored { "Checked." } else { PART }).unwrap();
        }
        // EOF either just before acceptance, or with no final result.
        drop(socket);
        for line in BufReader::new(client).lines() {
            let line = line.unwrap();
            if line == "accepted" {
                resources
                    .sink
                    .turn_input_accepted(&["fixture", "turn"])
                    .unwrap();
            } else {
                let frame = json!({"format":"codevalanche.assistant_delta.v1","source":"claude_cli",
                    "itemId":"fragment","text":line,"done":false});
                resources
                    .sink
                    .commit(json!({"kind":"stdout","text":format!("{frame}\n")}))
                    .unwrap();
            }
        }
        if exit_on_eof {
            std::process::exit(CUT);
        }
        resources
            .sink
            .result(ActorResult {
                outcome: if restored {
                    ActorOutcome::Completed
                } else {
                    ActorOutcome::Failed(LOST.into())
                },
                answer: if restored {
                    "Checked.".into()
                } else {
                    String::new()
                },
                identity: None,
                usage: None,
                context: None,
            })
            .unwrap();
        done.send(ActorCompletion {
            closure_confirmed: true,
            answered_at_stop: false,
            failure: (!restored).then(|| LOST.into()),
        })
        .unwrap();
    });
    Ok(RunningActor { handle, completion })
}

fn check(cut: &str) {
    let partial = cut.contains("fragment");
    let dir = if cut.ends_with("_close") {
        let directory = crash_at(cut);
        assert_eq!(transcript(directory.path()).read_all().unwrap().len(), 1);
        directory
    } else {
        let directory = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
        let (rt, ctx) = open(directory.path(), cut);
        rt.admit_owner(&ctx, &send_command(directory.path()))
            .unwrap();
        drive(&rt, &ctx);
        wait_settled(&rt, &ctx, RUN);
        directory
    };
    let path = dir.path();
    for _ in 0..2 {
        let (rt, ctx) = open(path, "network_reopened");
        rt.recover_finished_run_replies_at_startup(&ctx, None);
        boot(&rt, &ctx, path, &ctx.projects.tenant_id, false);
        let receipt = rt.admit_owner(&ctx, &send_command(path)).unwrap();
        assert!(receipt.replayed && receipt.run_id == RUN);
        drive(&rt, &ctx);
        assert_one_effect(&rt, &ctx, path);
        let facts = rt.send_delivery_facts(&ctx, RUN).unwrap();
        assert_eq!(facts.delivered_seq.is_some(), partial);
        let state = rt.store.list_runs().unwrap().remove(0);
        assert_eq!(state["status"], "failed");
        assert_eq!(state["failedReason"], LOST);
        let rows = transcript(path).read_all().unwrap();
        assert_eq!(rows.len(), 2, "one prompt and one failed reply after {cut}");
        let reply = &rows
            .iter()
            .find(|row| row.message.role == "assistant")
            .unwrap()
            .message;
        assert_eq!(reply.id, format!("desktop-run-assistant:{RUN}"));
        assert_eq!(reply.run_status.as_deref(), Some("failed"));
        if partial {
            assert_eq!(reply.body.to_utf8_lossy(), format!("{PART}\n\n{DROPPED}"), "its words, then why they stopped");
        } else {
            assert_eq!(reply.body.to_utf8_lossy(), DROPPED);
        }
    }
}

#[test]
fn before_ack() {
    check("network_before_ack");
}

#[test]
fn first_fragment() {
    check("network_fragment");
}

#[test]
fn close_before_ack_reply_is_stored() {
    check("network_before_ack_close");
}

#[test]
fn close_before_partial_reply_is_stored() {
    check("network_fragment_close");
}

#[test]
fn explicit_follow_up_after_reconnect_is_delivered_once_even_if_its_receipt_is_lost() {
    const NEXT: &str = "run_manual_check";
    const VERIFY: &str = "Check whether your last step finished.";
    for cut in ["network_before_ack_close", "network_fragment_close"] {
        let dir = crash_at(cut);
        let path = dir.path();
        let mut next = send_command(path);
        next["serverRunId"] = json!(NEXT);
        next["admissionKey"] = json!("manual-check");
        next["goal"] = json!(VERIFY);
        next["acceptedPrompt"] = json!(VERIFY);
        next["send"]["toolCallId"] = json!(format!("external_{NEXT}"));
        next["send"]["toolInput"]["prompt"] = json!(VERIFY);
        for replay in [false, true] {
            let (rt, ctx) = open(path, "network_restored");
            rt.recover_finished_run_replies_at_startup(&ctx, None);
            boot(&rt, &ctx, path, &ctx.projects.tenant_id, false);
            if !replay {
                assert_one_effect(&rt, &ctx, path);
            }
            // Only a new, explicit Send may start a second turn. Losing its
            // receipt and replaying that same request cannot start a third.
            let receipt = rt.admit_owner(&ctx, &next).unwrap();
            assert_eq!(receipt.run_id, NEXT);
            assert_eq!(receipt.replayed, replay);
            rt.drive_received_send(&ctx, NEXT).unwrap();
            wait_settled(&rt, &ctx, NEXT);
            assert!(rt
                .send_delivery_facts(&ctx, NEXT)
                .unwrap()
                .delivered_seq
                .is_some());
            assert_eq!(
                rt.state(&ctx, NEXT).unwrap().try_value().unwrap()["status"],
                "finished"
            );
            let log = std::fs::read_to_string(path.join("native.jsonl")).unwrap();
            assert_eq!(
                log.lines().collect::<Vec<_>>(),
                ["launch", "message", "launch", "message"]
            );
            let rows = transcript(path).read_all().unwrap();
            assert_eq!(rows.len(), 4);
            for expected in ["A synthetic question", VERIFY, "Checked."] {
                assert_eq!(
                    rows.iter()
                        .filter(|row| row.message.body.to_utf8_lossy() == expected)
                        .count(),
                    1
                );
            }
            if cut.contains("fragment") {
                assert_eq!(
                    rows.iter()
                        .filter(|row| row.message.body.to_utf8_lossy() == format!("{PART}\n\n{DROPPED}"))
                        .count(),
                    1
                );
            }
        }
    }
}

#[test]
fn exit_at_eof_before_ack_cannot_prove_the_last_step_succeeded() {
    let dir = crash_at("network_before_ack_eof");
    let path = dir.path();
    let (rt, ctx) = open(path, "after_lease_expiry");
    let state = rt.reconcile(&ctx, RUN).unwrap().try_value().unwrap();
    assert_eq!(state["status"], "interrupted");
    assert!(boot(&rt, &ctx, path, &ctx.projects.tenant_id, false).is_empty());
    let facts = rt.send_delivery_facts(&ctx, RUN).unwrap();
    assert!(facts.claim_seq.is_some() && facts.delivered_seq.is_none());
    let events = rt.store.read_run(RUN).unwrap();
    assert_eq!(recovery::verify_mode(&state, &events), Some("record"));
    let checked = rt
        .recover(&ctx, RUN, &json!({"decision":"verify"}))
        .unwrap()
        .try_value()
        .unwrap();
    assert_eq!(checked["recovery"]["verification"], "inconclusive");
    assert_eq!(checked["status"], "interrupted");
    assert_eq!(
        std::fs::read_to_string(path.join("native.jsonl"))
            .unwrap()
            .lines()
            .count(),
        2
    );
}

#[test]
fn exit_at_eof_keeps_the_fragment_for_the_manual_decision() {
    let dir = crash_at("network_fragment_eof");
    let path = dir.path();
    {
        let (rt, ctx) = open(path, "after_lease_expiry");
        let state = rt.reconcile(&ctx, RUN).unwrap().try_value().unwrap();
        assert_eq!(state["status"], "interrupted");
        assert!(boot(&rt, &ctx, path, &ctx.projects.tenant_id, false).is_empty());
        assert_eq!(state["toolCalls"][0]["output"]["assistantMessage"], PART);
    }
    let (rt, ctx) = open(path, "network_reopened");
    let state = rt.state(&ctx, RUN).unwrap().try_value().unwrap();
    assert_eq!(state["status"], "interrupted");
    let events = rt.store.read_run(RUN).unwrap();
    assert!(recovery::choices(&state, &events).contains(&"stop"));
    rt.recover(&ctx, RUN, &json!({"decision":"stop"})).unwrap();
    assert!(rt.persist_recovered_run_conversation(&ctx, RUN));
    assert_one_effect(&rt, &ctx, path);
    let rows = transcript(path).read_all().unwrap();
    assert_eq!(rows.len(), 2);
    let reply = rows
        .iter()
        .find(|row| row.message.role == "assistant")
        .unwrap();
    assert_eq!(reply.message.body.to_utf8_lossy(), PART);
}

#[test]
fn old_stop_and_replayed_receipts_do_not_cancel_the_next_turn_after_a_crash() {
    // Drop the transport after the first fragment and kill the worker before
    // it can seal the transcript. Reopen with the original identity.
    let dir = crash_at("network_fragment_eof");
    let path = dir.path();
    {
        let (rt, ctx) = open(path, "after_lease_expiry");
        let state = rt.reconcile(&ctx, RUN).unwrap().try_value().unwrap();
        assert_eq!(state["status"], "interrupted");
        assert!(boot(&rt, &ctx, path, &ctx.projects.tenant_id, false).is_empty());
    }
    {
        // The expiry fixture advances the clock only. Reattach the same
        // file-backed conversation owner before recording the manual choice.
        let (rt, mut ctx) = open(path, "network_reopened");
        ctx.now = "2026-11-19T08:00:01.000Z".into();
        ctx.projects.now = ctx.now.clone();
        rt.recover(&ctx, RUN, &json!({"decision":"stop"})).unwrap();
        assert!(rt.persist_recovered_run_conversation(&ctx, RUN));
        assert_one_effect(&rt, &ctx, path);
        let rows = transcript(path).read_all().unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[1].message.id, format!("desktop-run-assistant:{RUN}"));
        assert_eq!(rows[1].message.body.to_utf8_lossy(), PART);
    }

    const NEXT: &str = "run_after_manual_stop";
    const PROMPT: &str = "Inspect the previous partial result.";
    let mut next = send_command(path);
    next["serverRunId"] = json!(NEXT);
    next["admissionKey"] = json!("after-manual-stop");
    next["goal"] = json!(PROMPT);
    next["acceptedPrompt"] = json!(PROMPT);
    next["send"]["toolCallId"] = json!(format!("external_{NEXT}"));
    next["send"]["toolInput"]["prompt"] = json!(PROMPT);

    for round in 0..3 {
        let (rt, mut ctx) = open(path, "network_restored");
        ctx.now = format!("2026-11-19T08:00:0{}.000Z", round + 2);
        ctx.projects.now = ctx.now.clone();
        rt.recover_finished_run_replies_at_startup(&ctx, None);
        assert!(boot(&rt, &ctx, path, &ctx.projects.tenant_id, false).is_empty());
        let old = rt.admit_owner(&ctx, &send_command(path)).unwrap();
        assert!(old.replayed && old.run_id == RUN);
        let receipt = rt.admit_owner(&ctx, &next).unwrap();
        assert_eq!(receipt.run_id, NEXT);
        assert_eq!(receipt.replayed, round != 0);

        // A delayed Stop from another window targets only the old run.
        // Both rejection and an idempotent acknowledgement are acceptable.
        let _ = rt.cancel(&ctx, RUN, "user");
        rt.drive_received_send(&ctx, NEXT).unwrap();
        wait_settled(&rt, &ctx, NEXT);
        let state = rt.state(&ctx, NEXT).unwrap().try_value().unwrap();
        assert_eq!(state["status"], "finished");
        assert!(rt
            .send_delivery_facts(&ctx, NEXT)
            .unwrap()
            .delivered_seq
            .is_some());

        let log = std::fs::read_to_string(path.join("native.jsonl")).unwrap();
        assert_eq!(
            log.lines().collect::<Vec<_>>(),
            ["launch", "message", "launch", "message"]
        );
        // A replay can append a new physical revision of the same row.
        // Use the stable timestamp order of messages::list_with_send_proofs.
        let mut rows = transcript(path).read_all().unwrap();
        rows.sort_by(|a, b| a.message.created_at.cmp(&b.message.created_at));
        let texts: Vec<_> = rows
            .iter()
            .map(|row| row.message.body.to_utf8_lossy().to_string())
            .collect();
        assert_eq!(texts, ["A synthetic question", PART, PROMPT, "Checked."],
            "round {round}, times {:?}", rows.iter().map(|r| &r.message.created_at).collect::<Vec<_>>());
        for (pair, run) in rows.chunks_exact(2).zip([RUN, NEXT]) {
            assert_eq!(pair[0].message.id, format!("desktop-run-user:{run}"));
            assert_eq!(pair[1].message.id, format!("desktop-run-assistant:{run}"));
        }
    }
}
