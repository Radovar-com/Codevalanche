//! Replays scripts/fn3/zod-length-oracle.mts for FN-2 and FN-3: zod 4 counts
//! string lengths in code points, so an emoji counts once and a combining
//! sequence counts per code point. Each value sits at the schema's limit or
//! one past it; the Rust owner must take or refuse it exactly as zod does.
use serde_json::{json, Value};
include!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/support/app_folder.rs"));

fn cases(prefix: &str) -> Vec<(String, Vec<(String, bool)>)> {
    let fixture: Value = serde_json::from_str(include_str!("../../../../../tests/fixtures/fn3-agent-runtime/zod-length-node.json")).unwrap();
    let units = &fixture["units"];
    fixture["cases"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|case| case["id"].as_str().unwrap().starts_with(prefix))
        .map(|case| {
            let values = case["values"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| (units[v["unit"].as_str().unwrap()].as_str().unwrap().repeat(v["count"].as_u64().unwrap() as usize), v["ok"].as_bool().unwrap()))
                .collect();
            (case["id"].as_str().unwrap().to_owned(), values)
        })
        .collect()
}

struct NoTransport;
impl codevalanche_ai_connections::HttpTransport for NoTransport {
    fn execute(&self, _: codevalanche_ai_connections::HttpRequest) -> Result<codevalanche_ai_connections::HttpResponse, codevalanche_ai_connections::TransportError> {
        Err(codevalanche_ai_connections::TransportError::Upstream)
    }
}
struct NoCustody;
impl codevalanche_ai_connections::SecretCustody for NoCustody {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        Err("none".into())
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        Err("none".into())
    }
}

#[test]
fn fn2_routes_measure_strings_as_zod_does() {
    use codevalanche_ai_connections as fn2;
    let temp = tempfile::tempdir().unwrap();
    let root = app_folder(temp.path());
    let home = root.join("home");
    std::fs::create_dir_all(&home).unwrap();
    let env = std::collections::BTreeMap::from([
        ("HOME".to_owned(), home.to_string_lossy().into_owned()),
        ("USERPROFILE".to_owned(), home.to_string_lossy().into_owned()),
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(), root.join("user-data").to_string_lossy().into_owned()),
    ]);
    let context = fn2::Context::new(root.join("profile"), env, 0, std::sync::Arc::new(NoTransport), std::sync::Arc::new(NoCustody)).unwrap();
    let owner = fn2::domain::AiConnections::new(&context);
    let answer = |request: fn2::Request| -> (u16, Value) {
        let response = owner.handle(&context, &request).expect("owned route");
        (response.status, serde_json::from_slice(&response.body).unwrap_or(Value::Null))
    };
    let all = cases("fn2.");
    assert_eq!(all.len(), 3);
    let mut wrong = vec![];
    for (id, values) in all {
        for (value, ok) in values {
            let taken = match id.as_str() {
                // Past the schema the route answers "Unknown account action.".
                "fn2.accounts.alias" => {
                    let body = fn2::json_compat::from_host(&json!({"action":"alias","profileId":"acct_0000000a","alias":value}));
                    let (_, body) = answer(fn2::Request::new("POST", "/api/codevalanche-desktop/codex/accounts", body));
                    body["message"] != "Unknown account action."
                }
                "fn2.plugins.query.workspaceId" => {
                    let mut request = fn2::Request::new("GET", "/api/codevalanche-desktop/plugins", fn2::json_compat::from_host(&Value::Null));
                    request.query.insert("workspaceId".into(), value.clone());
                    let (status, body) = answer(request);
                    !(status == 400 && body["error"] == "plugins_query_invalid")
                }
                // The models routes compare through the same helper.
                "fn2.models.fresh" => fn2::zod_len(&value) <= 8,
                other => panic!("unreplayed case {other}"),
            };
            if taken != ok {
                wrong.push(format!("{id}: {} code points, {} UTF-16 units: zod {ok}, Rust {taken}", value.chars().count(), value.encode_utf16().count()));
            }
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

#[test]
fn fn3_reads_measure_strings_as_zod_does() {
    use codevalanche_agent_runtime::{http::runs::query, workspace::tools};
    let all = cases("fn3.");
    let mut wrong = vec![];
    let mut seen = 0;
    for (id, values) in all {
        for (value, ok) in values {
            let taken = match id.as_str() {
                "fn3.run-id" => query::read_id(&value),
                "fn3.code-search.query" => tools::search_inventory(&[], &json!({"query":value})).is_ok(),
                // Unit-tested beside `parse_strings` (a private module).
                "fn3.route-input.max" => continue,
                other => panic!("unreplayed case {other}"),
            };
            seen += 1;
            if taken != ok {
                wrong.push(format!("{id}: {} code points: zod {ok}, Rust {taken}", value.chars().count()));
            }
        }
    }
    assert_eq!(seen, 16);
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}
