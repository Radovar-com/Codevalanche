//! The ledger supplies the field rules for the GET writer and its projection.
use super::runs::action_reply::{member, receipt, Field, Flag, Plain, Receipt, Writer};
use codevalanche_projects::{http::NativeResponse, ProjectsError, ProjectsResult};
use serde::{ser::SerializeMap, Serialize, Serializer};
use serde_json::{json, Map, Value};

pub(super) enum Read {}
pub(super) enum Save {}

pub(super) struct Decisions<'a>(&'a [Value]);

impl Serialize for Decisions<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_seq(self.0.iter().map(ListedDecision))
    }
}

// Read the same static rules that validate the ledger and feed the HTTP export.
// Traverse the stored keys, so a sparse row stays sparse and keeps its extensions.
struct ListedDecision<'a>(&'a Value);

impl Serialize for ListedDecision<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let Some(row) = self.0.as_object() else {
            return self.0.serialize(serializer);
        };
        let fields = crate::workspace::ledger::schema("review")["properties"].as_object();
        let mut map = serializer.serialize_map(Some(row.len()))?;
        for (key, value) in row {
            if let Some((name, rule)) = fields.and_then(|fields| fields.get_key_value(key)) {
                let name = name.as_str();
                match (rule["type"].as_str(), value) {
                    (Some("string"), Value::String(text)) => {
                        member(&mut map, name, &text.as_str())?;
                        continue;
                    }
                    (Some("boolean"), Value::Bool(flag)) => {
                        member(&mut map, name, flag)?;
                        continue;
                    }
                    (Some("integer"), Value::Number(number)) => {
                        if let Some(revision) = number.as_u64() {
                            member(&mut map, name, &revision)?;
                            continue;
                        }
                    }
                    (None, Value::Null | Value::String(_))
                        if rule["anyOf"][0]["type"] == "string" && rule["anyOf"][1]["type"] == "null" => {
                        member(&mut map, name, &value.as_str())?;
                        continue;
                    }
                    _ => {}
                }
            }
            map.serialize_entry(key, value)?;
        }
        map.end()
    }
}

impl Field for ListedDecision<'_> {
    fn schema() -> Value {
        Decision::schema()
    }
}

impl Field for Decisions<'_> {
    fn schema() -> Value {
        json!({"type":"array","items": ListedDecision::schema()})
    }
}

#[derive(Serialize)]
#[serde(transparent)]
pub(super) struct Decision<'a>(&'a Map<String, Value>);

impl Field for Decision<'_> {
    fn schema() -> Value {
        crate::workspace::ledger::schema("review").clone()
    }
}

receipt! { Ledger<'a> {
    ok: Flag<true> => "ok",
    decisions: Decisions<'a> => "decisions",
} }
receipt! { Saved<'a> {
    ok: Flag<true> => "ok",
    decision: Decision<'a> => "decision",
} }

impl Receipt for Ledger<'_> { type Route = Read; }
impl Plain for Ledger<'_> {}
impl Receipt for Saved<'_> { type Route = Save; }
impl Plain for Saved<'_> {}

fn invalid() -> ProjectsError {
    ProjectsError::new(500, "", crate::workspace::review::INVALID)
}

pub(crate) fn list(rows: &Value) -> ProjectsResult<NativeResponse> {
    let decisions = Decisions(rows.as_array().ok_or_else(invalid)?);
    let (status, body) = Writer::<Read>::metadata(200, Ledger { ok: Flag, decisions });
    Ok(NativeResponse::json(status, body))
}

pub(crate) fn saved(status: u16, row: &Value) -> ProjectsResult<NativeResponse> {
    let decision = Decision(row.as_object().ok_or_else(invalid)?);
    let (status, body) = Writer::<Save>::metadata(status, Saved { ok: Flag, decision });
    Ok(NativeResponse::json(status, body))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http::{response::AgentResponse, runs::{action_reply::mutations::verify_message, probe_plain}};

    fn samples() -> Vec<AgentResponse> {
        let created = json!({
            "id":"a","workspaceId":"w","runId":"r","path":"f","decision":"accepted",
            "createdAt":"2026-01-02T10:00:00Z","revision":1
        });
        let revised = json!({
            "id":"b","workspaceId":"w","runId":"r","path":"f","kind":"comment",
            "commentId":"c","revision":2,"deleted":true,"comment":null,"scope":"hunk",
            "hunkId":format!("hunk_{}", "a".repeat(32)), "diffSha256":"a".repeat(64),
            "createdAt":"2026-01-02T11:00:00Z"
        });
        let rows = json!([created, revised]);
        vec![
            list(&json!([])).unwrap().into(), list(&rows).unwrap().into(),
            saved(201, &created).unwrap().into(), saved(200, &revised).unwrap().into(),
        ]
    }

    #[test]
    fn verify_review_replies() {
        let rows = samples();
        for (row, expected) in rows.iter().zip([200, 200, 201, 200]) {
            assert_eq!(row.status, expected);
            assert_eq!(row.headers, NativeResponse::json(expected, Value::Null).headers);
        }
        let body = |i: usize| serde_json::from_slice::<Value>(&rows[i].body).unwrap();
        assert_eq!(body(0), json!({"ok":true,"decisions":[]}));
        assert_eq!(body(1)["decisions"], json!([body(2)["decision"],body(3)["decision"]]));
        assert_eq!(body(2)["decision"]["decision"], "accepted");
        assert_eq!(body(3)["decision"]["deleted"], true);
        assert_eq!(verify_message("ai-review-decisions", samples, 28), 88);
    }

    #[test]
    fn export_review_replies() {
        let route = crate::http::routes::ROUTES.iter()
            .find(|r| r.path.ends_with("/ai-review-decisions")).unwrap();
        assert_eq!(route.methods, &[("GET", "workspace.read"), ("POST", "workspace.edit")]);
        let (rows, shapes, _) = probe_plain(samples, None);
        assert_eq!(shapes, [Ledger::schema(), Ledger::schema(), Saved::schema(), Saved::schema()]);
        let export = json!({
            "Ledger":{"statuses":[rows[0].status],"response":shapes[0]},
            "Saved":{"statuses":[rows[3].status,rows[2].status],"response":shapes[2]},
        });
        println!("\nCV_F30_LEDGER {export}");
    }
}
