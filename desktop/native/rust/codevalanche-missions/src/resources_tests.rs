use super::*;

fn modes(harness: &str) -> Vec<&'static str> {
    match harness {
        "claude-code" => vec!["controlled", "automatic", "autonomous"],
        "gemini-cli" => vec!["autonomous"],
        _ => vec![],
    }
}

fn feed() -> Value {
    json!({
        "models": [
            {"id": "anthropic:sonnet", "label": "Sonnet", "providerStatus": "ready", "modelSource": {"kind": "subscription"},
             "modelChoice": {"connectionId": "conn_a", "driverId": "anthropic", "modelId": "sonnet", "harnessId": "claude-code"},
             "harnessAvailability": [{"harnessId": "claude-code", "executable": true, "reason": null},
                                     {"harnessId": "zed", "executable": true, "reason": null}],
             "reasoningEfforts": ["low", "high"],
             "nativeFastMode": {"parameterName": "service_tier", "parameterValue": "fast", "supportedEffortsWhenEnabled": ["low"]}},
            {"id": "google:gem", "label": "Gem", "providerStatus": "ready", "modelSource": {"kind": "gemini-cli"},
             "modelChoice": {"connectionId": "conn_g", "driverId": "google", "modelId": "gem", "harnessId": "gemini-cli"},
             "harnessAvailability": [{"harnessId": "gemini-cli", "executable": true, "reason": null}]},
            {"id": "anthropic:broken", "label": "Broken", "providerStatus": "ready",
             "modelChoice": {"connectionId": "conn_a", "driverId": "anthropic", "modelId": "broken", "harnessId": "claude-code"},
             "harnessAvailability": [{"harnessId": "claude-code", "executable": false, "reason": "absent"}]},
            {"id": "anthropic:placeholder", "isStaticPlaceholder": true,
             "modelChoice": {"connectionId": "conn_a", "driverId": "anthropic", "modelId": "placeholder", "harnessId": "claude-code"},
             "harnessAvailability": [{"harnessId": "claude-code", "executable": true}]},
            {"id": "anthropic:codevalanche-harness-default",
             "modelChoice": {"connectionId": "conn_a", "driverId": "anthropic", "modelId": "codevalanche-harness-default", "harnessId": "claude-code"},
             "harnessAvailability": [{"harnessId": "claude-code", "executable": true}]},
            {"id": "no-choice", "label": "Pinned only"}
        ],
        "connections": [
            {"connectionId": "conn_a", "driverId": "anthropic", "status": {"kind": "runnable"}},
            {"connectionId": "conn_g", "driverId": "google", "status": {"kind": "runnable"}}
        ],
        "localEngineContextWindows": [{"selectedModelId": "anthropic:sonnet", "effectiveTokens": 200000, "effectiveSource": "loaded_runtime"}]
    })
}

fn scope() -> Value {
    json!({"tenantId": "t", "principalId": "u", "projectId": "ws"})
}

fn build(mode: &str) -> (String, Vec<Entry>) {
    inventory(&scope(), &feed(), mode, &modes)
}

fn by_model<'a>(entries: &'a [Entry], model: &str, harness: &str) -> &'a Entry {
    entries.iter().find(|e| e.model_id == model && e.model_choice["harnessId"] == harness).unwrap()
}

#[test]
fn canonical_json_sorts_keys_at_every_level() {
    assert_eq!(canonical(&json!({"b": 1, "a": {"d": [1, {"z": 0, "y": "x"}], "c": null}})), r#"{"a":{"c":null,"d":[1,{"y":"x","z":0}]},"b":1}"#);
}

#[test]
fn rows_are_model_account_and_tool_and_only_what_the_feed_offers() {
    let (revision, entries) = build("controlled");
    assert!(revision.starts_with("projects-inventory:"));
    let models: std::collections::BTreeSet<&str> = entries.iter().map(|e| e.model_id.as_str()).collect();
    assert_eq!(models.into_iter().collect::<Vec<_>>(), ["anthropic:broken", "anthropic:sonnet", "google:gem"]);
    assert_eq!(entries.len(), 4, "sonnet runs under two tools");
    assert!(entries.windows(2).all(|w| w[0].candidate_ref < w[1].candidate_ref), "sorted by reference");
    assert!(entries.iter().all(|e| e.candidate_ref.starts_with("projects-resource:")));

    let sonnet = by_model(&entries, "anthropic:sonnet", "claude-code");
    assert!(sonnet.allowed);
    let s = &sonnet.summary;
    assert_eq!(s["model"], json!({"id": "anthropic:sonnet", "label": "Sonnet", "inferenceVendor": "unknown"}));
    assert_eq!(s["execution"]["harnessId"], "claude-code");
    assert_eq!(s["availability"], "limited");
    assert_eq!(s["workerDispatch"], json!({"allowed": true, "basis": "implemented_experimental", "liveQualification": "unqualified",
        "reason": "implemented_experimental_worker_dispatch"}));
    assert_eq!(s["optionKeys"], json!(["reasoningEffort", "fastMode"]));
    assert_eq!(s["context"], json!({"status": "known", "source": "loaded_runtime", "value": 200000, "unit": "tokens"}));
    assert_eq!(s["quota"]["status"], "unknown");
    assert_eq!(s["billing"]["kind"], "subscription");
    assert_eq!(s["supportedAutonomyModes"], json!(["controlled", "automatic", "autonomous"]));

    let other_tool = by_model(&entries, "anthropic:sonnet", "zed");
    assert!(!other_tool.allowed);
    assert_eq!(other_tool.summary["workerDispatch"]["reason"], "native_binding_unavailable");
    assert_eq!(other_tool.summary["optionKeys"], json!([]), "options are only known for the model's own tool");

    let broken = by_model(&entries, "anthropic:broken", "claude-code");
    assert_eq!((broken.allowed, broken.summary["availability"].as_str()), (false, Some("blocked")));
    assert_eq!(broken.summary["workerDispatch"]["basis"], "blocked");

    let gem = by_model(&entries, "google:gem", "gemini-cli");
    assert_eq!(gem.summary["workerDispatch"]["reason"], "projects_autonomy_mode_unsupported", "gemini has no Controlled profile");
    assert!(!gem.allowed);
    assert!(by_model(&build("autonomous").1, "google:gem", "gemini-cli").allowed);
}

#[test]
fn the_revision_is_stable_and_retires_when_runnability_changes() {
    let (first, _) = build("controlled");
    assert_eq!(first, build("controlled").0);
    let mut changed = feed();
    changed["connections"][0]["status"]["kind"] = json!("needs-scope");
    assert_ne!(first, inventory(&scope(), &changed, "controlled", &modes).0);
}

#[test]
fn pages_follow_the_cursor_and_refuse_a_stale_or_forged_one() {
    let (revision, entries) = build("controlled");
    let page = discover(&revision, &entries, None, None, Some(3)).unwrap();
    assert_eq!(page["resources"].as_array().unwrap().len(), 3);
    let next = page["nextCursor"].as_str().unwrap();
    assert_eq!(next, cursor(&revision, 3));
    let rest = discover(&revision, &entries, Some(&revision), Some(next), None).unwrap();
    assert_eq!(rest["resources"].as_array().unwrap().len(), 1);
    assert!(rest.get("nextCursor").is_none());
    assert_eq!(rest["resources"][0]["candidateRef"], json!(entries[3].candidate_ref));

    assert_eq!(discover(&revision, &entries, Some("projects-inventory:old"), None, None).unwrap_err().code, "projects_resource_inventory_stale");
    let forged = next.replace(&next[next.len() - 4..], "0000");
    assert_eq!(discover(&revision, &entries, Some(&revision), Some(&forged), None).unwrap_err().code, "projects_resource_cursor_invalid");
    assert_eq!(discover(&revision, &entries, None, Some(next), None).unwrap_err().code, "projects_resource_discovery_invalid");
    assert_eq!(discover(&revision, &entries, None, None, Some(0)).unwrap_err().code, "projects_resource_discovery_invalid");
    let whole = discover(&revision, &entries, None, None, None).unwrap();
    assert_eq!(whole["resources"].as_array().unwrap().len(), 4);
}

#[test]
fn the_cursor_is_base64url_json_with_its_hash() {
    let value = cursor("projects-inventory:abc", 8);
    let parts: Vec<&str> = value.split(':').collect();
    assert_eq!(parts[0], "projects-page");
    let decoded = String::from_utf8(b64url_decode(parts[1]).unwrap()).unwrap();
    assert_eq!(decoded, r#"{"revision":"projects-inventory:abc","offset":8}"#);
    assert!(!parts[1].contains('='));
}

#[test]
fn a_selection_resolves_to_a_target_with_its_checked_options() {
    let (revision, entries) = build("controlled");
    let sonnet = by_model(&entries, "anthropic:sonnet", "claude-code");
    let target = select(&revision, &entries, &json!({"resourceRef": sonnet.candidate_ref, "inventoryRevision": revision,
        "requestedOptions": [{"key": "reasoningEffort", "selection": "explicit", "value": "low"}, {"key": "fastMode", "selection": "explicit", "value": true}]})).unwrap();
    assert_eq!(target.model_id, "anthropic:sonnet");
    assert_eq!(target.model_choice["harnessId"], "claude-code");
    assert_eq!(target.reasoning_effort.as_deref(), Some("low"));
    assert_eq!(target.native_parameter, Some(json!({"name": "service_tier", "value": "fast"})));
    assert_eq!(target.to_json()["selectedModelId"], "anthropic:sonnet");

    let plain = select(&revision, &entries, &json!({"resourceRef": sonnet.candidate_ref, "inventoryRevision": revision})).unwrap();
    assert_eq!((plain.reasoning_effort, plain.native_parameter), (None, None));

    let refuse = |selection: Value| select(&revision, &entries, &selection).unwrap_err().code;
    assert_eq!(refuse(json!({"resourceRef": sonnet.candidate_ref, "inventoryRevision": "projects-inventory:old"})), "projects_resource_inventory_stale");
    assert_eq!(refuse(json!({"resourceRef": "projects-resource:none", "inventoryRevision": revision})), "projects_resource_unknown");
    let broken = by_model(&entries, "anthropic:broken", "claude-code");
    assert_eq!(refuse(json!({"resourceRef": broken.candidate_ref, "inventoryRevision": revision})), "projects_resource_not_runnable");
    for option in [
        json!({"key": "reasoningEffort", "selection": "explicit", "value": "max"}),
        json!({"key": "temperature", "selection": "native_default"}),
        json!({"key": "reasoningEffort", "selection": "native_default", "value": "low"}),
    ] {
        assert_eq!(refuse(json!({"resourceRef": sonnet.candidate_ref, "inventoryRevision": revision, "requestedOptions": [option]})), "projects_resource_option_unsupported");
    }
    assert_eq!(refuse(json!({"resourceRef": sonnet.candidate_ref, "inventoryRevision": revision, "requestedOptions": [
        {"key": "reasoningEffort", "selection": "explicit", "value": "high"}, {"key": "fastMode", "selection": "explicit", "value": true}]})),
        "projects_resource_option_unsupported", "fast mode allows only its declared efforts");
    assert_eq!(refuse(json!({"resourceRef": sonnet.candidate_ref, "inventoryRevision": revision, "extra": 1})), "projects_resource_selection_invalid");
}
