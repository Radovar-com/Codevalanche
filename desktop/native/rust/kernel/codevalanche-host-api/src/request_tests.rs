use super::*;

fn sample_requests() -> Vec<HostRequest> {
    vec![
        HostRequest::TextDiff {
            old: "a\nb\n".into(),
            new: "a\nc\n".into(),
            options: WireDiffPresentation::default(),
        },
        HostRequest::TextFormatPatch {
            old_path: "a/x.rs".into(),
            new_path: "b/x.rs".into(),
            old: "a\n".into(),
            new: "b\n".into(),
            options: WireDiffPresentation { context_lines: 1, ..WireDiffPresentation::default() },
        },
        HostRequest::TextApplyPatch {
            target: "a\n".into(),
            diff: "--- a\n+++ b\n".into(),
            max_fuzz_lines: 2,
            max_offset_lines: 10,
        },
        HostRequest::TextSearch {
            subject: "hello".into(),
            needle: WireNeedle::Literal { text: "ell".into(), case_insensitive: false },
            max_matches: Some(5),
            whole_word: false,
        },
        HostRequest::TextApplyEdits {
            subject: "hello".into(),
            edits: vec![WireTextEdit {
                start: 1,
                end: 4,
                expected: "ell".into(),
                replacement: "ipp".into(),
            }],
        },
        // Both patch-target shapes are in the corpus. The in-memory one was
        // missing until the file-reading one arrived, which meant nothing
        // asserted that `old_string` reaches the wire as `oldString` --
        // the exact field-renaming trap the note above this enum records,
        // and the one that once turned a search cap into no cap at all.
        HostRequest::TextResolvePatchTarget {
            subject: "alpha\n".into(),
            old_string: "alpha".into(),
            new_string: "beta".into(),
            exact_only: true,
        },
        HostRequest::TextResolvePatchTargetInFile {
            root: PathBuf::from("/w"),
            path: "src/a.rs".into(),
            expected_sha256: "0".repeat(64),
            prior_splices: vec![PriorSplice {
                utf16_start: 2,
                utf16_end: 7,
                replacement: "gamma".into(),
            }],
            old_string: "alpha".into(),
            new_string: "beta".into(),
            exact_only: false,
        },
        HostRequest::TextReplace {
            subject: "hello".into(),
            needle: WireNeedle::Regex {
                pattern: "l+".into(),
                case_insensitive: false,
                multi_line: false,
            },
            replacement: "L".into(),
            occurrence: "onlyOne".into(),
            preview_only: true,
        },
        HostRequest::WorkspaceRead { root: PathBuf::from("/w"), path: "src/a.rs".into() },
        HostRequest::WorkspaceStat { root: PathBuf::from("/w"), path: "src/a.rs".into() },
        HostRequest::WorkspacePlan {
            root: PathBuf::from("/w"),
            batch: serde_json::json!({ "batchId": "b1" }),
            policy: Some(serde_json::json!({ "revision": 1 })),
        },
        HostRequest::WorkspaceEvaluatePolicy {
            policy: serde_json::json!({}),
            paths: vec!["a".into(), "b".into()],
            access: "write".into(),
        },
        HostRequest::WorkspaceApply {
            root: PathBuf::from("/w"),
            batch: serde_json::json!({ "batchId": "b1" }),
            now_ms: 1,
        },
        HostRequest::WorkspaceRecover {
            root: PathBuf::from("/w"),
            state_dir: PathBuf::from("/w/.creator"),
            now_ms: 1,
        },
        HostRequest::FsBorrowOffer { offer: serde_json::json!({ "operationId": "borrow-1" }) },
        HostRequest::FsBorrowCommit {
            operation_id: "borrow-1".into(),
            request_sha256: "1".repeat(64),
        },
        HostRequest::FsLocalPrefixCacheCommit(WireLocalPrefixCacheCommit {
            resource: "local-prefix-cache".into(),
            operation_id: "cache-1".into(),
            request_lease_id: "lease-1".into(),
            request_lease_digest: "2".repeat(64),
            cache_root: PathBuf::from("/cache"),
            cache_root_identity_sha256: "3".repeat(64),
            cache_namespace_sha256: "4".repeat(64),
            slot_id: 0,
            affinity_sha256: "5".repeat(64),
            slot_identity_before_sha256: None,
            pending_filename: "affinity.publication.pending".into(),
            final_filename: "affinity.publication.slot".into(),
            publication_id: "6".repeat(32),
            save_bytes: 12,
            save_sha256: "7".repeat(64),
            index_filename: "index.json".into(),
            index_pending_filename: "index.pending".into(),
            index_before_sha256: None,
            index_after_sha256: "8".repeat(64),
            index_document_base64: "e30=".into(),
            entry_count_after: 1,
            total_bytes_after: 12,
            delete_targets: vec![WirePrefixCacheDeleteTarget {
                filename: "old.slot".into(),
                identity_sha256: "9".repeat(64),
                size_bytes: 4,
                sha256: "a".repeat(64),
            }],
            max_entries: 8,
            file_upper_bound_bytes: 1024,
            total_upper_bound_bytes: 4096,
        }),
        HostRequest::FsWriteAtomic {
            path: PathBuf::from("/w/state.json"),
            content: "e30K".into(),
            encoding: "base64".into(),
            retain_staging: false,
        },
        HostRequest::FsSweepAtomicTemps { root: PathBuf::from("/w"), stale_before_ms: 1 },
        HostRequest::FsLockTryAcquire {
            path: PathBuf::from("/w/state.json.lock"),
            stale_ms: 30_000,
            now_ms: 1,
        },
        HostRequest::FsLockHeartbeat { lease_id: "lease-1".into(), now_ms: 2 },
        HostRequest::FsLockRelease { lease_id: "lease-1".into() },
        HostRequest::CliQualify {
            input: serde_json::json!({
                "platform": "linux",
                "env": { "PATH": "/usr/bin" },
                "processExecPath": "/usr/bin/node",
                "searchedAt": "2026-08-17T00:00:00.000Z",
                "nowMs": 1,
                "spec": {}
            }),
        },
        HostRequest::IndexWalk {
            root: PathBuf::from("/w"),
            ignore: vec!["target/".into()],
            max_entries: Some(10),
            hash_content: true,
        },
        HostRequest::IndexRefresh {
            root: PathBuf::from("/w"),
            catalog: serde_json::json!({ "entries": [] }),
        },
        HostRequest::IndexGrep {
            root: PathBuf::from("/w"),
            needle: WireNeedle::Literal { text: "todo".into(), case_insensitive: false },
            include: vec!["**/*.rs".into()],
            exclude: vec![],
            max_matches: None,
            max_matches_per_file: None,
            whole_word: false,
            use_workspace_ignore_files: false,
        },
        HostRequest::IndexConversationSearch {
            messages: vec![WireConversationSearchMessage {
                id: "message-1".into(),
                conversation_id: "conversation-1".into(),
                role: "user".into(),
                created_at: "2026-01-01T00:00:00.000Z".into(),
                title: "Prompt".into(),
                body: "needle in the body".into(),
            }],
            query: "needle".into(),
            offset: 0,
            limit: 50,
        },
        HostRequest::IndexSymbols { root: PathBuf::from("/w"), path: None },
    ]
}

#[test]
fn every_request_round_trips_through_json() {
    for request in sample_requests() {
        let json = serde_json::to_string(&request).expect("serialize");
        let back: HostRequest = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(back, request, "round trip failed for {}", request.label());
    }
}

#[test]
fn struct_variant_fields_travel_as_camel_case() {
    // The regression this pins: `rename_all` renames variants, not the fields
    // inside them. When those fields serialized as snake_case the client sent
    // camelCase, serde filled in defaults, and a search cap silently became
    // no cap. Asserting the literal key spelling is the cheapest guard.
    for request in sample_requests() {
        let json = serde_json::to_string(&request).expect("serialize");
        assert!(!json.contains("_\""), "{} serialized a snake_case key: {json}", request.label());
        assert!(!json.contains("_\":"), "{} serialized a snake_case key: {json}", request.label());
    }
    let capped = HostRequest::TextSearch {
        subject: "x".into(),
        needle: WireNeedle::Literal { text: "x".into(), case_insensitive: true },
        max_matches: Some(3),
        whole_word: true,
    };
    let json = serde_json::to_string(&capped).expect("serialize");
    assert!(json.contains("\"maxMatches\":3"), "{json}");
    assert!(json.contains("\"wholeWord\":true"), "{json}");
    let regex = HostRequest::TextSearch {
        subject: "x".into(),
        needle: WireNeedle::Regex {
            pattern: "x".into(),
            case_insensitive: true,
            multi_line: false,
        },
        max_matches: None,
        whole_word: false,
    };
    let json = serde_json::to_string(&regex).expect("serialize");
    assert!(json.contains("\"caseInsensitive\":true"), "{json}");
    assert!(json.contains("\"multiLine\":false"), "{json}");
}

#[test]
fn the_file_shaped_patch_target_names_its_fields_the_way_the_client_spells_them() {
    // Asserted literally, not just "contains no snake_case key". A field the
    // client spells differently arrives as its serde default, and the
    // default for `expected_sha256` is the empty string -- which would turn
    // the mandatory digest check into a check against nothing. That is the
    // one field here whose silent default is a safety property lost.
    let json = serde_json::to_string(&HostRequest::TextResolvePatchTargetInFile {
        root: PathBuf::from("/w"),
        path: "src/a.rs".into(),
        expected_sha256: "ab".repeat(32),
        prior_splices: vec![PriorSplice { utf16_start: 1, utf16_end: 4, replacement: "x".into() }],
        old_string: "alpha".into(),
        new_string: "beta".into(),
        exact_only: true,
    })
    .expect("serialize");
    assert!(json.contains("\"type\":\"textResolvePatchTargetInFile\""), "{json}");
    assert!(json.contains("\"expectedSha256\":\"ababab"), "{json}");
    assert!(json.contains("\"oldString\":\"alpha\""), "{json}");
    assert!(json.contains("\"newString\":\"beta\""), "{json}");
    assert!(json.contains("\"exactOnly\":true"), "{json}");
    // The nested struct's OWN spelling, asserted literally. `rename_all` on
    // the enum renames variants and `rename_all_fields` renames the fields
    // directly inside them -- neither reaches into `PriorSplice`, which
    // carries its own attribute. Spelled `utf16_start` on the wire, the
    // splice would fail to parse and the whole request with it, which is at
    // least loud; spelled right here, it is checked rather than hoped for.
    assert!(json.contains("\"priorSplices\":[{"), "{json}");
    assert!(json.contains("\"utf16Start\":1"), "{json}");
    assert!(json.contains("\"utf16End\":4"), "{json}");
    assert!(json.contains("\"replacement\":\"x\""), "{json}");
}

#[test]
fn a_request_with_no_prior_splices_parses_into_an_empty_list() {
    // Every caller that predates splices omits the field, and must keep
    // meaning "resolve against the file exactly as it is on disk".
    let json = r#"{"type":"textResolvePatchTargetInFile","root":"/w","path":"a.txt",
            "expectedSha256":"00","oldString":"alpha","newString":"beta"}"#;
    match serde_json::from_str::<HostRequest>(json).expect("deserialize") {
        HostRequest::TextResolvePatchTargetInFile { prior_splices, .. } => {
            assert!(prior_splices.is_empty())
        }
        other => panic!("unexpected {other:?}"),
    }
}

#[test]
fn a_splice_carrying_anything_this_build_does_not_know_fails_to_parse() {
    // `deny_unknown_fields`, proved rather than asserted in a comment: the
    // splice below is otherwise COMPLETE and valid, so nothing except that
    // attribute can refuse it. Without the attribute serde would drop the
    // extra member in silence -- and the day a future build adds a member
    // that changes what a splice MEANS, an older host would apply the
    // splice while ignoring the part that qualified it.
    let complete = r#"{"type":"textResolvePatchTargetInFile","root":"/w","path":"a.txt",
            "expectedSha256":"00","oldString":"alpha","newString":"beta",
            "priorSplices":[{"utf16Start":0,"utf16End":1,"replacement":"x"}]}"#;
    assert!(
        serde_json::from_str::<HostRequest>(complete).is_ok(),
        "the fixture must parse when nothing is wrong with it, or the case below proves nothing"
    );
    let with_a_stranger = r#"{"type":"textResolvePatchTargetInFile","root":"/w","path":"a.txt",
            "expectedSha256":"00","oldString":"alpha","newString":"beta",
            "priorSplices":[{"utf16Start":0,"utf16End":1,"replacement":"x","coordinates":"bytes"}]}"#;
    assert!(serde_json::from_str::<HostRequest>(with_a_stranger).is_err());
}

#[test]
fn a_splice_offset_has_no_default_to_fall_back_to() {
    // Separate from the case above, and refused for a different reason: a
    // missing member. An offset that arrived as zero would rebuild a
    // document the caller is not holding, and the resolution returned
    // against it would splice cleanly into the wrong region.
    let json = r#"{"type":"textResolvePatchTargetInFile","root":"/w","path":"a.txt",
            "expectedSha256":"00","oldString":"alpha","newString":"beta",
            "priorSplices":[{"utf16End":1,"replacement":"x"}]}"#;
    assert!(serde_json::from_str::<HostRequest>(json).is_err());
}

#[test]
fn an_absent_digest_does_not_deserialize_into_a_request() {
    // There is no `#[serde(default)]` on `expected_sha256` on purpose: a
    // caller that forgets it must fail to parse, loudly, rather than be
    // served a resolution against a document nobody vouched for.
    let json = r#"{"type":"textResolvePatchTargetInFile","root":"/w","path":"a.txt",
            "oldString":"alpha","newString":"beta"}"#;
    assert!(serde_json::from_str::<HostRequest>(json).is_err());
}

#[test]
fn every_variant_has_a_distinct_label() {
    let labels: Vec<&str> = sample_requests().iter().map(HostRequest::label).collect();
    let mut sorted = labels.clone();
    sorted.sort_unstable();
    sorted.dedup();
    assert_eq!(sorted.len(), labels.len(), "labels must be unique: {labels:?}");
}

#[test]
fn text_apply_edits_uses_exact_byte_fields_on_the_wire() {
    let request = HostRequest::TextApplyEdits {
        subject: "abc".into(),
        edits: vec![WireTextEdit {
            start: 0,
            end: 1,
            expected: "a".into(),
            replacement: "z".into(),
        }],
    };
    let json = serde_json::to_string(&request).expect("serialize");
    assert!(json.contains("\"type\":\"textApplyEdits\""), "{json}");
    assert!(json.contains("\"expected\":\"a\""), "{json}");
    assert_eq!(serde_json::from_str::<HostRequest>(&json).expect("deserialize"), request);
}

#[test]
fn the_envelope_flattens_so_the_wire_stays_one_object() {
    let envelope = HostRequestFrame {
        id: RequestId(7),
        request: HostRequest::WorkspaceStat { root: PathBuf::from("/d"), path: "a.txt".into() },
    };
    let json = serde_json::to_string(&envelope).expect("serialize");
    assert!(json.contains("\"id\":7"), "{json}");
    assert!(json.contains("\"type\":\"workspaceStat\""), "{json}");
    assert!(!json.contains("\"request\""), "the request must be flattened: {json}");
    let back: HostRequestFrame = serde_json::from_str(&json).expect("deserialize");
    assert_eq!(back, envelope);
}

#[test]
fn an_unknown_request_type_fails_to_parse_rather_than_defaulting() {
    let json = r#"{"type":"workspaceObliterate","root":"/w"}"#;
    assert!(serde_json::from_str::<HostRequest>(json).is_err());
}

#[test]
fn local_prefix_cache_commit_is_strict_and_has_no_self_digest() {
    let request = sample_requests()
        .into_iter()
        .find(|request| matches!(request, HostRequest::FsLocalPrefixCacheCommit(_)))
        .expect("cache request");
    let json = serde_json::to_string(&request).expect("serialize");
    assert!(json.contains("\"type\":\"fsLocalPrefixCacheCommit\""), "{json}");
    assert!(json.contains("\"requestLeaseDigest\":\"2222"), "{json}");
    assert!(json.contains("\"deleteTargets\":[{"), "{json}");
    assert!(!json.contains("operationSha256"), "the request digest must remain external: {json}");
    assert!(!json.contains("requestSha256"), "the request digest must remain external: {json}");

    let mut unknown_top: serde_json::Value = serde_json::from_str(&json).expect("json");
    unknown_top["futureMeaning"] = serde_json::json!(true);
    assert!(serde_json::from_value::<HostRequest>(unknown_top).is_err());

    let mut unknown_target: serde_json::Value = serde_json::from_str(&json).expect("json");
    unknown_target["deleteTargets"][0]["futureMeaning"] = serde_json::json!(true);
    assert!(serde_json::from_value::<HostRequest>(unknown_target).is_err());
}

#[test]
fn exactly_the_effectful_requests_are_marked_mutating() {
    let mutating: Vec<&str> = sample_requests()
        .iter()
        .filter(|request| request.is_mutating())
        .map(|request| request.label())
        .collect();
    assert_eq!(
        mutating,
        vec![
            "workspace.apply",
            "workspace.recover",
            "fs.borrowOffer",
            "fs.borrowCommit",
            "fs.localPrefixCacheCommit",
            "fs.writeAtomic",
            "fs.sweepAtomicTemps",
            "fs.lockTryAcquire",
            "fs.lockHeartbeat",
            "fs.lockRelease",
        ]
    );
}

#[test]
fn diff_options_default_to_three_context_lines_and_no_normalization() {
    let options = WireDiffPresentation::default();
    assert_eq!(options.context_lines, 3);
    assert!(!options.ignore_trailing_whitespace);
    assert!(!options.ignore_whitespace_runs);
    assert!(!options.ignore_ascii_case);
    assert!(!options.patience);
    // Omitted from JSON entirely, the default must still apply.
    let json = r#"{"type":"textDiff","old":"a","new":"b"}"#;
    let parsed: HostRequest = serde_json::from_str(json).expect("deserialize");
    match parsed {
        HostRequest::TextDiff { options, .. } => {
            assert_eq!(options, WireDiffPresentation::default())
        }
        other => panic!("unexpected {other:?}"),
    }
}

#[test]
fn studio_app_ui_state_wire_requests_preserve_raw_body_and_effects() {
    let read: HostRequest = serde_json::from_value(serde_json::json!({
        "type": "studioAppUiStateRead", "tenantRoot": "/tmp/tenant", "tenantIdUnits": [116, 101, 110, 97, 110, 116],
        "userIdUnits": [0xD800], "now": "2026-10-26T00:00:00.000Z"
    })).expect("read wire DTO");
    assert_eq!(read.label(), "studioAppUiState.read");
    assert!(!read.is_mutating());
    assert_eq!(crate::required_capability(&read), crate::KernelCapability::WorkspaceRead);
    let body = r#"{"panel":"\ud800"}"#;
    let write: HostRequest = serde_json::from_value(serde_json::json!({
        "type": "studioAppUiStateWrite", "tenantRoot": "/tmp/tenant", "tenantIdUnits": [116, 101, 110, 97, 110, 116],
        "userIdUnits": [0xD800], "now": "2026-10-26T00:00:00.000Z", "body": body
    })).expect("write wire DTO");
    assert_eq!(write.label(), "studioAppUiState.write");
    assert!(write.is_mutating());
    assert_eq!(crate::required_capability(&write), crate::KernelCapability::WorkspaceWrite);
    assert_eq!(serde_json::to_value(write).unwrap()["body"], body);
}

#[test]
fn studio_app_ui_state_write_preserves_deferred_path_failures_and_defaults() {
    let base = serde_json::json!({
        "type": "studioAppUiStateWrite", "tenantRoot": "", "tenantIdUnits": [116],
        "userIdUnits": [117], "now": "2026-10-26T00:00:00.000Z", "body": "{"
    });
    let prior: HostRequest = serde_json::from_value(base.clone()).expect("prior write shape");
    let prior = serde_json::to_value(prior).unwrap();
    assert_eq!(prior["writePathEncodingInvalid"], false);
    let mut deferred = base;
    deferred["pathResolutionError"] = serde_json::json!("Tenant is not allowed.");
    deferred["writePathEncodingInvalid"] = serde_json::json!(true);
    let parsed: HostRequest = serde_json::from_value(deferred).expect("deferred write path state");
    let encoded = serde_json::to_value(parsed).unwrap();
    assert_eq!(encoded["pathResolutionError"], "Tenant is not allowed.");
    assert_eq!(encoded["writePathEncodingInvalid"], true);
}

#[test]
fn agent_turn_requests_use_the_existing_mutation_capability() {
    let value = serde_json::json!({"type":"workspaceTurn","root":"/workspace/example","stateBase":"/profile","action":"begin","turnId":"turn-1","nowMs":100});
    let request: HostRequest = serde_json::from_value(value).expect("agent turn request must be understood");
    assert_eq!(request.label(), "workspace.turn");
    assert!(request.is_mutating());
    assert_eq!(crate::required_capability(&request), crate::KernelCapability::WorkspaceWrite);
}

#[test]
fn agent_turn_handoff_retains_both_reviewed_turn_identities() {
    let value = serde_json::json!({"type":"workspaceTurn","root":"/workspace/example","stateBase":"/profile","action":"handoff","turnId":"next-turn","previousId":"previous-turn","ownerPid":42,"recoveryRequiresContainment":true,"nowMs":100});
    let request: HostRequest = serde_json::from_value(value).expect("handoff request must be understood");
    let encoded = serde_json::to_value(request).expect("handoff encodes");
    assert_eq!(encoded["previousId"], "previous-turn", "a handoff cannot substitute or drop the previous turn");
    assert_eq!(encoded["turnId"], "next-turn");
}

#[test]
fn agent_turn_custody_keeps_exact_binding_and_refuses_unknown_evidence_fields() {
    let custody = serde_json::json!({"turnId":"a".repeat(64),"binding":{"generation":"g","operationId":"op","runId":"run","requestSha256":"b".repeat(64)},"ticket":"ticket","kind":"guardian"});
    let mut value = serde_json::json!({"type":"workspaceTurn","root":"/workspace/example","stateBase":"/profile","action":"begin","turnId":"run","custodyRefs":[custody],"nowMs":100});
    let request: HostRequest = serde_json::from_value(value.clone()).expect("custody request");
    let encoded = serde_json::to_value(request).expect("custody encodes");
    assert_eq!(encoded["custodyRefs"], value["custodyRefs"]);
    value["custodyRefs"][0]["binding"]["ignoreProcessIdentity"] = serde_json::json!(true);
    assert!(serde_json::from_value::<HostRequest>(value).is_err(), "extra caller-defined evidence cannot be repaired into proof");
}

#[test]
fn desktop_migration_requests_round_trip_the_product_wire_shapes_and_effects() {
    for (wire, label, mutating) in [
        (serde_json::json!({ "type": "desktopFeatureFlagsRead", "flagsPath": null, "environmentOverride": "FLAG", "remotelyDisabled": false }), "desktopFeatureFlags.read", false),
        (serde_json::json!({ "type": "desktopFeatureFlagsWrite", "flagsPath": "/flags.json", "environmentOverride": null, "remotelyDisabled": true, "body": "{\"enabled\":true}" }), "desktopFeatureFlags.write", true),
        (serde_json::json!({ "type": "desktopThirdPartyNoticesRead", "cwd": "/app", "packagedResourcesPath": "/resources" }), "desktopThirdPartyNotices.read", false),
    ] {
        let request: HostRequest = serde_json::from_value(wire.clone()).expect("known request");
        assert_eq!(serde_json::to_value(&request).unwrap(), wire);
        assert_eq!(request.label(), label);
        assert_eq!(request.is_mutating(), mutating);
    }
    for resources in [None, Some(serde_json::Value::Null)] {
        let mut wire = serde_json::json!({ "type": "desktopThirdPartyNoticesRead", "cwd": "/app" });
        if let Some(value) = resources { wire["packagedResourcesPath"] = value; }
        assert!(serde_json::from_value::<HostRequest>(wire).is_ok());
    }
}

#[test]
fn studio_raw_response_is_an_optional_explicit_transport_opt_in() {
    for kind in ["studioAppUiStateRead", "studioAppUiStateWrite"] {
        let mut wire = serde_json::json!({ "type": kind, "tenantRoot": "/tmp/tenant", "tenantIdUnits": [116], "userIdUnits": [117], "now": "now", "body": "{}" });
        let legacy: HostRequest = serde_json::from_value(wire.clone()).unwrap();
        assert_eq!(serde_json::to_value(legacy).unwrap()["rawResponse"], false);
        wire["rawResponse"] = serde_json::json!(true);
        let opted: HostRequest = serde_json::from_value(wire).unwrap();
        assert_eq!(serde_json::to_value(opted).unwrap()["rawResponse"], true);
    }
}
