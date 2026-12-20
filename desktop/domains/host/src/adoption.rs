use crate::HttpReply;
use serde_json::{json, Value};

pub struct AdoptionIdentity {
    pub source: String,
    pub tenant_id: String,
    pub user_id: String,
}
pub struct AdoptionInventory {
    pub claimable_count: usize,
    pub unclaimable: Vec<Value>,
}
/// Project adoption owns its registry, manifests and recovery ledgers. The
/// destination is always the admitted account, never request JSON.
pub trait AdoptionAuthority: Send + Sync {
    fn describe(&self, identity: &AdoptionIdentity) -> Result<Value, ()>;
    fn inventory(&self, identity: &AdoptionIdentity) -> Result<AdoptionInventory, ()>;
    fn adopt(&self, identity: &AdoptionIdentity) -> Result<Value, ()>;
    fn resume(&self, identity: &AdoptionIdentity) -> Result<Value, ()>;
}
fn account(identity: &AdoptionIdentity) -> bool {
    identity.source == "supabase-account"
        && identity
            .tenant_id
            .strip_prefix("acct-")
            .is_some_and(|suffix| {
                suffix.len() == 16
                    && suffix
                        .bytes()
                        .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
            })
}
pub fn handle(
    projects: &dyn AdoptionAuthority,
    identity: Option<&AdoptionIdentity>,
    method: &str,
    body: &str,
) -> Option<HttpReply> {
    if !matches!(method, "GET" | "POST") {
        return None;
    }
    let identity = identity.filter(|identity| account(identity));
    if method == "GET" {
        let Some(identity) = identity else {
            return Some(HttpReply::json(
                200,
                json!({"ok":true,"workspaceCount":0,"conversationCount":0,"offered":false}),
            ));
        };
        let result = projects.describe(identity).and_then(|description| {
            projects
                .inventory(identity)
                .map(|inventory| (description, inventory))
        });
        return Some(match result {
            Ok((description, inventory)) => {
                let mut body = json!({"ok":true});
                if let Some(fields) = description.as_object() {
                    body.as_object_mut().unwrap().extend(fields.clone());
                }
                body["pendingLedgerRecoveryCount"] = json!(inventory.claimable_count);
                if !inventory.unclaimable.is_empty() {
                    body["unclaimableRecoveries"] = json!(inventory.unclaimable);
                }
                HttpReply::json(200, body)
            }
            Err(()) => HttpReply::json(500, json!({"ok":false,"error":"adoption_describe_failed"})),
        });
    }
    let Some(identity) = identity else {
        return Some(HttpReply::json(
            403,
            json!({"ok":false,"error":"account_session_required"}),
        ));
    };
    let body: Value = serde_json::from_str(body).unwrap_or(Value::Null);
    let action = body.get("action").and_then(Value::as_str);
    let result = match action {
        Some("adopt") => projects.adopt(identity),
        Some("resume-pending-ledgers") => projects.resume(identity),
        _ => {
            return Some(HttpReply::json(
                400,
                json!({"ok":false,"error":"adoption_action_invalid"}),
            ))
        }
    };
    Some(match result {
        Ok(result) => {
            let mut body = json!({"ok":true});
            if let Some(fields) = result.as_object() {
                body.as_object_mut().unwrap().extend(fields.clone());
            }
            HttpReply::json(200, body)
        }
        Err(()) => HttpReply::json(500, json!({"ok":false,"error":"adoption_failed"})),
    })
}
