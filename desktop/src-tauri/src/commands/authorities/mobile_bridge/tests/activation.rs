//! Mobile bridge tests: inert boot, the stored decision, trial windows, enable and disable, paired devices.

use super::*;

/// THE HEADLINE GUARANTEE. A fresh profile boots with no transport at all,
/// and nothing a reader can do brings one up.
#[test]
fn a_fresh_profile_boots_inert_and_no_read_can_start_anything() {
    let profile = tempfile::tempdir().expect("profile");
    let authority = MobileBridgeAuthorityImpl::create(profile_config(profile.path()));
    assert!(!authority.access_enabled(), "a fresh profile opted in");

    // Poll the way the settings card and the sidebar button both do. This
    // used to be sufficient to mint a certificate and spawn a helper.
    for _ in 0..5 {
        let state = authority.invoke("mobileBridge.getState", &Value::Null);
        assert_eq!(state["status"], json!("disabled"));
        assert_eq!(state["accessEnabled"], json!(false));
        assert_eq!(state["ok"], json!(true), "off is not an error");
        assert!(
            state.get("error").is_none(),
            "a disabled bridge presented a remedy: {state}"
        );
        let _ = authority.invoke("mobileBridge.listDevices", &Value::Null);
        let _ = authority.invoke("mobileBridge.readAudit", &json!({ "limit": 10 }));
    }
    assert_eq!(authority.host_lease(), None, "a read spawned a helper");

    // Pairing is refused rather than quietly enabling anything.
    let refused = authority.invoke("mobileBridge.openPairing", &Value::Null);
    assert_eq!(refused["ok"], json!(false));
    assert_eq!(refused["error"], json!("bridge_not_ready"));
    assert_eq!(authority.host_lease(), None);
    authority.shutdown();
}

/// The decision survives a restart, and ONLY the stored decision restores
/// it — not a certificate on disk, and not the old unconditional start.
#[test]
fn only_the_stored_decision_brings_the_transport_back_at_the_next_launch() {
    let profile = tempfile::tempdir().expect("profile");
    let settings = preferences_path(profile.path());

    assert!(!read_access_enabled(&settings), "a missing file said yes");
    // The pre-Lot-2 document: a writes decision and no transport decision.
    std::fs::create_dir_all(settings.parent().expect("parent")).expect("profile dir");
    std::fs::write(&settings, r#"{"version":1,"mobileWritesEnabled":true}"#).expect("v1");
    assert!(
        !read_access_enabled(&settings),
        "a version-1 profile was read as consent"
    );

    assert!(write_access_enabled(&settings, true));
    assert!(read_access_enabled(&settings));
    // A field an older build wrote survives the merge.
    let stored: Value =
        serde_json::from_str(&std::fs::read_to_string(&settings).expect("read")).expect("json");
    assert_eq!(stored["mobileWritesEnabled"], json!(true));
    assert_eq!(stored["version"], json!(PREFERENCES_VERSION));

    assert!(write_access_enabled(&settings, false));
    assert!(!read_access_enabled(&settings));
    let stored: Value =
        serde_json::from_str(&std::fs::read_to_string(&settings).expect("read")).expect("json");
    assert_eq!(stored["mobileWritesEnabled"], json!(true));
}

/// An inert authority with a trial window short enough to watch expire, and
/// no bridge host behind it: these tests are about the DECISION and its deadline,
/// not about a socket, and a transport that cannot start leaves the decision
/// exactly as visible.
fn trial_authority(profile: &Path, window_ms: u64) -> MobileBridgeAuthorityImpl {
    let mut config = profile_config(profile);
    config.in_process_host = None;
    let authority = authority_for_test(config, free_port());
    *authority.core.slot.lock().expect("slot") = Slot::Disabled;
    authority.core.access_enabled.store(false, Ordering::SeqCst);
    authority
        .core
        .temporary_window_ms
        .store(window_ms, Ordering::SeqCst);
    authority
}

/// One paired device, written the way `enrolDevice` writes it.
pub(super) fn write_paired_device(profile: &Path) {
    let registry = registry_path(profile);
    std::fs::create_dir_all(registry.parent().expect("parent")).expect("registry dir");
    std::fs::write(
        &registry,
        json!({
            "devices": [{
                "deviceId": "dev_0123456789abcdef",
                "name": "Owner phone",
                "secret": "a".repeat(64),
                "createdAt": 1_772_000_000_000_u64,
                "lastSeenAt": 1_772_000_100_000_u64,
            }],
        })
        .to_string(),
    )
    .expect("registry");
}

fn wait_until(deadline: Duration, mut settled: impl FnMut() -> bool) -> bool {
    let stop = Instant::now() + deadline;
    while Instant::now() < stop {
        if settled() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    settled()
}

/// THE TRIAL EXPIRES WITH NOTHING ON SCREEN.
///
/// The renderer used to own this: `temporaryActivationRef` plus an effect on
/// the pairing countdown. Closing Settings unmounted both, so the trial never
/// ended — the listener stayed up and `mobileAccessEnabled: true` stayed on
/// disk. Nothing in this test asks the authority anything until after the
/// deadline has passed: there is no card, no poll and no `getState` to drive
/// it, which is the whole point.
#[test]
fn a_trial_activation_expires_with_no_settings_card_awake() {
    let profile = tempfile::tempdir().expect("profile");
    let settings = preferences_path(profile.path());
    let authority = trial_authority(profile.path(), 400);

    assert_eq!(
        authority.invoke("mobileBridge.enable", &Value::Null),
        json!({ "ok": true, "accessEnabled": true })
    );
    let stored = read_access_decision(&settings);
    assert!(stored.enabled, "the decision was not persisted at all");
    assert!(
        stored.temporary_until_ms.is_some(),
        "an enable with nothing paired was recorded as a durable decision"
    );
    assert!(authority.access_enabled());

    assert!(
        wait_until(Duration::from_secs(10), || !authority.access_enabled()),
        "the trial outlived its deadline with no renderer to end it"
    );
    let after = read_access_decision(&settings);
    assert!(!after.enabled, "access is still enabled on disk");
    assert_eq!(after.temporary_until_ms, None);
    let state = authority.invoke("mobileBridge.getState", &Value::Null);
    assert_eq!(state["accessEnabled"], json!(false));
    assert_eq!(state["status"], json!("disabled"));
    assert_eq!(
        state["accessActivation"],
        json!({ "temporary": false, "expiresAt": Value::Null })
    );
    authority.shutdown();
}

/// A TRIAL WHOSE DEADLINE PASSED WHILE NOTHING RAN (plan P3, criterion 5).
///
/// This is what a suspend does to a trial activation: the deadline goes by
/// with no tick of the watch thread, no renderer, and no network, and the
/// first instant of code that runs afterwards sees a deadline already
/// behind the wall clock. A zero-length window reproduces exactly that
/// observation — `now_ms() >= expires_at_ms` on the first comparison — and
/// the distinction that makes it survivable is the one at `:178-183`: the
/// deadline is minted and compared against `SystemTime`, not `Instant`. An
/// `Instant` freezes across a suspend, so a monotonic deadline would come
/// back from eight hours of sleep believing it had eight hours left, and
/// the listener would still be up.
#[test]
fn a_trial_whose_deadline_passed_during_a_suspend_is_off_at_the_first_tick_after_the_wake() {
    let profile = tempfile::tempdir().expect("profile");
    let settings = preferences_path(profile.path());
    let authority = trial_authority(profile.path(), 0);

    assert_eq!(
        authority.invoke("mobileBridge.enable", &Value::Null),
        json!({ "ok": true, "accessEnabled": true })
    );
    let armed = read_access_decision(&settings);
    assert!(
        armed.temporary_until_ms.is_some(),
        "an enable with nothing paired must be recorded as a trial, not as a standing decision"
    );

    assert!(
        wait_until(Duration::from_secs(10), || !authority.access_enabled()),
        "a deadline that passed while the machine slept did not end the trial on wake"
    );
    let after = read_access_decision(&settings);
    assert!(!after.enabled, "the expiry was not made durable");
    assert_eq!(
        after.temporary_until_ms, None,
        "an expired deadline was left on disk for the next launch to puzzle over"
    );
    assert_eq!(authority.host_lease(), None, "a helper outlived the trial");

    // And the wake's own read burst — the settings card's 5 s poll and the
    // sidebar's 15 s one both land right after a resume — cannot bring it
    // back, nor can pairing.
    for _ in 0..5 {
        let state = authority.invoke("mobileBridge.getState", &Value::Null);
        assert_eq!(state["accessEnabled"], json!(false));
        assert_eq!(state["status"], json!("disabled"));
        assert_eq!(
            state["accessActivation"],
            json!({ "temporary": false, "expiresAt": Value::Null }),
            "an expired trial was still published as a live one"
        );
        let _ = authority.invoke("mobileBridge.listDevices", &Value::Null);
    }
    assert_eq!(
        authority.invoke("mobileBridge.openPairing", &Value::Null)["error"],
        json!("bridge_not_ready")
    );
    assert!(!authority.access_enabled());
    assert_eq!(authority.host_lease(), None);
    assert!(
        !read_access_enabled(&settings),
        "a restart after the wake would opt in again"
    );
    authority.shutdown();
}

/// DISABLED STAYS DISABLED ACROSS A WAKE (plan P3, criterion 5).
///
/// The owner's scenario ends with a machine that comes back and a remote
/// feature the owner turned off. A resume is, from this authority's side,
/// nothing but a burst of reads: `getState` from two polls that both come
/// due at once, `listDevices` from the devices list, the audit read from
/// diagnostics, and — if a card is open — `openPairing`. Before lane L2 a
/// read of a stopped slot called `may_restart` and `spawn_start` (the AS IS
/// at `:749-756`), so this burst was a restart trigger. Nothing in it may
/// be one now, and the decision on disk may not drift back to true.
#[test]
fn a_wake_full_of_reads_cannot_bring_back_a_transport_the_owner_disabled() {
    let profile = tempfile::tempdir().expect("profile");
    let settings = preferences_path(profile.path());
    write_paired_device(profile.path());
    let authority = trial_authority(profile.path(), 600_000);

    // The owner turns it on, a phone is already enrolled so the decision is
    // durable, and then the owner turns it off again.
    authority.invoke("mobileBridge.enable", &Value::Null);
    assert!(authority.access_enabled());
    assert_eq!(
        authority.invoke("mobileBridge.disable", &Value::Null),
        json!({ "ok": true, "accessEnabled": false })
    );
    assert!(
        !read_access_enabled(&settings),
        "disable did not reach the disk"
    );
    let generation_after_disable = authority.core.start_generation.load(Ordering::SeqCst);

    // Now the wake. Every read the renderer issues, several times over,
    // because two polls and a focus handler all fire together.
    for _ in 0..8 {
        let state = authority.invoke("mobileBridge.getState", &Value::Null);
        assert_eq!(state["accessEnabled"], json!(false));
        assert_eq!(state["status"], json!("disabled"));
        assert_eq!(state["ok"], json!(true), "off is not an error");
        let devices = authority.invoke("mobileBridge.listDevices", &Value::Null);
        assert_eq!(
            devices["devices"].as_array().map(Vec::len),
            Some(1),
            "the pairing must remain listable with the transport off"
        );
        let _ = authority.invoke("mobileBridge.readAudit", &json!({ "limit": 5 }));
        assert_eq!(
            authority.invoke("mobileBridge.openPairing", &Value::Null)["error"],
            json!("bridge_not_ready"),
            "a pairing request re-opened a window the owner had closed"
        );
    }

    assert!(
        !authority.access_enabled(),
        "a read re-enabled remote access"
    );
    assert_eq!(authority.host_lease(), None, "a read spawned a helper");
    assert!(
        matches!(*authority.core.slot.lock().expect("slot"), Slot::Disabled),
        "the slot left Disabled without an enable"
    );
    assert_eq!(
        authority.core.start_generation.load(Ordering::SeqCst),
        generation_after_disable,
        "a read opened a start attempt: the generation moved with nobody enabling anything"
    );
    assert!(
        !read_access_enabled(&settings),
        "the decision on disk drifted back to on"
    );

    // And a restart after all that is still off.
    let relaunched = MobileBridgeAuthorityImpl::create(profile_config(profile.path()));
    assert!(
        !relaunched.access_enabled(),
        "the next launch after a wake full of reads opted back in"
    );
    relaunched.shutdown();
    authority.shutdown();
}

/// A PHONE THAT PAIRS INSIDE THE WINDOW MAKES THE DECISION DURABLE.
#[test]
fn a_pairing_inside_the_window_turns_the_trial_into_a_standing_decision() {
    let profile = tempfile::tempdir().expect("profile");
    let settings = preferences_path(profile.path());
    let authority = trial_authority(profile.path(), 3_000);

    authority.invoke("mobileBridge.enable", &Value::Null);
    assert!(read_access_decision(&settings).temporary_until_ms.is_some());
    // The phone arrives well before the deadline.
    write_paired_device(profile.path());

    assert!(
        wait_until(Duration::from_secs(10), || {
            read_access_decision(&settings).temporary_until_ms.is_none()
        }),
        "the trial marker survived a pairing"
    );
    assert!(authority.access_enabled(), "a paired phone lost its access");
    assert!(
        read_access_enabled(&settings),
        "the decision a phone made durable would not survive a restart"
    );
    // And it stays on past the deadline that would have ended a trial.
    std::thread::sleep(Duration::from_millis(3_200));
    assert!(
        authority.access_enabled(),
        "a durable decision expired anyway"
    );
    assert_eq!(
        authority.invoke("mobileBridge.getState", &Value::Null)["accessActivation"],
        json!({ "temporary": false, "expiresAt": Value::Null })
    );
    authority.shutdown();
}

/// DISABLE INSIDE THE WINDOW SETTLES IT, AND CANCELS THE DEADLINE.
///
/// The owner's own OFF is a durable decision, not a trial that ran out: the
/// marker is cleared, and nothing may fire at the old deadline — least of all
/// over a decision the owner has since changed again.
#[test]
fn disable_inside_the_window_clears_the_trial_and_its_deadline() {
    let profile = tempfile::tempdir().expect("profile");
    let settings = preferences_path(profile.path());
    let authority = trial_authority(profile.path(), 600);

    authority.invoke("mobileBridge.enable", &Value::Null);
    assert!(read_access_decision(&settings).temporary_until_ms.is_some());
    assert_eq!(
        authority.invoke("mobileBridge.disable", &Value::Null),
        json!({ "ok": true, "accessEnabled": false })
    );
    assert_eq!(
        read_access_decision(&settings),
        StoredAccessDecision::default()
    );
    assert!(!authority.access_enabled());

    // A phone pairs afterwards and the old deadline passes. Neither may
    // revive or re-persist anything: the decision is the owner's.
    write_paired_device(profile.path());
    std::thread::sleep(Duration::from_millis(900));
    assert!(
        !authority.access_enabled(),
        "an expired trial watch re-enabled access"
    );
    assert!(!read_access_decision(&settings).enabled);
    authority.shutdown();
}

/// A TRIAL ACTIVATION IS NOT A DURABLE DECISION, SO A RESTART MUST NOT
/// RESTORE IT.
///
/// The renderer used to own the whole notion: `temporaryActivationRef` in
/// `CodevalancheDesktopMobileBridgeSection.tsx` remembered that THIS visit had
/// enabled access with nothing paired, and an effect turned it back off when
/// the pairing card expired. Nothing durable recorded that the activation was
/// a trial, so a window closed — or an app quit — inside it left
/// `mobileAccessEnabled: true` on disk and the next launch started the
/// listener for a decision the owner never made.
#[test]
fn a_restart_inside_a_temporary_window_does_not_bring_the_transport_back() {
    let profile = tempfile::tempdir().expect("profile");
    let settings = preferences_path(profile.path());
    std::fs::create_dir_all(settings.parent().expect("parent")).expect("profile dir");
    let ends_at_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("clock")
        .as_millis() as u64
        + 300_000;
    std::fs::write(
            &settings,
            format!(
                r#"{{"version":2,"mobileAccessEnabled":true,"mobileWritesEnabled":false,"mobileAccessTemporaryUntil":{ends_at_ms}}}"#
            ),
        )
        .expect("trial activation");

    assert!(
        !read_access_enabled(&settings),
        "a trial activation was read as the durable decision that restores the transport"
    );

    let authority = MobileBridgeAuthorityImpl::create(profile_config(profile.path()));
    assert!(
        !authority.access_enabled(),
        "a restart inside the trial window brought remote access back"
    );
    // And the ambiguous record is settled, not left for the launch after.
    let stored: Value =
        serde_json::from_str(&std::fs::read_to_string(&settings).expect("read")).expect("json");
    assert_eq!(stored["mobileAccessEnabled"], json!(false));
    assert_eq!(stored["mobileWritesEnabled"], json!(false));
    assert_eq!(stored["mobileAccessTemporaryUntil"], Value::Null);
    authority.shutdown();
}

/// Enable twice, disable once. At most one host at any point, and the
/// second enable does not produce a second one.
#[test]
fn a_double_enable_produces_one_host_and_disable_leaves_none() {
    let profile = tempfile::tempdir().expect("profile");
    let authority = inert_authority(profile.path());

    let first = authority.invoke("mobileBridge.enable", &Value::Null);
    assert_eq!(first, json!({ "ok": true, "accessEnabled": true }));
    let second = authority.invoke("mobileBridge.enable", &Value::Null);
    assert_eq!(second, json!({ "ok": true, "accessEnabled": true }));

    let state = wait_for_ready(&authority);
    assert_eq!(state["status"], json!("ready"), "{state}");
    assert_eq!(state["accessEnabled"], json!(true));
    let lease = authority.host_lease().expect("a host after enable");

    // A third enable while ready must not replace the running host.
    assert_eq!(
        authority.invoke("mobileBridge.enable", &Value::Null),
        json!({ "ok": true, "accessEnabled": true })
    );
    assert_eq!(authority.host_lease(), Some(lease), "a second host appeared");

    let disabled = authority.invoke("mobileBridge.disable", &Value::Null);
    assert_eq!(disabled, json!({ "ok": true, "accessEnabled": false }));
    assert_eq!(authority.host_lease(), None, "disable left a helper running");
    let state = authority.invoke("mobileBridge.getState", &Value::Null);
    assert_eq!(state["status"], json!("disabled"));
    assert_eq!(state["accessEnabled"], json!(false));

    // AND IT STAYS OFF. Reads after a disable are exactly as inert as reads
    // before an enable — this is the "fără reactivare prin status" clause.
    for _ in 0..5 {
        assert_eq!(
            authority.invoke("mobileBridge.getState", &Value::Null)["status"],
            json!("disabled")
        );
    }
    assert_eq!(authority.host_lease(), None);
    authority.shutdown();
}

/// A start still in flight when the owner disables cannot install itself.
#[test]
fn a_start_cancelled_mid_flight_installs_nothing_and_leaves_no_process() {
    let profile = tempfile::tempdir().expect("profile");
    let reached = Arc::new(TestGate::new());
    let release = Arc::new(TestGate::new());
    let mut config = profile_config(profile.path());
    // Pause the attempt exactly where a "cancel during spawn" lands: inside
    // the host build, under the spawn gate.
    let before_reached = Arc::clone(&reached);
    let before_release = Arc::clone(&release);
    let rust_host = rust_host::rust_bridge_factory_lan_only();
    config.in_process_host = Some(Arc::new(move || {
        before_reached.wait();
        before_release.wait();
        rust_host()
    }));
    let port = free_port();
    let authority = authority_for_test(config, port);
    *authority.core.slot.lock().expect("slot") = Slot::Disabled;
    authority.core.access_enabled.store(false, Ordering::SeqCst);

    let authority = Arc::new(authority);
    assert_eq!(
        authority.invoke("mobileBridge.enable", &Value::Null)["ok"],
        json!(true)
    );
    reached.wait();
    // The owner changes their mind while the helper is being spawned.
    //
    // `disable` takes the spawn gate to kill what it finds, and the paused
    // attempt is holding it — so the call runs on its own thread, exactly as
    // it does in the product where it arrives on the UI thread and the start
    // is on a worker. The decision itself is published BEFORE the gate, so
    // the cancellation is already in force when the attempt resumes.
    let disabling = Arc::clone(&authority);
    let (done, finished) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let answer = disabling.invoke("mobileBridge.disable", &Value::Null);
        let _ = done.send(answer);
    });
    let deadline = Instant::now() + Duration::from_secs(5);
    while authority.access_enabled() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(5));
    }
    assert!(!authority.access_enabled(), "disable did not publish first");
    release.wait();
    assert_eq!(
        finished
            .recv_timeout(Duration::from_secs(10))
            .expect("disable did not return"),
        json!({ "ok": true, "accessEnabled": false })
    );

    // The late attempt finishes against an invalidated generation.
    let deadline = Instant::now() + Duration::from_secs(15);
    while authority.host_lease().is_some() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(20));
    }
    assert_eq!(
        authority.host_lease(),
        None,
        "a cancelled start installed its helper anyway"
    );
    let state = authority.invoke("mobileBridge.getState", &Value::Null);
    assert_eq!(state["status"], json!("disabled"), "{state}");
    assert!(
        std::net::TcpStream::connect(("127.0.0.1", port)).is_err(),
        "a cancelled start bound the bridge port anyway"
    );
    authority.shutdown();
}

/// The device list and its counts are a READ of the registry file, so they
/// answer with the transport off and without spawning anything.
#[test]
fn paired_devices_are_listed_and_counted_with_the_transport_off() {
    let profile = tempfile::tempdir().expect("profile");
    let registry = registry_path(profile.path());
    std::fs::create_dir_all(registry.parent().expect("parent")).expect("registry dir");
    std::fs::write(
        &registry,
        serde_json::to_string(&json!({
            "version": 1,
            "devices": [
                {
                    "deviceId": "dev_0123456789abcdef",
                    "secret": "a".repeat(64),
                    "name": "Owner iPhone",
                    "createdAt": 1_700_000_000_000i64,
                    "lastSeenAt": 1_700_000_100_000i64,
                    // Written by an older build; ignored like the bridge
                    // ignores it.
                    "scopes": ["mirror", "run"],
                },
                {
                    "deviceId": "dev_fedcba9876543210",
                    "secret": "b".repeat(64),
                    "name": "Old iPad",
                    "createdAt": 1_600_000_000_000i64,
                    "lastSeenAt": 1_600_000_100_000i64,
                },
                // Corruption fails closed, exactly as `loadDeviceRegistry`
                // fails closed: listing it would offer a revoke for nothing.
                { "deviceId": "dev_nope", "secret": 7, "name": "" },
            ],
        }))
        .expect("registry json"),
    )
    .expect("write registry");

    let authority = inert_authority(profile.path());
    let listed = authority.invoke("mobileBridge.listDevices", &Value::Null);
    assert_eq!(listed["ok"], json!(true));
    let devices = listed["devices"].as_array().expect("devices").clone();
    assert_eq!(devices.len(), 2, "{listed}");
    assert_eq!(devices[0]["deviceId"], json!("dev_0123456789abcdef"));
    for device in &devices {
        assert!(
            device.get("secret").is_none(),
            "the device HMAC key crossed the boundary: {device}"
        );
        assert!(
            device.get("scopes").is_none(),
            "a retired field crossed: {device}"
        );
    }

    // The counts on the state envelope come from the same read: "remote is
    // off" and "no phone is paired" are different facts.
    let state = authority.invoke("mobileBridge.getState", &Value::Null);
    assert_eq!(state["status"], json!("disabled"));
    assert_eq!(state["deviceCount"], json!(2));
    assert!(state.get("devicesByScope").is_none() && state.get("writes").is_none());
    assert_eq!(authority.host_lease(), None, "a list spawned a helper");
    authority.shutdown();
}
