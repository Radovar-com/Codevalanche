use crate::{error::CommandResult, model, source, task, Result};
use serde_json::{json, Value};
pub fn dispatch(input: &Value) -> Value {
    if input["op"] == "activity" {
        let mut t = HttpRecorded {
            replies: input["replies"].as_array().cloned().unwrap_or_default(),
            calls: vec![],
        };
        let result = crate::activity::read(
            &mut t,
            &input["state"],
            input["remote"].as_str().unwrap_or(""),
            input["token"].as_str(),
        );
        return json!({"ok":true,"value":{"result":result,"calls":t.calls}});
    }
    if matches!(
        input["op"].as_str(),
        Some(
            "clientTask"
                | "clientComment"
                | "clientList"
                | "clientGet"
                | "clientInspect"
                | "clientCreate"
                | "clientMerge"
        )
    ) {
        return client(input);
    }
    let result: Result<Value> = match input["op"].as_str().unwrap_or("") {
        "watch" => Ok(crate::watch::run_fixture(input)),
        "argsAllowed" => crate::args::assert_allowed(
            &serde_json::from_value::<Vec<String>>(input["args"].clone()).unwrap(),
            input["repository"].as_str(),
        )
        .map(|_| Value::Null),
        "list" => model::list(&input["payload"]),
        "detail" => model::detail(&input["payload"]),
        "checks" => model::checks(&input["payload"]),
        "listArgs" => model::list_args(&input["input"]).map(|v| json!(v)),
        "viewArgs" => model::view_args(&input["number"]).map(|v| json!(v)),
        "failure" => Err(crate::error::classify_failure(
            &serde_json::from_value::<CommandResult>(input["result"].clone()).unwrap(),
        )),
        "source" => Ok(source::parse(&input["input"])),
        "importPlan" => Ok(source::import_plan(&input["source"], &input["options"])),
        "activityRepository" => Ok(crate::activity::repository(
            input["remote"].as_str().unwrap_or(""),
        )),
        "taskTarget" => Ok(task::target(
            input["input"].as_str().unwrap_or(""),
            input["repository"].as_str(),
        )),
        _ => Err(crate::GithubError::request("unknown probe operation")),
    };
    match result {
        Ok(value) => json!({"ok":true,"value":value}),
        Err(e) => json!({"ok":false,"code":e.code,"detail":e.detail}),
    }
}
struct HttpRecorded {
    replies: Vec<Value>,
    calls: Vec<Value>,
}
impl crate::activity::HttpTransport for HttpRecorded {
    fn get_many(
        &mut self,
        requests: &[crate::activity::HttpRequest],
    ) -> Vec<Result<crate::activity::HttpResponse>> {
        requests.iter().map(|request| self.get(request)).collect()
    }
    fn get(&mut self, r: &crate::activity::HttpRequest) -> Result<crate::activity::HttpResponse> {
        self.calls
            .push(json!({"url":r.url,"headers":r.headers,"cache":r.cache}));
        let v = &self.replies[self.calls.len() - 1];
        Ok(crate::activity::HttpResponse {
            status: v["status"].as_u64().unwrap_or(500) as u16,
            body: v["body"].as_str().unwrap_or("").as_bytes().to_vec(),
        })
    }
}

struct Recorded {
    replies: Vec<Value>,
    calls: Vec<Value>,
}
impl crate::client::GhTransport for Recorded {
    fn execute(&mut self, r: crate::client::GhRequest<'_>) -> Result<CommandResult> {
        self.calls
            .push(json!({"args":r.args,"timeoutMs":r.timeout_ms}));
        let v = self
            .replies
            .get(self.calls.len() - 1)
            .cloned()
            .unwrap_or(json!({"exitCode":1,"stdout":"","stderr":"missing recorded reply"}));
        if let Some(spawn) = v.get("throw") {
            return Err(crate::error::classify_spawn(
                spawn["code"].as_str().unwrap_or(""),
                spawn["message"].as_str().unwrap_or(""),
                r.timeout_ms,
            ));
        }
        serde_json::from_value(v)
            .map_err(|_| crate::GithubError::payload("invalid recorded result"))
    }
}
fn client(input: &Value) -> Value {
    let runner = Recorded {
        replies: input["replies"].as_array().cloned().unwrap_or_default(),
        calls: vec![],
    };
    let repo = input["target"]["repository"]
        .as_str()
        .or(input["repository"].as_str())
        .unwrap_or("octo/private");
    let mut client = crate::client::GithubClient::new(
        runner,
        repo,
        std::env::current_dir().unwrap(),
        "fixture-token",
    )
    .unwrap();
    let result = match input["op"].as_str().unwrap() {
        "clientTask" => client
            .read_task(&input["target"], "0123456789abcdef")
            .map(|mut v| {
                let context = v["context"].as_str().unwrap();
                v["context"] = json!(context
                    .lines()
                    .skip(2)
                    .take(context.lines().count() - 3)
                    .collect::<Vec<_>>()
                    .join("\n"));
                v
            }),
        "clientComment" => client
            .comment(
                &input["target"],
                input["body"].as_str().unwrap_or(""),
                input["confirmed"] == true,
            )
            .map(|_| Value::Null),
        "clientList" => client.list(&input["filter"]),
        "clientGet" => client.get(input["number"].as_u64().unwrap_or(0)),
        "clientInspect" => client.inspect(input["timeoutMs"].as_u64().unwrap_or(30000)),
        "clientCreate" => client.create(&input["input"]).map(|v| json!(v)),
        "clientMerge" => client
            .merge(
                input["number"].as_u64().unwrap_or(0),
                input["method"].as_str().unwrap_or(""),
                input["headSha"].as_str().unwrap_or(""),
            )
            .map(|_| Value::Null),
        _ => unreachable!(),
    };
    match result {
        Ok(result) => json!({"ok":true,"value":{"result":result,"calls":client.transport.calls}}),
        Err(e) => {
            json!({"ok":false,"code":e.code,"detail":e.detail,"calls":client.transport.calls})
        }
    }
}
