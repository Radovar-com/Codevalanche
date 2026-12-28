//! The phone channel of the `appShell` authority (#92, owner 11 Oct 2026):
//! ON by default, fed by the run lifecycle alone, one push per event, the
//! copy checked for shape and never composed here. A child of `app_shell`,
//! so it reaches the authority's private state exactly as `app_shell::tests`
//! does; it lives in its own file so `app_shell.rs` stays under its
//! architecture ceiling.

use std::sync::{Arc, Mutex};
use std::sync::atomic::{AtomicBool, Ordering};

use serde_json::{json, Value};
use tempfile::tempdir;

use super::*;

fn request(event: &str) -> Value {
    json!({
        "event": event,
        "eventId": "evt_1",
        "providerTaskId": "task_1",
        "workspaceId": "ws_1",
        "conversationId": "conv_1",
        "workspaceName": "",
    })
}

/// An authority whose phone notifier records every frame it is handed.
fn phone_authority(settings: &str) -> (tempfile::TempDir, Arc<Mutex<Vec<Value>>>, AppShellAuthorityImpl) {
    let directory = tempdir().expect("tempdir");
    let settings_path = directory.path().join("settings.json");
    std::fs::write(&settings_path, settings).expect("settings");
    let pushed: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let notifier = {
        let pushed = pushed.clone();
        Arc::new(move |params: &Value| {
            pushed
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .push(params.clone());
            json!({ "ok": true, "sent": 1, "failed": 0, "pruned": 0 })
        }) as PhoneNotifier
    };
    let authority = AppShellAuthorityImpl::new(AppShellConfig {
        settings_path,
        presenter: unavailable_presenter(),
        focused: assume_unfocused(),
        phone_notifier: Some(notifier),
        system_locale: Arc::new(|| "en".to_owned()),
    });
    (directory, pushed, authority)
}

/// The push leaves on its own thread; wait for it (or for its absence).
fn pushed_frames(pushed: &Arc<Mutex<Vec<Value>>>, expected: usize) -> Vec<Value> {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    loop {
        let frames = pushed.lock().expect("pushed").clone();
        if frames.len() >= expected || std::time::Instant::now() > deadline {
            // A settle window so a SECOND push that should not happen has
            // had every chance to show up before the count is trusted.
            std::thread::sleep(std::time::Duration::from_millis(150));
            return pushed.lock().expect("pushed").clone();
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
}

/// One run-lifecycle notification, as the sidecar's observer sends it.
fn run_notification(event: &str, event_id: &str) -> Value {
    json!({
        "event": event,
        "eventId": event_id,
        "runId": "run_1",
        "workspaceId": "ws_1",
        "conversationId": "conv_1",
        "title": "Agentul are o întrebare",
        "body": "Deschide Codevalanche ca să răspunzi.",
    })
}

fn phone_reply(mut answer: Value) -> Value {
    assert!(answer["system"]["ok"].is_boolean());
    assert!(answer["system"]["delivered"].is_boolean());
    answer.as_object_mut().expect("reply").remove("system");
    answer
}

fn system_authority(settings: &str, fail: bool) -> (
    tempfile::TempDir, Arc<Mutex<Vec<Value>>>, Arc<Mutex<Vec<(String, String)>>>, Arc<AtomicBool>, AppShellAuthorityImpl,
) {
    let (directory, pushed, mut authority) = phone_authority(settings);
    let shown = Arc::new(Mutex::new(Vec::new()));
    let observed = shown.clone();
    authority.config.presenter = Arc::new(move |title, body, _href| {
        if fail { return Err(()); }
        observed.lock().expect("shown").push((title.to_owned(), body.to_owned()));
        Ok(())
    });
    let focused = Arc::new(AtomicBool::new(false));
    let read_focus = focused.clone();
    authority.config.focused = Arc::new(move || read_focus.load(Ordering::Acquire));
    (directory, pushed, shown, focused, authority)
}

fn project_notification(event: &str, event_id: &str) -> Value {
    let mut notification = run_notification(event, event_id);
    notification["projectsRun"] = json!(true);
    notification
}

#[test]
fn ordinary_server_events_keep_phone_behavior_without_new_os_fanout() {
    let (_directory, pushed, shown, _focused, authority) = system_authority("{}", false);
    let answer = authority.publish_run_notification(&run_notification("question", "codevalanche-question:ordinary"));
    assert_eq!(answer["system"]["delivered"], json!(false));
    assert_eq!(answer["system"]["reason"], json!("ordinary_run"));
    assert!(shown.lock().expect("shown").is_empty());
    assert_eq!(answer["pushed"], json!(true));
    assert_eq!(pushed_frames(&pushed, 1).len(), 1);
}

#[test]
fn a_closed_project_server_event_notifies_the_os_with_phone_off_and_deduplicates_a_mounted_approval() {
    let (_directory, _pushed, shown, _focused, authority) = system_authority(
        r#"{"notifications":{"phoneNotifications":false,"phoneNotificationsDefaultMigration":"20261011-on"}}"#, false);
    let mut approval = project_notification("approval", "codevalanche-approval:ap_1");
    approval["approvalId"] = json!("ap_1");
    let answer = authority.publish_run_notification(&approval);
    assert_eq!(answer["pushed"], json!(false));
    assert_eq!(answer["system"]["delivered"], json!(true));
    assert_eq!(shown.lock().expect("shown").as_slice(), &[("Agentul are o întrebare".into(), "Deschide Codevalanche ca să răspunzi.".into())]);
    let mut mounted = request("approval");
    mounted["eventId"] = json!("codevalanche-approval:ap_1");
    mounted["approvalId"] = json!("ap_1");
    assert_eq!(authority.invoke("notifications.publish", &mounted)["deduplicated"], json!(true));
    assert_eq!(authority.publish_run_notification(&approval)["system"]["deduplicated"], json!(true));
    assert_eq!(shown.lock().expect("shown").len(), 1);
}

#[test]
fn server_os_and_phone_settings_are_independent_and_re_read() {
    let (directory, pushed, shown, _focused, authority) = system_authority(
        r#"{"notifications":{"systemNotifications":false,"phoneNotifications":true}}"#, false);
    let event = project_notification("question", "codevalanche-question:q_1");
    let first = authority.publish_run_notification(&event);
    assert_eq!(first["system"]["muted"], json!(true));
    assert_eq!(first["system"]["delivered"], json!(false));
    assert_eq!(first["pushed"], json!(true));
    assert!(shown.lock().expect("shown").is_empty());
    assert_eq!(pushed_frames(&pushed, 1).len(), 1);
    std::fs::write(directory.path().join("settings.json"),
        r#"{"notifications":{"systemNotifications":true,"phoneNotifications":false,"phoneNotificationsDefaultMigration":"20261011-on"}}"#).expect("settings");
    assert_eq!(authority.publish_run_notification(&event)["system"]["delivered"], json!(true));
    assert_eq!(shown.lock().expect("shown").len(), 1);
}

#[test]
fn server_questions_use_approval_focus_policy_and_keep_their_localized_generic_copy() {
    let (_directory, _pushed, shown, focused, authority) = system_authority(
        r#"{"notifications":{"approvalRequests":"unfocused","phoneNotifications":false,"phoneNotificationsDefaultMigration":"20261011-on"}}"#, false);
    let question = project_notification("question", "codevalanche-question:q_1");
    focused.store(true, Ordering::Release);
    assert_eq!(authority.publish_run_notification(&question)["system"]["muted"], json!(true));
    assert!(shown.lock().expect("shown").is_empty());
    focused.store(false, Ordering::Release);
    assert_eq!(authority.publish_run_notification(&question)["system"]["delivered"], json!(true));
    assert_eq!(shown.lock().expect("shown")[0].0, "Agentul are o întrebare");
}

#[test]
fn a_server_os_refusal_never_claims_delivery_or_suppresses_the_independent_phone_channel() {
    let (_directory, pushed, _shown, _focused, authority) = system_authority("{}", true);
    let answer = authority.publish_run_notification(&project_notification("failure", "codevalanche-run-failed:run_1"));
    assert_eq!(answer["system"]["ok"], json!(false));
    assert_eq!(answer["system"]["delivered"], json!(false));
    assert_eq!(answer["system"]["error"], json!("native_notification_delivery_failed"));
    assert_eq!(answer["pushed"], json!(true));
    assert_eq!(pushed_frames(&pushed, 1).len(), 1);
}

/// #92 (owner, 11 Oct 2026): phone notifications are ON by default.
#[test]
fn the_phone_channel_is_on_by_default() {
    assert!(NotificationSettings::default().phone_notifications);
    let (_directory, pushed, authority) = phone_authority("{}");
    let answer = authority.publish_run_notification(&run_notification("approval", "codevalanche-approval:ap_1"));
    assert_eq!(phone_reply(answer), json!({ "ok": true, "pushed": true }));
    assert_eq!(pushed_frames(&pushed, 1).len(), 1, "a fresh profile reaches the phone");
}

/// The renderer only sees the conversation open on the desktop, so the
/// phone channel is the run lifecycle's alone: a renderer publish never
/// pushes, which is what keeps one event from buzzing the phone twice.
#[test]
fn the_renderer_publish_never_pushes_to_the_phone_and_keeps_its_exact_answer() {
    let (_directory, pushed, authority) = phone_authority(
        r#"{"notifications":{"systemNotifications":false,"phoneNotifications":true}}"#,
    );
    let mut approval = request("approval");
    approval["approvalId"] = json!("ap_1");
    let answer = authority.invoke("notifications.publish", &approval);
    assert_eq!(answer["muted"], json!(true));
    assert!(answer.get("phone").is_none(), "the renderer contract has an exact key list");
    assert!(pushed_frames(&pushed, 1).is_empty());
}

#[test]
fn the_run_lifecycle_pushes_a_question_once_with_its_localized_copy_and_ids_only() {
    let (_directory, pushed, authority) = phone_authority("{}");
    let question = run_notification("question", "codevalanche-question:q_1");
    assert_eq!(phone_reply(authority.publish_run_notification(&question)), json!({ "ok": true, "pushed": true }));
    assert_eq!(
        phone_reply(authority.publish_run_notification(&question)),
        json!({ "ok": true, "pushed": false, "deduplicated": true }),
        "a retried lifecycle event is one push"
    );
    let frames = pushed_frames(&pushed, 1);
    assert_eq!(frames.len(), 1);
    assert_eq!(
        frames[0],
        json!({
            "event": "question",
            "runId": "run_1",
            "workspaceId": "ws_1",
            "conversationId": "conv_1",
            "title": "Agentul are o întrebare",
            "body": "Deschide Codevalanche ca să răspunzi.",
        }),
        "routing ids and the localized copy — nothing else"
    );
    // A second approval on the same run is its own push.
    let mut approval = run_notification("approval", "codevalanche-approval:ap_2");
    approval["approvalId"] = json!("ap_2");
    assert_eq!(authority.publish_run_notification(&approval)["pushed"], json!(true));
    assert_eq!(pushed_frames(&pushed, 2)[1]["approvalId"], json!("ap_2"));
}

#[test]
fn the_phone_follows_the_event_frequency_and_the_owner_switch() {
    let (_directory, pushed, authority) = phone_authority(
        r#"{"notifications":{"agentFinished":"never","failures":"always","approvalRequests":"never"}}"#,
    );
    let finished = authority.publish_run_notification(&run_notification("finished", "codevalanche-run-completed:run_1"));
    assert_eq!(phone_reply(finished), json!({ "ok": true, "pushed": false, "muted": true }), "`never` is never, on the phone too");
    let question = authority.publish_run_notification(&run_notification("question", "codevalanche-question:q_1"));
    assert_eq!(question["muted"], json!(true), "a question follows the approval-requests frequency");
    authority.publish_run_notification(&run_notification("failure", "codevalanche-run-failed:run_1"));
    assert_eq!(pushed_frames(&pushed, 1).len(), 1);

    let (_directory, pushed, authority) =
        phone_authority(r#"{"notifications":{"phoneNotifications":false,"phoneNotificationsDefaultMigration":"20261011-on"}}"#);
    let answer = authority.publish_run_notification(&run_notification("failure", "codevalanche-run-failed:run_1"));
    assert_eq!(answer["muted"], json!(true), "the owner's switch still turns the phone off");
    assert!(pushed_frames(&pushed, 1).is_empty());
}

#[test]
fn a_run_notification_with_a_bad_shape_is_refused_and_pushes_nothing() {
    let (_directory, pushed, authority) = phone_authority("{}");
    let mut cases = Vec::new();
    let mut unknown = run_notification("approval", "evt_1");
    unknown["event"] = json!("cancelled");
    cases.push(unknown);
    let mut control = run_notification("approval", "evt_2");
    control["title"] = json!("line\nbreak");
    cases.push(control);
    let mut long = run_notification("approval", "evt_3");
    long["body"] = json!("x".repeat(241));
    cases.push(long);
    let mut empty = run_notification("approval", "evt_4");
    empty["title"] = json!("  ");
    cases.push(empty);
    let mut path = run_notification("approval", "evt_5");
    path["conversationId"] = json!("../conv");
    cases.push(path);
    let mut no_run = run_notification("approval", "evt_6");
    no_run.as_object_mut().expect("object").remove("runId");
    cases.push(no_run);
    for case in cases {
        assert_eq!(
            authority.publish_run_notification(&case),
            json!({ "ok": false, "error": "run_notification_invalid" }),
            "{case}"
        );
    }
    assert!(pushed_frames(&pushed, 1).is_empty());
}

/// #92 follow-up (owner, 11 Oct 2026, "DA APROB"): a profile saved before the
/// default flipped carries the OLD default `false`, which reads as ON once;
/// after the migration marker the stored value is the owner's choice — the
/// same rule `normalizeCodevalancheNotificationSettings` applies and persists.
#[test]
fn an_old_saved_off_reads_as_on_until_the_migration_marker_makes_off_the_owners_choice() {
    let directory = tempdir().expect("tempdir");
    let read = |name: &str, body: Option<&str>| {
        let file = directory.path().join(name);
        if let Some(body) = body {
            std::fs::write(&file, body).expect("settings");
        }
        read_notification_settings(&file).phone_notifications
    };
    assert!(read("old.json", Some(r#"{"notifications":{"phoneNotifications":false}}"#)), "the saved old default migrates on");
    assert!(
        !read("chosen.json", Some(r#"{"notifications":{"phoneNotifications":false,"phoneNotificationsDefaultMigration":"20261011-on"}}"#)),
        "after the migration, off is the owner's choice and stays off"
    );
    assert!(read("fresh.json", None), "a fresh profile is on");
    assert!(read("on.json", Some(r#"{"notifications":{"phoneNotifications":true}}"#)));
    assert!(
        read("other.json", Some(r#"{"notifications":{"phoneNotifications":false,"phoneNotificationsDefaultMigration":"later"}}"#)),
        "only this migration's marker counts"
    );
}

#[test]
fn mission_turns_leave_one_desktop_verdict_and_two_immediate_approvals() {
    let (_directory, pushed, shown, _focused, mut authority) = system_authority("{}", false);
    let hrefs = Arc::new(Mutex::new(Vec::new()));
    let destinations = hrefs.clone();
    let show = authority.config.presenter.clone();
    authority.config.presenter = Arc::new(move |title, body, href| {
        destinations.lock().unwrap().push(href.expect("Studio destination").to_owned());
        show(title, body, href)
    });
    for i in 0..10 {
        let run = format!("run_missions_{i:032x}");
        let event = if i == 2 { "failure" } else { "finished" };
        let mut turn = project_notification(event, &format!("turn:{i}"));
        turn["runId"] = json!(run);
        turn["workspaceId"] = json!("ws:one");
        turn["conversationId"] = json!(format!("c{i}"));
        if matches!(i, 3 | 6) {
            let mut approval = turn.clone();
            approval["event"] = json!("approval");
            let id = if i == 3 { "ap_1" } else { "ap_2" };
            approval["eventId"] = json!(format!("codevalanche-approval:{id}"));
            approval["approvalId"] = json!(id);
            let mut mounted = request("approval");
            mounted["eventId"] = approval["eventId"].clone();
            mounted["approvalId"] = approval["approvalId"].clone();
            mounted["providerTaskId"] = mounted["eventId"].clone();
            mounted["workspaceId"] = turn["workspaceId"].clone();
            mounted["conversationId"] = turn["conversationId"].clone();
            println!("synthetic-publish {mounted}");
            if i == 3 {
                assert_eq!(authority.publish_run_notification(&approval)["system"]["delivered"], true);
                assert_eq!(authority.invoke("notifications.publish", &mounted)["deduplicated"], true);
            } else {
                assert_eq!(authority.invoke("notifications.publish", &mounted)["delivered"], true);
                assert_eq!(authority.publish_run_notification(&approval)["system"]["deduplicated"], true);
            }
        }
        let reply = authority.publish_run_notification(&turn);
        assert_eq!(reply["system"]["delivered"], false, "early desktop alert for turn {i}");
        let mut fallback = request(event);
        fallback["eventId"] = json!(format!("fallback:{i}"));
        fallback["providerTaskId"] = json!(run);
        fallback["workspaceId"] = turn["workspaceId"].clone();
        fallback["conversationId"] = turn["conversationId"].clone();
        let reply = authority.invoke("notifications.publish", &fallback);
        assert_eq!(reply["delivered"], false);
        assert_eq!(reply["playSound"], false);
        assert_eq!(shown.lock().unwrap().len(), usize::from(i >= 3) + usize::from(i >= 6));
    }
    assert_eq!(pushed_frames(&pushed, 12).len(), 12);
    let mut result = request("failure");
    // Captured at notifications_publish in work-result-desktop-alerts.test.mts.
    let id = "work-result:361c3c60131eb4b8f9c67c22216a292c26537f8409ef3d946aa8d747e1e0abe4";
    result["eventId"] = json!(id);
    result["providerTaskId"] = json!(id);
    result["conversationId"] = json!("lead:one");
    result["workspaceId"] = json!("ws:one");
    println!("synthetic-publish {result}");
    let final_alert = authority.invoke("notifications.publish", &result);
    assert_eq!(final_alert["delivered"], true);
    assert_eq!(final_alert["href"], "/studio?workspaceId=ws%3Aone&conversationId=lead%3Aone");
    let replay = authority.invoke("notifications.publish", &result);
    assert_eq!(replay["deduplicated"], true);
    assert_eq!(replay["playSound"], false);
    let alerts = shown.lock().unwrap();
    assert_eq!(alerts.len(), 3);
    assert_eq!(alerts[2], copy::payload("en", "failure", true, "").unwrap());
    assert_eq!(hrefs.lock().unwrap().as_slice(), [
        "/studio?workspaceId=ws%3Aone&conversationId=c3#projects-native-request-run-decision%3Aapproval%3Aap%5F1",
        "/studio?workspaceId=ws%3Aone&conversationId=c6#projects-native-request-run-decision%3Aapproval%3Aap%5F2",
        "/studio?workspaceId=ws%3Aone&conversationId=lead%3Aone",
    ]);
    notification_taps::tests::assert_mission_taps(&hrefs.lock().unwrap());
}

#[test]
fn aggregate_sound_plays_once_even_when_toasts_are_disabled() {
    for enabled in [true, false] {
        let settings = json!({"notifications": {"sound": true, "systemNotifications": enabled}});
        let (_directory, _, shown, _, authority) = system_authority(&settings.to_string(), false);
        let mut result = request("finished");
        result["eventId"] = json!("work-result:1-2-3-4");
        result["providerTaskId"] = result["eventId"].clone();
        for first in [true, false] {
            let reply = authority.invoke("notifications.publish", &result);
            assert_eq!(reply["playSound"], first);
            assert_eq!(reply["delivered"], first && enabled);
        }
        assert_eq!(shown.lock().unwrap().len(), usize::from(enabled));
    }
}

/// The Coordinator's question says that it asks, and its tap opens that
/// question; a command asked again (its time follows the key) opens its card.
#[test]
fn a_question_is_worded_as_one_and_each_request_opens_itself() {
    let (_directory, _, shown, _, authority) = system_authority("{}", false);
    let mut question = request("question");
    question["eventId"] = json!("codevalanche-question:q_1");
    assert_eq!(authority.invoke("notifications.publish", &question)["delivered"], json!(true));
    assert_eq!(shown.lock().unwrap()[0], copy::words("en", "question").unwrap());
    assert_eq!(request_fragment("codevalanche-question:q_1"), "#projects-native-request-run-decision%3Aquestion%3Aq%5F1");
    assert_eq!(request_fragment("codevalanche-approval:chkreq_1::1766480000000"), "#projects-native-request-run-decision%3Aapproval%3Achkreq%5F1");
}

/// The run's signed lane and the open window announce the same event. When
/// the system refuses the first one, the other still shows it, and only once.
#[test]
fn an_announcement_the_system_refused_is_shown_by_the_next_lane() {
    let (_directory, _, shown, _, mut authority) = system_authority("{}", true);
    let show = std::mem::replace(&mut authority.config.presenter, unavailable_presenter());
    let refuse = Arc::new(AtomicBool::new(true));
    let (refused, observed) = (refuse.clone(), shown.clone());
    authority.config.presenter = Arc::new(move |title, body, href| {
        if refused.load(Ordering::Acquire) { return show(title, body, href); }
        observed.lock().expect("shown").push((title.to_owned(), body.to_owned()));
        Ok(())
    });
    let approval = project_notification("approval", "codevalanche-approval:ap_1");
    assert_eq!(authority.publish_run_notification(&approval)["system"]["ok"], json!(false), "control: refused");
    refuse.store(false, Ordering::Release);
    let mut mounted = request("approval");
    mounted["eventId"] = json!("codevalanche-approval:ap_1");
    assert_eq!(authority.invoke("notifications.publish", &mounted)["delivered"], json!(true), "shown by the window");
    assert_eq!(authority.publish_run_notification(&approval)["system"]["deduplicated"], json!(true));
    assert_eq!(authority.invoke("notifications.publish", &mounted)["deduplicated"], json!(true));
    assert_eq!(shown.lock().expect("shown").len(), 1, "once");
}

#[test]
fn background_run_alerts_obey_settings_without_phone_access_or_duplicate_desktop_events() {
    for (event, key) in [
        ("finished", "codevalanche-run-completed:run_1"),
        ("failure", "codevalanche-run-failed:run_1"),
        ("approval", "codevalanche-approval:ap_1"),
        ("question", "codevalanche-question:q_1"),
    ] {
        let (_dir, pushed, shown, _focused, authority) = system_authority("{}", false);
        let mut notice = run_notification(event, key);
        if event == "approval" {
            notice["approvalId"] = json!("ap_1");
        }
        let first = authority.publish_on_channels(&notice, true, false);
        assert_eq!(first["system"]["delivered"], true, "{event}");
        assert_eq!(first["pushed"], false);
        assert_eq!(authority.publish_on_channels(&notice, true, false)["system"]["deduplicated"], true);
        let mut mounted = request(event);
        mounted["eventId"] = json!(key);
        if event == "approval" {
            mounted["approvalId"] = json!("ap_1");
        }
        if event != "question" {
            assert_eq!(authority.invoke("notifications.publish", &mounted)["deduplicated"], true);
        }
        assert_eq!(shown.lock().unwrap().len(), 1);
        assert!(pushed.lock().unwrap().is_empty());
        let (_dir, _, muted, _, authority) = system_authority(r#"{"notifications":{"systemNotifications":false}}"#, false);
        assert_eq!(authority.publish_on_channels(&notice, true, false)["system"]["muted"], true);
        assert!(muted.lock().unwrap().is_empty());
    }
}
