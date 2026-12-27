use super::*;

pub(super) fn assistant_body(body: &str) -> String {
    if ![
        "Run:",
        "Evidence captured:",
        "Tool output:",
        "Tool exited:",
        "Tool resolved:",
        "Recent agent events:",
        "generated a workspace diff",
    ]
    .iter()
    .any(|needle| body.contains(needle))
    {
        return body.into();
    }
    let field = |name: &str| {
        body.lines().find_map(|line| {
            line.strip_prefix(&format!("{name}:"))
                .map(|v| v.trim().trim_end_matches('.').to_owned())
        })
    };
    let mut out = vec!["Codevalanche worked on your request in this project.".to_owned()];
    if let Some(paths) = field("Changed files")
        && !paths.is_empty()
    {
        out.push(format!("Files touched: {paths}."))
    }
    let status = field("Status").unwrap_or_default();
    let text = match status.to_lowercase().as_str() {
        "applied" => "The changes were applied to the project.",
        "rejected" => "The changes were rejected.",
        "failed" => "The run did not succeed.",
        _ => "The changes are ready for review.",
    };
    out.push(text.into());
    out.join("\n")
}
pub(super) fn annotation_prompt(prompt: &str) -> String {
    let normalized = prompt.replace("\r\n", "\n").replace('\r', "\n");
    let mut lines: Vec<&str> = normalized.trim().lines().collect();
    if lines.first().is_some_and(|v| v.starts_with("Page: ")) {
        lines.remove(0);
    }
    let single = regex::Regex::new(r"(?i)^(?:Preview|Page) annotation:\s*(\S.*)$").unwrap();
    if let Some(label) = lines
        .first()
        .and_then(|line| single.captures(line))
        .and_then(|m| m.get(1))
        && let Some(words) = lines.iter().skip(1).find_map(|line| {
            line.strip_prefix("Requested change:")
                .or_else(|| line.strip_prefix("Note:"))
                .map(str::trim)
        })
    {
        return format!("{}\n\n[1] {}", words, label.as_str().trim())
            .trim()
            .into();
    }
    prompt.into()
}
pub(super) fn provider(message: &Value, run: Option<&Value>, source: &str) -> Value {
    let Some(run) = run else { return Value::Null };
    if s(&run["conversationId"]) != source {
        return Value::Null;
    }
    if s(&message["originConversationId"]).is_empty() {
        let p = &message["runtimeProvenance"];
        if s(&p["kind"]) != "codevalanche_desktop_agent_run"
            || p["runId"] != message["runId"]
            || p["runId"] != run["id"]
            || p["role"] != message["role"]
        {
            return Value::Null;
        }
    }
    let model = if s(&run["modelRouting"]["executedModelId"]).is_empty() {
        s(&run["modelId"])
    } else {
        s(&run["modelRouting"]["executedModelId"])
    };
    let model = model.trim().to_lowercase();
    if let Some((prefix, suffix)) = model.split_once(':') {
        if suffix.is_empty() {
            return Value::Null;
        }
        let prefix = match prefix {
            "claude" => "anthropic-cli",
            "claude-cli" => "anthropic-cli",
            "codevalanche-local" => "creator-local",
            v => v,
        };
        if [
            "openai",
            "anthropic",
            "gemini",
            "deepseek",
            "grok",
            "zai",
            "zai-plan",
            "moonshot",
            "meta",
            "creator-local",
            "lmstudio",
            "openai-compatible-local",
        ]
        .contains(&prefix)
            || (prefix == "anthropic-cli" && model.starts_with("claude:"))
        {
            return json!(prefix);
        }
        return Value::Null;
    }
    for (prefix, id) in [
        ("glm-", "zai"),
        ("gpt-", "openai"),
        ("chatgpt-", "openai"),
        ("o1", "openai"),
        ("o3", "openai"),
        ("o4", "openai"),
        ("claude-", "anthropic"),
        ("gemini-", "gemini"),
    ] {
        if model.starts_with(prefix) {
            return json!(id);
        }
    }
    Value::Null
}
pub(super) fn messages(w: &Workspace, id: &str) -> Result<Vec<Value>> {
    let Some(document) = registry::read(&w.metadata.join("conversation-messages.json"))? else {
        return Ok(vec![]);
    };
    let values = if document.get("messages").is_some() {
        arr(&document["messages"]).to_vec()
    } else {
        if document["format"] != "codevalanche.conversation-messages"
            || document["v"] != 2
            || document["workspaceId"] != w.manifest["id"]
        {
            return Err("Invalid conversation message marker".into());
        }
        let store = s(&document["storeId"]);
        if store.len() != 24
            || !store
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        {
            return Err("Invalid message store ID".into());
        }
        let digest = format!("{:x}", Sha256::digest(id.as_bytes()));
        let dir = w
            .metadata
            .join("conversation-messages-v2")
            .join(store)
            .join(&digest[..24]);
        let head = registry::read(&dir.join("HEAD.json"))?.ok_or("Message store HEAD missing")?;
        if head["workspaceId"] != w.manifest["id"] || s(&head["conversationId"]) != id {
            return Err("Message store identity mismatch".into());
        }
        let revision = head["revision"].as_u64().ok_or("Invalid HEAD revision")?;
        let mut previous = Value::Null;
        let mut rows: Vec<(String, Value, (u64, u64, usize))> = vec![];
        for rev in 1..=revision {
            let commit = registry::read(&dir.join(format!("commits/{rev}.json")))?
                .ok_or("Message commit missing")?;
            if commit["previousBatchId"] != previous
                || commit["revision"] != rev
                || commit["workspaceId"] != w.manifest["id"]
                || s(&commit["conversationId"]) != id
            {
                return Err("Message commit chain mismatch".into());
            }
            let count = commit["pageCount"]
                .as_u64()
                .ok_or("Message page count missing")?;
            let mut operations = 0u64;
            for page in 0..count {
                let record = registry::read(
                    &dir.join(format!("pages/{rev}-{}-{page}.json", s(&commit["batchId"]))),
                )?
                .ok_or("Message page missing")?;
                if record["batchId"] != commit["batchId"]
                    || record["revision"] != rev
                    || record["page"] != page
                    || record["workspaceId"] != w.manifest["id"]
                    || s(&record["conversationId"]) != id
                {
                    return Err("Message page binding mismatch".into());
                }
                for (offset, op) in arr(&record["operations"]).iter().enumerate() {
                    operations += 1;
                    match s(&op["kind"]) {
                        "remove" => {
                            let old = rows
                                .iter()
                                .position(|r| r.0 == s(&op["id"]))
                                .ok_or("Removed message missing")?;
                            rows.remove(old);
                        }
                        "put" => {
                            let msg = schema::parse(
                                "CodevalancheWorkspaceConversationMessageSchema",
                                &op["message"],
                            )?;
                            if s(&msg["conversationId"]) != id {
                                return Err("Message conversation mismatch".into());
                            }
                            let key = s(&msg["id"]).to_owned();
                            let old = rows.iter().position(|r| r.0 == key);
                            let order = if op["at"].is_null() {
                                if let Some(old) = old {
                                    rows.remove(old);
                                }
                                (rev, page, offset)
                            } else {
                                let old = old.ok_or("Message update missing")?;
                                let order = rows[old].2;
                                if op["at"]["revision"] != order.0
                                    || op["at"]["page"] != order.1
                                    || op["at"]["offset"] != order.2
                                {
                                    return Err("Message order mismatch".into());
                                }
                                rows.remove(old);
                                order
                            };
                            rows.push((key, msg, order));
                        }
                        _ => return Err("Invalid message operation".into()),
                    }
                }
            }
            if commit["operationCount"] != operations {
                return Err("Message operation count mismatch".into());
            }
            previous = commit["batchId"].clone();
        }
        if previous != head["batchId"] {
            return Err("HEAD batch mismatch".into());
        }
        rows.sort_by_key(|r| r.2);
        rows.into_iter().map(|r| r.1).collect()
    };
    let mut parsed = values
        .iter()
        .map(|v| schema::parse("CodevalancheWorkspaceConversationMessageSchema", v))
        .collect::<Result<Vec<_>>>()?;
    parsed.retain(|r| {
        // A message without a chat id belongs to no chat (there is no General).
        let cid = s(&r["conversationId"]).trim();
        cid == id
    });
    parsed.sort_by(|a, b| s(&a["createdAt"]).cmp(s(&b["createdAt"])));
    Ok(parsed)
}
pub(super) fn dedupe(messages: Vec<Value>) -> Vec<Value> {
    fn preferred(a: &Value, b: &Value) -> bool {
        // true selects b
        for (av, bv) in [
            (!a["runId"].is_null(), !b["runId"].is_null()),
            (canonical(a), canonical(b)),
            (!a["runStatus"].is_null(), !b["runStatus"].is_null()),
        ] {
            if av != bv {
                return bv;
            }
        }
        let am = s(&a["id"]).starts_with("desktop-run-");
        let bm = s(&b["id"]).starts_with("desktop-run-");
        if am != bm {
            return am;
        }
        if s(&a["body"]).len() != s(&b["body"]).len() {
            return s(&b["body"]).len() > s(&a["body"]).len();
        }
        s(&b["createdAt"]) > s(&a["createdAt"])
    }
    fn canonical(v: &Value) -> bool {
        s(&v["id"]) == format!("desktop-run-{}:{}", s(&v["role"]), s(&v["runId"]))
            && s(&v["runtimeProvenance"]["kind"]) == "codevalanche_desktop_agent_run"
            && v["runtimeProvenance"]["runId"] == v["runId"]
            && v["runtimeProvenance"]["role"] == v["role"]
    }
    let mut first: Vec<Value> = vec![];
    for m in messages {
        if let Some(i) = first
            .iter()
            .position(|r| r["id"] == m["id"] && r["role"] == m["role"])
        {
            if preferred(&first[i], &m) {
                first[i] = m
            }
        } else {
            first.push(m)
        }
    }
    let mut out: Vec<Value> = vec![];
    for m in first {
        if !m["runId"].is_null()
            && let Some(i) = out
                .iter()
                .position(|r| r["runId"] == m["runId"] && r["role"] == m["role"])
        {
            if preferred(&out[i], &m) {
                out[i] = m
            }
            continue;
        }
        out.push(m)
    }
    out.sort_by(|a, b| s(&a["createdAt"]).cmp(s(&b["createdAt"])));
    out
}
pub(super) fn projection_messages(messages: Vec<Value>, accepted: &[Value]) -> Vec<Value> {
    let exact = |message: &Value| {
        accepted
            .iter()
            .find(|a| a["runId"] == message["runId"])
            .is_some_and(|a| {
                let canonical = if s(&message["role"]) == "user" {
                    &a["userMessage"]
                } else {
                    &a["assistantMessage"]
                };
                message["body"] == canonical["body"]
                    && (s(&message["modelId"]).is_empty()
                        || message["modelId"] == a["executed"]["selectedModelId"]
                        || message["modelId"] == a["executed"]["executedModelId"])
                    && (message["runStatus"].is_null()
                        || message["runStatus"] == a["executed"]["terminalStatus"])
            })
    };
    let bound = |message: &Value| accepted.iter().any(|a| a["runId"] == message["runId"]);
    let mut output: Vec<Value> = vec![];
    for message in messages {
        if let Some(i) = output
            .iter()
            .position(|v| v["id"] == message["id"] && v["role"] == message["role"])
        {
            let prior = &output[i];
            let mut choose = None;
            for (a, b) in [
                (exact(prior), exact(&message)),
                (bound(prior), bound(&message)),
                (!prior["runId"].is_null(), !message["runId"].is_null()),
                (
                    !prior["runStatus"].is_null(),
                    !message["runStatus"].is_null(),
                ),
            ] {
                if a != b {
                    choose = Some(b);
                    break;
                }
            }
            if choose.unwrap_or(s(&message["createdAt"]) >= s(&prior["createdAt"])) {
                output[i] = message
            }
        } else {
            output.push(message)
        }
    }
    output.sort_by(|a, b| {
        s(&a["createdAt"]).cmp(s(&b["createdAt"])).then_with(|| {
            if !a["runId"].is_null() && a["runId"] == b["runId"] && a["role"] != b["role"] {
                if s(&a["role"]) == "user" {
                    std::cmp::Ordering::Less
                } else {
                    std::cmp::Ordering::Greater
                }
            } else {
                s(&a["id"]).cmp(s(&b["id"]))
            }
        })
    });
    output
}

/// The window words its own copies by the same cases
/// (`tests/contracts/technical-assistant-bodies.test.mts`).
#[cfg(test)]
#[test]
fn a_technical_report_reads_as_the_window_words_it() {
    let cases: Vec<Value> = serde_json::from_str(include_str!(
        "../../../../../../tests/fixtures/contracts/technical-assistant-bodies.json"
    ))
    .unwrap();
    for case in cases {
        let expected = case.get("readable").unwrap_or(&case["body"]);
        assert_eq!(assistant_body(s(&case["body"])), s(expected), "{}", case["name"]);
    }
}

#[cfg(test)]
#[path = "messages_shared_tests.rs"]
mod shared_tests;
