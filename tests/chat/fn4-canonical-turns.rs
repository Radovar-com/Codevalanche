use codevalanche_conversation_import::JsString;
use codevalanche_conversations::{
    canonical_turns::{self, Domains, Identity, Limits},
    imports::raw::Json,
};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
#[path = "fn4-frozen-node.rs"]
mod node;
fn owned() -> PathBuf {
    for key in ["CARGO_TARGET_DIR", "FN4_TEST_ROOT", "FN4_NODE_EXECUTABLE"] {
        assert!(
            std::env::var_os(key).is_some(),
            "{key} is required for FN4 canonical tests"
        );
    }
    let root = PathBuf::from(std::env::var_os("FN4_TEST_ROOT").unwrap())
        .canonicalize()
        .unwrap();
    let tools = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../..")
        .canonicalize()
        .unwrap()
        .join(".fn4-tools")
        .canonicalize()
        .unwrap();
    assert!(root.starts_with(tools));
    root
}
/// The journals, snapshots and refusals the Node ledger gave for this identity.
fn oracle(temp: &Path) -> Value {
    node::rooted(&node::json("canonical-turns.json"), &temp.join("oracle"))
}
fn set(record: &mut Json, key: &str, value: Json) {
    let Json::Object(map) = record else { panic!("a journal line is an object") };
    map.insert(key.into(), value);
}
fn lines(journal: &str) -> Vec<Json> {
    journal.lines().map(|line| serde_json::from_str(line).unwrap()).collect()
}
/// Chains `records` after each other the way the ledger does: revision, previous
/// digest and the head each turn was reserved on.
fn journal(records: impl IntoIterator<Item = Json>, identity: &Identity) -> String {
    let named: Json = serde_json::from_str(&serde_json::to_string(identity).unwrap()).unwrap();
    let hash = canonical_turns::identity_hash(identity, Domains::Canonical).unwrap();
    let text = |s: String| Json::String(s.as_str().into());
    let (mut head, mut previous, mut out) = ((0, Json::Null), Json::Null, String::new());
    for (index, mut record) in records.into_iter().enumerate() {
        let revision = index + 1;
        set(&mut record, "rev", Json::Number(revision as f64));
        set(&mut record, "prevDigest", previous);
        set(&mut record, "identity", named.clone());
        set(&mut record, "identityHash", text(hash.clone()));
        let kind = record.get("type").text().unwrap();
        if head.0 > 0 && (kind == "reserved" || kind == "accepted") {
            let mark = format!("ctv1:{}:{}", head.0, head.1.text().unwrap());
            set(&mut record, "baseRevision", Json::Number(head.0 as f64));
            set(&mut record, "baseDigest", head.1.clone());
            set(&mut record, if kind == "reserved" { "baseWatermark" } else { "parentWatermark" }, text(mark));
        }
        if let Json::Object(map) = &mut record {
            map.shift_remove(&JsString::from("digest"));
        }
        previous = text(canonical_turns::record_digest(&record, Domains::Canonical));
        set(&mut record, "digest", previous.clone());
        if kind == "accepted" {
            head = (revision, previous.clone());
        }
        out.push_str(&canonical_turns::stable_json(&record));
        out.push('\n');
    }
    out
}
/// The Node ledger's 1,202-turn journal: the frozen one up to its second answer,
/// then that turn 1,200 times under new names.
fn large_journal(canonical: &str, identity: &Identity) -> String {
    let rows = lines(canonical);
    let turn = |index: usize| {
        rows[6..8].iter().map(move |row| {
            let mut row: Json = serde_json::from_str(
                &row.stringify(false)
                    .replace("\"r3\"", &format!("\"large-r-{index}\""))
                    .replace("\"d3\"", &format!("\"large-d-{index}\""))
                    .replace("\"t3\"", &format!("\"large-t-{index}\""))
                    .replace("run3", &format!("large-run-{index}")),
            )
            .unwrap();
            if row.get("type").eq("accepted") {
                let hashes = canonical_turns::build_hashes(
                    row.get("userMessage"),
                    row.get("assistantMessage"),
                    row.get("replayFacts"),
                )
                .unwrap();
                set(&mut row, "hashes", hashes);
            }
            row
        })
    };
    journal(rows[..8].iter().cloned().chain((0..1200).flat_map(turn)), identity)
}
#[test]
fn journal_hash_state_and_errors_match_actual_ts() {
    let temp = tempfile::tempdir_in(owned()).unwrap();
    let fixture = oracle(temp.path());
    let identity: Identity = serde_json::from_value(fixture["identity"].clone()).unwrap();
    assert_eq!(
        canonical_turns::identity_hash(&identity, Domains::Canonical).unwrap(),
        fixture["identityHash"].as_str().unwrap()
    );
    assert_eq!(
        canonical_turns::identity_hash(&identity, Domains::Legacy).unwrap(),
        fixture["legacyIdentityHash"].as_str().unwrap()
    );
    let expected_root = temp.path().join("oracle");
    assert_eq!(
        serde_json::to_value(
            canonical_turns::paths(&expected_root, &identity, Domains::Canonical).unwrap()
        )
        .unwrap(),
        fixture["canonicalPath"]
    );
    assert_eq!(
        serde_json::to_value(
            canonical_turns::paths(&expected_root, &identity, Domains::Legacy).unwrap()
        )
        .unwrap(),
        fixture["legacyPath"]
    );
    for case in fixture["cases"].as_array().unwrap() {
        let domains = if case["domains"] == "legacy" {
            Domains::Legacy
        } else {
            Domains::Canonical
        };
        let parsed = canonical_turns::parse_journal(
            case["bytes"].as_str().unwrap().as_bytes(),
            &identity,
            domains,
            Limits::default(),
        );
        if let Some(expected) = case["error"].as_object() {
            let error = parsed.err().expect("TS refused this fixture");
            assert_eq!(
                error.code,
                expected["code"].as_str().unwrap(),
                "{}",
                case["name"]
            );
            assert_eq!(
                error.message,
                expected["message"].as_str().unwrap(),
                "{}",
                case["name"]
            );
        } else {
            let journal = parsed.unwrap_or_else(|e| panic!("{}: {e}", case["name"]));
            assert_eq!(
                String::from_utf8(journal.stable_bytes.clone()).unwrap(),
                case["stableBytes"].as_str().unwrap(),
                "{}",
                case["name"]
            );
            assert_eq!(
                canonical_turns::stable_json(&journal.snapshot()),
                canonical_turns::stable_json(
                    &serde_json::from_str::<Json>(case["snapshotRaw"].as_str().unwrap()).unwrap()
                ),
                "{}",
                case["name"]
            );
        }
    }
}
#[test]
fn stable_json_keeps_utf16_and_node_number_and_integer_key_semantics() {
    let temp = tempfile::tempdir_in(owned()).unwrap();
    let fixture = oracle(temp.path());
    for input in fixture["stable"].as_array().unwrap() {
        let value: Json = serde_json::from_str(input["raw"].as_str().unwrap()).unwrap();
        assert_eq!(
            canonical_turns::stable_json(&value),
            input["stable"].as_str().unwrap()
        );
        assert_eq!(
            canonical_turns::sha_json(&value),
            input["sha256"].as_str().unwrap()
        );
    }
    for sample in fixture["identitySamples"].as_array().unwrap() {
        let identity: Identity = serde_json::from_str(sample["raw"].as_str().unwrap()).unwrap();
        for (domains, key) in [
            (Domains::Canonical, "canonical"),
            (Domains::Legacy, "legacy"),
        ] {
            let actual =
                canonical_turns::paths(&temp.path().join("oracle"), &identity, domains).unwrap();
            assert_eq!(serde_json::to_value(actual).unwrap(), sample[key]);
        }
    }
}
#[test]
fn automatic_legacy_migration_is_additive_exact_and_never_repairs_a_current_torn_tail() {
    let temp = tempfile::tempdir_in(owned()).unwrap();
    let fixture = oracle(temp.path());
    let identity: Identity = serde_json::from_value(fixture["identity"].clone()).unwrap();
    let root = temp.path().join("native");
    std::fs::create_dir_all(&root).unwrap();
    let legacy = canonical_turns::paths(&root, &identity, Domains::Legacy).unwrap();
    std::fs::create_dir_all(legacy.ledger_file.parent().unwrap()).unwrap();
    std::fs::write(&legacy.ledger_file, fixture["legacy"].as_str().unwrap()).unwrap();
    let result = canonical_turns::read_at(&root, &identity, Limits::default()).unwrap();
    let canonical = canonical_turns::paths(&root, &identity, Domains::Canonical).unwrap();
    assert_eq!(
        std::fs::read_to_string(&canonical.ledger_file).unwrap(),
        fixture["migrated"].as_str().unwrap()
    );
    assert_eq!(
        std::fs::read_to_string(&legacy.ledger_file).unwrap(),
        fixture["legacy"].as_str().unwrap()
    );
    assert!(result.snapshot.is_some());
    let eof = fixture["migrated"].as_str().unwrap().trim_end();
    std::fs::write(&canonical.ledger_file, eof).unwrap();
    let eof_result = canonical_turns::read_at(&root, &identity, Limits::default()).unwrap();
    assert_eq!(
        eof_result.version,
        format!("sha256:{}", canonical_turns::hash_bytes(eof.as_bytes()))
    );
    assert_eq!(
        eof_result
            .snapshot
            .as_ref()
            .unwrap()
            .get("journalRevision")
            .number(),
        Some(9.0)
    );
    assert!(eof_result
        .snapshot
        .as_ref()
        .unwrap()
        .get("repairedTornTail")
        .bool());
    assert_eq!(
        eof_result.evidence().get("state").text().as_deref(),
        Some("unavailable")
    );
    assert_eq!(
        std::fs::read_to_string(&canonical.ledger_file).unwrap(),
        eof
    );
    let torn = format!("{}{{\"v\":", fixture["migrated"].as_str().unwrap());
    std::fs::write(&canonical.ledger_file, &torn).unwrap();
    let result = canonical_turns::read_at(&root, &identity, Limits::default()).unwrap();
    assert_eq!(
        result.evidence().get("state").text().as_deref(),
        Some("unavailable")
    );
    assert_eq!(
        std::fs::read_to_string(&canonical.ledger_file).unwrap(),
        torn
    );
}

#[test]
fn empty_read_is_pure_and_foreign_branch_anchor_is_unchanged_by_migration() {
    let temp = tempfile::tempdir_in(owned()).unwrap();
    let fixture = oracle(temp.path());
    let identity: Identity = serde_json::from_value(fixture["identity"].clone()).unwrap();
    let root = temp.path().join("empty-native");
    let result = canonical_turns::read_at(&root, &identity, Limits::default()).unwrap();
    assert!(result.snapshot.is_none());
    assert_eq!(result.version, "absent");
    assert!(!root.exists());
    std::fs::create_dir_all(&root).unwrap();
    let legacy = canonical_turns::paths(&root, &identity, Domains::Legacy).unwrap();
    std::fs::create_dir_all(legacy.ledger_file.parent().unwrap()).unwrap();
    std::fs::write(
        &legacy.ledger_file,
        fixture["branchLegacy"].as_str().unwrap(),
    )
    .unwrap();
    let result = canonical_turns::read_at(&root, &identity, Limits::default()).unwrap();
    let snapshot = result.snapshot.unwrap();
    let expected: Json =
        serde_json::from_str(&serde_json::to_string(&fixture["branchAnchor"]).unwrap()).unwrap();
    assert_eq!(
        canonical_turns::stable_json(snapshot.get("branchAnchor")),
        canonical_turns::stable_json(&expected)
    );
    let path = canonical_turns::paths(&root, &identity, Domains::Canonical).unwrap();
    assert_eq!(
        std::fs::read_to_string(path.ledger_file).unwrap(),
        fixture["branchMigrated"].as_str().unwrap()
    );
}
#[test]
fn malformed_legacy_and_explicit_limits_never_publish_partial_evidence() {
    let temp = tempfile::tempdir_in(owned()).unwrap();
    let fixture = oracle(temp.path());
    let identity: Identity = serde_json::from_value(fixture["identity"].clone()).unwrap();
    let root = temp.path().join("native-refusal");
    std::fs::create_dir_all(&root).unwrap();
    let legacy = canonical_turns::paths(&root, &identity, Domains::Legacy).unwrap();
    let current = canonical_turns::paths(&root, &identity, Domains::Canonical).unwrap();
    std::fs::create_dir_all(legacy.ledger_file.parent().unwrap()).unwrap();
    let corrupt = fixture["legacy"]
        .as_str()
        .unwrap()
        .replace("Reply run1", "tampered run1");
    std::fs::write(&legacy.ledger_file, &corrupt).unwrap();
    assert!(canonical_turns::read_at(&root, &identity, Limits::default()).is_err());
    assert!(!current.ledger_file.exists());
    assert_eq!(
        std::fs::read_to_string(&legacy.ledger_file).unwrap(),
        corrupt
    );
    std::fs::write(&legacy.ledger_file, fixture["legacy"].as_str().unwrap()).unwrap();
    let limits = Limits {
        max_records: Some(2),
        ..Limits::default()
    };
    assert_eq!(
        canonical_turns::read_at(&root, &identity, limits)
            .err()
            .unwrap()
            .code,
        "canonical_ledger_resource_limit"
    );
    assert!(!current.ledger_file.exists());
    let limits = Limits {
        max_line_bytes: Some(64),
        ..Limits::default()
    };
    assert!(canonical_turns::read_at(&root, &identity, limits).is_err());
    assert!(!current.ledger_file.exists());
}
#[test]
fn concurrent_and_zero_byte_migration_never_clobber_an_existing_current_journal() {
    let temp = tempfile::tempdir_in(owned()).unwrap();
    let fixture = oracle(temp.path());
    let identity: Identity = serde_json::from_value(fixture["identity"].clone()).unwrap();
    let root = temp.path().join("native-race");
    std::fs::create_dir_all(&root).unwrap();
    let legacy = canonical_turns::paths(&root, &identity, Domains::Legacy).unwrap();
    let current = canonical_turns::paths(&root, &identity, Domains::Canonical).unwrap();
    std::fs::create_dir_all(legacy.ledger_file.parent().unwrap()).unwrap();
    std::fs::create_dir_all(current.ledger_file.parent().unwrap()).unwrap();
    std::fs::write(&legacy.ledger_file, fixture["legacy"].as_str().unwrap()).unwrap();
    std::fs::write(&current.ledger_file, b"").unwrap();
    let mut threads = Vec::new();
    for _ in 0..6 {
        let root = root.clone();
        let identity = identity.clone();
        threads.push(std::thread::spawn(move || {
            canonical_turns::publish_legacy(&root, &identity, Limits::default()).unwrap()
        }));
    }
    for thread in threads {
        thread.join().unwrap();
    }
    assert_eq!(
        std::fs::read_to_string(&current.ledger_file).unwrap(),
        fixture["migrated"].as_str().unwrap()
    );
    std::fs::write(&current.ledger_file, fixture["canonical"].as_str().unwrap()).unwrap();
    canonical_turns::publish_legacy(&root, &identity, Limits::default()).unwrap();
    assert_eq!(
        std::fs::read_to_string(current.ledger_file).unwrap(),
        fixture["canonical"].as_str().unwrap()
    );
}

#[test]
fn streaming_read_keeps_more_than_1000_turns_and_a_fresh_process_reopens_exact_version() {
    if let Some(input) = std::env::var_os("FN4_CANONICAL_PROBE") {
        let path = PathBuf::from(input).canonicalize().unwrap();
        assert!(path.starts_with(owned()));
        let input: Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        let identity: Identity = serde_json::from_value(input["identity"].clone()).unwrap();
        let root = PathBuf::from(input["root"].as_str().unwrap());
        assert!(root.starts_with(owned()));
        let result = canonical_turns::read_at(&root, &identity, Limits::default()).unwrap();
        assert_eq!(result.version, input["version"].as_str().unwrap());
        assert_eq!(
            result.snapshot.unwrap().get("acceptedTurns").array().len(),
            1202
        );
        return;
    }
    let temp = tempfile::tempdir_in(owned()).unwrap();
    let fixture = oracle(temp.path());
    let identity: Identity = serde_json::from_value(fixture["identity"].clone()).unwrap();
    let root = temp.path().join("native-large");
    std::fs::create_dir_all(&root).unwrap();
    let path = canonical_turns::paths(&root, &identity, Domains::Canonical).unwrap();
    std::fs::create_dir_all(path.ledger_file.parent().unwrap()).unwrap();
    let bytes = large_journal(fixture["canonical"].as_str().unwrap(), &identity);
    assert_eq!(node::sha256(&bytes), fixture["large"]["canonicalSha256"].as_str().unwrap());
    std::fs::write(&path.ledger_file, &bytes).unwrap();
    let result = canonical_turns::read_at(&root, &identity, Limits::default()).unwrap();
    assert_eq!(
        result.version,
        format!("sha256:{}", canonical_turns::hash_bytes(bytes.as_bytes()))
    );
    assert_eq!(
        result
            .snapshot
            .as_ref()
            .unwrap()
            .get("acceptedTurns")
            .array()
            .len(),
        1202
    );
    assert_eq!(
        node::sha256(&canonical_turns::stable_json(result.snapshot.as_ref().unwrap())),
        fixture["large"]["snapshotSha256"].as_str().unwrap()
    );
    let probe = temp.path().join("probe.json");
    std::fs::write(
        &probe,
        serde_json::to_vec(
            &json!({"root":root,"identity":fixture["identity"],"version":result.version}),
        )
        .unwrap(),
    )
    .unwrap();
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "streaming_read_keeps_more_than_1000_turns_and_a_fresh_process_reopens_exact_version",
        ])
        .env("FN4_CANONICAL_PROBE", &probe)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(std::fs::read_to_string(path.ledger_file).unwrap(), bytes);
}

#[test]
fn context_profile_scope_reads_context_os_and_never_the_wrong_sibling_ledger() {
    use codevalanche_conversations::{Context, ProjectsContext};
    use codevalanche_projects::registry;
    use std::collections::BTreeMap;
    let temp = tempfile::tempdir_in(owned()).unwrap();
    let ctx = Context::new(ProjectsContext {
        storage_root: temp.path().join("storage"),
        profile_dir: temp.path().join("profile"),
        home_dir: temp.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: "2026-10-29T00:00:00.000Z".into(),
        authorization: None,
    });
    let workspace = registry::handle(
        &ctx.projects,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name":"Canonical scope fixture"}),
    )
    .unwrap();
    let wid = workspace["workspace"]["id"].as_str().unwrap();
    let cid = "scope-conversation";
    let identity = Identity {
        tenant_id: ctx.projects.tenant_id.as_str().into(),
        workspace_id: wid.into(),
        conversation_id: cid.into(),
    };
    let root = ctx.projects.profile_dir.join("context-os");
    let canonical = journal(lines(oracle(temp.path())["canonical"].as_str().unwrap()), &identity);
    let correct = canonical_turns::paths(&root, &identity, Domains::Canonical).unwrap();
    std::fs::create_dir_all(correct.ledger_file.parent().unwrap()).unwrap();
    std::fs::write(&correct.ledger_file, &canonical).unwrap();
    let wrong =
        canonical_turns::paths(&ctx.projects.profile_dir, &identity, Domains::Canonical).unwrap();
    std::fs::create_dir_all(wrong.ledger_file.parent().unwrap()).unwrap();
    let wrong_bytes = format!(
        "{}\n",
        canonical.lines().next().unwrap()
    );
    std::fs::write(&wrong.ledger_file, &wrong_bytes).unwrap();
    let result = canonical_turns::read_existing(&ctx, wid, cid).unwrap();
    assert_eq!(
        result.snapshot.unwrap().get("journalRevision").number(),
        Some(9.0)
    );
    assert_eq!(
        std::fs::read_to_string(wrong.ledger_file).unwrap(),
        wrong_bytes
    );
    std::fs::remove_file(&correct.ledger_file).unwrap();
    let mut denied = ctx.clone();
    denied.projects.owner_id = "other-user".into();
    assert_eq!(
        canonical_turns::read_existing(&denied, wid, cid)
            .err()
            .unwrap()
            .status,
        403
    );
    assert!(
        !correct.ledger_file.exists(),
        "authorization must precede canonical publication"
    );
}
