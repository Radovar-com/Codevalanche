use super::*;

pub(super) const ARTIFACT: &str = "lib/generated/contracts/host-api-selected/selected-operations.schema.json";

pub(super) fn branches() -> Vec<Branch> {
    let requests = [
        ("TextSearchBatch", "textSearchBatch"), ("TextApplyEdits", "textApplyEdits"), ("IndexGrep", "indexGrep"),
        ("WorkspaceRecover", "workspaceRecover"), ("WorkspaceTurn", "workspaceTurn"), ("FsBorrowCommit", "fsBorrowCommit"),
        ("FsWriteAtomic", "fsWriteAtomic"), ("FsSweepAtomicTemps", "fsSweepAtomicTemps"),
        ("FsLockTryAcquire", "fsLockTryAcquire"), ("FsLockHeartbeat", "fsLockHeartbeat"),
        ("FsLockRelease", "fsLockRelease"),
    ];
    let responses = [
        ("FileMatches", "fileMatches"), ("BorrowAccepted", "borrowAccepted"),
        ("AtomicWritten", "atomicWritten"), ("AtomicStaged", "atomicStaged"),
        ("AtomicTempsSwept", "atomicTempsSwept"), ("LockAcquired", "lockAcquired"),
        ("LockBusy", "lockBusy"), ("LockHeartbeat", "lockHeartbeat"), ("LockReleased", "lockReleased"),
    ];
    // Only names and tags are selected here: every property is derived from the original DTO.
    requests.into_iter().map(|(variant, tag)| Branch {
        name: Box::leak(format!("HostApi{variant}Request").into_boxed_str()),
        source: Box::leak(format!("HostRequest::{variant}").into_boxed_str()),
        tag: "type", value: tag, direction: "deserialize",
    }).chain(responses.into_iter().map(|(variant, tag)| Branch {
        name: Box::leak(format!("HostApi{variant}Response").into_boxed_str()),
        source: Box::leak(format!("HostResponse::{variant}").into_boxed_str()),
        tag: "result", value: tag, direction: "serialize",
    })).collect()
}

pub(super) fn export(request: &Value, response: &Value) -> Result<Value, String> {
    let mut definitions = BTreeMap::new();
    let mut roots = Map::new();
    for branch in branches() {
        extract(if branch.direction == "deserialize" { request } else { response }, &branch, &mut definitions)?;
        roots.insert(branch.name.into(), json!({
            "source": branch.source, "tag": branch.tag, "value": branch.value, "direction": branch.direction,
        }));
    }
    Ok(json!({
        "$schema": request["$schema"], "title": "CodevalancheHostApiSelectedOperationsContract",
        "x-codevalanche-export": {
            "format": "codevalanche.host-api-contract-export@1", "crate": "codevalanche-host-api",
            "hostApiVersion": HOST_API_VERSION, "schemaGenerator": "schemars 0.8.22 (draft-07, default settings)",
            "roots": roots,
        }, "definitions": definitions,
    }))
}

#[test]
fn shared_selected_fixture_records_the_real_serde_verdict() {
    let fixture: Value = serde_json::from_str(&std::fs::read_to_string(
        repo_root().join("tests/fixtures/contracts/host-api-selected-compat.json")
    ).expect("shared fixture")).expect("fixture JSON");
    let roots = branches();
    for case in fixture["cases"].as_array().expect("cases") {
        let direction = if case["direction"] == "request" { "deserialize" } else { "serialize" };
        let tag = if direction == "deserialize" { "type" } else { "result" };
        let branch = roots.iter().find(|branch| branch.direction == direction && case["json"][tag] == branch.value).expect("selected branch");
        assert_eq!(serde_accepts(branch, &case["json"]), case["serde"] == "accept", "{}", case["id"]);
    }
}

#[test]
fn selected_opaque_branches_are_refused_instead_of_claiming_generated_shape() {
    let (request, response) = derived_roots();
    for (source, tag, value, root) in [
        ("HostRequest::WorkspaceApply", "type", "workspaceApply", &request),
        ("HostRequest::FsBorrowOffer", "type", "fsBorrowOffer", &request),
        ("HostResponse::Replaced", "result", "replaced", &response),
        ("HostResponse::Recovered", "result", "recovered", &response),
        ("HostResponse::Applied", "result", "applied", &response),
        ("HostResponse::BorrowCommitted", "result", "borrowCommitted", &response),
    ] {
        let branch = Branch { name: "RefusedRoot", source, tag, value, direction: if tag == "type" { "deserialize" } else { "serialize" } };
        let error = extract(root, &branch, &mut BTreeMap::new()).expect_err(source);
        assert!(error.contains("opaque"), "{source}: {error}");
    }
}

#[test]
fn selected_operations_export_from_serde_and_probe_every_property() {
    let (request, response) = derived_roots();
    let document = export(&request, &response).expect("selected export");
    let mut checks = 0;
    for branch in branches() {
        checks += probe_serde_parity(&document, &branch).expect(branch.source);
    }
    assert!(checks >= 85, "only {checks} property probes");
    let exported = canonical(&document);
    assert_eq!(exported, canonical(&export(&request, &response).expect("second export")));
    if std::env::var("CODEVALANCHE_CONTRACT_SCHEMA_PROFILE").as_deref() == Ok("selected-operations") {
        if let Some(out) = std::env::var_os(OUT_ENV) {
            std::fs::write(out, exported).expect("write selected export");
            return;
        }
    }
    let committed = std::fs::read_to_string(repo_root().join(ARTIFACT)).expect("run generator --profile selected-operations");
    assert_eq!(committed, exported, "selected operations schema drift");
}
