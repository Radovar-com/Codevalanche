//! Test-only stdin/stdout probe: runs native contracts against synthetic values.
use codevalanche_browser_consent::*;
use serde_json::{json, Value};
use std::io::{self, BufRead};
fn main() {
    for line in io::stdin().lock().lines() {
        let v: Value = serde_json::from_str(&line.unwrap()).unwrap();
        let output = match v["op"].as_str().unwrap() {
            "normalize" => normalize_browser_settings(&v["settings"]),
            "remember" => remember_site_decision(
                &v["settings"],
                v["origin"].as_str().unwrap(),
                v["kind"].as_str().unwrap(),
                v["decision"].as_str().unwrap(),
            ),
            "route" => {
                let query: Vec<(String, String)> =
                    serde_json::from_value(v["query"].clone()).unwrap();
                let response = ConsentStore::new().route(
                    v["method"].as_str().unwrap(),
                    &query,
                    v["body"].as_str().unwrap().as_bytes(),
                    &ProfileContext::unavailable(),
                );
                let mut body: Value = serde_json::from_slice(&response.body).unwrap();
                if body.get("cursor").is_some() {
                    body["cursor"] = json!("CURSOR");
                }
                json!({"status":response.status,"headers":response.headers,"body":body})
            }
            _ => panic!("unknown synthetic operation"),
        };
        println!("{}", serde_json::to_string(&output).unwrap());
    }
}
