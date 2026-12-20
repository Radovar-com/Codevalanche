//! On-demand Missions definitions for Codex. Older CLIs and models without
//! native tool search can discover and run the same operations with JSON calls.
use serde_json::{json, Map, Value};

pub const DISCOVER: &str = "missions_discover";
pub const INVOKE: &str = "missions_invoke";

pub fn codex_tools(catalog: &[Value], native_namespace: bool) -> Vec<Value> {
    let mut tools = vec![
        json!({
            "type":"function", "name":DISCOVER,
            "description":"List project coordination operations, or read one operation's full instructions and input schema by exact name.",
            "inputSchema":{"type":"object","properties":{"name":{"type":"string"}},"additionalProperties":false},
            "deferLoading":false
        }),
        json!({
            "type":"function", "name":INVOKE,
            "description":"Run a discovered project coordination operation with the arguments specified by its schema.",
            "inputSchema":{"type":"object","properties":{"name":{"type":"string"},"arguments":{"type":"object","additionalProperties":true}},"required":["name","arguments"],"additionalProperties":false},
            "deferLoading":false
        }),
    ];
    if native_namespace {
        let deferred: Vec<_> = catalog
            .iter()
            .map(|tool| {
                json!({
                    "type":"function", "name":tool["name"], "description":tool["description"],
                    "inputSchema":tool["inputSchema"], "deferLoading":true
                })
            })
            .collect();
        tools.push(json!({
            "type":"namespace", "name":"missions",
            "description":"Coordinate this project's agents and work.",
            "tools":deferred
        }));
    }
    tools
}

/// The shell supplies the catalog only after checking this run's coordinator
/// scope. Native calls, including those from older threads, use the same owner.
pub fn call(
    catalog: &[Value],
    tool: &str,
    args: &Map<String, Value>,
    execute: impl FnOnce(&str, &Map<String, Value>) -> Value,
) -> Value {
    if tool != DISCOVER && tool != INVOKE {
        return execute(tool, args);
    }
    if tool == DISCOVER && args.is_empty() {
        let names: Vec<_> = catalog.iter().map(|tool| &tool["name"]).collect();
        return json!({"ok":true,"names":names});
    }
    let Some(name) = args.get("name").and_then(Value::as_str) else {
        return json!({"ok":false,"error":"Expected an exact operation name from missions_discover."});
    };
    let Some(definition) = catalog.iter().find(|definition| definition["name"] == name) else {
        return json!({"ok":false,"error":"Unknown Missions operation. List available names with missions_discover."});
    };
    if tool == DISCOVER && args.len() == 1 {
        return json!({"ok":true,"tool":definition});
    }
    if tool == INVOKE && args.len() == 2 {
        let input = &args["arguments"];
        if let Some(arguments) = input.as_object() {
            if let Err(error) = codevalanche_projects::studio::history::parse_schema(&definition["inputSchema"], input)
            {
                let issue = error.details.as_ref().and_then(|details| details["issues"].get(0));
                return json!({
                    "ok":false, "error":format!("Arguments do not match {name}."),
                    "path":issue.map(|i| &i["path"]), "problem":issue.and_then(|i| i["code"].as_str())
                });
            }
            return execute(name, arguments);
        }
    }
    json!({"ok":false,"error":"missions_discover accepts only name; missions_invoke requires name and an arguments object."})
}

#[cfg(test)]
mod tests {
    use super::*;

    fn catalog() -> Vec<Value> {
        let catalog: Value = serde_json::from_str(include_str!(
            "../../codevalanche-claude-permission-bridge/src/catalog.json"
        ))
        .unwrap();
        catalog["missions"].as_array().unwrap().clone()
    }

    #[test]
    fn startup_carries_only_two_flat_functions_and_optional_native_deferred_tools() {
        let catalog = catalog();
        let plain = codex_tools(&catalog, false);
        assert_eq!(plain.len(), 2);
        assert_eq!(plain[0]["name"], DISCOVER);
        assert_eq!(plain[1]["name"], INVOKE);
        assert!(!serde_json::to_string(&plain).unwrap().contains("missions_start_agents"));
        let native = codex_tools(&catalog, true);
        assert_eq!(native[..2], plain);
        assert_eq!(native.len(), 3);
        assert_eq!(native[2]["name"], "missions");
        let tools = native[2]["tools"].as_array().unwrap();
        assert_eq!(tools.len(), catalog.len());
        for (tool, canonical) in tools.iter().zip(catalog) {
            assert_eq!(tool["deferLoading"], true);
            for field in ["name", "description", "inputSchema"] {
                assert_eq!(tool[field], canonical[field]);
            }
        }
    }

    #[test]
    fn discovery_returns_only_names_or_one_complete_canonical_schema() {
        let catalog = catalog();
        let read = |args: Value| {
            call(&catalog, DISCOVER, args.as_object().unwrap(), |_, _| {
                panic!("discovery executed an operation")
            })
        };
        let list = read(json!({}));
        assert_eq!(list["names"], json!(crate::tools::NAMES));
        assert!(!list.to_string().contains("properties"));
        for definition in &catalog {
            assert_eq!(
                read(json!({"name":definition["name"]})),
                json!({"ok":true,"tool":definition})
            );
        }
        assert_eq!(read(json!({"name":1}))["ok"], false);
        assert_eq!(read(json!({"name":"missions_list_agents","extra":true}))["ok"], false);
    }

    #[test]
    fn native_and_portable_calls_reach_the_owner_with_the_same_name_and_arguments() {
        let catalog = catalog();
        let name = "missions_start_agents";
        let arguments = json!({"agents":[{"title":"Review","instructions":"Read the changes."}]});
        let execute = |actual: &str, args: &Map<String, Value>| {
            assert_eq!(actual, name);
            assert_eq!(json!(args), arguments);
            json!({"ok":true,"receipt":"same owner"})
        };
        let native = call(&catalog, name, arguments.as_object().unwrap(), execute);
        let portable = call(
            &catalog,
            INVOKE,
            json!({"name":name,"arguments":arguments}).as_object().unwrap(),
            execute,
        );
        assert_eq!(native, portable);
        for invalid in [
            json!({"name":INVOKE,"arguments":{}}),
            json!({"name":DISCOVER,"arguments":{}}),
            json!({"name":"browser_open","arguments":{}}),
            json!({"name":name,"arguments":[]}),
            json!({"name":name,"arguments":{}}),
            json!({"name":name,"arguments":{"agents":[]}}),
            json!({"name":name,"arguments":{"agents":[{"title":"Review","instructions":"Read","isolation":"unknown"}]}}),
            json!({"name":"missions_read_agent","arguments":{"agent":"a","count":"1"}}),
            json!({"name":"missions_read_agent","arguments":{"agent":"a","count":101}}),
            json!({"name":"missions_read_agent","arguments":{"agent":"a","count":1.5}}),
            json!({"name":name}),
            json!({"name":name,"arguments":{},"other":42}),
        ] {
            let answer = call(&catalog, INVOKE, invalid.as_object().unwrap(), |_, _| {
                panic!("invalid invocation reached owner")
            });
            assert_eq!(answer["ok"], false);
        }
    }

    #[test]
    fn a_portable_call_uses_the_missions_engine_and_the_original_call_receipt() {
        let folder = tempfile::tempdir().unwrap();
        let (missions, _) = crate::engine_tests::setup(&folder);
        let catalog = catalog();
        let invoke = |name: &str, arguments: Value| {
            let wrapped = json!({"name":name,"arguments":arguments});
            call(&catalog, INVOKE, wrapped.as_object().unwrap(), |operation, args| {
                crate::tools::call_in_run(
                    &missions,
                    crate::engine_tests::WS,
                    Some("run_coord_1"),
                    "call_fixture",
                    operation,
                    args,
                )
            })
        };
        let args = json!({"agents":[{"title":"Review","instructions":"Read the changes."}]});
        let started = invoke("missions_start_agents", args.clone());
        assert_eq!(started["ok"], true, "{started}");
        let retried = invoke("missions_start_agents", args);
        assert_eq!(retried["agents"][0]["id"], started["agents"][0]["id"]);
        assert_eq!(missions.store.agents(crate::engine_tests::WS).unwrap().len(), 1);
        let invalid = invoke("missions_list_agents", json!({"unrecognized":42}));
        assert_eq!(invalid["ok"], false, "{invalid}");
        assert_eq!(invalid["problem"], "unrecognized_keys");
    }
}
