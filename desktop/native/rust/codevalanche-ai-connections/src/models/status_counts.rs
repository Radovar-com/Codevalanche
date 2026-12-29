//! Only the number shown on the provider evidence line belongs to this view.
use serde::Serialize;
use serde_json::{json, Map, Value};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplayCount {
    pub model_count: usize,
}

#[derive(Serialize)]
#[serde(untagged)]
enum StatusRow {
    Counted {
        #[serde(flatten)]
        count: DisplayCount,
        #[serde(flatten)]
        rest: Map<String, Value>,
    },
    Uncounted(Value),
}

impl From<Value> for StatusRow {
    fn from(row: Value) -> Self {
        let Value::Object(mut rest) = row else {
            return Self::Uncounted(row);
        };
        // Pass all other fields through untouched, even on older rows without a count.
        let Some(model_count) = rest.get("modelCount")
            .and_then(Value::as_u64)
            .and_then(|n| usize::try_from(n).ok())
        else {
            return Self::Uncounted(Value::Object(rest));
        };
        rest.remove("modelCount");
        Self::Counted { count: DisplayCount { model_count }, rest }
    }
}

#[derive(Serialize)]
struct StatusPage {
    providers: Vec<StatusRow>,
}

pub(super) fn reply(rows: Vec<Value>) -> Value {
    json!(StatusPage { providers: rows.into_iter().map(StatusRow::from).collect() })
}
