use super::*;

#[test]
fn compact_resume_stores_only_the_new_prompt_and_links_its_first_row() {
    let (_root, ctx) = fixture();
    let services = Services::new();
    let wid = project(&ctx);
    let path = format!("/api/codevalanche/workspaces/{wid}/conversations");
    let old = conversations::create(&ctx, &wid, &json!({"title":"Original"})).unwrap();
    let cid = old["id"].as_str().unwrap();
    let append = |cid: &str, run: &str, role: &str, body: &str, second: u32| {
        let message = serde_json::from_value(json!({
            "conversationId":cid, "id":format!("desktop-run-{role}:{run}"), "runId":run,
            "role":role, "title":"Row", "body":body,
            "createdAt":format!("2026-10-29T12:00:{second:02}.000Z")
        })).unwrap();
        messages::append(&ctx, &wid, cid, &[message], messages::AppendAuthority::Runtime).unwrap();
    };
    append(cid, "old", "user", "Build an offline map", 1);
    append(cid, "old", "assistant", "Saved the western districts", 2);
    let original = messages::list(&ctx, &wid, cid).unwrap();
    let old_title = conversations::raw_get(&ctx, &wid, cid).unwrap();
    let words = "Continue where we left off.\nKeep the lakes.";
    let body = json!({
        "initialPrompt":words, "idempotencyKey":"fixture-resume",
        "resumeFromConversationId":cid, "resumeFromMessageId":"desktop-run-assistant:old",
        "modelPreference":{"modelChoice":{"driverId":"anthropic-cli","harnessId":"claude-code",
            "connectionId":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","modelId":"claude-sonnet"},"reasoningEffort":null}
    });
    let create = |input: &Value| direct(&ctx, &services, &path, "POST", &input.to_string(), &BTreeMap::new());
    let made = create(&body);
    assert_eq!(made.status, 201, "{made:?}");
    let response: Value = serde_json::from_slice(&made.body).unwrap();
    let new = &response["conversation"];
    assert_eq!(new["title"], "Continue where we left off");
    assert_eq!(new["forkedFromConversationId"], cid);
    assert_eq!(new["forkedFromMessageId"], "desktop-run-assistant:old");
    assert_eq!(new["forkedFromRunId"], "old");
    let target = new["id"].as_str().unwrap();
    assert_ne!(target, cid);
    assert_eq!(new["modelPreference"], body["modelPreference"]);
    assert!(messages::list(&ctx, &wid, target).unwrap().is_empty());
    assert_eq!(serde_json::from_slice::<Value>(&create(&body).body).unwrap()["conversation"]["id"], target);
    append(target, "new", "user", words, 3);
    append(target, "follow", "user", "Check the labels", 4);
    let reopened = Context::new(ctx.projects.clone());
    assert!(conversations::apply_generated_title(&reopened, &wid, target, &"Late title".into()).unwrap().is_none());
    let stored = messages::list(&reopened, &wid, target).unwrap();
    assert_eq!(stored.len(), 2);
    assert_eq!(stored[0].body.to_utf8_lossy(), words);
    let saved = conversations::get(&reopened, &wid, target).unwrap().unwrap();
    assert_eq!(saved["title"], new["title"]);
    let report = direct(&reopened, &services, &format!("{path}/{target}/report"), "GET", "", &BTreeMap::new());
    assert_eq!(report.status, 200, "{report:?}");
    let value: Value = serde_json::from_slice(&report.body).unwrap();
    let report = &value["report"];
    assert_eq!(report["resumeOrigin"], json!({
        "conversationId":target,"sourceConversationId":cid,"firstEntryId":"message:desktop-run-user:new"
    }));
    assert_eq!(report["entries"][0]["body"], words);
    assert_eq!(report["entries"][0]["origin"]["taskId"], target);
    assert!(!report.to_string().contains("quotedHistory"));
    let find = |q| search::search(&reopened, &wid, q, 20, None).unwrap();
    assert_eq!(find("quotedHistory")["totalMatches"], 0);
    assert_eq!(find("western districts")["totalMatches"], 1);
    assert_eq!(find("Keep the lakes")["totalMatches"], 1);
    assert_eq!(messages::list(&reopened, &wid, cid).unwrap(), original);
    assert_eq!(conversations::raw_get(&reopened, &wid, cid).unwrap(), old_title);
    for (field, invalid) in [
        ("resumeFromMessageId", json!("desktop-run-assistant:earlier")),
        ("sideChat", json!(true)), ("resumeFromConversationId", json!("missing")),
    ] {
        let mut bad = body.clone();
        bad[field] = invalid;
        assert_ne!(create(&bad).status, 201);
    }
}
