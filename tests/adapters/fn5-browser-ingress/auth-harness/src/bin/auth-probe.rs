use fn5_browser_ingress_contracts::browser_auth::*;
use serde_json::{json, Value};
use std::io::{self, BufRead};
fn main() {
    for line in io::stdin().lock().lines() {
        let input: Value = serde_json::from_str(&line.unwrap()).unwrap();
        let output = match input["op"].as_str().unwrap() {
            "authorize" => {
                let subject = &input["subject"];
                let s = AuthenticatedBrowserSubject {
                    tenant_id: subject["tenantId"].as_str().unwrap().into(),
                    user_id: subject["userId"].as_str().unwrap().into(),
                    roles: serde_json::from_value(subject["roles"].clone()).unwrap(),
                    disabled_actions: serde_json::from_value(subject["disabledActions"].clone())
                        .unwrap(),
                    project_roles: std::collections::HashMap::new(),
                    constraints_available: true,
                };
                match authorize(
                    &s,
                    input["method"].as_str().unwrap(),
                    input["path"].as_str().unwrap(),
                ) {
                    Ok(()) => json!({"allowed":true}),
                    Err(e) => {
                        json!({"allowed":false,"status":e.status,"reason":e.reason,"detail":e.error})
                    }
                }
            }
            _ => panic!("synthetic probe op"),
        };
        println!("{}", output);
    }
}
