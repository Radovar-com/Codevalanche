//! Request envelope shared with Studio. The existing definition validator and
//! change-decision owner still consume the original JSON, including extensions.
use serde_json::{json, Value};

type Params = [(String, String)];

pub(crate) struct Text(&'static str);
pub(crate) struct Switch(&'static str);
pub(crate) struct Fragment(&'static str);

impl Text {
    pub(crate) fn first<'a>(&self, pairs: &'a Params) -> Option<&'a str> {
        pairs.iter().find(|(key, _)| key == self.0).map(|(_, v)| v.as_str())
    }
    pub(crate) fn all<'a>(&self, pairs: &'a Params) -> Vec<&'a str> {
        pairs.iter().filter(|(key, _)| key == self.0).map(|(_, v)| v.trim()).collect()
    }
    pub(crate) fn text<'a>(&self, body: &'a Value) -> Option<&'a str> {
        body.get(self.0)?.as_str()
    }
    pub(crate) fn value<'a>(&self, body: &'a Value) -> Option<&'a Value> {
        body.get(self.0)
    }
}

impl Switch {
    pub(crate) fn enabled(&self, body: &Value) -> bool {
        body[self.0] == true
    }
}

impl Fragment {
    pub(crate) fn get<'a>(&self, body: &'a Value) -> Option<&'a Value> {
        body.get(self.0)
    }
}

macro_rules! fields {
    ($($name:ident: $kind:ident = $key:literal;)+) => {
        $(pub(crate) const $name: $kind = $kind($key);)+
        pub(crate) fn schema() -> Value {
            let mut fields = serde_json::Map::new();
            $(fields.insert(stringify!($name).into(), json!({"key": $name.0, "kind": stringify!($kind)}));)+
            Value::Object(fields)
        }
    };
}

fields! {
    ROOT: Text = "workspaceRoot";
    PROJECT: Text = "workspaceId";
    FILTER: Text = "automationId";
    LIMIT: Text = "limit";
    VIEW: Text = "view";
    RUN: Text = "runId";
    LATEST: Switch = "useLatestDefinition";
    DECISION: Fragment = "changeDecision";
}

pub(crate) const OWNERSHIP: &str = "ownership";

// The reply registry selects the input belonging to the very same operation.
macro_rules! inputs {
    ($($name:ident => $source:ident [$($required:ident),*] [$($optional:ident),*];)+) => {
        pub(crate) enum Input { $($name),+ }
        impl Input {
            pub(crate) fn contract(self) -> Value {
                match self { $(Self::$name => json!({
                    "source": stringify!($source),
                    "required": [$($required.0),*],
                    "optional": [$($optional.0),*]
                })),+ }
            }
        }
    };
}

inputs! {
    List => Query [ROOT] [PROJECT];
    Create => Body [ROOT] [PROJECT];
    Edit => Body [ROOT] [PROJECT];
    Delete => Query [ROOT] [PROJECT];
    Run => Body [ROOT] [PROJECT, DECISION];
    Retry => Body [ROOT, RUN] [PROJECT, LATEST];
    Cancel => Body [ROOT, RUN] [PROJECT];
    Runs => Query [ROOT] [PROJECT, FILTER, LIMIT, VIEW];
    Health => Empty [] [];
    Tick => Empty [] [];
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn first_value_and_repeated_project_pairs_are_distinct() {
        let pairs = vec![
            ("workspaceRoot".into(), " /p ".into()),
            ("workspaceId".into(), " w1 ".into()),
            ("workspaceRoot".into(), "/p".into()),
            ("workspaceId".into(), "w2".into()),
            ("limit".into(), "-2".into()),
            ("limit".into(), "90".into()),
            ("view".into(), "ownership".into()),
            ("automationId".into(), " a ".into()),
        ];
        assert_eq!(ROOT.first(&pairs), Some(" /p "));
        assert_eq!(ROOT.all(&pairs), ["/p", "/p"]);
        assert_eq!(PROJECT.all(&pairs), ["w1", "w2"]);
        assert_eq!(LIMIT.first(&pairs), Some("-2"));
        assert_eq!(VIEW.first(&pairs), Some(OWNERSHIP));
        assert_eq!(FILTER.first(&pairs), Some(" a "));
        assert_eq!(RUN.first(&pairs), None);
    }

    #[test]
    fn null_malformed_and_omitted_members_reach_the_original_validators() {
        let value = json!({"workspaceRoot":" /p ", "workspaceId":null, "runId":" r ",
            "useLatestDefinition":true, "changeDecision":{"id":"d", "allow":false}});
        assert_eq!(ROOT.text(&value), Some(" /p "));
        assert_eq!(PROJECT.value(&value), Some(&Value::Null));
        assert_eq!(RUN.text(&value), Some(" r "));
        assert!(LATEST.enabled(&value));
        assert_eq!(DECISION.get(&value), Some(&value["changeDecision"]));
        assert!(crate::validate_action_body(&value).is_ok());
        let bad = json!({"runId":7, "useLatestDefinition":"true", "changeDecision":null});
        assert_eq!(PROJECT.value(&bad), None);
        assert_eq!(RUN.text(&bad), None);
        assert!(!LATEST.enabled(&bad));
        assert_eq!(DECISION.get(&bad), Some(&Value::Null));
        assert_eq!(crate::validate_action_body(&bad).unwrap_err().code,
            "missing_workspace_root_automation_id_or_run_id");
        assert_eq!(DECISION.get(&json!({})), None);
    }
}
