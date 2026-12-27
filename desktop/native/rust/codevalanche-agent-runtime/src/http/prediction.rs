//! Structural composer facts and the incumbent small-action fallback policy.
use super::runs::action_reply::{receipt, Field, Plain, Receipt, Writer};
use codevalanche_projects::http::NativeResponse;
use serde_json::{json, Value};

pub(super) const POST: &str = "POST";
pub(super) const CONTENT: &str = "application/json";
pub(super) const MAX_BYTES: usize = 512;
const MAX_UTF16: usize = 512;

macro_rules! codes {
    ($name:ident, $($code:literal),+ $(,)?) => {
        #[derive(serde::Serialize)]
        pub(super) struct $name(&'static str);

        impl $name {
            fn read(value: &str) -> Option<Self> {
                match value {
                    $($code => Some(Self($code)),)+
                    _ => None,
                }
            }
        }

        impl Field for $name {
            fn schema() -> Value {
                json!({"type": "string", "enum": [$($code),+]})
            }
        }
    };
}

codes!(Evidence, "failed", "passed", "unknown");
codes!(Action, "fix_tests", "run_tests", "commit", "review");

receipt! { Facts {
    tests: Evidence => "tests",
    changed: bool => "changed",
    failed: bool => "failed",
} }

pub fn parse(body: &str) -> Option<Value> {
    if body.encode_utf16().count() > MAX_UTF16 {
        return None;
    }
    let value: Value = serde_json::from_str(body).ok()?;
    if value.as_object()?.len() != 3 {
        return None;
    }
    let facts = Facts {
        tests: Evidence::read(value["tests"].as_str()?)?,
        changed: value["changed"].as_bool()?,
        failed: value["failed"].as_bool()?,
    };
    Some(json!(facts))
}

pub(super) enum Suggest {}
receipt! { Suggestion {
    action: Option<Action> => "action",
} }
impl Receipt for Suggestion { type Route = Suggest; }
impl Plain for Suggestion {}

#[derive(serde::Serialize)]
pub(super) struct NoAction;
impl Field for NoAction {
    fn schema() -> Value {
        json!({"type":"null"})
    }
}

receipt! { Refused {
    action: NoAction => "action",
} }
impl Receipt for Refused { type Route = Suggest; }
impl Plain for Refused {}

#[repr(u16)]
pub(super) enum Refusal {
    Invalid = 400,
    TooLarge = 413,
    Unsupported = 415,
}

pub(super) fn refused(reason: Refusal) -> NativeResponse {
    let (status, body) = Writer::<Suggest>::metadata(reason as u16, Refused { action: NoAction });
    NativeResponse::json(status, body)
}

pub(super) fn suggestion(code: Option<String>) -> NativeResponse {
    let action = code.as_deref().and_then(Action::read);
    let (status, body) = Writer::<Suggest>::metadata(OK, Suggestion { action });
    NativeResponse::json(status, body)
}

pub fn rule(facts: &Value) -> &'static str {
    if facts["tests"] == "failed" {
        "fix_tests"
    } else if facts["failed"] == true {
        "review"
    } else if facts["changed"] == true {
        if facts["tests"] == "passed" {
            "commit"
        } else {
            "run_tests"
        }
    } else {
        "review"
    }
}
pub fn resolve(facts: &Value, predicted: &Value) -> &'static str {
    if predicted == "commit"
        && (facts["tests"] != "passed" || facts["changed"] != true || facts["failed"] == true)
    {
        return rule(facts);
    }
    match predicted.as_str() {
        Some("fix_tests") => "fix_tests",
        Some("run_tests") => "run_tests",
        Some("commit") => "commit",
        Some("review") => "review",
        _ => rule(facts),
    }
}

pub(super) const GET: &str = "GET";
pub(super) const CACHE: &str = "no-store";
const OK: u16 = 200;

pub(super) enum Read {}
receipt! { Availability {
    installed: bool => "installed",
    enabled: bool => "enabled",
} }
impl Receipt for Availability { type Route = Read; }
impl Plain for Availability {}

pub(super) fn available(preference: Option<bool>, tags: &[String]) -> Availability {
    Availability {
        installed: !tags.is_empty(),
        enabled: !tags.is_empty() && preference != Some(false),
    }
}

pub fn availability(preference: Option<bool>, tags: &[String]) -> Value {
    json!(available(preference, tags))
}

pub(super) fn status_response(status: Availability) -> NativeResponse {
    let (status, body) = Writer::<Read>::metadata(OK, status);
    NativeResponse::json(status, body)
}

pub const PATH: &str = super::routes::listed_path(super::routes::ROUTES, "/composer-prediction");

pub fn composer_contract() -> Value {
    // A missing route or method exports null, which the reader's generator refuses.
    let route = super::routes::route_for(PATH).map(|route| route.definition);
    let action = |method: &str| route.and_then(|route| route.methods.iter().find(|pair| pair.0 == method)).map(|pair| pair.1);
    json!({
        "path": route.map(|route| route.path), "cache": CACHE,
        "read": { "method": GET, "action": action(GET), "status": OK, "response": Availability::schema() },
        "suggest": {
            "method": POST, "action": action(POST), "content": CONTENT,
            "maxBytes": MAX_BYTES, "maxUtf16": MAX_UTF16,
            "budgetMs": super::prediction_service::PREDICTION_BUDGET_MS,
            "request": Facts::schema(), "status": OK, "response": Suggestion::schema(),
            "refusalStatuses": [Refusal::Invalid as u16, Refusal::TooLarge as u16, Refusal::Unsupported as u16],
            "refusal": Refused::schema()
        }
    })
}
