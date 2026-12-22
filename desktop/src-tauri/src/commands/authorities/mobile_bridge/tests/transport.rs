//! Mobile bridge tests: listeners, busy ports, revocation, account changes and start retries.

use super::*;

#[test]
fn a_paired_phone_platform_is_listed_with_the_transport_off_only_when_known() {
    let profile = tempfile::tempdir().expect("profile");
    let registry = registry_path(profile.path());
    std::fs::create_dir_all(registry.parent().expect("parent")).expect("registry dir");
    let device = |id: &str, platform: Value| {
        json!({
            "deviceId": id, "secret": "c".repeat(64), "name": "Phone",
            "createdAt": 1_700_000_000_000i64, "lastSeenAt": 1_700_000_100_000i64,
            "platform": platform,
        })
    };
    std::fs::write(
        &registry,
        serde_json::to_string(&json!({
            "version": 1,
            "devices": [
                device("dev_000000000000000a", json!("android")),
                device("dev_000000000000000b", json!("ios")),
                device("dev_000000000000000c", json!("Mozilla/5.0 (iPhone)")),
                device("dev_000000000000000d", json!(7)),
            ],
        }))
        .expect("registry json"),
    )
    .expect("write registry");

    let authority = inert_authority(profile.path());
    let listed = authority.invoke("mobileBridge.listDevices", &Value::Null);
    let platforms: Vec<Value> = listed["devices"]
        .as_array()
        .expect("devices")
        .iter()
        .map(|device| device.get("platform").cloned().unwrap_or(Value::Null))
        .collect();
    assert_eq!(
        platforms,
        vec![json!("android"), json!("ios"), Value::Null, Value::Null],
        "a known platform is listed; anything else is left out, and the device stays: {listed}"
    );
    authority.shutdown();
}

/// Every TCP port this PID is LISTENING on, from the operating system.
///
/// The acceptance question is not "did the code take a branch" but "is
/// there a socket", and only the OS can answer that. `netstat -ano` is
/// read-only and scoped by PID here: this enumerates a process this test
/// started and touches nothing else on the machine.
#[cfg(windows)]
fn listening_ports_for_pid(pid: u32) -> Vec<u16> {
    let output = std::process::Command::new("netstat")
        .args(["-ano", "-p", "TCP"])
        .output()
        .expect("netstat");
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter(|line| line.contains("LISTENING"))
        .filter_map(|line| {
            let mut columns = line.split_whitespace();
            let _protocol = columns.next()?;
            let local = columns.next()?;
            let _remote = columns.next()?;
            let _state = columns.next()?;
            if columns.next()?.parse::<u32>().ok()? != pid {
                return None;
            }
            local.rsplit_once(':')?.1.parse::<u16>().ok()
        })
        .collect()
}

#[cfg(not(windows))]
fn listening_ports_for_pid(pid: u32) -> Vec<u16> {
    let output = std::process::Command::new("lsof")
        .args(["-nP", "-a", "-p", &pid.to_string(), "-iTCP", "-sTCP:LISTEN"])
        .output()
        .expect("lsof");
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter_map(|line| {
            line.rsplit_once(':')?
                .1
                .split_whitespace()
                .next()?
                .parse()
                .ok()
        })
        .collect()
}

/// THE ACCEPTANCE PROBE. Not "did the code take a branch" — is there a
/// socket?
///
/// Zero mobile listeners before the owner opts in; a real one after; zero
/// again after disable; and zero at the next launch unless the decision
/// itself was kept. Asked of the operating system, about processes this
/// test started and no others.
#[test]
fn the_operating_system_reports_no_mobile_listener_until_an_enable_and_none_after_a_disable() {
    let profile = tempfile::tempdir().expect("profile");
    let authority = inert_authority(profile.path());
    let port = authority.core.port;

    // BEFORE: no helper exists, so there is nothing to enumerate, and the
    // port a bridge would take is free for anyone to bind.
    assert_eq!(authority.host_lease(), None);
    let reserved = std::net::TcpListener::bind(("127.0.0.1", port));
    assert!(
        reserved.is_ok(),
        "something was already listening on the bridge port before any opt-in"
    );
    drop(reserved);

    assert_eq!(
        authority.invoke("mobileBridge.enable", &Value::Null)["ok"],
        json!(true)
    );
    let state = wait_for_ready(&authority);
    assert_eq!(state["status"], json!("ready"), "{state}");
    assert!(authority.host_lease().is_some(), "a host after enable");
    // The bridge runs in this process: the listener is this test's own.
    let pid = std::process::id();
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut listening = listening_ports_for_pid(pid);
    while !listening.contains(&port) && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(50));
        listening = listening_ports_for_pid(pid);
    }
    assert!(
        listening.contains(&port),
        "an enabled bridge is not listening on {port}: {listening:?}"
    );

    assert_eq!(
        authority.invoke("mobileBridge.disable", &Value::Null),
        json!({ "ok": true, "accessEnabled": false })
    );
    let deadline = Instant::now() + Duration::from_secs(10);
    while listening_ports_for_pid(pid).contains(&port) && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(
        !listening_ports_for_pid(pid).contains(&port),
        "the bridge still holds its listening socket after disable"
    );
    assert_eq!(authority.host_lease(), None);
    // The port is free again — a disabled bridge is not merely unreachable,
    // it has released what it held.
    assert!(
        std::net::TcpListener::bind(("127.0.0.1", port)).is_ok(),
        "the bridge port is still held after disable"
    );

    // A RESTART DOES NOT RESURRECT IT. The stored decision is off, so the
    // next launch builds an authority that owns nothing.
    let relaunched = MobileBridgeAuthorityImpl::create(profile_config(profile.path()));
    assert!(!relaunched.access_enabled());
    assert_eq!(
        relaunched.invoke("mobileBridge.getState", &Value::Null)["status"],
        json!("disabled")
    );
    assert_eq!(relaunched.host_lease(), None);
    relaunched.shutdown();
    authority.shutdown();
}

/// A refused bring-up is EXPLAINED, and local work is untouched.
///
/// The port being held is the refusal this machine can actually produce on
/// demand; an OS permission refusal and an organization policy arrive as
/// the same shape — a bring-up that did not bind, under a decision that
/// still stands. The card gets `blocked` plus a code it has a remedy for,
/// the reads keep answering, and nothing about the desktop is degraded.
#[test]
fn a_busy_port_blocks_the_transport_with_a_remedy_and_nothing_else_breaks() {
    let profile = tempfile::tempdir().expect("profile");
    let authority = inert_authority(profile.path());
    let squatter = std::net::TcpListener::bind(("127.0.0.1", authority.core.port))
        .expect("hold the bridge port");

    assert_eq!(
        authority.invoke("mobileBridge.enable", &Value::Null)["ok"],
        json!(true)
    );
    let deadline = Instant::now() + Duration::from_secs(30);
    let mut state = authority.invoke("mobileBridge.getState", &Value::Null);
    while state["status"] == json!("starting") && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(50));
        state = authority.invoke("mobileBridge.getState", &Value::Null);
    }
    assert_eq!(state["status"], json!("blocked"), "{state}");
    assert_eq!(state["error"], json!("port_in_use"));
    assert_eq!(state["ok"], json!(false));
    // The decision still stands — this is a transport failure, not a
    // retraction — so the card offers a remedy rather than the enable
    // button, and the supervisor may keep trying while consent holds.
    assert_eq!(state["accessEnabled"], json!(true));
    // The sentence the operator acts on names the port and what to do.
    let advice = describe_bridge_bring_up_failure("port_in_use", authority.core.port);
    assert!(
        advice.contains(&authority.core.port.to_string()),
        "{advice}"
    );

    // LOCAL WORK IS UNAFFECTED: the registry still answers, with no host.
    let listed = authority.invoke("mobileBridge.listDevices", &Value::Null);
    assert_eq!(listed["ok"], json!(true));

    // And the owner can still back out of a decision that is not working.
    assert_eq!(
        authority.invoke("mobileBridge.disable", &Value::Null),
        json!({ "ok": true, "accessEnabled": false })
    );
    assert_eq!(
        authority.invoke("mobileBridge.getState", &Value::Null)["status"],
        json!("disabled")
    );
    drop(squatter);
    authority.shutdown();
}

/// Revoking works with remote access OFF, and starts no listener doing it.
///
/// "Disable remote access" must not cost the owner the ability to remove a
/// phone they no longer trust — and re-enabling just to revoke would be a
/// listener the owner did not ask for, for an action that is about taking
/// access AWAY.
#[test]
fn a_device_can_be_revoked_with_the_transport_off_and_nothing_binds() {
    let profile = tempfile::tempdir().expect("profile");
    let registry = registry_path(profile.path());
    std::fs::create_dir_all(registry.parent().expect("parent")).expect("registry dir");
    std::fs::write(
        &registry,
        serde_json::to_string(&json!({
            "version": 1,
            "devices": [{
                "deviceId": "dev_0123456789abcdef",
                "secret": "a".repeat(64),
                "name": "Owner iPhone",
                "createdAt": 1_700_000_000_000i64,
                "lastSeenAt": 1_700_000_100_000i64,
            }],
        }))
        .expect("registry json"),
    )
    .expect("write registry");

    let authority = inert_authority(profile.path());
    let port = authority.core.port;
    let revoked = authority.invoke(
        "mobileBridge.revokeDevice",
        &json!({ "deviceId": "dev_0123456789abcdef" }),
    );
    assert_eq!(revoked["ok"], json!(true), "{revoked}");

    // The registry on disk changed, the list agrees, and no socket exists.
    assert!(
        read_device_registry(&registry).is_empty(),
        "the revocation did not reach the file"
    );
    let listed = authority.invoke("mobileBridge.listDevices", &Value::Null);
    assert_eq!(listed["devices"], json!([]));
    assert_eq!(
        authority.invoke("mobileBridge.getState", &Value::Null)["status"],
        json!("disabled"),
        "a revocation enabled the transport"
    );
    assert_eq!(
        authority.host_lease(),
        None,
        "the registry host was left running"
    );
    assert!(
        std::net::TcpStream::connect(("127.0.0.1", port)).is_err(),
        "something bound the bridge port while remote access was off"
    );
    authority.shutdown();
}

/// Devices screen: a rename and "Revoke all others" also work with remote
/// access OFF, through the same registry host, and bind nothing. The offline
/// list carries the kind the record names and no guess for an old record.
#[test]
fn a_device_can_be_renamed_and_all_revoked_with_the_transport_off() {
    let profile = tempfile::tempdir().expect("profile");
    let registry = registry_path(profile.path());
    std::fs::create_dir_all(registry.parent().expect("parent")).expect("registry dir");
    std::fs::write(
        &registry,
        serde_json::to_string(&json!({
            "version": 1,
            "devices": [{
                "deviceId": "dev_0123456789abcdef",
                "secret": "a".repeat(64),
                "name": "Owner iPhone",
                "createdAt": 1_700_000_000_000i64,
                "lastSeenAt": 1_700_000_100_000i64,
                "deviceKind": "phone",
            }, {
                "deviceId": "dev_fedcba9876543210",
                "secret": "b".repeat(64),
                "name": "unnamed device",
                "createdAt": 1_700_000_000_000i64,
                "lastSeenAt": 1_700_000_100_000i64,
            }],
        }))
        .expect("registry json"),
    )
    .expect("write registry");

    let authority = inert_authority(profile.path());
    let port = authority.core.port;
    let listed = authority.invoke("mobileBridge.listDevices", &Value::Null);
    assert_eq!(listed["devices"][0]["deviceKind"], json!("phone"), "{listed}");
    assert!(listed["devices"][1].get("deviceKind").is_none(), "{listed}");

    let renamed = authority.invoke(
        "mobileBridge.renameDevice",
        &json!({ "deviceId": "dev_0123456789abcdef", "name": "Kitchen iPhone" }),
    );
    assert_eq!(renamed, json!({ "ok": true, "name": "Kitchen iPhone" }));
    assert_eq!(read_device_registry(&registry)[0]["name"], json!("Kitchen iPhone"));
    assert_eq!(read_device_registry(&registry).len(), 2, "a rename unpaired someone");

    let revoked = authority.invoke("mobileBridge.revokeAllDevices", &Value::Null);
    assert_eq!(revoked["ok"], json!(true), "{revoked}");
    assert_eq!(revoked["revokedCount"], json!(2), "{revoked}");
    assert!(read_device_registry(&registry).is_empty());
    assert_eq!(authority.host_lease(), None, "the registry host was left running");
    assert!(
        std::net::TcpStream::connect(("127.0.0.1", port)).is_err(),
        "something bound the bridge port while remote access was off"
    );
    authority.shutdown();
}

/// A signed `GET` from a paired phone over the plain-HTTP test bridge; the
/// status code only (the sidecar behind it does not exist).
fn signed_phone_status(port: u16, device_id: &str, secret: &str, path: &str) -> u16 {
    use codevalanche_phone_bridge::pairing::{build_signature_payload, sign_request};
    use std::io::{Read, Write};
    let timestamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("clock")
        .as_millis()
        .to_string();
    let signature = sign_request(secret, &build_signature_payload("GET", path, &timestamp, Some("")));
    let mut stream = std::net::TcpStream::connect(("127.0.0.1", port)).expect("connect to the bridge");
    stream.set_read_timeout(Some(Duration::from_secs(10))).expect("timeout");
    write!(
        stream,
        "GET {path} HTTP/1.1\r\nhost: bridge\r\nconnection: close\r\nx-codevalanche-device-id: {device_id}\r\nx-codevalanche-device-timestamp: {timestamp}\r\nx-codevalanche-device-signature: {signature}\r\nuser-agent: Codevalanche/1.0 (iPhone; iOS 18.0)\r\n\r\n"
    )
    .expect("send");
    let mut head = [0u8; 12];
    stream.read_exact(&mut head).expect("status line");
    std::str::from_utf8(&head[9..12]).expect("ascii").parse().expect("status code")
}

/// Devices screen, remote access ON: "Rename" and "Revoke all others" go
/// through the shell command path (request validator, the in-process Rust
/// host, the result validator) to the live registry the listener checks. The
/// phones lose access at once, and the transport keeps running.
#[test]
fn with_the_transport_on_rename_and_revoke_all_reach_the_live_bridge_through_the_shell() {
    let profile = tempfile::tempdir().expect("profile");
    let registry = registry_path(profile.path());
    std::fs::create_dir_all(registry.parent().expect("parent")).expect("registry dir");
    let (first, second) = ("dev_0123456789abcdef", "dev_fedcba9876543210");
    let (first_secret, second_secret) = ("a".repeat(64), "b".repeat(64));
    let device = |id: &str, secret: &str, name: &str| {
        json!({ "deviceId": id, "secret": secret, "name": name,
                "createdAt": 1_700_000_000_000i64, "lastSeenAt": 1_700_000_100_000i64 })
    };
    std::fs::write(
        &registry,
        serde_json::to_string(&json!({
            "version": 1,
            "devices": [device(first, &first_secret, "Owner iPhone"), device(second, &second_secret, "Old tablet")],
        }))
        .expect("registry json"),
    )
    .expect("write registry");

    let authority = inert_authority(profile.path());
    let port = authority.core.port;
    assert_eq!(authority.invoke("mobileBridge.enable", &Value::Null)["ok"], json!(true));
    let state = wait_for_ready(&authority);
    assert_eq!(state["status"], json!("ready"), "{state}");
    assert_eq!(state["deviceCount"], json!(2), "{state}");
    let lease = authority.host_lease();
    assert!(lease.is_some());
    assert_ne!(signed_phone_status(port, first, &first_secret, "/mirror/runs"), 401, "a paired phone was refused");

    // Rename: the shell's validators on both sides, the name durable.
    let renamed = authority.invoke(
        "mobileBridge.renameDevice",
        &json!({ "deviceId": first, "name": "Kitchen iPhone" }),
    );
    assert_eq!(renamed, json!({ "ok": true, "name": "Kitchen iPhone" }));
    assert_eq!(read_device_registry(&registry)[0]["name"], json!("Kitchen iPhone"));
    let listed = authority.invoke("mobileBridge.listDevices", &Value::Null);
    assert_eq!(listed["devices"][0]["name"], json!("Kitchen iPhone"), "{listed}");
    let missing = authority.invoke(
        "mobileBridge.renameDevice",
        &json!({ "deviceId": "dev_1111111111111111", "name": "Nobody" }),
    );
    assert_eq!(missing, json!({ "ok": false, "error": "device_not_found" }));
    assert_ne!(signed_phone_status(port, first, &first_secret, "/mirror/runs"), 401, "a rename unpaired the phone");

    // Revoke all others: one answer with counts only, both phones locked out.
    let revoked = authority.invoke("mobileBridge.revokeAllDevices", &Value::Null);
    assert_eq!(
        revoked,
        json!({ "ok": true, "deviceCount": 0, "revokedCount": 2, "pushTokensRemoved": 0 })
    );
    assert!(read_device_registry(&registry).is_empty(), "the revocation did not reach the file");
    assert_eq!(signed_phone_status(port, first, &first_secret, "/mirror/runs"), 401);
    assert_eq!(signed_phone_status(port, second, &second_secret, "/mirror/runs"), 401);
    assert_eq!(authority.invoke("mobileBridge.listDevices", &Value::Null)["devices"], json!([]));
    let after = authority.invoke("mobileBridge.getState", &Value::Null);
    assert_eq!((after["status"].clone(), after["deviceCount"].clone()), (json!("ready"), json!(0)), "{after}");
    assert_eq!(authority.host_lease(), lease, "revoke-all restarted the bridge host");
    authority.shutdown();
}

/// The delegation contract is STATED, not inferred from `status`.
#[test]
fn a_bridge_with_no_delegated_session_says_so_instead_of_promising_one() {
    let profile = tempfile::tempdir().expect("profile");
    let accounts = inert_authority(profile.path());
    assert_eq!(
        accounts.invoke("mobileBridge.getState", &Value::Null)["delegation"],
        json!("unavailable"),
        "Accounts mode advertised a delegation it does not have"
    );

    let mut config = profile_config(profile.path());
    config.session_secret = Some("x".repeat(32));
    let local_owner = authority_for_test(config, free_port());
    *local_owner.core.slot.lock().expect("slot") = Slot::Disabled;
    assert_eq!(
        local_owner.invoke("mobileBridge.getState", &Value::Null)["delegation"],
        json!("local-owner")
    );
    accounts.shutdown();
    local_owner.shutdown();
}

/// THE IDENTITY MATRIX. A change of principal closes a live transport, and
/// nothing about it widens what the phone may do.
///
/// The native proxy reads the current session on each request; an account
/// change still closes the old channel. Pairings survive: disabling is not
/// revoking, and the next account needs an explicit enable.
#[test]
fn an_account_change_closes_a_live_transport_and_keeps_the_pairings() {
    let profile = tempfile::tempdir().expect("profile");
    let registry = registry_path(profile.path());
    std::fs::create_dir_all(registry.parent().expect("parent")).expect("registry dir");
    std::fs::write(
        &registry,
        serde_json::to_string(&json!({
            "version": 1,
            "devices": [{
                "deviceId": "dev_0123456789abcdef",
                "secret": "a".repeat(64),
                "name": "Owner iPhone",
                "createdAt": 1_700_000_000_000i64,
                "lastSeenAt": 1_700_000_100_000i64,
            }],
        }))
        .expect("registry json"),
    )
    .expect("write registry");

    let frame = |tenant: &str, user: &str| {
        json!({
            // The shell's real frame after a sign-in or a boot restore is
            // `success` with the user on it (account_auth.rs state_value).
            "phase": "success",
            "user": { "tenantId": tenant, "userId": user },
        })
    };
    let authority = inert_authority(profile.path());

    // Account A signs in, THEN the owner enables. The first frame is
    // adopted rather than treated as a change: a bridge enabled after a
    // sign-in was not opened by somebody else.
    authority.observe_account_state(&frame("tenant-a", "user-a"));
    assert_eq!(
        authority.invoke("mobileBridge.enable", &Value::Null)["ok"],
        json!(true)
    );
    let state = wait_for_ready(&authority);
    assert_eq!(state["status"], json!("ready"), "{state}");
    assert!(authority.host_lease().is_some());

    // Churn in the state machine — the same principal, a phase with no user
    // yet — must not keep tearing a working bridge down.
    authority.observe_account_state(&frame("tenant-a", "user-a"));
    authority.observe_account_state(&json!({ "phase": "restoring", "user": Value::Null }));
    assert!(
        authority.access_enabled(),
        "a repeated frame closed the transport"
    );
    assert!(authority.host_lease().is_some());

    // A→B WITH THE PHONE CONNECTED. The transport closes.
    authority.observe_account_state(&frame("tenant-b", "user-b"));
    assert!(
        !authority.access_enabled(),
        "account B inherited A's channel"
    );
    assert_eq!(
        authority.host_lease(),
        None,
        "the helper outlived the account"
    );
    let state = authority.invoke("mobileBridge.getState", &Value::Null);
    assert_eq!(state["status"], json!("disabled"));
    // The DECISION is off on disk too, so B's next launch does not inherit
    // a transport either.
    assert!(!read_access_enabled(&preferences_path(profile.path())));

    // AND THE PAIRING SURVIVED. Closing access is not revoking a device.
    let listed = authority.invoke("mobileBridge.listDevices", &Value::Null);
    assert_eq!(
        listed["devices"].as_array().map(Vec::len),
        Some(1),
        "an account change revoked a device: {listed}"
    );
    // Nothing widened: B has to make the decision themselves.
    assert_eq!(state["accessEnabled"], json!(false));

    // Signing out is a principal change too.
    assert_eq!(
        authority.invoke("mobileBridge.enable", &Value::Null)["ok"],
        json!(true)
    );
    wait_for_ready(&authority);
    // The real sign-out frame: `idle` with no user (account_auth.rs:694).
    authority.observe_account_state(&json!({ "phase": "idle", "user": Value::Null }));
    assert!(
        !authority.access_enabled(),
        "signing out kept the channel open"
    );
    assert_eq!(authority.host_lease(), None);
    authority.shutdown();
}

/// A blocked transport is retried by the supervisor, never by a reader —
/// and never at all once consent is withdrawn.
#[test]
fn the_retry_is_gated_on_consent_rather_than_on_being_asked() {
    let profile = tempfile::tempdir().expect("profile");
    let authority = inert_authority(profile.path());
    *authority.core.slot.lock().expect("slot") = Slot::Blocked {
        error: "port_in_use",
        detail: None,
    };

    // Access is OFF: nothing retries, however often it is asked.
    assert!(!may_retry(&authority.core, "port_in_use"));
    for _ in 0..5 {
        let state = authority.invoke("mobileBridge.getState", &Value::Null);
        assert_eq!(state["status"], json!("blocked"));
        assert_eq!(state["ok"], json!(false), "a blocked bridge reported ok");
        assert_eq!(state["error"], json!("port_in_use"));
    }
    assert!(
        matches!(
            &*authority.core.slot.lock().expect("slot"),
            Slot::Blocked { .. }
        ),
        "a status read moved a blocked transport"
    );
    assert_eq!(authority.host_lease(), None, "a status read spawned a helper");

    // With consent, the same code is retryable — once per backoff window.
    authority.core.access_enabled.store(true, Ordering::SeqCst);
    assert!(may_retry(&authority.core, "port_in_use"));
    assert!(!may_retry(&authority.core, "port_in_use"), "no backoff");
    // A refusal no restart can fix is never retried, consent or not.
    *authority.core.restart_after.lock().expect("backoff") = None;
    assert!(!may_retry(&authority.core, "bridge_module_missing"));
    assert!(!may_retry(&authority.core, "invalid_configuration"));
    authority.shutdown();
}

#[test]
fn an_unbound_bridge_still_answers_every_key_the_contract_requires() {
    let authority = headless_authority();
    *authority.core.bound_host.lock().expect("bound host") = "0.0.0.0";
    let starting = authority.offline_state("starting", None, None);
    assert_eq!(starting["ok"], json!(true));
    assert_eq!(starting["status"], json!("starting"));
    assert_eq!(starting["endpoints"], json!([]));
    assert_eq!(starting["boundHost"], json!("127.0.0.1"));
    assert_eq!(starting["transport"], json!("lan"));
    assert!(starting.get("error").is_none());

    // A detail never travels without the error it belongs to: the pair is
    // one of the envelope's legal key sets, a lone detail is not.
    let stopped = authority.offline_state("error", Some("port_in_use"), None);
    assert_eq!(stopped["ok"], json!(false));
    assert_eq!(stopped["error"], json!("port_in_use"));
    assert!(stopped.get("errorDetail").is_none());
    let detailed = authority.offline_state("error", Some("unknown"), Some("host_exited"));
    assert_eq!(detailed["errorDetail"], json!("host_exited"));
}

#[test]
fn a_method_that_needs_a_socket_refuses_as_not_ready() {
    assert_eq!(
        MobileBridgeAuthorityImpl::offline_refusal()["error"],
        json!("bridge_not_ready")
    );
}

#[test]
fn only_a_host_level_failure_is_retried_and_never_more_than_once_a_window() {
    let authority = headless_authority();
    // A build that cannot start will not start however many times it is
    // asked, so it is never retried — a certificate mint per poll is the
    // cost of pretending otherwise.
    assert!(!may_retry(&authority.core, "bridge_module_missing"));
    assert!(!may_retry(&authority.core, "invalid_configuration"));

    // A host that died or a transient bind failure is worth bringing back,
    // once per window.
    assert!(may_retry(&authority.core, "port_in_use"));
    *authority
        .core
        .restart_after
        .lock()
        .expect("restart backoff") = None;
    assert!(may_retry(&authority.core, "unknown"));
    assert!(
        !may_retry(&authority.core, "unknown"),
        "the backoff did not hold"
    );
}

#[test]
fn answered_non_ready_start_frames_are_failures_with_closed_reasons() {
    assert_eq!(classify_start_answer(&json!({ "status": "ready" })), Ok(()));
    assert_eq!(
        classify_start_answer(&json!({ "status": "error", "error": "port_in_use" })),
        Err(("port_in_use", None))
    );
    assert_eq!(
        classify_start_answer(&json!({
            "status": "error", "error": "unknown",
            "errorDetail": "bridge_tls_material_unreadable"
        })),
        Err(("unknown", Some("bridge_tls_material_unreadable".to_owned())))
    );
}

/// This test used to assert the OPPOSITE: that reading the state moved a
/// failed bridge back to `starting`, i.e. that a poll restarted it. That
/// was the defect — the settings card's own 5-second refresh was enough to
/// mint a certificate and bring the LAN listener back, with no decision
/// behind it. Recovery is the supervisor's job now, and a read is a read.
#[test]
fn a_status_read_reports_a_transient_failure_without_restarting_it() {
    let authority = headless_authority();
    *authority.core.slot.lock().expect("slot") = Slot::Blocked {
        error: "port_in_use",
        detail: None,
    };
    let state = authority.invoke("mobileBridge.getState", &Value::Null);
    assert_eq!(state["status"], json!("blocked"));
    assert_eq!(state["error"], json!("port_in_use"));
    assert!(
        matches!(
            &*authority.core.slot.lock().expect("slot"),
            Slot::Blocked { .. }
        ),
        "a status read restarted the bridge"
    );
    authority.shutdown();
}

/// Several PCs, part 1 (18 Dec 2026): a PC waiting on this PC is listed with
/// its match number, reaches nothing (403) until "Allow" goes through the
/// shell command path (request validator, the in-process Rust host, the
/// result validator), then reaches the routes; "Refuse" is the revoke.
#[test]
fn a_waiting_pc_is_allowed_and_refused_through_the_shell() {
    use codevalanche_phone_bridge::pairing::{pc_match_number, DeviceKinds};
    let profile = tempfile::tempdir().expect("profile");
    let registry = registry_path(profile.path());
    std::fs::create_dir_all(registry.parent().expect("parent")).expect("registry dir");
    let (allowed, refused) = ("dev_0123456789abcdef", "dev_fedcba9876543210");
    let (allowed_secret, refused_secret) = ("c".repeat(64), "d".repeat(64));
    let pc = |id: &str, secret: &str, name: &str| {
        json!({ "deviceId": id, "secret": secret, "name": name, "deviceKind": "pc", "approval": "pending",
                "createdAt": 1_700_000_000_000i64, "lastSeenAt": 1_700_000_100_000i64 })
    };
    std::fs::write(
        &registry,
        serde_json::to_string(&json!({
            "version": 1,
            "devices": [pc(allowed, &allowed_secret, "Birou"), pc(refused, &refused_secret, "Necunoscut")],
        }))
        .expect("registry json"),
    )
    .expect("write registry");

    let mut config = profile_config(profile.path());
    config.in_process_host = Some(rust_host::rust_bridge_factory_with_kinds(
        Arc::new(rust_host::InProcessEngineFactory),
        None,
        Arc::new(DeviceKinds { phones: true, pcs: true }),
    ));
    let authority = authority_for_test(config, free_port());
    *authority.core.slot.lock().expect("slot") = Slot::Disabled;
    authority.core.access_enabled.store(false, Ordering::SeqCst);
    let port = authority.core.port;
    assert_eq!(authority.invoke("mobileBridge.enable", &Value::Null)["ok"], json!(true));
    let state = wait_for_ready(&authority);
    assert_eq!(state["status"], json!("ready"), "{state}");

    assert_eq!(state["boundHost"], "127.0.0.1");
    let listed = authority.invoke("mobileBridge.listDevices", &Value::Null);
    assert_eq!(listed["devices"][0]["deviceKind"], json!("pc"), "{listed}");
    assert_eq!(listed["devices"][0]["approval"], json!("pending"), "{listed}");
    assert_eq!(listed["devices"][0]["matchNumber"], json!(pc_match_number(allowed, &allowed_secret)), "{listed}");
    assert_eq!(signed_phone_status(port, allowed, &allowed_secret, "/mirror/runs"), 403, "a waiting PC got through");

    assert_eq!(
        authority.invoke("mobileBridge.approveDevice", &json!({ "deviceId": allowed })),
        json!({ "ok": true })
    );
    let status = signed_phone_status(port, allowed, &allowed_secret, "/mirror/runs");
    assert!(status != 403 && status != 401, "an allowed PC was refused: {status}");
    let on_disk: Value = serde_json::from_str(&std::fs::read_to_string(&registry).expect("registry")).expect("json");
    assert_eq!(on_disk["devices"][0]["approval"], json!("approved"), "{on_disk}");
    let listed = authority.invoke("mobileBridge.listDevices", &Value::Null);
    assert!(listed["devices"][0].get("matchNumber").is_none(), "{listed}");
    // Hostile shapes never reach the registry.
    for hostile in [json!({ "deviceId": "x" }), json!({ "deviceId": 7 }), json!(null)] {
        assert_eq!(
            authority.invoke("mobileBridge.approveDevice", &hostile)["ok"],
            json!(false),
            "{hostile}"
        );
    }

    let gone = authority.invoke("mobileBridge.revokeDevice", &json!({ "deviceId": refused }));
    assert_eq!(gone["ok"], json!(true), "{gone}");
    assert_eq!(signed_phone_status(port, refused, &refused_secret, "/mirror/runs"), 401);
    assert_eq!(read_device_registry(&registry).len(), 1);
    authority.shutdown();
}

/// With remote access off, the Devices screen still lists a waiting PC (with
/// its number, as the bridge would) and "Allow" still reaches the file.
#[test]
fn a_waiting_pc_is_listed_and_allowed_with_the_transport_off() {
    use codevalanche_phone_bridge::pairing::pc_match_number;
    let profile = tempfile::tempdir().expect("profile");
    let registry = registry_path(profile.path());
    std::fs::create_dir_all(registry.parent().expect("parent")).expect("registry dir");
    let (waiting, unknown_word, phone) = ("dev_0123456789abcdef", "dev_fedcba9876543210", "dev_1111222233334444");
    let secret = "e".repeat(64);
    let record = |id: &str, extra: Value| {
        let mut base = json!({ "deviceId": id, "secret": secret, "name": "Birou",
                "createdAt": 1_700_000_000_000i64, "lastSeenAt": 1_700_000_100_000i64 });
        base.as_object_mut().expect("object").extend(extra.as_object().expect("object").clone());
        base
    };
    std::fs::write(
        &registry,
        serde_json::to_string(&json!({ "version": 1, "devices": [
            record(waiting, json!({ "deviceKind": "pc", "approval": "pending" })),
            record(unknown_word, json!({ "deviceKind": "pc", "approval": "later" })),
            record(phone, json!({ "deviceKind": "phone", "approval": "later" })),
        ] }))
        .expect("registry json"),
    )
    .expect("write registry");
    let authority = inert_authority(profile.path());
    let listed = authority.invoke("mobileBridge.listDevices", &Value::Null);
    assert_eq!(listed["devices"][0]["approval"], json!("pending"), "{listed}");
    assert_eq!(listed["devices"][0]["matchNumber"], json!(pc_match_number(waiting, &secret)), "{listed}");
    assert_eq!(listed["devices"][1]["approval"], json!("pending"), "an unknown word waits: {listed}");
    assert!(listed["devices"][2].get("approval").is_none(), "only a PC waits on an unknown word: {listed}");
    assert!(listed["devices"][2].get("matchNumber").is_none(), "{listed}");

    assert_eq!(
        authority.invoke("mobileBridge.approveDevice", &json!({ "deviceId": waiting })),
        json!({ "ok": true })
    );
    let on_disk: Value = serde_json::from_str(&std::fs::read_to_string(&registry).expect("registry")).expect("json");
    assert_eq!(on_disk["devices"][0]["approval"], json!("approved"), "{on_disk}");
    let listed = authority.invoke("mobileBridge.listDevices", &Value::Null);
    assert!(listed["devices"][0].get("approval").is_none(), "{listed}");
    assert!(
        std::net::TcpStream::connect(("127.0.0.1", authority.core.port)).is_err(),
        "something bound the bridge port while remote access was off"
    );
    authority.shutdown();
}
