use super::{js_json, J as Node};
use serde_json::{json, Value};

include!("configuration_wire.rs");

fn text(s: &str) -> Node {
    Node::String(js_json::utf16(s))
}
fn object(fields: Vec<(&str, Node)>) -> Node {
    Node::Object(
        fields
            .into_iter()
            .map(|(k, v)| (js_json::utf16(k), v))
            .collect(),
    )
}

pub(super) enum Source {
    Default,
    Local,
    Environment,
    Remote,
}
const SOURCES: [&str; 4] = ["default", "local", "environment", "remote"];
field!(
    Source,
    |s: Source| text(SOURCES[s as usize]),
    json!({"enum":SOURCES})
);
field!(bool, Node::Bool, json!({"type":"boolean"}));

record!(Phone {
    enabled: bool => "enabled",
    choice: Option<bool> => "localChoice",
    default_enabled: bool => "defaultEnabled",
    remote: bool => "remotelyDisabled",
    source: Source => "source",
});
record!(Flags { phone: Phone => "phoneCompanion", });
record!(Snapshot { ok: Flag<true> => "ok", flags: Flags => "flags", });

pub(super) fn body(
    enabled: bool,
    choice: Option<bool>,
    default_enabled: bool,
    remote: bool,
    source: Source,
) -> Snapshot {
    let phone = Phone {
        enabled,
        choice,
        default_enabled,
        remote,
        source,
    };
    Snapshot {
        ok: Flag,
        flags: Flags { phone },
    }
}

impl Snapshot {
    fn encode(self) -> String {
        js_json::stringify(&self.write(), false)
    }
}

pub(super) fn snapshot(enabled: Snapshot, disabled: Snapshot, remote: bool) -> Value {
    let enabled = enabled.encode();
    let disabled = disabled.encode();
    let status: u16 = 200;
    #[cfg(test)]
    let status = probe::status(status);
    json!({
        "status":status, "noStore":true,
        "bodyJson":if remote { &disabled } else { &enabled },
        "remoteEnabledBodyJson":enabled, "remoteDisabledBodyJson":disabled,
    })
}

#[derive(Clone, Copy)]
pub(super) enum Failure {
    Invalid,
    Unavailable,
    Persist,
}
const ERRORS: [(u16, &str); 3] = [
    (400, "feature_flags_request_invalid"),
    (409, "feature_flags_unavailable"),
    (500, "feature_flags_persist_failed"),
];
field!(
    Failure,
    |e: Failure| text(ERRORS[e as usize].1),
    json!({"enum":ERRORS.map(|(_,code)|code)})
);
record!(Rejected { ok: Flag<false> => "ok", error: Failure => "error", });

impl Failure {
    pub(super) fn frame(self) -> Value {
        let status = ERRORS[self as usize].0;
        #[cfg(test)]
        let status = probe::status(status);
        let body = Rejected {
            ok: Flag,
            error: self,
        }
        .write();
        json!({"status":status,"noStore":true,"bodyJson":js_json::stringify(&body,false)})
    }
}

#[cfg(test)]
fn decode(frame: Value, status: u16) -> Value {
    assert_eq!(frame["status"], status);
    assert_eq!(frame["noStore"], true);
    serde_json::from_str(frame["bodyJson"].as_str().unwrap()).unwrap()
}

#[test]
fn configuration_feature_flags() {
    let path = &probe::listed("/feature-flags");
    probe::export(
        path,
        "GET",
        Value::Null,
        Snapshot::schema(),
        json!([]),
        json!({"bodyBytes":0}),
    );
    probe::export(
        path,
        "PUT",
        json!({
            "type":"object","required":[super::PHONE],"additionalProperties":false,
            "properties":{(super::PHONE):bool::schema()}
        }),
        json!({"anyOf":[Snapshot::schema(),Rejected::schema()]}),
        json!(ERRORS),
        json!({"fields":1}),
    );
    assert_eq!(
        body(false, None, true, true, Source::Remote).encode(),
        r#"{"ok":true,"flags":{"phoneCompanion":{"enabled":false,"localChoice":null,"defaultEnabled":true,"remotelyDisabled":true,"source":"remote"}}}"#
    );
    let mut total = 0;
    for (choice, env, remote) in [
        (None, None, false),
        (Some(true), Some("off"), false),
        (Some(false), None, true),
    ] {
        total += probe::verify_message(
            "flags",
            Snapshot::schema,
            || serde_json::from_str(&super::body(choice, env, remote).encode()).unwrap(),
            8,
        );
    }
    for (index, (status, code)) in ERRORS.into_iter().enumerate() {
        let emit = || {
            decode(
                match index {
                    0 => super::handle(None, None, false, "PUT", "{}"),
                    1 => super::handle(None, None, false, "PUT", r#"{"phoneCompanion":true}"#),
                    _ => Failure::Persist.frame(),
                },
                status,
            )
        };
        assert_eq!(emit()["error"], code);
        total += probe::verify_message("flags.error", Rejected::schema, emit, 2);
    }
    for remote in [false, true] {
        let frame = super::handle(None, None, remote, "GET", "");
        assert_eq!(
            frame["bodyJson"],
            frame[if remote {
                "remoteDisabledBodyJson"
            } else {
                "remoteEnabledBodyJson"
            }]
        );
        let body = decode(frame, 200);
        assert_eq!(body["flags"][super::PHONE]["remotelyDisabled"], remote);
    }
    total += probe::verify_status(
        || super::handle(None, None, false, "GET", ""),
        200,
        "status",
    );
    for failure in [Failure::Invalid, Failure::Unavailable, Failure::Persist] {
        total += probe::verify_status(|| failure.frame(), ERRORS[failure as usize].0, "status");
    }
    assert_eq!(total, 94);
}
