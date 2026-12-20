//! Per-workspace persistent-store isolation: identity, parity and refusal.
//!
//! The property that matters is not "the function returns something" but "no
//! two workspaces can ever land in the same website-data store, and no OS that
//! cannot honour that gets to open a user browser at all".

use std::collections::HashSet;

use codevalanche_webview_security::isolation::{
    electron_partition_name, format_uuid, plan_isolation, studio_data_store_identifier,
    workspace_data_store_identifier, workspace_label_digest, IsolationPlan, IsolationRefusal,
    MacOsVersion, CODEVALANCHE_MACOS_MINIMUM_MAJOR, ELECTRON_USER_BROWSER_PARTITION_PREFIX,
};
use codevalanche_webview_security::surface::{
    classify_webview_label, user_browser_label, WebviewSurface,
};

/// A spread of realistic workspace ids across the whole accepted character
/// class, plus the boundary lengths.
fn workspace_ids() -> Vec<String> {
    let mut ids: Vec<String> = Vec::new();
    for index in 0..2_000u32 {
        ids.push(format!("workspace-{index}"));
        ids.push(format!("proj_{index}.main"));
        ids.push(format!("tenant:acme:{index}"));
    }
    ids.push("a".to_string());
    ids.push("a".repeat(160));
    ids.push("A".to_string());
    ids.push("0".to_string());
    ids.push("_".to_string());
    ids.push(".".to_string());
    ids.push(":".to_string());
    ids.push("-".to_string());
    ids
}

#[test]
fn every_workspace_gets_a_distinct_store_and_a_distinct_label() {
    let ids = workspace_ids();
    let mut stores: HashSet<[u8; 16]> = HashSet::new();
    let mut digests: HashSet<String> = HashSet::new();
    let mut partitions: HashSet<String> = HashSet::new();
    let studio = studio_data_store_identifier();

    for id in &ids {
        let store = workspace_data_store_identifier(id).expect("identifier");
        let digest = workspace_label_digest(id).expect("digest");
        let partition = electron_partition_name(id).expect("partition");

        assert_ne!(store, studio, "{id} collided with the Studio store");
        assert!(stores.insert(store), "store collision for {id}");
        assert!(digests.insert(digest.clone()), "digest collision for {id}");
        assert!(partitions.insert(partition.clone()), "partition collision for {id}");

        // Label, partition and store all trace back to the same workspace.
        let label = user_browser_label(&digest).expect("label");
        assert_eq!(
            classify_webview_label(&label),
            WebviewSurface::UserBrowser {
                workspace_digest: digest.clone()
            }
        );
        assert!(partition.starts_with(ELECTRON_USER_BROWSER_PARTITION_PREFIX));
        assert!(partition.ends_with(&digest));
    }

    assert_eq!(stores.len(), ids.len());
    assert_eq!(digests.len(), ids.len());
}

#[test]
fn identifiers_are_stable_across_recomputation() {
    // Nothing about the derivation may depend on process state: a workspace
    // must reopen its own cookies after a restart, not a fresh empty store.
    for id in workspace_ids().iter().take(200) {
        let first = workspace_data_store_identifier(id).expect("identifier");
        let second = workspace_data_store_identifier(id).expect("identifier");
        assert_eq!(first, second, "{id}");
        assert_eq!(format_uuid(&first), format_uuid(&second));
    }
    assert_eq!(studio_data_store_identifier(), studio_data_store_identifier());
}

/// The exact shape `isCodevalancheDesktopUserBrowserPartition` admits in
/// `desktop/electron/session-permission-policy.cjs`:
/// `/^persist:codevalanche-browser-[a-f0-9]{16}$/`.
#[test]
fn electron_partition_names_match_the_shipped_pattern() {
    for id in workspace_ids().iter().take(500) {
        let partition = electron_partition_name(id).expect("partition");
        let suffix = partition
            .strip_prefix(ELECTRON_USER_BROWSER_PARTITION_PREFIX)
            .expect("prefix");
        assert_eq!(suffix.len(), 16, "{partition}");
        assert!(
            suffix.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)),
            "{partition}"
        );
    }
}

#[test]
fn no_macos_below_the_minimum_ever_opens_a_user_browser() {
    assert_eq!(CODEVALANCHE_MACOS_MINIMUM_MAJOR, 14);
    for major in 10..CODEVALANCHE_MACOS_MINIMUM_MAJOR {
        for minor in 0..8 {
            let version = MacOsVersion::new(major, minor, 3);
            let refusal = plan_isolation(version).expect_err("must refuse");
            assert_eq!(
                refusal,
                IsolationRefusal::MacOsBelowMinimum {
                    found: version,
                    minimum: 14
                }
            );
            assert_eq!(refusal.code(), "user_browser_isolation_unsupported_macos");
        }
    }
    // And nothing at or above it silently changes plan.
    for major in CODEVALANCHE_MACOS_MINIMUM_MAJOR..=26 {
        assert_eq!(
            plan_isolation(MacOsVersion::new(major, 0, 0)),
            Ok(IsolationPlan::NamedPersistentStores)
        );
    }
}

#[test]
fn a_workspace_id_the_product_does_not_trust_yields_no_identity() {
    for bad in [
        "",
        "   ",
        "ws/1",
        "ws 1",
        "ws\\1",
        "ws\u{0}1",
        "wörkspace",
        "../../etc",
        "persist:codevalanche-browser-0123456789abcdef",
    ] {
        let expected_none = bad != "persist:codevalanche-browser-0123456789abcdef";
        if expected_none {
            assert_eq!(workspace_data_store_identifier(bad), None, "{bad:?}");
            assert_eq!(electron_partition_name(bad), None, "{bad:?}");
            assert_eq!(workspace_label_digest(bad), None, "{bad:?}");
        } else {
            // A caller passing a partition NAME as a workspace id gets a valid
            // but DIFFERENT identity — it is a legal id shape. The point of the
            // assertion is that it is not mistaken for the workspace whose
            // partition it names.
            let identity = workspace_data_store_identifier(bad).expect("legal id shape");
            assert_ne!(
                identity,
                workspace_data_store_identifier("0123456789abcdef").expect("identifier")
            );
        }
    }
    assert_eq!(&"a".repeat(161), &"a".repeat(161));
    assert_eq!(workspace_data_store_identifier(&"a".repeat(161)), None);
}
