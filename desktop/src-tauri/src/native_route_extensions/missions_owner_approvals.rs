//! Read-only projection. Both read admission and the response builder depend
//! on a complete declaration. No changes to the journal or transport envelope.
use serde_json::{json, Value};

use serde::{ser::SerializeMap, Serialize, Serializer};
use super::{ExtensionResponse, MissionsError};

// The same field list drives serialization and the Studio row decoder. Preserve
// unknown keys and damaged values so they cannot erase healthy neighbours.
macro_rules! write_field {
    ($map:ident, $key:literal, $v:ident, [$child:ident]) => {{
        if let Some(rows) = $v.as_array() {
            $map.serialize_entry($key, &rows.iter().map($child).collect::<Vec<_>>())?
        } else {
            $map.serialize_entry($key, $v)?
        }
    }};
    ($map:ident, $key:literal, $v:ident, ($child:ident)) => {
        $map.serialize_entry($key, &$child($v))?
    };
    ($map:ident, $key:literal, $v:ident, $kind:ident) => {
        $map.serialize_entry($key, &Scalar::$kind($v))?
    };
}

enum Scalar<'a> {
    Id(&'a Value), Text(&'a Value), Nullable(&'a Value), Bool(&'a Value), Index(&'a Value),
    Words(&'a Value), Opaque(&'a Value), Empty(&'a Value),
}
impl Serialize for Scalar<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match *self {
            Self::Id(v) | Self::Text(v) | Self::Nullable(v) => {
                if let Some(s) = v.as_str() { serializer.serialize_str(s) } else { v.serialize(serializer) }
            }
            Self::Bool(v) => {
                if let Some(b) = v.as_bool() { serializer.serialize_bool(b) } else { v.serialize(serializer) }
            }
            Self::Index(v) => {
                if let Some(n) = v.as_u64() { serializer.serialize_u64(n) } else { v.serialize(serializer) }
            }
            Self::Words(v) | Self::Opaque(v) | Self::Empty(v) => v.serialize(serializer),
        }
    }
}

macro_rules! rows {
    ($($name:ident { $($key:literal: $kind:tt),+ $(,)? }),+ $(,)?) => {
        $(
            struct $name<'a>(&'a Value);
            impl Serialize for $name<'_> {
                fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                    let Some(fields) = self.0.as_object() else { return self.0.serialize(serializer) };
                    let mut map = serializer.serialize_map(Some(fields.len()))?;
                    for (key, value) in fields {
                        match key.as_str() {
                            $($key => { write_field!(map, $key, value, $kind); },)+
                            _ => map.serialize_entry(key, value)?,
                        }
                    }
                    map.end()
                }
            }
        )+
        #[cfg(test)]
        fn row_types() -> Value {
            json!({ $( (stringify!($name)): { $($key: stringify!($kind)),+ } ),+ })
        }
    };
}

rows! {
    Source { "coordinator": Bool, "title": Nullable },
    Command { "kind": Id },
    Action { "actionId": Id, "state": Id, "kind": Id, "target": Text, "action": (Command), "from": (Source) },
    Choice { "label": Text, "consequence": Text },
    Question {
        "requestId": Id, "state": Id, "question": Text, "options": [Choice],
        "recommended": Index, "atMs": Index, "chosen": Empty, "freeAnswer": Empty,
    },
    Check {
        "id": Id, "command": Text, "cwd": Nullable, "agentId": Nullable, "kind": Id, "atMs": Index,
        "timeoutSec": Index, "proposedProtectedPaths": Words,
    },
    Schedule { "preset": Id, "time": Text, "weekday": Index },
    Routine { "requestId": Id, "title": Text, "prompt": Text, "state": Id, "atMs": Index, "schedule": (Schedule) },
    Dependency { "part": Index, "agent": Id, "title": Nullable },
    Part {
        "title": Nullable, "instructions": Nullable, "result": Nullable, "check": Nullable,
        "model": Nullable, "modelName": Nullable, "effort": Nullable, "steps": Opaque, "after": [Dependency],
    },
    Selection { "part": Index, "model": Nullable, "effort": Nullable, "agent": Nullable, "agentTitle": Nullable, "after": [Dependency] },
    Plan { "planId": Id, "state": Id, "atMs": Index, "parts": [Part], "chosen": [Selection] },
    Page { "openActions": [Action], "ownerQuestions": [Question], "checkRequests": [Check],
        "routineProposals": [Routine], "startPlan": (Plan) },
    Failure { "ok": Bool, "error": Text, "message": Text, "reason": Text, "stillRunning": Words, "current": Opaque },
}

pub(super) fn failure(error: &MissionsError) -> ExtensionResponse {
    let (status, body) = super::failure_body(error);
    super::answer(status, json!(Failure(&body)))
}

pub(super) struct OwnerRead {
    pub(super) action: &'static str,
    pub(super) response: fn(Vec<Value>, Value) -> Value,
}

fn view(actions: Vec<Value>, extras: Value) -> Value {
    let mut view = json!({"openActions": actions});
    if let (Some(view), Value::Object(extras)) = (view.as_object_mut(), extras) {
        view.extend(extras);
    }
    json!(Page(&view))
}

macro_rules! owner_read {
    ({
        "method": "GET", "path": $path:literal, "action": $action:literal,
        "policy": {
            "request": { $($request:tt)+ },
            "response": { $($response:tt)+ },
            "errors": [ $($error:literal),+ ],
            "limits": { $($limits:tt)+ },
            "deadlines": { $($deadlines:tt)+ }
        }
    }) => {
        pub(super) const READ: OwnerRead = OwnerRead { action: $action, response: view };

        #[test]
        fn owner_approvals_match_the_generated_projection() {
            use codevalanche_missions::questions::{
                CONSEQUENCE_MAX_CHARS, LABEL_MAX_CHARS, OPTIONS_MAX, OPTIONS_MIN, QUESTION_MAX_CHARS,
            };
            let native = json!({
                "method": "GET", "path": $path, "action": $action,
                "policy": {
                    "request": { $($request)+ }, "response": { $($response)+ },
                    "errors": [ $($error),+ ],
                    "limits": { $($limits)+ }, "deadlines": { $($deadlines)+ }
                }
            });
            let expected: Value = serde_json::from_str(include_str!(
                "../../../../lib/generated/contracts/workspace-routes/owner-approvals.json"
            )).unwrap();
            assert_eq!(native, expected);
            println!("\nCV_OWNER_APPROVALS {}", json!({"operation":native,"rows":row_types()}));
            let extra = json!({"ownerQuestions": [], "checkRequests": [], "routineProposals": [], "startPlan": null});
            let result = (READ.response)(vec![json!({"actionId": "a"})], extra.clone());
            assert_eq!(result["openActions"][0]["actionId"], "a");
            for (key, value) in extra.as_object().unwrap() {
                assert_eq!(&result[key], value);
            }
        }
    };
}

owner_read!({
    "method": "GET", "path": "/api/codevalanche/workspaces/:param/projects/approvals", "action": "workspace.read",
    "policy": {
        "request": {"path": "workspaceId", "reject": ["/", "\\"]},
        "response": {
            "status": 200,
            "failureStatuses": [400, 401, 409],
            "units": {"atMs": "epochMilliseconds", "timeoutSec": "seconds"},
            "fields": ["ok", "openActions", "ownerQuestions", "checkRequests", "routineProposals", "startPlan"],
            "openActions": ["actionId", "kind", "target", "action", "state", "from"],
            "actionStates": ["pending", "unknown"],
            "actionKinds": {"push": "git_push", "raw": "git_raw", "command": "harness_command"},
            "origin": ["coordinator", "title"],
            "question": ["requestId", "question", "options", "recommended", "state", "atMs"],
            "option": ["label", "consequence"],
            "check": ["id", "command", "cwd", "timeoutSec", "proposedProtectedPaths", "agentId", "atMs"],
            "setup": "setup",
            "routine": ["requestId", "title", "prompt", "schedule", "state", "atMs"],
            "presets": ["hourly", "daily", "weekdays", "weekly"],
            "schedule": ["preset", "time", "weekday"],
            "open": "open",
            "plan": ["planId", "state", "atMs", "parts", "chosen"],
            "planStates": ["open", "starting"],
            "part": ["title", "instructions", "result", "check", "model", "modelName", "effort", "steps", "after"],
            "choice": ["part", "model", "effort", "agent", "agentTitle", "after"],
            "after": ["part", "agent", "title"],
            "refusal": ["ok", "error", "message", "reason", "stillRunning", "current"],
            "admissionRefusal": ["ok", "error", "code"]
        },
        "errors": ["missions_unavailable", "missions_store_failed", "workspace_not_found", "tenant_not_allowed"],
        "limits": {
            "minOptions": {"value": OPTIONS_MIN, "unit": "items"},
            "maxOptions": {"value": OPTIONS_MAX, "unit": "items"},
            "question": {"value": QUESTION_MAX_CHARS, "unit": "unicodeScalars"},
            "label": {"value": LABEL_MAX_CHARS, "unit": "unicodeScalars"},
            "consequence": {"value": CONSEQUENCE_MAX_CHARS, "unit": "unicodeScalars"},
            "title": {"value": 120, "unit": "unicodeScalars"},
            "prompt": {"value": 2000000, "unit": "unicodeScalars"},
            "firstDay": {"value": 1, "unit": "weekday"},
            "lastDay": {"value": 7, "unit": "weekday"},
            "hourExclusive": {"value": 24, "unit": "hours"},
            "minuteExclusive": {"value": 60, "unit": "minutes"}
        },
        "deadlines": {"engine": {"value": null, "unit": "ms"}, "attempt": {"value": 15000, "unit": "ms"}}
    }
});
