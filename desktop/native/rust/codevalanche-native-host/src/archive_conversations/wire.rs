//! Keep the catalog on the JavaScript value writer. Serializing these entries
//! through serde_json::Value would lose historical isolated UTF-16 units.
use super::{json, object, response, s, Entry, J, Value};

pub(super) const PAGE_STATUS: u16 = 200;
pub(super) const LIMIT_DIGITS: usize = 6;
pub(super) const CURSOR_UTF16: usize = 8192;

trait Field {
    fn schema() -> Value;
    fn into_js(self) -> J;
}
struct Success;
impl Field for Success {
    fn schema() -> Value { json!({"const":true}) }
    fn into_js(self) -> J { J::Bool(true) }
}
struct Rejected;
impl Field for Rejected {
    fn schema() -> Value { json!({"const":false}) }
    fn into_js(self) -> J { J::Bool(false) }
}
impl Field for &str {
    fn schema() -> Value { json!({"type":"string"}) }
    fn into_js(self) -> J { s(self) }
}
impl Field for Option<String> {
    fn schema() -> Value { json!({"anyOf":[{"type":"string"},{"type":"null"}]}) }
    fn into_js(self) -> J { self.as_deref().map_or(J::Null, s) }
}
impl<T: Field> Field for Vec<T> {
    fn schema() -> Value { json!({"type":"array","items":T::schema()}) }
    fn into_js(self) -> J { J::Array(self.into_iter().map(Field::into_js).collect()) }
}

// The persisted workspace and conversation projections are already validated
// by schema.rs. Keep their optional detail fields and file names intact.
struct Projection<'a>(&'a J);
impl Field for Projection<'_> {
    fn schema() -> Value { json!({"type":"object"}) }
    fn into_js(self) -> J { self.0.clone() }
}
struct FileNames<'a>(&'a [J]);
impl Field for FileNames<'_> {
    fn schema() -> Value { json!({"type":"array","items":{"type":"string"}}) }
    fn into_js(self) -> J { J::Array(self.0.to_vec()) }
}

fn member(fields: &mut Vec<(&'static str, J)>, name: &'static str, value: J) {
    #[cfg(test)]
    match probes::writing() {
        Some(0) => return fields.push(("_unexpected", value)),
        Some(1) => return,
        Some(2) => return fields.push((name, J::Bool(value == J::Bool(false)))),
        _ => {}
    }
    fields.push((name, value));
}

macro_rules! record {
    ($name:ident<$lt:lifetime> {
        $($field:ident: $ty:ty => $key:literal,)+
        $(; $opt:ident: $inner:ty => $extra:literal,)?
    }) => {
        pub(super) struct $name<$lt> {
            $($field: $ty,)+ $($opt: Option<$inner>,)?
        }
        impl<$lt> Field for $name<$lt> {
            fn schema() -> Value {
                json!({
                    "type":"object", "additionalProperties":false,
                    "required":[$($key),+],
                    "properties":{ $($key: <$ty>::schema(),)+ $($extra: <$inner>::schema(),)? }
                })
            }
            fn into_js(self) -> J {
                let mut fields = Vec::new();
                $(member(&mut fields, $key, self.$field.into_js());)+
                $(if let Some(value) = self.$opt {
                    member(&mut fields, $extra, value.into_js());
                })?
                object(fields)
            }
        }
    };
}

record!(CatalogEntry<'a> {
    workspace: Projection<'a> => "workspace",
    conversation: Projection<'a> => "conversation",
    ;
    file_names: FileNames<'a> => "fileNames",
});
record!(CatalogPage<'a> {
    ok: Success => "ok",
    entries: Vec<CatalogEntry<'a>> => "entries",
    failed_workspace_ids: Vec<&'a str> => "failedWorkspaceIds",
    next_cursor: Option<String> => "nextCursor",
});

record!(CatalogError<'a> {
    ok: Rejected => "ok",
    error_code: &'a str => "errorCode",
    error: &'a str => "error",
});
record!(CatalogIssue<'a> {
    code: &'a str => "code",
    path: Vec<&'a str> => "path",
    message: &'a str => "message",
});
record!(CatalogInvalid<'a> {
    ok: Rejected => "ok",
    error: &'a str => "error",
    error_code: &'a str => "errorCode",
    issues: Vec<CatalogIssue<'a>> => "issues",
});
pub(super) fn reject(status: u16, error_code: &str, error: &str) -> Value {
    frame(status, CatalogError { ok: Rejected, error_code, error })
}
pub(super) fn issue(code: &'static str, field: &'static str, message: &'static str) -> CatalogIssue<'static> {
    CatalogIssue { code, path: vec![field], message }
}
pub(super) fn invalid(issues: Vec<CatalogIssue<'static>>) -> Value {
    frame(400, CatalogInvalid { ok: Rejected, error: super::INVALID_QUERY,
        error_code: "archive_catalog_query_invalid", issues })
}

fn row(entry: &Entry) -> CatalogEntry<'_> {
    CatalogEntry {
        workspace: Projection(&entry.workspace),
        conversation: Projection(&entry.conversation),
        file_names: (!entry.file_names.is_empty()).then_some(FileNames(&entry.file_names)),
    }
}
pub(super) fn entry_json(entry: &Entry) -> J { row(entry).into_js() }

pub(super) fn send(entries: Vec<&Entry>, failed: &[String], next_cursor: Option<String>) -> Value {
    let page = CatalogPage {
        ok: Success,
        entries: entries.into_iter().map(row).collect(),
        failed_workspace_ids: failed.iter().map(String::as_str).collect(),
        next_cursor,
    };
    frame(PAGE_STATUS, page)
}
fn frame(status: u16, body: impl Field) -> Value {
    #[cfg(test)]
    let status = probes::status(status);
    response(status, body.into_js())
}

pub fn archive_catalog_contract() -> Value {
    json!({
        "method":"GET",
        "request":{"query":{"limit?":"string","cursor?":"string","details?":"string"}},
        "response":CatalogPage::schema(),"status":PAGE_STATUS,
        "failure":{"anyOf":[CatalogError::schema(),CatalogInvalid::schema()]},
        "errors":[400,409,500,503,"archive_catalog_query_invalid",super::CATALOG_RESTART,
            "archive_catalog_capacity_exceeded","archive_catalog_unavailable"],
        "limits":{"limitDigits":LIMIT_DIGITS,"cursorUtf16":CURSOR_UTF16,"page":super::CATALOG_PAGE,
            "entries":super::MAX_ENTRIES,"bytes":super::MAX_BYTES,"snapshotMs":super::TTL},
        "deadlines":{"client":"read","nativeMs":null}
    })
}

#[cfg(test)]
mod probes {
    use super::*;
    use std::cell::Cell;
    thread_local! {
        static PROBE: Cell<Option<(usize, usize, usize)>> = const { Cell::new(None) };
    }
    pub(super) fn writing() -> Option<usize> {
        let (index, target, change) = PROBE.get()?;
        PROBE.set(Some((index + 1, target, change)));
        (index == target).then_some(change)
    }
    pub(super) fn status(original: u16) -> u16 {
        if !matches!(PROBE.get(), Some((_, _, 3))) { return original; }
        if original == 503 { 200 } else { 503 }
    }

    fn emit(target: usize, change: usize) -> Value {
        let entry = Entry {
            workspace: object(vec![("id", s("w"))]),
            conversation: object(vec![("id", s("c"))]),
            file_names: vec![s("example")],
        };
        PROBE.set(Some((0, target, change)));
        let frame = send(vec![&entry], &["other".into()], Some("next".into()));
        let (count, _, _) = PROBE.take().unwrap();
        assert_eq!(count, 7);
        frame
    }
    // The sample includes the optional fileNames. Require it in this case.
    fn accepts(schema: &Value, value: &Value) -> bool {
        if let Some(literal) = schema.get("const") { return value == literal; }
        if let Some(branches) = schema["anyOf"].as_array() {
            return branches.iter().any(|branch| accepts(branch, value));
        }
        match schema["type"].as_str() {
            Some("object") => value.as_object().is_some_and(|fields| {
                schema["properties"].as_object().is_none_or(|members| {
                    fields.len() == members.len() && members.iter().all(|(key, ty)| {
                        fields.get(key).is_some_and(|field| accepts(ty, field))
                    })
                })
            }),
            Some("array") => value.as_array().is_some_and(|rows| {
                rows.iter().all(|row| accepts(&schema["items"], row))
            }),
            Some("string") => value.is_string(),
            Some("null") => value.is_null(),
            _ => false,
        }
    }
    #[test]
    fn catalog_wire() {
        let contract = archive_catalog_contract();
        println!("\nCV_ARCHIVE_CATALOG {contract}");
        let baseline = emit(7, 0);
        assert_eq!(baseline["status"], contract["status"]);
        let body: Value = serde_json::from_str(baseline["bodyJson"].as_str().unwrap()).unwrap();
        assert!(accepts(&contract["response"], &body));
        assert_eq!(body, json!({"ok":true,"entries":[{"workspace":{"id":"w"},
            "conversation":{"id":"c"},"fileNames":["example"]}],
            "failedWorkspaceIds":["other"],"nextCursor":"next"}));
        for index in 0..7 {
            for change in 0..3 {
                let frame = emit(index, change);
                let mutated = serde_json::from_str(frame["bodyJson"].as_str().unwrap()).unwrap();
                assert!(!accepts(&contract["response"], &mutated), "{index} {change}");
            }
        }
        assert_ne!(emit(7, 3)["status"], contract["status"]);
        for (code, count) in [(400, 7), (409, 3), (500, 3), (503, 3)] {
            let write = || if code == 400 {
                invalid(vec![issue("too_big", "cursor", "too long")])
            } else { reject(code, "refused", "error") };
            // Without issues a damaged 400 matches the shorter CatalogError.
            // Check the selected writer as well as the public failure union.
            let variants = contract["failure"]["anyOf"].as_array().unwrap();
            let mut matching = variants.iter().filter(|schema| {
                schema["properties"].get("issues").is_some() == (code == 400)
            });
            let expected = matching.next().expect("catalog failure variant");
            assert!(matching.next().is_none(), "ambiguous catalog variant for {code}");
            let valid = |frame: Value| {
                let body = serde_json::from_str(frame["bodyJson"].as_str().unwrap()).unwrap();
                frame["status"] == code && accepts(&contract["failure"], &body) && accepts(expected, &body)
            };
            assert!(valid(write()));
            for index in 0..count {
                for change in 0..3 {
                    PROBE.set(Some((0, index, change)));
                    assert!(!valid(write()), "status {code}, member {index}, mutation {change}");
                    assert_eq!(PROBE.take().unwrap().0, count);
                }
            }
            PROBE.set(Some((0, 0, 3)));
            assert!(!valid(write()));
            PROBE.take();
        }
        println!("\nCV_ARCHIVE_CATALOG_MUTATIONS 74");
        assert_eq!(send(vec![], &[], None)["bodyJson"],
            r#"{"ok":true,"entries":[],"failedWorkspaceIds":[],"nextCursor":null}"#);
    }
}
