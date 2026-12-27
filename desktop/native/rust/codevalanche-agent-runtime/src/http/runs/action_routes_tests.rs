use super::{
    registered, RouteDefinition, RunAction, Value, ACTIONS, APPROVE, DECISION_CLIENT_ATTEMPT_MS,
    QUESTION, ROUTES, RUN_ID_INVALID, WORKSPACE_NOT_AUTHORIZED,
};
use serde_json::{json, Map};
use std::collections::BTreeSet;

#[path = "attention_projection_tests.rs"]
mod attention_projection;

fn strings(value: &Value) -> bool {
    let Some(list) = value.as_array() else {
        return false;
    };
    let mut keys = BTreeSet::new();
    !list.is_empty()
        && list.iter().all(|item| {
            item.as_str()
                .is_some_and(|s| !s.trim().is_empty() && keys.insert(s))
        })
}

fn fields(value: &Value, check: impl Fn(&Value) -> bool) -> bool {
    value.as_object().is_some_and(|map| {
        !map.is_empty() && map.iter().all(|(name, item)| !name.trim().is_empty() && check(item))
    })
}

fn precise(schemas: &Value) -> bool {
    let output = &schemas["response"];
    ["request", "response"].iter().all(|&key| {
        schemas[key]["type"] == "object"
            && fields(&schemas[key]["properties"], Value::is_object)
    }) && output["properties"]["ok"]["type"] == "boolean"
        && output["required"].as_array().is_some_and(|required| {
            required.iter().any(|name| name == "ok")
        })
}

fn complete(route: &RunAction, op: &Value) -> bool {
    let policy = &op["policy"];
    route.tag == route.owner.to_ascii_uppercase()
        && route.id == format!("runs.{}", route.owner)
        && op["method"] == route.method
        && op["path"] == route.path
        && op["action"] == route.action
        && ["request", "response"].iter().all(|&key| {
            op[key]["type"] == "object" && fields(&op[key]["properties"], Value::is_object)
        })
        && strings(&op["studio"]["required"])
        && policy["successStatus"] == super::super::action_contract::ACTION_SUCCESS_STATUS
        && precise(&policy["schemas"])
        && strings(&policy["errors"])
        && [RUN_ID_INVALID, WORKSPACE_NOT_AUTHORIZED].iter().all(|&code| {
            policy["errors"].as_array().is_some_and(|errors| {
                errors.iter().any(|error| error == code)
            })
        })
        && policy["deadlines"]["engine"].get("value") == Some(&Value::Null)
        && policy["deadlines"]["clientAttempt"]["value"].as_u64().is_some_and(|ms| {
            if route.key() == APPROVE.key() || route.key() == QUESTION.key() {
                ms == DECISION_CLIENT_ATTEMPT_MS
            } else {
                ms > 0
            }
        })
        && fields(&policy["limits"], |limit| {
            limit["value"].is_number()
                && limit["unit"].as_str().is_some_and(|s| !s.trim().is_empty())
        })
        && fields(&policy["deadlines"], |deadline| {
            deadline["unit"] == "ms"
                && deadline.get("value").is_some_and(|v| v.is_null() || v.is_number())
        })
        && fields(&policy["values"], strings)
}

#[test]
fn export_agent_action_contracts() {
    assert_eq!(super::super::action_reply::mutations::verify(false), [73, 78, 77, 71]);
    super::super::recover::read::verify_read();
    super::super::queued_steer::contract::verify_queued_steer();
    super::super::listing::history_contract::verify_history();
    super::super::admission_receipt::contract::verify_receipt();
    super::super::reads::contract::verify_events();
    super::super::service::request_contract::verify_request();
    super::super::prompt_queue_tick::contract::verify_tick();
    crate::http::metadata::attachments::read_contract::verify_read();
    crate::http::metadata::attachments::upload_contract::verify_upload();
    super::super::service::state_contract::verify_state();
    super::super::listing::running_contract::verify_running();
    super::super::controls::steer_contract::verify_steer();
    super::super::service::input_contract::verify_input();
    super::super::execution::run_contract::verify_run();
    super::super::recover::choice_contract::verify_choice();
    super::super::observation::contract::verify_observe();
    super::super::execution::stream_contract::verify_execution_stream();
    crate::workspace::http::prompt_queue::verify_prompt_queue();
    let mut operations = Map::new();
    let mut action_owners = Vec::with_capacity(ACTIONS.len());
    for route in ACTIONS {
        let op = attention_projection::declared(route);
        assert!(complete(route, &op), "{}: incomplete declaration", route.id);
        assert!(operations.insert(route.id.to_owned(), op).is_none());
        action_owners.push(json!({
            "id": route.id,
            "tag": route.tag,
            "owner": route.owner,
            "method": route.method,
            "path": route.path,
            "native": route.native,
            "action": route.action,
        }));
    }
    let messages = super::message_owners::declarations();
    let wire = json!({
        "operations": operations,
        "messages": messages,
        "actionOwners": action_owners,
    });
    println!("\nCV_AGENT_ACTIONS_WIRE {wire}");
}

#[test]
fn declarations_cannot_omit_a_wire_or_policy_section() {
    for route in ACTIONS {
        let op = attention_projection::declared(route);
        assert!(complete(route, &op), "{}", route.id);
        for key in ["path", "method", "action", "request", "response", "studio", "policy"] {
            let mut changed = op.clone();
            changed.as_object_mut().unwrap().remove(key).unwrap();
            assert!(!complete(route, &changed), "{} {key}", route.id);
        }
        for key in ["successStatus", "errors", "limits", "deadlines", "values", "schemas"] {
            let mut changed = op.clone();
            changed["policy"].as_object_mut().unwrap().remove(key).unwrap();
            assert!(!complete(route, &changed), "{} {key}", route.id);
        }
        for key in ["request", "response"] {
            let mut changed = op.clone();
            changed["policy"]["schemas"][key] = json!({});
            assert!(!complete(route, &changed), "{} schemas.{key}", route.id);
        }
        for (group, field) in [
            ("deadlines", "unit"),
            ("deadlines", "value"),
            ("limits", "unit"),
            ("limits", "value"),
        ] {
            let mut changed = op.clone();
            let entry = changed["policy"][group]
                .as_object_mut()
                .unwrap()
                .values_mut()
                .next()
                .unwrap();
            entry.as_object_mut().unwrap().remove(field).unwrap();
            assert!(!complete(route, &changed), "{} {group} {field}", route.id);
        }
    }
}

#[test]
fn action_wire_projection_matches_the_existing_message_contract() {
    let message: Value = serde_json::from_str(include_str!("../message_contract.json")).unwrap();
    for route in ACTIONS {
        let mut op = attention_projection::declared(route);
        op.as_object_mut().unwrap().remove("policy").unwrap();
        assert_eq!(op, message["operations"][route.id], "{}", route.id);
    }
}

fn table() -> Vec<RouteDefinition> {
    ROUTES.iter().map(|r| RouteDefinition { path: r.path, methods: r.methods }).collect()
}

#[test]
fn a_new_or_replaced_native_route_requires_a_declaration() {
    assert!(registered(ROUTES));
    let mut extra = table();
    extra.push(RouteDefinition { path: "/undeclared", methods: &[("POST", "agent.run")] });
    assert!(!registered(&extra));
    let mut split = table();
    let at = split.iter().position(|r| r.methods.len() > 1).unwrap();
    let path = split[at].path;
    let (first, rest) = split[at].methods.split_at(1);
    split[at].methods = first;
    split.insert(at + 1, RouteDefinition { path, methods: rest });
    assert!(!registered(&split));
    let mut replaced = table();
    let previous = replaced
        .iter_mut()
        .find(|r| ACTIONS.iter().all(|a| a.native != r.path))
        .unwrap();
    previous.path = "/replacement";
    assert!(!registered(&replaced));
    for action in ACTIONS {
        let index = ROUTES.iter().position(|r| r.path == action.native).unwrap();
        let mut missing = table();
        missing.remove(index);
        assert!(!registered(&missing), "{}", action.id);
        let mut duplicate = table();
        duplicate.push(RouteDefinition { path: action.native, methods: ROUTES[index].methods });
        assert!(!registered(&duplicate), "{}", action.id);
        let variants: &[&[(&str, &str)]] = &[
            &[],
            &[("GET", "agent.run")],
            &[("POST", "different")],
            &[("POST", "agent.run"), ("GET", "agent.run")],
        ];
        for &methods in variants {
            let mut changed = table();
            changed[index].methods = methods;
            assert!(!registered(&changed), "{} {methods:?}", action.id);
        }
    }
}
