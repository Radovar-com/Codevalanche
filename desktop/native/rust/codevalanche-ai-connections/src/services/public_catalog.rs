//! Only the public view supplied by registry::snapshot crosses this writer.
//! Preserve order and extensions. Invalid cells must reach the independent
//! Studio row readers, never disappear as if a list were complete.
use crate::Response;
use serde::{ser::SerializeMap, Serialize, Serializer};
use serde_json::{json, Value};

const OK: u16 = 200;

macro_rules! scalar {
    ($name:ident, $read:ident, $write:ident) => {
        struct $name<'a>(&'a Value);
        impl Serialize for $name<'_> {
            fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                if let Some(value) = self.0.$read() {
                    serializer.$write(value)
                } else {
                    self.0.serialize(serializer)
                }
            }
        }
    };
}

scalar!(Text, as_str, serialize_str);
scalar!(Flag, as_bool, serialize_bool);
scalar!(Count, as_u64, serialize_u64);


macro_rules! write_value {
    ($map:ident, $key:literal, $value:ident, [$item:ident]) => {{
        if let Some(rows) = $value.as_array() {
            $map.serialize_entry($key, &Rows(rows, $item))?
        } else {
            $map.serialize_entry($key, $value)?
        }
    }};
    ($map:ident, $key:literal, $value:ident, {$item:ident}) => {{
        if let Some(rows) = $value.as_object() {
            $map.serialize_entry($key, &Dictionary(rows, $item))?
        } else {
            $map.serialize_entry($key, $value)?
        }
    }};
    ($map:ident, $key:literal, $value:ident, $item:ident) => {
        $map.serialize_entry($key, &$item($value))?
    };
}

struct Rows<'a, T>(&'a [Value], fn(&'a Value) -> T);
impl<'a, T: Serialize> Serialize for Rows<'a, T> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_seq(self.0.iter().map(self.1))
    }
}

struct Dictionary<'a, T>(&'a serde_json::Map<String, Value>, fn(&'a Value) -> T);
impl<'a, T: Serialize> Serialize for Dictionary<'a, T> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_map(self.0.iter().map(|(key, value)| (key, (self.1)(value))))
    }
}

macro_rules! documents {
    ($($name:ident { $($key:literal: $ty:tt $(=> $mode:ident)?),+ $(,)? }),+ $(,)?) => {
        $(
            struct $name<'a>(&'a Value);
            impl Serialize for $name<'_> {
                fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                    let Some(fields) = self.0.as_object() else { return self.0.serialize(serializer) };
                    let mut map = serializer.serialize_map(Some(fields.len()))?;
                    for (key, value) in fields {
                        match key.as_str() {
                            $($key => { write_value!(map, $key, value, $ty); },)+
                            _ => map.serialize_entry(key, value)?,
                        }
                    }
                    map.end()
                }
            }
        )+
        fn shapes() -> Value {
            json!({ $( (stringify!($name)): {
                $($key: [stringify!($ty), stringify!($($mode)?) ]),+
            } ),+ })
        }
    };
}

documents! {
    Http { "type": Text, "url": Text, "headerNames": [Text] },
    Stdio { "type": Text, "command": Text, "args": [Text], "envNames": [Text] },
    Signal { "issue": Text => nullable, "at": Count => optional },
    Entry {
        "id": Text, "kind": Text, "name": Text, "description": Text, "origin": Text, "sourceLabel": Text,
        "catalogId": Text => nullable, "iconId": Text, "enabled": Flag, "harnessManaged": Flag, "harnesses": [Text],
        "pluginDir": Text => nullable, "builtinToolNames": [Text], "projectPath": Text => nullish,
        "mcp": Transport => nullable, "effectiveEnabled": Flag, "workspaceOverride": Flag => nullable,
        "localScope": Text => nullish, "localCheck": Text => nullish, "projectInScope": Flag => nullish,
        "startupProblem": Text => nullish, "launchProblems": {Text} => optional, "launchSignals": {Signal} => optional,
    },
    Offer { "state": Text, "reason": Text => optional },
    Catalog {
        "id": Text, "kind": Text, "name": Text, "descriptionKey": Text, "iconId": Text, "sourceLabel": Text,
        "sourceUrl": Text, "verifiedAt": Text, "sources": [Text], "matchedEntryIds": [Text], "availability": Text,
        "installKind": Text, "requiresDiscovery": Flag => optional, "installUrl": Text => nullable,
        "installCommand": Text => nullable, "connect": Offer => nullish,
    },
    Launch { "harness": Text => optional, "enabledEntryIds": [Text], "harnessManagedEntryIds": [Text] => optional },
    Plans { "codex": Launch, "claudeCode": Launch },
    Imports { "claudeCode": Text => nullable, "codex": Text => nullable },
    Registry { "claudeMcpAuthority": Flag, "imports": Imports, "entries": [Entry] },
    Status { "connectorId": Text, "entryId": Text, "state": Text, "accountLabel": Text => nullable, "connectedAt": Text },
    Statuses { "storeAvailable": Flag, "pendingConnectorIds": [Text], "items": [Status] },
    Skipped { "source": Text, "serverKey": Text => optional, "keyPath": [Text], "line": Count, "reason": Text },
    Stats { "added": Count, "updated": Count, "skippedRows": [Skipped] => optional },
    Undo { "removed": Count },
    Page {
        "entryId": Text => optional, "imported": {Stats} => optional, "undoneImport": Undo => optional,
        "codexAvailable": [Text] => optional, "revoked": Text => optional,
        "ok": Flag, "workspaceId": Text => nullable, "registry": Registry, "catalog": [Catalog], "platform": Text,
        "launch": Plans => optional, "connectors": Statuses => optional, "gitSignInAvailable": Flag => optional,
        "gitSignedIn": Flag => optional, "figmaCodexLoginAvailable": Flag => optional,
    },
    ToolList { "ok": Flag, "toolCount": Count, "tools": [Text] },
    Failure { "ok": Flag, "error": Text, "installCommand": Text => nullish, "detail": Text => optional },
}

struct Transport<'a>(&'a Value);
impl Serialize for Transport<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self.0["type"].as_str() {
            Some("http") => Http(self.0).serialize(serializer),
            Some("stdio") => Stdio(self.0).serialize(serializer),
            _ => self.0.serialize(serializer),
        }
    }
}

pub(super) fn page(value: Value) -> Response {
    Response::json(OK, json!(Page(&value)))
}

pub(super) fn refused(status: u16, error: &str) -> Response {
    let value = json!({"ok":false,"error":error});
    failure(status, value)
}

pub(super) fn failure(status: u16, value: Value) -> Response {
    Response::json(status, json!(Failure(&value)))
}

pub fn plugin_snapshot_contract() -> Value {
    json!({"status":OK, "rows":shapes()})
}

pub(super) fn tools(names: Vec<String>) -> Response {
    let value = json!({"ok":true,"toolCount":names.len(),"tools":names});
    Response::json(OK, json!(ToolList(&value)))
}
