//! Native owner of `/browser/studio-bootstrap`: only explicit, authenticated
//! ingress context is accepted. No environment profile discovery or Node calls.
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::path::PathBuf;
mod canonical;
mod diff;
mod registry;
mod report;
mod schema;
pub type Result<T> = std::result::Result<T, String>;

/// Canonical workspace resolver for other native browser resources. Authenticated
/// ingress must supply Context; route parameters never provide identity.
pub fn read_workspace(context: &Context, id: &str) -> Result<Value> {
    let _guard = gate()?;
    let w = registry::resolve(context, id)?;
    Ok(w.manifest)
}
/// Resolve membership without opening, migrating or recovering a project.
pub fn contains_browser_workspace(context: &Context, id: &str) -> bool {
    let Ok(_guard) = gate() else { return false; };
    registry::contains_browser_workspace(context, id)
}

/// Return the authorized metadata directory (`.creator`), including the
/// registered sidecar of an adopted external root. Never trusts caller rootDir.
pub fn metadata_root(context: &Context, workspace: &Value) -> Result<PathBuf> {
    let _guard = gate()?;
    Ok(registry::resolve(context, s(&workspace["id"]))?.metadata)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Context {
    pub storage_root: PathBuf,
    pub profile_dir: Option<PathBuf>,
    pub tenant_id: String,
    pub user_id: String,
    pub pc_name: String,
    #[serde(default)]
    pub browser_policy: bool,
    /// Deterministic clock for conservation tests; production passes None.
    pub now: Option<String>,
}
#[derive(Clone, Debug)]
pub struct BrowserAnswer {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}
fn answer(status: u16, body: Value) -> BrowserAnswer {
    BrowserAnswer {
        status,
        headers: vec![
            ("Cache-Control".into(), "no-store, max-age=0".into()),
            ("Content-Type".into(), "application/json".into()),
        ],
        body: serde_json::to_vec(&body).expect("JSON value"),
    }
}
pub fn handle(method: &str, query: &[(String, String)], context: &Context) -> BrowserAnswer {
    if method == "OPTIONS" {
        return BrowserAnswer {
            status: 204,
            headers: vec![("Allow".into(), "GET, HEAD, OPTIONS".into())],
            body: vec![],
        };
    }
    if method != "GET" && method != "HEAD" {
        return BrowserAnswer {
            status: 405,
            headers: vec![],
            body: vec![],
        };
    }
    let mut q = serde_json::Map::new();
    for (k, v) in query {
        if ![
            "workspaceId",
            "conversationId",
            "path",
            "tab",
            "project",
            "spec",
            "projectScoped",
        ]
        .contains(&k.as_str())
            || q.contains_key(k)
            || (k == "tab" && v != "preview" && v != "code")
        {
            let mut a = answer(
                400,
                json!({"ok":false,"error":"browser_bootstrap_query_invalid"}),
            );
            if method == "HEAD" {
                a.body.clear()
            }
            return a;
        }
        q.insert(k.clone(), Value::String(v.clone()));
    }
    let mut a = match build(&Value::Object(q), context) {
        Ok(body) => answer(200, body),
        Err(_) => answer(
            503,
            json!({"ok":false,"error":"browser_bootstrap_unavailable","state":"unknown"}),
        ),
    };
    if method == "HEAD" {
        a.body.clear()
    };
    a
}
pub fn build(query: &Value, context: &Context) -> Result<Value> {
    let _guard = gate()?;
    if !context.storage_root.is_absolute()
        || context.user_id.is_empty()
        || !registry::tenant_segment(&context.tenant_id)
    {
        return Err("invalid identity".into());
    }
    let workspaces = registry::list(context)?;
    let project = if !s(&query["project"]).is_empty() {
        json!({"projectId":query["project"],"specId":query.get("spec").cloned().unwrap_or(Value::Null)})
    } else {
        Value::Null
    };
    let summaries: Vec<Value> = workspaces
        .iter()
        .map(|w| registry::summary(&w.manifest))
        .collect();
    let mut props = json!({"composerDraftStorageSubject":{"tenantId":context.tenant_id,"userId":context.user_id},"workspaces":summaries,"selected":null,"missingIdentity":null,"initialTab":if s(&query["tab"])=="code"{"code"}else{"preview"},"initialTabRequested":!s(&query["tab"]).is_empty(),"initialProjectScopedDraft":s(&query["projectScoped"])=="1","projectContext":project});
    let requested = s(&query["workspaceId"]).trim();
    let chosen = if !requested.is_empty() {
        workspaces
            .iter()
            .position(|w| s(&w.manifest["id"]) == requested)
    } else {
        workspaces
            .iter()
            .position(|w| {
                !project.is_null() && w.manifest["projectContextId"] == project["projectId"]
            })
            .or_else(|| {
                workspaces.iter().position(|w| {
                    s(&w.manifest["slug"]) != "tasks" && s(&w.manifest["name"]) != "Tasks"
                })
            })
    };
    if chosen.is_none() && !requested.is_empty() {
        props["missingIdentity"] = json!({"kind":"workspace","id":requested})
    }
    if let Some(idx) = chosen {
        // Canonical migration is a Rust filesystem operation, before any
        // conversation, report, preference or provenance opens.
        let mut workspace = workspaces[idx].clone();
        registry::canonicalize_selected(&mut workspace, context)?;
        if !registry::allowed(&workspace, context)? {
            return Err("private workspace".into());
        }
        let all = report::conversations(&workspace)?;
        let live: Vec<Value> = all.iter().filter(|r| !b(&r["archived"])).cloned().collect();
        let wanted = s(&query["conversationId"]).trim();
        let selected = if wanted.is_empty() {
            live.first().map(|r| s(&r["id"])).unwrap_or("draft-new")
        } else {
            wanted
        };
        let row = all.iter().find(|r| s(&r["id"]) == selected);
        if selected != "draft-new" && row.is_none() {
            props["missingIdentity"] = json!({"kind":"conversation","id":selected})
        } else {
            let draft = selected == "draft-new";
            let archived = row.is_some_and(|r| b(&r["archived"]));
            let mut visible = live.clone();
            if archived {
                visible.push(row.unwrap().clone())
            }
            let loops = report::loops(&workspace)?;
            let history: Vec<Value> = loops
                .iter()
                .filter(|r| s(&r["conversationId"]) == selected)
                .rev()
                .cloned()
                .collect();
            let conversation_report = if draft {
                report::draft(&workspace, context)
            } else {
                report::build(&workspace, selected, row, &all, &loops, context)?
            };
            let base = format!(
                "/api/codevalanche/workspaces/{}",
                encode(s(&workspace.manifest["id"]))
            );
            props["selected"] = json!({"workspace":workspace.manifest,"conversationSummaries":visible,"selectedConversationId":selected,"selectedConversationArchived":archived,"conversationReport":conversation_report,"agentLoopHistory":history,"studioModelPreference":report::preference(&workspace)?,"startProvenance":if draft{provenance(&workspace.manifest)}else{Value::Null},"projectHasConversations":!all.is_empty(),"tree":[],"treeTruncated":false,"selectedPath":null,"selectedPathRequested":!s(&query["path"]).trim().is_empty(),"selectedFileContent":null,"selectedFileUnsupported":null,"filesRequestUrl":format!("{base}/studio-files{}",if s(&query["path"]).is_empty(){String::new()}else{format!("?path={}",encode(s(&query["path"])))}),"panelsRequestUrl":format!("{base}/studio-panels"),"previewSession":null,"latestReviewCompare":null,"latestWorkspaceSnapshotId":null,"latestReviewRunId":null,"workspaceDurability":null,"intakeReport":null,"activityLedgerReport":null,"activityLedgerEnabled":true,"previewInspectorEnabled":true});
        }
    }
    let pc = json!({"displayName":context.pc_name,"tenantId":context.tenant_id,"userId":context.user_id});
    let digest =
        Sha256::digest(serde_json::to_vec(&json!({"pcIdentity":pc,"props":props})).unwrap());
    Ok(
        json!({"ok":true,"version":1,"pcIdentity":pc,"revision":format!("{digest:x}"),"shellProps":props}),
    )
}
fn s(v: &Value) -> &str {
    v.as_str().unwrap_or("")
}
fn b(v: &Value) -> bool {
    v.as_bool().unwrap_or(false)
}
fn gate() -> Result<std::sync::MutexGuard<'static, ()>> {
    static GATE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    GATE.lock()
        .map_err(|_| "bootstrap serialization poisoned".into())
}
fn now(c: &Context) -> String {
    c.now
        .clone()
        .unwrap_or_else(|| chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
}
fn encode(s: &str) -> String {
    let mut out = String::new();
    for byte in s.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(byte as char)
        } else {
            out.push_str(&format!("%{byte:02X}"))
        }
    }
    out
}
fn provenance(w: &Value) -> Value {
    let intent = s(&w["brief"]).trim();
    if intent.is_empty() {
        return Value::Null;
    }
    let mut sources = vec![
        json!({"id":"src_prompt","kind":"prompt","label":"Current user prompt","roles":["intent","copy","interaction"]}),
    ];
    if !s(&w["specReference"]).is_empty() {
        sources.push(json!({"id":"src_spec","kind":"spec","label":w["specReference"],"roles":["intent","copy"]}))
    }
    if !s(&w["selectedDemoReference"]).is_empty() {
        sources.push(json!({"id":"src_demo","kind":"demo","label":"Selected demo reference","roles":["interaction","layout"]}))
    }
    if !s(&w["imageReference"]).is_empty() {
        sources.push(json!({"id":"src_image","kind":"image","label":w["imageReference"],"roles":["visual","layout","copy"]}))
    }
    if !s(&w["figmaReference"]).is_empty() {
        sources.push(json!({"id":"src_figma","kind":"figma","label":"Selected Figma reference","roles":["visual","layout","copy"]}))
    }
    let has = |kind: &str| sources.iter().any(|v| s(&v["kind"]) == kind);
    let visual = if has("figma") {
        json!("Selected Figma reference")
    } else if has("image") {
        w["imageReference"].clone()
    } else {
        Value::Null
    };
    let mode = if sources.len() > 2 {
        "mixed"
    } else if has("figma") {
        "figma-grounded"
    } else if has("image") {
        "visual-reference"
    } else if has("demo") {
        "demo-replication"
    } else if has("spec") {
        "mixed"
    } else {
        "prompt-only"
    };
    let short = if intent.encode_utf16().count() > 600 {
        format!(
            "{}…",
            intent
                .chars()
                .scan(0, |n, c| {
                    *n += c.len_utf16();
                    if *n <= 600 { Some(c) } else { None }
                })
                .collect::<String>()
                .trim_end()
        )
    } else {
        intent.to_owned()
    };
    json!({"intent":short,"intakeMode":mode,"sources":sources,"authority":[{"axis":"visual","sourceLabel":visual},{"axis":"layout","sourceLabel":visual},{"axis":"interaction","sourceLabel":if has("demo"){"Selected demo reference"}else{"Current user prompt"}},{"axis":"copy","sourceLabel":"Current user prompt"}]})
}
#[cfg(test)]
#[path = "provenance_tests.rs"]
mod provenance_tests;
