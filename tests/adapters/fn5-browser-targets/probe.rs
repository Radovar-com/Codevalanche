use codevalanche_browser_cdp::Utf16String;
use fn5_browser_targets_contracts::targets::*;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{self, Read},
};
fn text(v: &Value) -> &str {
    v.as_str().unwrap_or("")
}
fn answer(row: &Value) -> Value {
    let result = match text(&row["mode"]) {
        "target" => {
            let c = &row["context"];
            let refs: HashMap<String, String> =
                serde_json::from_value(c["references"].clone()).unwrap_or_default();
            let context = TargetContext {
                session_key: text(&c["sessionKey"]),
                snapshot: c.get("snapshot").filter(|v| !v.is_null()),
                references: &refs,
                session_generation: c["sessionGeneration"].as_u64().unwrap_or(1),
                document_generation: c["documentGeneration"].as_u64().unwrap_or(1),
                human_epoch: c["humanControlEpoch"].as_u64().unwrap_or(0),
                navigation_in_flight: c["navigationInFlight"] == true,
            };
            resolve_optional_target(
                &row["input"],
                text(&row["prefix"]),
                if row["contextMissing"] == true {
                    None
                } else {
                    Some(&context)
                },
            )
            .map(|t| {
                let (kind, units) = match t.selector {
                    TargetSelector::Scalar(s) => ("scalar", s.encode_utf16().collect::<Vec<_>>()),
                    TargetSelector::JsonLiteral(s) => (
                        "json",
                        Utf16String::from_json(&s).unwrap().as_units().to_vec(),
                    ),
                };
                json!({"isReference":t.is_reference,"selectorKind":kind,"selectorUnits":units})
            })
        }
        "authority" => {
            let env = serde_json::from_value::<HashMap<String, String>>(row["environment"].clone())
                .unwrap_or_default();
            validate_visible_authority(
                &row["value"],
                &env,
                text(&row["workspaceId"]),
                row["runKey"].as_str(),
            )
            .map(|value| value.unwrap_or(Value::Null))
        }
        "visible" => assert_visible_input(
            row["required"] == true,
            row.get("requested").filter(|v| !v.is_null()),
            row.get("stored").filter(|v| !v.is_null()),
            text(&row["workspaceId"]),
            row["runKey"].as_str(),
            text(&row["origin"]),
            row["visible"] == true,
        )
        .map(|_| Value::Null),
        "point" => assert_visible_point(
            row.get("box").filter(|v| !v.is_null()),
            row.get("viewport").filter(|v| !v.is_null()),
        )
        .map(|(x, y)| json!({"x":x,"y":y})),
        "kind" => Ok(json!(failure_kind(&codevalanche_browser_cdp::Error::new(
            text(&row["code"])
        )))),
        _ => panic!("unknown probe mode"),
    };
    match result {
        Ok(value) => json!({"ok":true,"value":value}),
        Err(error) => json!({"ok":false,"code":error.code}),
    }
}
fn main() {
    let mut input = String::new();
    io::stdin().read_to_string(&mut input).unwrap();
    let rows: Vec<Value> = serde_json::from_str(&input).unwrap();
    println!("{}", json!(rows.iter().map(answer).collect::<Vec<_>>()));
}
