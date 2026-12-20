use super::*;
use crate::json_compat::{drop_iterative, stringify, ValueGuard};
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ServiceScope {
    pub tenant_id: String,
    pub user_id: String,
    pub workspace_id: String,
    pub conversation_id: String,
}
impl ServiceScope {
    fn values(&self) -> [&str; 4] {
        [
            &self.tenant_id,
            &self.user_id,
            &self.workspace_id,
            &self.conversation_id,
        ]
    }
}
fn path(c: &Context, s: &ServiceScope) -> Result<PathBuf, String> {
    if s.values()
        .iter()
        .any(|s| s.trim().is_empty() || s.encode_utf16().count() > 512)
    {
        return Err("service_history_scope_invalid".into());
    }
    Ok(c.user_data
        .join("harness-private/service-actions")
        .join(format!("{}.json", hash(stringify(&json!(s.values()))))))
}
fn valid(v: &Value) -> bool {
    if !v.is_object()
        || text(&v["id"]).is_empty()
        || text(&v["id"]).len() > 128
        || !["supabase", "notion", "vercel", "cloudflare"].contains(&text(&v["service"]))
        || !["read", "change", "publish"].contains(&text(&v["operation"]))
        || !["running", "success", "denied", "failed", "reconnect"].contains(&text(&v["outcome"]))
        || text(&v["target"]).is_empty()
        || text(&v["target"]).len() > 200
        || millis(&v["at"]).is_none()
    {
        return false;
    }
    if let Some(link) = v.get("link") {
        let Ok(u) = url::Url::parse(text(link)) else {
            return false;
        };
        if text(link).len() > 2048
            || u.scheme() != "https"
            || !u.username().is_empty()
            || u.password().is_some()
            || u.query().is_some()
            || u.fragment().is_some()
            || !u.host_str().is_some_and(|h| {
                [
                    "supabase.com",
                    "www.notion.so",
                    "notion.so",
                    "notion.com",
                    "vercel.com",
                    "dash.cloudflare.com",
                ]
                .contains(&h)
            })
        {
            return false;
        }
    }
    true
}
fn list(c: &Context, s: &ServiceScope) -> Result<Vec<Value>, String> {
    let p = path(c, s)?;
    let raw = crate::storage::read_bytes(&p, 2097152).map_err(|_| "service_history_unreadable")?;
    let Some(raw) = raw else {
        return Ok(Vec::new());
    };
    if !c.custody.available() {
        return Err("service_history_unreadable".into());
    }
    let encrypted = ValueGuard::new(
        crate::json_compat::from_slice(&raw).map_err(|_| "service_history_unreadable")?,
    );
    if !encrypted["encryptedBase64"].is_string() {
        return Err("service_history_unreadable".into());
    }
    let clear = open(c, &encrypted).map_err(|_| "service_history_unreadable")?;
    let mut document = ValueGuard::new(
        crate::json_compat::from_str(&clear).map_err(|_| "service_history_unreadable")?,
    );
    let rows = document.as_array().ok_or("service_history_unreadable")?;
    if rows.len() > 500 || rows.iter().any(|v| !valid(v)) {
        return Err("service_history_unreadable".into());
    }
    match document.take() {
        Value::Array(rows) => Ok(rows),
        _ => unreachable!(),
    }
}
impl Services {
    pub fn history(&self, c: &Context, s: &ServiceScope) -> Result<Vec<Value>, String> {
        list(c, s)
    }
    pub fn record_action(&self, c: &Context, s: &ServiceScope, value: Value) -> Result<(), String> {
        let mut value = ValueGuard::new(value);
        if !c.custody.available() {
            return Err("service_history_encryption_unavailable".into());
        }
        if !valid(&value) {
            return Err("service_action_invalid".into());
        }
        let file = path(c, s)?;
        let lock = lock_for(&file);
        let _guard = lock.lock().unwrap_or_else(|p| p.into_inner());
        let mut document = ValueGuard::new(Value::Array(list(c, s)?));
        let rows = document.as_array_mut().unwrap();
        if rows.iter().any(|r| {
            r["id"] == value["id"]
                && (r["outcome"] != "running"
                    || ["service", "operation", "target"]
                        .iter()
                        .any(|k| r[k] != value[k]))
        }) {
            return Ok(());
        }
        let mut index = 0;
        while index < rows.len() {
            if rows[index]["id"] == value["id"] {
                drop_iterative(rows.remove(index));
            } else {
                index += 1;
            }
        }
        rows.push(value.take());
        if rows.len() > 500 {
            for row in rows.drain(..rows.len() - 500) {
                drop_iterative(row);
            }
        }
        crate::storage::write_json_atomic(&file, &seal(c, &stringify(&document))?)
    }
    pub fn export_history(&self, c: &Context, s: &ServiceScope) -> Result<String, String> {
        let mut rows = ValueGuard::new(Value::Array(list(c, s)?));
        for row in rows.as_array_mut().unwrap() {
            row.as_object_mut().unwrap().remove("id");
        }
        let mut document = ValueGuard::new(json!({"format":"codevalanche.service-actions.v1"}));
        document["actions"] = rows.take();
        crate::json_compat::to_string_pretty(&document)
            .map_err(|_| "service_history_unreadable".into())
    }
    pub(crate) fn connected_services(&self, c: &Context, r: &Request) -> Response {
        let result = (|| -> Result<Value, String> {
            let ws = r
                .query
                .get("workspaceId")
                .filter(|s| !s.is_empty() && crate::zod_len(s) <= 256)
                .ok_or("service_history_unavailable")?;
            let conv = r
                .query
                .get("conversationId")
                .filter(|s| !s.is_empty() && crate::zod_len(s) <= 256)
                .ok_or("service_history_unavailable")?;
            let folder = self.scope_root(ws)?;
            let authority = self
                .authority
                .as_ref()
                .ok_or("service_history_unavailable")?;
            let scope = authority.conversation_scope(ws, conv)?;
            let mut available = Vec::new();
            if c.custody.available()
                && self.read_supabase_binding(c, &folder)?.is_some()
                && self.statuses(c)["connectors"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|r| r["connectorId"] == "supabase" && r["state"] == "connected")
            {
                available.push("supabase")
            }
            let actions = if let Some(s) = scope {
                if s.workspace_id != *ws || s.conversation_id != *conv {
                    return Err("service_history_unavailable".into());
                }
                list(c, &s)?
            } else {
                Vec::new()
            };
            let mut document = json!({"ok":true,"available":available});
            document["actions"] = Value::Array(actions);
            Ok(document)
        })();
        match result {
            Ok(v) => Response::json(200, v),
            Err(e) if e == "workspace_forbidden" => Response::json(403, json!({"ok":false})),
            Err(_) => Response::error(400, "service_history_unavailable"),
        }
    }
}
