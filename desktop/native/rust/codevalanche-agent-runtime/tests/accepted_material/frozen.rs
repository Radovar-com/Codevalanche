//! Replays tests/fixtures/fn3-agent-runtime/accepted-material-node.json: what became of a message's
//! files, from the proof before the agent starts to the proof that it got them.
use super::*;
#[path = "../../../../../../tests/support/frozen.rs"]
mod frozen;
use frozen::Frozen;

fn text(value: &Value) -> &str {
    value.as_str().unwrap()
}
fn recorded() -> Value {
    serde_json::from_str(include_str!("../../../../../../tests/fixtures/fn3-agent-runtime/accepted-material-node.json")).unwrap()
}

/// The digest of the accepted files: everything beside itself, their conversation included.
fn digest(snapshot: &Value) -> String {
    use sha2::Digest;
    let mut whole = snapshot.clone();
    whole.as_object_mut().unwrap().shift_remove("digest");
    format!("{:x}", sha2::Sha256::digest(whole.to_string()))
}
/// This fixture's own names, where the recording had others.
fn as_recorded(f: &Fixture, mode: &str, value: &Value) -> Value {
    let quoted = |path: &std::path::Path| serde_json::to_string(path.to_str().unwrap()).unwrap().trim_matches('"').to_owned();
    let text = value
        .to_string()
        .replace(&quoted(&f.root), &format!("$OWNED/{mode}"))
        // The agent is given the same folder on Windows with `/` between its parts.
        .replace(&f.root.to_str().unwrap().replace('\\', "/"), &format!("$OWNED/{mode}"))
        .replace(&f.scope.workspace_id, "workspace")
        .replace("run_fixture", "run-fixture")
        .replace("tool_fixture", "tool-fixture");
    serde_json::from_str(&text).unwrap()
}
/// The recorded delivery of the same two files, the picture handed over as a file.
fn as_file(delivered: &Value, mode: &str) -> Value {
    let mut case: Value = serde_json::from_str(&delivered.to_string().replace("$OWNED\\\\delivered", &format!("$OWNED/{mode}"))).unwrap();
    assert_eq!(case["files"][1]["kind"], "image");
    case["files"][1]["kind"] = json!("image-as-file");
    case
}
/// The recording was made on Windows.
fn forward(value: &Value) -> Value {
    serde_json::from_str(&value.to_string().replace("\\\\", "/")).unwrap()
}

#[test]
fn every_frozen_file_reaches_the_agent_with_the_same_proof() {
    let mut out = Frozen::default();
    let recorded = recorded();
    let cases = recorded["cases"].as_array().unwrap();
    for case in cases {
        let mode = text(&case["mode"]);
        // Different on purpose since 1.1.37: a picture for an agent that cannot see pictures, or of
        // which that is not known, was refused with the whole message. It is now delivered as a file.
        let refused_before = matches!(mode, "image-unknown" | "image-unsupported");
        if refused_before {
            assert_eq!(case["result"]["error"]["code"], format!("attachment_{}", mode.replace("image-", "image_modality_")));
        }
        let case = &if refused_before { as_file(&cases[0], mode) } else { case.clone() };
        let mut f = Fixture::new();
        let key = f.store.journal_root().join("events.audit.key");
        let signing = std::fs::read(&key).unwrap();
        f.request.input = case["input"].clone();
        match mode {
            "resume-exempt" => f.request.user_question_resume = Some(json!({"requestId":"question"})),
            "nonexternal" => f.request.capability_id = "other".into(),
            "prepare-failed" => break_journal(&f),
            _ => {}
        }
        let support = match mode {
            "image-unknown" => ImageSupport::Unknown,
            "image-unsupported" => ImageSupport::Unsupported,
            _ => ImageSupport::Supported,
        };
        // What the recorded files' digest is under this fixture's own names.
        let accepted = &cases[0]["order"][1]["checkpoint"]["snapshot"];
        let here = accepted.to_string().replace("\"workspace\"", &json!(f.scope.workspace_id).to_string()).replace("run-fixture", "run_fixture").replace("tool-fixture", "tool_fixture");
        let mut made = digest(&serde_json::from_str(&here).unwrap());
        let mut renamed = digest(accepted);
        let mut result = Value::Null;
        let mut files = vec![];
        let mut order = vec![];
        match f.prepare(support) {
            Err(error) => result = json!([error.code, error.message]),
            Ok(None) => {}
            Ok(Some(prepared)) => {
                order.push("prepared".to_owned());
                let snapshot = prepared.snapshot();
                assert_eq!(snapshot["digest"], digest(&snapshot), "{mode}");
                made = text(&snapshot["digest"]).to_owned();
                renamed = digest(&as_recorded(&f, mode, &snapshot));
                let mut say = |content: &str, broken: bool| {
                    let event = f.evidence(content);
                    if broken {
                        break_journal(&f);
                    }
                    order.push("codevalanche.native_attachments.delivered.v1".into());
                    let seen = prepared.observe_committed(&event).unwrap();
                    assert_eq!(seen == MaterialObservation::PublicationUnknown, broken, "{mode}");
                    if f.phases().last().is_some_and(|phase| phase == "delivered") && !order.iter().any(|step| step == "delivered") {
                        order.push("delivered".into());
                    }
                };
                let told = delivery_evidence(&snapshot, true);
                if mode == "delivery-before-materialization" {
                    say(&told, false);
                }
                // `refused`: the agent ended before it asked for a file.
                if !matches!(mode, "missing-materialization" | "refused") {
                    match take(&f, &prepared, mode) {
                        Ok(taken) => files = taken,
                        Err(error) => result = json!([error.code, error.message]),
                    }
                }
                if !files.is_empty() && !matches!(mode, "missing-evidence" | "delivery-before-materialization") {
                    let mut content: Value = serde_json::from_str(&told).unwrap();
                    match mode {
                        "mismatch-evidence" => content["totalBytes"] = json!(1),
                        "reordered-evidence" => content["files"].as_array_mut().unwrap().reverse(),
                        _ => {}
                    }
                    for _ in 0..if mode == "duplicate-delivery" { 2 } else { 1 } {
                        say(&content.to_string(), mode == "delivery-persist-failed");
                    }
                }
            }
        }
        std::fs::write(&key, signing).unwrap();
        let native = |value: &Value| {
            let text = as_recorded(&f, mode, value).to_string().replace(&made, &renamed);
            serde_json::from_str::<Value>(&text).unwrap()
        };
        // The proofs, as the journal holds them.
        let proofs: Vec<Value> = f
            .store
            .read_run("run_fixture")
            .unwrap()
            .iter()
            .filter_map(|event| serde_json::from_str::<Value>(event["payload"]["content"].as_str()?).ok())
            .filter(|content| content["checkpoint"].is_object())
            .collect();
        let frozen: Vec<&Value> = case["order"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|step| case["phases"].as_array().unwrap().contains(&step["persist"]))
            .map(|step| &step["checkpoint"])
            .collect();
        out.fields(&format!("{mode} proofs"), Some(&forward(&json!(frozen))), Some(&native(&proofs.iter().map(|proof| proof["checkpoint"].clone()).collect())));
        out.row(&format!("{mode} verified"), &case["proofsVerified"], &json!(proofs.iter().all(|proof| f.store.verify_accepted_attachment_manifest(proof))));
        out.row(&format!("{mode} steps"), &case["evidenceOrder"], &json!(order));
        let refusal = ["thrown", "error"].iter().map(|key| &case["result"][key]).find(|value| !value.is_null());
        // `fixture_refused` was the recording's own agent saying no, not the app.
        let refusal = refusal.map(|value| value.get("code").unwrap_or(value)).filter(|code| *code != "fixture_refused");
        // One of them was recorded by its sentence, the rest by their code.
        let refusal = refusal.unwrap_or(&Value::Null);
        let by_sentence = refusal.as_str().is_some_and(|said| said.contains(' '));
        out.row(&format!("{mode} refusal"), refusal, &result[usize::from(by_sentence)]);
        out.fields(&format!("{mode} files"), Some(&forward(&case["files"])), Some(&native(&json!(files))));
        let index: Value = serde_json::from_slice(&std::fs::read(f.storage.join(".creator/chat-attachments/index.json")).unwrap()).unwrap();
        let holds: Vec<Value> = index["attachments"].as_array().unwrap().iter().map(|row| json!({"id": row["id"], "hold": row["acceptedSnapshotHold"], "consumedAt": row["consumedAt"]})).collect();
        out.fields(&format!("{mode} holds"), Some(&case["holds"]), Some(&native(&json!(holds))));
        out.row(&format!("{mode} asked"), &case["requestedInputDigest"], &json!(input_digest(&case["canonical"])));
        out.row(&format!("{mode} input"), &case["nativeInputDigest"], &json!(input_digest(&f.request.input)));
    }
    out.same_except(&[("duplicate-delivery steps", "each word of delivery is judged when it is written; the old engine wrote both before it looked at the first")]);
}
fn break_journal(f: &Fixture) {
    std::fs::write(f.store.journal_root().join("events.audit.key"), "changed-secret-material-000000000000000000000").unwrap();
}
/// The agent's launch asks for the accepted files, or for something else.
fn take(f: &Fixture, prepared: &PreparedMaterial, mode: &str) -> AgentResult<Vec<Value>> {
    let identity = normalize_identity(&f.request.input).unwrap();
    let mut ids = identity.ids;
    if mode == "wrong-order" {
        ids.reverse();
    }
    if mode == "replaced-bytes" {
        let other = base64::engine::general_purpose::STANDARD.encode("replacement");
        std::fs::write(f.storage.join(".creator/chat-attachments/batch/document.base64"), other).unwrap();
    }
    let run = if mode == "wrong-run" { "wrong" } else { "run_fixture" };
    let batch = if mode == "wrong-batch" { "wrong" } else { &identity.batch_id };
    let root = if mode == "wrong-root" { f._temporary.path() } else { &f.root };
    let taken = prepared.materialize(run, root, batch, &ids)?;
    Ok(taken
        .iter()
        .zip(&ids)
        .map(|(file, id)| {
            let bytes = std::fs::read(&file.absolute_path).unwrap();
            json!({"id": id, "fileName": file.file_name, "mimeType": file.mime_type, "sizeBytes": bytes.len(), "kind": file.kind, "absolutePath": file.absolute_path,
                "workspaceRelativePath": file.workspace_relative_path, "bytesBase64": base64::engine::general_purpose::STANDARD.encode(bytes)})
        })
        .collect())
}

#[test]
fn every_frozen_list_of_files_is_read_the_same() {
    let mut out = Frozen::default();
    for case in recorded()["identities"].as_array().unwrap() {
        let native = match normalize_identity(&case["input"]) {
            Ok(identity) => json!({"attachmentBatchId": identity.batch_id, "attachmentIds": identity.ids}),
            Err(error) => json!(error.message),
        };
        out.row(&case["input"].to_string(), case.get("result").unwrap_or(&case["error"]), &native);
    }
    out.same();
}
