//! The sound channel of the `appShell` authority: which events may be heard
//! under each switch, and the event's own frequency. A child of `app_shell`
//! in its own file so `app_shell.rs` stays under its architecture ceiling.

use std::sync::atomic::Ordering;

use serde_json::{json, Value};

use super::tests::Harness;

fn play_sound(settings: &str, event: &str, focused: bool) -> Value {
    let (harness, authority) = Harness::new(Some(settings));
    harness.focused.store(focused, Ordering::Release);
    authority.invoke(
        "notifications.publish",
        &json!({
            "event": event, "eventId": "evt_1", "providerTaskId": "task_1",
            "workspaceId": "ws_1", "conversationId": "conv_1", "workspaceName": "",
        }),
    )["playSound"]
        .clone()
}

#[test]
fn each_event_is_heard_only_under_its_own_switch() {
    for (event, switch) in [
        ("approval", "soundDecision"),
        ("question", "soundDecision"),
        ("failure", "soundBlocked"),
        ("finished", "soundFinished"),
        ("finished", "soundMission"),
    ] {
        for chosen in ["soundDecision", "soundBlocked", "soundFinished", "soundMission"] {
            let mut sounds = json!({
                "sound": true, "soundDecision": false, "soundBlocked": false,
                "soundFinished": false, "soundMission": false,
            });
            sounds[chosen] = json!(true);
            let heard = chosen == switch
                || (event == "finished" && matches!(chosen, "soundFinished" | "soundMission"));
            let settings = json!({ "notifications": sounds }).to_string();
            assert_eq!(play_sound(&settings, event, false), json!(heard), "{event} {chosen}");
        }
    }
}

#[test]
fn a_sound_obeys_the_frequency_of_its_event() {
    for (frequency, focused, heard) in [
        ("never", false, false),
        ("unfocused", false, true),
        ("unfocused", true, false),
        ("always", true, true),
    ] {
        let settings = json!({ "notifications": {
            "sound": true, "soundDecision": true, "approvalRequests": frequency,
        }})
        .to_string();
        assert_eq!(play_sound(&settings, "approval", focused), json!(heard), "{frequency} {focused}");
    }
}

#[test]
fn a_new_profile_stays_silent() {
    for event in ["approval", "question", "failure", "finished"] {
        assert_eq!(play_sound("{}", event, false), json!(false), "{event}");
    }
}

#[test]
fn turning_notifications_off_silences_every_sound() {
    let settings = r#"{"notifications":{"sound":true,"enabled":false,"soundDecision":true,"soundBlocked":true,"soundFinished":true,"soundMission":true}}"#;
    for event in ["approval", "question", "failure", "finished"] {
        assert_eq!(play_sound(settings, event, false), json!(false), "{event}");
    }
}
