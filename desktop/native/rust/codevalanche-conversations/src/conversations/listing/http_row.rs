//! HTTP projection only. Retain the summary's order and its raw string/extension
//! values. Both complete and cursor reads emit through the same borrowed row.
use super::*;
use serde::{ser::SerializeMap, Serializer};

pub(super) struct Rows<I>(pub(super) I);

impl<'a, I: Iterator<Item = &'a Summary> + Clone> Serialize for Rows<I> {
    fn serialize<S: Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        serializer.collect_seq(self.0.clone().map(Row))
    }
}

struct Row<'a>(&'a Summary);

trait Column<'a>: Serialize + Sized {
    fn borrow(value: &'a Value) -> Option<Self>;
    fn shape() -> Value;
}
impl<'a> Column<'a> for &'a str {
    fn borrow(value: &'a Value) -> Option<Self> { value.as_str() }
    fn shape() -> Value { json!({"type":"string"}) }
}
impl Column<'_> for bool {
    fn borrow(value: &Value) -> Option<Self> { value.as_bool() }
    fn shape() -> Value { json!({"type":"boolean"}) }
}
impl<'a> Column<'a> for &'a Map<String, Value> {
    fn borrow(value: &'a Value) -> Option<Self> { value.as_object() }
    fn shape() -> Value { json!({"type":"object","additionalProperties":true}) }
}
/// Sent exactly as saved, whatever it is: `preference::keep` never refuses an old choice.
#[derive(Serialize)]
#[serde(transparent)]
struct Stored<'a>(&'a Value);
impl<'a> Column<'a> for Stored<'a> {
    fn borrow(value: &'a Value) -> Option<Self> { Some(Self(value)) }
    fn shape() -> Value { json!({}) }
}
impl<'a, T: Column<'a>> Column<'a> for Option<T> {
    fn borrow(value: &'a Value) -> Option<Self> {
        if value.is_null() { Some(None) } else { T::borrow(value).map(Some) }
    }
    fn shape() -> Value { json!({"anyOf":[T::shape(),{"type":"null"}]}) }
}

// The remaining objects keep their own native serializers. Only project
// columns read by the sidebar, without stripping future members.
macro_rules! object {
    ($name:ident, [$($required:literal),+], { $($key:literal: $shape:expr,)+ }) => {
        #[derive(Serialize)]
        #[serde(transparent)]
        struct $name<'a>(&'a Map<String, Value>);
        impl<'a> Column<'a> for $name<'a> {
            fn borrow(value: &'a Value) -> Option<Self> { value.as_object().map(Self) }
            fn shape() -> Value {
                json!({"type":"object","additionalProperties":true,
                    "required":[$($required),+],"properties":{ $($key:$shape,)+ }})
            }
        }
    };
}
object!(Intent, ["admittedRunId"], { "admittedRunId": Option::<&str>::shape(), });
object!(Binding, ["conversationId", "workspaceId", "managed"], {
    "conversationId": <&str>::shape(), "workspaceId": <&str>::shape(),
    "managed": json!({"const":true}), "workspaceRootDir": <&str>::shape(),
});
object!(Archive, ["archivedAt", "reason", "originWorkspaceId"], {
    "archivedAt": <&str>::shape(), "reason": <&str>::shape(), "originWorkspaceId": <&str>::shape(),
    "inactiveDays": json!({"type":["integer","null"],"minimum":0}),
    "originWorkspaceName": <&str>::shape(), "originWorkspaceRootDir": <&str>::shape(),
    "originProjectless": bool::shape(),
});
object!(Automation, ["version", "automationId", "kind"], {
    "version": json!({"const":1}), "automationId": <&str>::shape(), "kind": <&str>::shape(),
});

macro_rules! columns {
    ($id:literal, $workspace:literal, $title:literal, { $($key:literal: $ty:ty,)+ }) => {
        pub(crate) fn list_schema() -> Value {
            let mut fields = Map::new();
            for key in [$id, $workspace, $title] {
                fields.insert(key.into(), <&str>::shape());
            }
            $(fields.insert($key.into(), <$ty>::shape());)+
            for &(key, _) in STRING_METADATA {
                fields.insert(key.into(), Option::<&str>::shape());
            }
            // Older hosts may omit workspaceId and metadata. The calling
            // workspace provides the scope, never a conflicting workspaceId.
            json!({"type":"array","items":{"type":"object","additionalProperties":true,
                "required":[$id, $title],"properties":fields}})
        }
        impl Serialize for Row<'_> {
            fn serialize<S: Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
                let row = self.0;
                let mut out = serializer.serialize_map(Some(3 + row.rest_order.len()))?;
                out.serialize_entry($id, row.id.as_str())?;
                out.serialize_entry($workspace, row.workspace_id.as_str())?;
                out.serialize_entry($title, &row.title)?;
                for key in &row.rest_order {
                    if let Some(raw) = row.raw_metadata.get(key) {
                        out.serialize_entry(key, raw)?;
                    } else if let Some(value) = row.rest.get(key) {
                        match key.as_str() {
                            $($key => match <$ty>::borrow(value) {
                                Some(field) => out.serialize_entry($key, &field)?,
                                None => out.serialize_entry($key, value)?,
                            },)+
                            name if STRING_METADATA.iter().any(|&(known, _)| name == known) => {
                                match Option::<&str>::borrow(value) {
                                    Some(text) => out.serialize_entry(name, &text)?,
                                    None => out.serialize_entry(name, value)?,
                                }
                            }
                            _ => out.serialize_entry(key, value)?,
                        }
                    }
                }
                for (key, value) in &row.unknown {
                    out.serialize_entry(key, value)?;
                }
                out.end()
            }
        }
    };
}

columns!("id", "workspaceId", "title", {
    "titleSource": &str, "pinned": bool, "archived": bool, "lastRunFailed": bool,
    "createdAt": &str, "updatedAt": &str, "readAt": Option<&str>,
    "sideChat": bool, "lastReplyRecap": &str, "archivedWithProject": &str,
    "deletedAt": Option<&str>, "forkedAt": Option<&str>,
    "modelPreference": Stored<'_>,
    "coordinatorIntent": Intent<'_>,
    "automationProvenance": Option<Automation<'_>>,
    "archiveRecord": Option<Archive<'_>>,
    "projectlessTaskBinding": Option<Binding<'_>>,
});
