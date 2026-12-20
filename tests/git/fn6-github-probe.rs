use std::io::{self, BufRead};
#[allow(dead_code)]
mod native {
    use codevalanche_workspace_github::GithubService;
    use codevalanche_workspace_web_core::{Context, Params, Request};
    use serde_json::{json, Value};
    use std::{collections::BTreeMap, sync::Mutex};
    include!("fn6-github-native.rs");
    pub fn route(input: &Value) -> Value {
        let (_temp, mut ctx, m, process) = fixture();
        if let Some(pr) = input.get("pr") {
            *process.pr.lock().unwrap() = pr.clone()
        }
        if let Some(settings) = input.get("settings") {
            fs::write(
                ctx.projects.profile_dir.join("settings.json"),
                json!({"git":settings}).to_string(),
            )
            .unwrap()
        }
        if input["unauthenticated"] == true {
            ctx.github = None
        }
        if input["picker"] == true {
            ctx.github_import_root = None;
        }
        let tail = input["tail"].as_str().unwrap();
        let method = input["method"].as_str().unwrap();
        let target = if tail == "import-github" {
            "/api/codevalanche/workspaces/import-github".to_string()
        } else {
            format!(
                "/api/codevalanche/workspaces/{}/{tail}",
                m["id"].as_str().unwrap()
            )
        };
        let mut req = if let Some(raw) = input["rawBody"].as_str() {
            Request::new(method, &target, BTreeMap::new(), raw.as_bytes().to_vec()).unwrap()
        } else {
            Request::json_request(method, &target, &input["body"]).unwrap()
        };
        for (k, v) in input["headers"].as_object().into_iter().flatten() {
            req.headers
                .insert(k.to_lowercase(), v.as_str().unwrap().into());
        }
        let response =
            GithubService::new().handle(&ctx, &req, &params(&m, input["number"].as_str()));
        let mut body = response.body;
        normalize(&mut body, m["id"].as_str().unwrap());
        json!({"status":response.status,"body":body,"headers":response.headers})
    }
    fn normalize(v: &mut Value, id: &str) {
        match v {
            Value::String(s) => {
                if s == id {
                    *s = "workspace".into()
                }
                if s.contains("CODEVALANCHE_UNTRUSTED_DATA") {
                    *s = regex::Regex::new("id=[a-f0-9]{16}")
                        .unwrap()
                        .replace_all(s, "id=0000000000000000")
                        .into_owned()
                }
            }
            Value::Object(o) => {
                for (_, v) in o {
                    normalize(v, id)
                }
            }
            Value::Array(a) => {
                for v in a {
                    normalize(v, id)
                }
            }
            _ => (),
        }
    }
}
fn main() {
    for line in io::stdin().lock().lines() {
        let input: serde_json::Value = serde_json::from_str(&line.unwrap()).unwrap();
        let output = match input["op"].as_str() {
            Some("route") => native::route(&input),
            Some("source") => {
                serde_json::json!({"ok":true,"value":codevalanche_github::source::parse(&input["input"])})
            }
            Some("importPlan") => {
                serde_json::json!({"ok":true,"value":codevalanche_github::source::import_plan(&input["source"],&input["options"])})
            }
            Some("taskTarget") => {
                serde_json::json!({"ok":true,"value":codevalanche_github::task::target(input["input"].as_str().unwrap_or(""),input["repository"].as_str())})
            }
            _ => codevalanche_workspace_github::route_contract(&input),
        };
        println!("{}", output);
    }
}
