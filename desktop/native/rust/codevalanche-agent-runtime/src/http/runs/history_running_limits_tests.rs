use super::{child_envelope, plan_envelope, CHILD_FORMATS};
use serde_json::{json, Value};

fn plan(count: usize) -> Value {
    let steps: Vec<_> = (0..count)
        .map(|i| json!({"id":i.to_string(),"state":"pending","title":"step"}))
        .collect();
    json!({
        "format":"codevalanche.agent_plan.v1","source":"acp_agent","planId":"plan",
        "steps":steps,"currentStepId":null,"activity":{"kind":"tool"},
        "updatedAt":"2026-01-01T00:00:00.000Z"
    })
}

#[test]
fn running_activity_limits_in_utf16() {
    let corpus = include_str!("../../../../../../../tests/contracts/agent-text-limits.json");
    let rows: Vec<Value> = serde_json::from_str(corpus).expect("activity limits");
    for row in rows {
        let field = row["field"].as_str().expect("field");
        let text = "a".repeat(row["ascii"].as_u64().expect("ascii") as usize)
            + &"🚀".repeat(row["astral"].as_u64().expect("astral") as usize);
        let ok = row["ok"].as_bool().expect("ok");
        if matches!(field, "detail" | "resultPreview") {
            for format in CHILD_FORMATS {
                let mut wire = json!({
                    "format":format,"source":"claude_cli","childId":"child","label":"step",
                    "parentChildId":null,"role":null,"status":"finished"
                });
                wire[field] = json!(text);
                let result = child_envelope(&wire);
                assert_eq!(result, ok.then(|| ("child".to_owned(), "finished".to_owned())), "{row}");
            }
        } else {
            let mut wire = plan(1);
            if field == "title" {
                wire["steps"][0]["title"] = json!(text);
            } else {
                wire["activity"][field] = json!(text);
            }
            assert_eq!(plan_envelope(&wire).is_some(), ok, "{row}");
        }
    }
}

#[test]
fn running_plan_counts_steps() {
    assert!(plan_envelope(&plan(60)).is_some());
    assert!(plan_envelope(&plan(61)).is_none());
}
