//! The chips under a Projects conversation (`view=links`): the files its
//! agent produced and the pull requests named in it, newest first, in the
//! shape of `_projectsAgentLinks.ts`. Collecting is pure; the forge (`gh`)
//! is asked separately for each pull request's title, branch and state, so a
//! missing `gh` never hides the chips.

use serde_json::{json, Value};

/// Pull requests asked about one by one when the list did not have them.
pub const DIRECT_READS: usize = 4;
pub const MENTIONS: usize = 12;

#[derive(Debug, Clone, PartialEq)]
pub struct Mention {
    pub repository: String,
    pub number: u64,
    pub url: String,
    pub mentioned_at: String,
}

impl Mention {
    pub fn key(&self) -> String {
        format!("{}#{}", self.repository.to_lowercase(), self.number)
    }
}

/// `isSafeCodevalancheWorkspaceProducedAttachmentPath`.
fn safe_path(value: &str) -> bool {
    let value = value.trim();
    let windows_drive = value.len() >= 2 && value.as_bytes()[0].is_ascii_alphabetic() && value.as_bytes()[1] == b':';
    !value.is_empty()
        && value.len() <= 1024
        && !value.chars().any(|c| (c as u32) < 0x20)
        && !value.starts_with('/')
        && !value.starts_with('\\')
        && !windows_drive
        && value.replace('\\', "/").split('/').all(|s| !s.is_empty() && s != "." && s != "..")
}

fn owner_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '-'
}

/// Every `https://github.com/<owner>/<repo>/pull/<n>` in `text`
/// (`PULL_REQUEST_URL`): owner 1-39 characters starting alphanumeric, repo
/// 1-100 of `[A-Za-z0-9._-]`, a number of at most 10 digits not followed by
/// another digit.
pub fn pull_request_urls(text: &str) -> Vec<(String, u64)> {
    const PREFIX: &str = "https://github.com/";
    let mut out = vec![];
    let mut rest = text;
    while let Some(at) = rest.find(PREFIX) {
        let tail = &rest[at + PREFIX.len()..];
        rest = tail;
        let owner: String = tail.chars().take_while(|c| owner_char(*c)).collect();
        if owner.is_empty() || owner.len() > 39 || !owner.starts_with(|c: char| c.is_ascii_alphanumeric()) {
            continue;
        }
        let Some(after) = tail[owner.len()..].strip_prefix('/') else { continue };
        let repo: String = after.chars().take_while(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-')).collect();
        if repo.is_empty() || repo.len() > 100 {
            continue;
        }
        let Some(after) = after[repo.len()..].strip_prefix("/pull/") else { continue };
        let digits: String = after.chars().take_while(char::is_ascii_digit).collect();
        if digits.is_empty() || digits.len() > 10 {
            continue;
        }
        let Ok(number) = digits.parse::<u64>() else { continue };
        if number == 0 {
            continue;
        }
        let repo = repo.strip_suffix(".git").unwrap_or(&repo).to_owned();
        out.push((format!("{owner}/{repo}"), number));
    }
    out
}

/// `collectProjectsAgentLinks` over one conversation's messages (as the
/// conversations store serializes them): the files assistant rows of a run
/// produced (`origin: "agent"` attachments) and up to 12 pull requests.
pub fn collect(workspace_id: &str, messages: &[Value], redact: &dyn Fn(&str) -> String) -> (Vec<Value>, Vec<Mention>) {
    let encoded: String = workspace_id
        .bytes()
        .map(|b| if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") })
        .collect();
    let base = format!("/api/codevalanche/workspaces/{encoded}/chat-attachments");
    let mut files: Vec<(String, Value)> = vec![];
    let mut mentions: Vec<Mention> = vec![];
    for message in messages {
        let created = message["createdAt"].as_str().unwrap_or("");
        let from_run = message["role"] == "assistant" && message["runId"].as_str().is_some_and(|r| !r.is_empty());
        for attachment in message["attachments"].as_array().into_iter().flatten().filter(|_| from_run) {
            if attachment["origin"] != "agent" {
                continue;
            }
            let path = attachment["sourcePath"].as_str().filter(|p| safe_path(p));
            let generated = attachment["generatedImageId"]
                .as_str()
                .filter(|g| g.len() == 64 && g.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)));
            let Some(key) = path.or(generated) else { continue };
            let href = match path {
                Some(p) => format!("{base}/produced?path={}", url_component(p)),
                None => format!("{base}/generated?id={key}"),
            };
            let mut file = json!({"kind": "file", "id": format!("file:{key}"), "label": redact(attachment["fileName"].as_str().unwrap_or("")),
                "href": href, "updatedAt": created});
            if let Some(p) = path {
                file["path"] = json!(p);
            }
            match files.iter_mut().find(|(k, _)| k == key) {
                Some((_, known)) if known["updatedAt"].as_str().unwrap_or("") >= created => {}
                Some((_, known)) => *known = file,
                None => files.push((key.to_owned(), file)),
            }
        }
        for (repository, number) in pull_request_urls(message["body"].as_str().unwrap_or("")) {
            let mention = Mention { url: format!("https://github.com/{repository}/pull/{number}"), repository, number, mentioned_at: created.to_owned() };
            match mentions.iter_mut().find(|m| m.key() == mention.key()) {
                Some(known) if known.mentioned_at.as_str() >= created => {}
                Some(known) => *known = mention,
                None => mentions.push(mention),
            }
        }
    }
    let mut files: Vec<Value> = files.into_iter().map(|(_, f)| f).collect();
    files.sort_by(|a, b| b["updatedAt"].as_str().cmp(&a["updatedAt"].as_str()));
    mentions.sort_by(|a, b| b.mentioned_at.cmp(&a.mentioned_at));
    mentions.truncate(MENTIONS);
    (files, mentions)
}

fn url_component(value: &str) -> String {
    value
        .bytes()
        .map(|b| if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") })
        .collect()
}

/// `owner/repo` (lowercase) of a pull request URL.
pub fn repository_of(url: &str) -> Option<String> {
    let rest = url.strip_prefix("https://github.com/")?;
    let mut parts = rest.split('/');
    let (owner, repo, pull) = (parts.next()?, parts.next()?, parts.next()?);
    (pull == "pull" && !owner.is_empty() && !repo.is_empty()).then(|| format!("{owner}/{repo}").to_lowercase())
}

/// `resolveProjectsAgentLinks`'s chips from the forge's summaries
/// (`{number, title, state, draft, url, headRefName, updatedAtIso}`): a pull
/// request the forge did not answer keeps its number and link only.
pub fn view(conversation_id: &str, files: Vec<Value>, mentions: &[Mention], summaries: &[Value], redact: &dyn Fn(&str) -> String) -> Value {
    let known = |m: &Mention| {
        summaries.iter().find(|s| {
            s["url"].as_str().and_then(repository_of).is_some_and(|r| r == m.repository.to_lowercase()) && s["number"].as_u64() == Some(m.number)
        })
    };
    let mut items: Vec<Value> = mentions
        .iter()
        .map(|m| {
            let summary = known(m);
            let state = summary.map(|s| match (s["state"].as_str(), s["draft"] == true) {
                (Some("open"), true) => json!("draft"),
                (state, _) => json!(state),
            });
            let updated = summary
                .and_then(|s| s["updatedAtIso"].as_str())
                .filter(|u| *u > m.mentioned_at.as_str())
                .unwrap_or(&m.mentioned_at);
            json!({"kind": "pull_request", "id": format!("pr:{}", m.key()), "number": m.number, "repository": m.repository,
                "url": summary.and_then(|s| s["url"].as_str()).unwrap_or(&m.url),
                "title": summary.and_then(|s| s["title"].as_str()).map(redact),
                "branch": summary.and_then(|s| s["headRefName"].as_str()),
                "state": state.unwrap_or(Value::Null), "updatedAt": updated})
        })
        .collect();
    items.extend(files);
    json!({"conversationId": conversation_id, "items": items})
}

#[cfg(test)]
mod tests {
    use super::*;

    fn same(s: &str) -> String {
        s.to_owned()
    }

    #[test]
    fn pull_request_urls_follow_the_node_pattern() {
        let text = "Opened https://github.com/acme/shop/pull/12 and https://github.com/acme/shop.git/pull/7, \
            not https://github.com/-bad/x/pull/1 nor https://github.com/acme/shop/pull/12345678901 nor https://github.com/a/b/issues/3.";
        assert_eq!(pull_request_urls(text), vec![("acme/shop".into(), 12), ("acme/shop".into(), 7)]);
    }

    #[test]
    fn files_and_pull_requests_are_collected_newest_first() {
        let messages = vec![
            json!({"role": "assistant", "runId": "run_1", "createdAt": "2026-11-01T10:00:00.000Z", "body": "See https://github.com/acme/shop/pull/3",
                "attachments": [{"origin": "agent", "sourcePath": "src/app.ts", "fileName": "app.ts"},
                                {"origin": "user", "sourcePath": "notes.md", "fileName": "notes.md"},
                                {"origin": "agent", "sourcePath": "../etc/passwd", "fileName": "x"}]}),
            json!({"role": "user", "createdAt": "2026-11-01T11:00:00.000Z", "body": "Also https://github.com/acme/shop/pull/4",
                "attachments": [{"origin": "agent", "sourcePath": "user-row.ts", "fileName": "no"}]}),
            json!({"role": "assistant", "runId": "run_2", "createdAt": "2026-11-01T12:00:00.000Z", "body": "Again https://github.com/ACME/shop/pull/3",
                "attachments": [{"origin": "agent", "sourcePath": "src/app.ts", "fileName": "app.ts"},
                                {"origin": "agent", "generatedImageId": "a".repeat(64), "fileName": "logo.png"}]}),
        ];
        let (files, mentions) = collect("ws 1", &messages, &same);
        assert_eq!(files.len(), 2);
        assert_eq!(files[0]["href"], "/api/codevalanche/workspaces/ws%201/chat-attachments/produced?path=src%2Fapp.ts");
        assert_eq!(files[0]["updatedAt"], "2026-11-01T12:00:00.000Z");
        assert_eq!(files[1]["href"], format!("/api/codevalanche/workspaces/ws%201/chat-attachments/generated?id={}", "a".repeat(64)));
        assert!(files[1].get("path").is_none());
        let keys: Vec<(String, &str)> = mentions.iter().map(|m| (m.key(), m.mentioned_at.as_str())).collect();
        assert_eq!(keys, [("acme/shop#3".to_owned(), "2026-11-01T12:00:00.000Z"), ("acme/shop#4".to_owned(), "2026-11-01T11:00:00.000Z")]);

        let summaries = vec![json!({"number": 3, "title": "Checkout", "state": "open", "draft": true, "url": "https://github.com/acme/shop/pull/3",
            "headRefName": "feat/checkout", "updatedAtIso": "2026-11-02T00:00:00.000Z"})];
        let view = view("cwc_a", files, &mentions, &summaries, &same);
        let items = view["items"].as_array().unwrap();
        assert_eq!(items[0], json!({"kind": "pull_request", "id": "pr:acme/shop#3", "number": 3, "repository": "ACME/shop",
            "url": "https://github.com/acme/shop/pull/3", "title": "Checkout", "branch": "feat/checkout", "state": "draft",
            "updatedAt": "2026-11-02T00:00:00.000Z"}));
        assert_eq!((items[1]["title"].clone(), items[1]["state"].clone(), items[1]["url"].as_str()),
            (Value::Null, Value::Null, Some("https://github.com/acme/shop/pull/4")));
        assert_eq!(items[2]["kind"], "file");
        assert_eq!(view["conversationId"], "cwc_a");
    }
}
