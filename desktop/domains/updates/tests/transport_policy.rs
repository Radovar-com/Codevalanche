use creator_native_updates::{authorize_https_destination, compare_versions, rollout_bucket};

#[test]
fn https_authorization_accepts_public_dns_and_refuses_local_or_mixed_answers() {
    assert!(authorize_https_destination(
        "https://releases.example/a",
        &["93.184.216.34".parse().unwrap()]
    )
    .is_ok());
    for ip in [
        "127.0.0.1",
        "10.0.0.1",
        "192.168.0.1",
        "169.254.169.254",
        "100.64.0.1",
        "0.0.0.0",
        "224.0.0.1",
        "198.18.0.1",
        "::1",
        "::ffff:127.0.0.1",
        "fc00::1",
        "fe80::1",
        "2001:db8::1",
    ] {
        assert!(
            authorize_https_destination(
                "https://releases.example/a",
                &["93.184.216.34".parse().unwrap(), ip.parse().unwrap()]
            )
            .is_err(),
            "{ip}"
        );
    }
    for url in [
        "http://releases.example/a",
        "https://user:secret@releases.example/a",
        "file:///C:/data/file",
        "https://localhost/a",
    ] {
        assert!(authorize_https_destination(url, &["93.184.216.34".parse().unwrap()]).is_err());
    }
    assert!(authorize_https_destination("https://releases.example/a", &[]).is_err());
}

#[test]
fn version_labels_keep_dev_stamp_order_without_numeric_commit_suffix() {
    assert_eq!(compare_versions("1.0.0-stable-abcdef", "1.0.0"), 0);
    assert_eq!(
        compare_versions(
            "0.2.0-dev.20260101-123456-999999999999",
            "0.2.0-dev.20260901-000001-abcdef"
        ),
        1
    );
    assert_eq!(compare_versions("1.2.1", "1.2.0"), -1);
    assert!((0.0..100.0).contains(&rollout_bucket("42", "1.2.0")));
    // Literal independently produced by the existing TypeScript rollout owner.
    assert_eq!(rollout_bucket("42", "1.2.0"), 43.31583161838353);
}

/// Update risk 5 (audit 8 Nov 2026): a pre-release is older than its release.
#[test]
fn a_pre_release_is_older_than_its_release() {
    // The person on a beta is offered the final release ...
    assert_eq!(compare_versions("1.2.0-beta.1", "1.2.0"), 1);
    assert_eq!(compare_versions("1.2.0-rc.3", "1.2.0"), 1);
    // ... and someone on the release is never "updated" to its beta.
    assert_eq!(compare_versions("1.2.0", "1.2.0-beta.1"), -1);
    assert_eq!(compare_versions("1.2.0", "1.2.0-rc.1"), -1);
    // alpha < beta < rc, numbers inside a tag ordered as numbers.
    assert_eq!(compare_versions("1.2.0-alpha.9", "1.2.0-beta.1"), 1);
    assert_eq!(compare_versions("1.2.0-beta.2", "1.2.0-rc.1"), 1);
    assert_eq!(compare_versions("1.2.0-rc.2", "1.2.0-rc.10"), 1);
    assert_eq!(compare_versions("1.2.0-beta.1", "1.2.0-beta.1"), 0);
    // A pre-release of the NEXT version is still newer than this release.
    assert_eq!(compare_versions("1.1.36", "1.2.0-beta.1"), 1);
    assert_eq!(compare_versions("1.2.0-beta.1", "1.1.36"), -1);
}

#[test]
fn label_builds_keep_their_established_order() {
    assert_eq!(compare_versions("1.0.0-stable-abcdef", "1.0.0"), 0);
    assert_eq!(compare_versions("1.1.35", "1.1.36"), 1);
    assert_eq!(compare_versions("1.0.1", "1.1.35"), 1);
    assert_eq!(compare_versions("v1.1.35", "1.1.35"), 0);
    // A "-b..." word that is a build label, not a SemVer tag, stays a label.
    assert_eq!(compare_versions("1.2.0-build-7", "1.2.0"), 0);
}

/// IPv6-only networks (NAT64/DNS64) reach an IPv4 host through 64:ff9b::/96:
/// the address inside is what is judged, by the same IPv4 rule.
#[test]
fn a_nat64_answer_is_judged_by_the_ipv4_address_it_carries() {
    let allowed = |ip: &str| {
        authorize_https_destination("https://releases.example/a", &[ip.parse().unwrap()]).is_ok()
    };
    assert!(allowed("64:ff9b::5db8:d822"), "93.184.216.34 behind NAT64");
    for ip in [
        "64:ff9b::7f00:1",    // 127.0.0.1
        "64:ff9b::a00:1",     // 10.0.0.1
        "64:ff9b::c0a8:1",    // 192.168.0.1
        "64:ff9b::a9fe:a9fe", // 169.254.169.254
        "64:ff9b::c612:1",    // 198.18.0.1
        "64:ff9b:1::5db8:d822", // the local-use prefix
        "64:ff9b::1:5db8:d822", // not the /96
    ] {
        assert!(!allowed(ip), "{ip}");
    }
}
