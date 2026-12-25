//! Source names and frames delivered to the desktop notification client.
use super::*;

/// n10 S3 0043: the page closes its stream on a source it does not know,
/// so both lists name the same sources, in the same order.
#[test]
fn n10_s3_the_page_knows_every_source_the_stream_sends() {
    let page = fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../lib/desktop/notifications/stateNotificationClient.ts")).unwrap();
    let line = page.lines().find(|l| l.starts_with("export const STATE_SOURCES")).unwrap();
    let listed: Vec<&str> = line.split('[').nth(1).unwrap().split(']').next().unwrap().split(',').map(|s| s.trim().trim_matches('\'')).collect();
    assert_eq!(listed, SOURCES.to_vec());
    assert_eq!(SOURCES[6], "approvals");
    assert_eq!(SOURCES[FILES], "files");
    assert_eq!(SOURCES[LOCAL_AI], "local-ai");
    assert_eq!(SOURCES[CODEX_SIGN_IN], "codex-sign-in");
    assert_eq!(SOURCES[BROWSER_CONSENT], "browser-consent");
    assert_eq!(SOURCES[BROWSER_COMMANDS], "browser-commands");
}

async fn next_notification(body: &mut ProxyBody) -> serde_json::Value {
    let data = body.frame().await.unwrap().unwrap().into_data().unwrap();
    let payload = std::str::from_utf8(&data)
        .unwrap()
        .strip_prefix("data: ")
        .unwrap();
    serde_json::from_str(payload).unwrap()
}

async fn notification_for_source(body: &mut ProxyBody, source: &str) -> serde_json::Value {
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let notification = next_notification(body).await;
            if notification["sources"]
                .as_array()
                .unwrap()
                .iter()
                .any(|observed| observed.as_str() == Some(source))
            {
                return notification;
            }
        }
    })
    .await
    .expect("the observed source did not advance")
}

#[tokio::test]
async fn only_a_fresh_verified_journal_marker_in_this_profile_advances_readiness() {
    use crate::native_composition::agents::publish_verified_journal_marker;
    let fixture = tempfile::tempdir().unwrap();
    let root = fixture.path().join("profile");
    let signals = root.join(".state-notifications");
    let marker = signals.join("running.json");
    let publish = crate::native_composition::agents_automations::publish_state_notification;
    publish(&signals, "running").unwrap();
    let previous_marker = fs::read(&marker).unwrap();
    let broker = native_profile(&root);
    let jar = Arc::new(SessionCookieJar::new(cookies::SessionAuthority::local_owner(
        "synthetic-journal-readiness-fixture-owner",
    )));
    let permit = Arc::new(tokio::sync::Semaphore::new(1)).try_acquire_owned().unwrap();
    let mut body = broker.body(jar, permit).unwrap();
    let ready = tokio::time::timeout(Duration::from_secs(3), next_notification(&mut body))
        .await
        .unwrap();
    assert_eq!(ready["type"], "ready");
    assert!(ready.get("journalVerificationRevision").is_none());

    publish(&fixture.path().join("other-profile/.state-notifications"), "running").unwrap();
    publish(&signals, "process").unwrap();
    notification_for_source(&mut body, "settings").await;
    let baseline = broker.versions().unwrap();
    assert_eq!(baseline[JOURNAL_READY], 0, "neither a boot snapshot nor process or foreign markers are readiness");

    fs::write(&marker, br#"{"source":"approvals","revision":"5a59e2ec-4099-4142-8b90-a659cf9de186"}"#).unwrap();
    fs::write(signals.join("process.json"), b"ordinary invalidation").unwrap();
    notification_for_source(&mut body, "settings").await;
    let rejected = broker.versions().unwrap();
    assert_eq!(rejected[JOURNAL_READY], 0, "a marker for another producer has no authority");

    fs::write(&marker, previous_marker).unwrap();
    fs::write(signals.join("process.json"), b"different ordinary invalidation").unwrap();
    notification_for_source(&mut body, "settings").await;
    let repeated = broker.versions().unwrap();
    assert_eq!(repeated[JOURNAL_READY], 0, "rewriting the original UUID after an invalid marker cannot replay readiness");

    let first = uuid::Uuid::new_v4();
    publish_verified_journal_marker(&signals, first).unwrap();
    let change = notification_for_source(&mut body, "journal-ready").await;
    assert_eq!(change["type"], "change");
    assert_eq!(change["sources"], serde_json::json!(["journal-ready"]));
    assert_eq!(change["journalVerificationRevision"], first.to_string());
    let mut verified = broker.versions().unwrap();
    assert_eq!(verified[JOURNAL_READY], 1);
    verified[JOURNAL_READY] = 0;
    assert_eq!(verified, repeated, "journal verification advances only its dedicated source");

    let second = uuid::Uuid::new_v4();
    publish_verified_journal_marker(&signals, second).unwrap();
    let change = notification_for_source(&mut body, "journal-ready").await;
    assert_eq!(change["journalVerificationRevision"], second.to_string());
    assert_eq!(broker.versions().unwrap()[JOURNAL_READY], 2);
}

#[tokio::test]
async fn notification_body_wakes_immediately_on_change_and_stays_quiet_while_idle() {
    let fixture = tempfile::tempdir().unwrap();
    let root = fixture.path();
    let settings = root.join("settings.json");
    fs::write(&settings, "{\"step\":0}").unwrap();
    let broker = native_profile(root);
    let deadline = std::time::Instant::now() + Duration::from_secs(2);
    while broker.versions().is_none() {
        assert!(std::time::Instant::now() < deadline, "broker did not become ready");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let jar = Arc::new(SessionCookieJar::new(cookies::SessionAuthority::local_owner(
        "synthetic-notify-wakeup-fixture-owner-01",
    )));
    let permit = Arc::new(tokio::sync::Semaphore::new(1)).try_acquire_owned().unwrap();
    let mut body = broker.body(jar, permit).unwrap();
    let ready = tokio::time::timeout(Duration::from_secs(2), next_notification(&mut body))
        .await
        .unwrap();
    assert_eq!(ready["type"], "ready");

    // 1) Change before the second poll_frame (exercises the pre-registration window):
    // must be delivered immediately without waiting for HEARTBEAT_MS (5 s).
    fs::write(&settings, "{\"step\":1,\"extra\":true}").unwrap();
    let started = std::time::Instant::now();
    let first_change = tokio::time::timeout(Duration::from_millis(1500), next_notification(&mut body))
        .await
        .expect("pre-poll change should wake immediately, not wait for 5 s heartbeat");
    assert_eq!(first_change["type"], "change");
    assert!(first_change["sources"].as_array().unwrap().iter().any(|s| s == "settings"));
    assert!(started.elapsed() < Duration::from_millis(1500));

    // 2) Change while body is actively awaiting Poll::Pending:
    let writer_settings = settings.clone();
    let writer = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(150)).await;
        fs::write(&writer_settings, "{\"step\":2,\"longerPayload\":12345}").unwrap();
    });
    let started = std::time::Instant::now();
    let second_change = tokio::time::timeout(Duration::from_millis(1500), next_notification(&mut body))
        .await
        .expect("in-flight change should wake via Notify without waiting for 5 s heartbeat");
    writer.await.unwrap();
    assert_eq!(second_change["type"], "change");
    assert!(second_change["sources"].as_array().unwrap().iter().any(|s| s == "settings"));
    assert!(started.elapsed() < Duration::from_millis(1500));

    // 3) While idle, no 200 ms heartbeat spam fires within 1 second.
    let idle = tokio::time::timeout(Duration::from_secs(1), next_notification(&mut body)).await;
    assert!(idle.is_err(), "idle notification stream emitted frame too early: {idle:?}");
}

/// 23 Dec 2026: a change known in this process reaches the page at once, alone, and once.
#[tokio::test]
async fn an_announced_change_is_sent_at_once_and_names_only_its_source() {
    let fixture = tempfile::tempdir().unwrap();
    let broker = native_profile(&fixture.path().join("profile"));
    let jar = Arc::new(SessionCookieJar::new(cookies::SessionAuthority::local_owner(
        "synthetic-announced-change-fixture-owner",
    )));
    let permit = Arc::new(tokio::sync::Semaphore::new(1)).try_acquire_owned().unwrap();
    let mut body = broker.body(jar, permit).unwrap();
    assert_eq!(next_notification(&mut body).await["type"], "ready");
    for source in [BROWSER_COMMANDS, BROWSER_CONSENT] {
        let before = broker.versions().unwrap();
        broker.announce(source);
        let frame = notification_for_source(&mut body, SOURCES[source]).await;
        assert_eq!(frame["type"], "change");
        assert!(!frame["sources"].as_array().unwrap().contains(&serde_json::json!(SOURCES[BROWSER_COMMANDS + BROWSER_CONSENT - source])));
        assert_eq!(broker.versions().unwrap()[source], before[source] + 1);
    }
}
