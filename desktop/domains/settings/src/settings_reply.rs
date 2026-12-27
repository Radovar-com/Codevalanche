use crate::json::JsonValue as Node;
#[cfg(test)]
use serde_json::{Value, json};

include!("../../../native/rust/codevalanche-desktop-route-domains/src/configuration_wire.rs");

fn object(fields: Vec<(&str, Node)>) -> Node {
    Node::Object(
        fields
            .into_iter()
            .map(|(key, value)| (key.into(), value))
            .collect(),
    )
}
fn text(s: &str) -> Node {
    Node::String(s.into())
}

pub(super) const RESTORE: &str = "restore_damaged_file";
const INVALID: &str = "invalid_codevalanche_desktop_settings_action";
pub(super) struct Document(pub(super) Node);
pub(super) struct Rows(pub(super) Node);

field!(Document, |d: Document| d.0, json!({"type":"object"}));
field!(Rows, |r: Rows| r.0, json!({"type":"array"}));
field!(bool, Node::Bool, json!({"type":"boolean"}));
field!(String, |s: String| text(&s), json!({"type":"string"}));
field!(&'static str, text, json!({"type":"string"}));
field!(
    u16,
    |n: u16| {
        #[cfg(test)]
        let n = probe::status(n);
        Node::Number(f64::from(n))
    },
    json!({"type":"integer"})
);

record!(Settings {
    ok: bool => "ok",
    revision: String => "revision",
    status: u16 => "statusCode",
    settings: Document => "settings",
    readiness: Rows => "providerReadiness",
    source: &'static str => "source",
    state: &'static str => "loadState",
    authority: Document => "settingsAuthority",
    path: Option<String> => "settingsPath",
    writable: bool => "writable",
    error: Option<String> => "error",
} optional {
    load_error: &'static str => "loadError",
    warnings: Rows => "warnings",
    held: Flag<true> => "quickAskShortcutHeld",
    inventory: Option<Document> => "runtimeInventory",
    pending: bool => "runtimeInventoryPending",
    backup: Option<String> => "backupFileName",
});

record!(InvalidAction { ok: Flag<false> => "ok", error: &'static str => "error", });
pub(super) fn invalid_action() -> Node {
    InvalidAction {
        ok: Flag,
        error: INVALID,
    }
    .write()
}

#[test]
fn configuration_settings() {
    use crate::{NoRuntimeEvidence, SettingsEnvironment, SettingsStore};
    let path = &probe::listed("/codevalanche-desktop/settings");
    let limits = json!({"mutationDocumentBytes":super::MAX_MUTATION_DOCUMENT_BYTES});
    probe::export(
        path,
        "GET",
        Value::Null,
        Settings::schema(),
        json!([500]),
        json!({"bodyBytes":0}),
    );
    probe::export(
        path,
        "PUT",
        json!({
            "type":"object","required":["schemaVersion","providers"],"properties":{
                "schemaVersion":{"const":crate::SETTINGS_SCHEMA_VERSION},"providers":{"type":"array"}
            }
        }),
        Settings::schema(),
        json!([400, 409, 500]),
        limits.clone(),
    );
    probe::export(
        path,
        "POST",
        json!({"type":"object","required":["action"],
        "properties":{"action":{"const":RESTORE}}}),
        json!({"anyOf":[Settings::schema(),InvalidAction::schema()]}),
        json!([400, 409, 500]),
        limits,
    );

    // Empty environment: no settings path, no filesystem access.
    let store = SettingsStore::new(SettingsEnvironment::explicit(""));
    let decode = |raw: String| serde_json::from_str::<Value>(&raw).unwrap();
    let get = || decode(store.get_raw(&NoRuntimeEvidence).unwrap());
    let put = || decode(store.put_raw("{}", None, &NoRuntimeEvidence).unwrap());
    let restore = || {
        decode(
            store
                .post_raw(r#"{"action":"restore_damaged_file"}"#, &NoRuntimeEvidence)
                .unwrap(),
        )
    };
    let invalid = || decode(store.post_raw("null", &NoRuntimeEvidence).unwrap());
    assert_eq!(get()["statusCode"], 200);
    assert_eq!(get()["runtimeInventoryPending"], true);
    assert_eq!(get().get("runtimeInventory"), Some(&Value::Null));
    assert_eq!(put()["statusCode"], 400);
    assert_eq!(restore().get("backupFileName"), Some(&Value::Null));
    assert_eq!(restore()["statusCode"], 400);
    assert_eq!(invalid(), json!({"ok":false,"error":INVALID}));
    let mut total = probe::verify_message("settings.get", Settings::schema, get, 13);
    total += probe::verify_message("settings.put", Settings::schema, put, 11);
    total += probe::verify_message("settings.restore", Settings::schema, restore, 12);
    total += probe::verify_message("settings.invalid", InvalidAction::schema, invalid, 2);
    total += probe::verify_message(
        "settings.warning",
        Settings::schema,
        || {
            let mut r = store.read_result(&NoRuntimeEvidence, false).unwrap();
            r.ok = false;
            r.status = 409;
            r.error = Some("settings_unavailable".into());
            r.load_error = Some("settings_schema_unsupported");
            r.warnings = Some(Rows(Node::Array(vec![text("legacy")])));
            r.held = Some(Flag);
            decode(r.write().to_string())
        },
        14,
    );
    total += probe::verify_status(get, 200, "statusCode");
    total += probe::verify_status(put, 400, "statusCode");
    total += probe::verify_status(restore, 400, "statusCode");
    assert_eq!(total, 159);
    let mut r = store.read_result(&NoRuntimeEvidence, false).unwrap();
    r.settings.0["legacy"] = Node::parse(r#""\ud800""#).unwrap();
    assert!(r.write().to_string().contains(r#""legacy":"\ud800""#));
}
