//! The seven Studio selectors use Tauri payloads, with no HTTP envelope.
//! One field list drives both SerializeMap and the compiled contract export.
use serde::{ser::SerializeMap, Serialize, Serializer};
use serde_json::Value;

#[cfg(test)]
use serde_json::json;
#[cfg(test)]
mod tests;

pub struct Flag<const B: bool>;

impl<const B: bool> Serialize for Flag<B> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_bool(B)
    }
}

fn member<M: SerializeMap, T: Serialize>(
    map: &mut M,
    key: &'static str,
    value: &T,
) -> Result<(), M::Error> {
    #[cfg(test)]
    match tests::writing() {
        Some(tests::Fault::Rename) => return map.serialize_entry("_unexpected", value),
        Some(tests::Fault::Omit) => return Ok(()),
        Some(tests::Fault::Retype) => return map.serialize_entry(key, &json!({})),
        None => {}
    }
    map.serialize_entry(key, value)
}

#[cfg(test)]
trait Field {
    fn schema() -> Value;
}

#[cfg(test)]
impl<const B: bool> Field for Flag<B> {
    fn schema() -> Value { json!({"const": B}) }
}

#[cfg(test)]
impl<T: Field> Field for Vec<T> {
    fn schema() -> Value { json!({"type":"array","items": T::schema()}) }
}

// Keep the actual serialized vocabulary on the type. Host errors come from
// DesktopHostError's Display, just as in the authorization and prepare steps.
macro_rules! scalar {
    ($name:ident, $ty:ty, $shape:expr) => {
        #[derive(Serialize)]
        pub struct $name(pub $ty);

        #[cfg(test)]
        impl Field for $name {
            fn schema() -> Value { $shape }
        }
    };
}

#[cfg(test)]
use crate::contract::{DesktopHostError::*, WORKSPACE_EDITORS};
#[cfg(test)]
use super::{attachment_selection as attachments, workspace_selection as folders};

scalar!(Editors, Vec<&'static str>, json!({"type":"array","items":{"enum":WORKSPACE_EDITORS}}));
scalar!(ListError, String, json!({"enum":[UnauthorizedSender.to_string()]}));
scalar!(OpenError, String, json!({"enum":[
    UnauthorizedSender.to_string(), WorkspaceEditorNotInstalled.to_string(),
    WorkspaceEditorOpenFailed.to_string(), WorkspaceEditorPathInvalid.to_string(),
    WorkspaceEditorRequestInvalid.to_string()
]}));
scalar!(RevealError, String, json!({"enum":[
    UnauthorizedSender.to_string(), WorkspaceRevealFailed.to_string(),
    WorkspaceRevealPathInvalid.to_string(), WorkspaceRevealRequestInvalid.to_string()
]}));

pub const MAIN_THREAD: &str = "workspace_picker_main_thread";
pub const PATH_INVALID: &str = "workspace_picker_path_invalid";
pub const UNAVAILABLE: &str = "workspace_picker_unavailable";
pub const NO_PROOF: &str = "github_import_picker_proof_unavailable";

scalar!(DialogError, &'static str, json!({"enum":[
    crate::host_bridge::UNAUTHORIZED, MAIN_THREAD, PATH_INVALID, UNAVAILABLE
]}));
scalar!(ProofError, &'static str, json!({"enum":[NO_PROOF]}));
scalar!(BridgeError, &'static str, json!({"enum":[
    crate::host_bridge::UNAUTHORIZED, crate::host_bridge::AUTHORITY_UNAVAILABLE,
    folders::REQUEST_INVALID, folders::RESULT_INVALID
]}));
scalar!(AttachmentError, &'static str, json!({"enum":[
    attachments::UNAUTHORIZED, attachments::REQUEST_INVALID,
    attachments::WORKER_FAILED, attachments::UNAVAILABLE
]}));

#[cfg(test)]
impl Field for String {
    fn schema() -> Value { json!({"type":"string"}) }
}
#[cfg(test)]
impl Field for () {
    fn schema() -> Value { json!({"type":"null"}) }
}
#[cfg(test)]
impl Field for u64 {
    fn schema() -> Value { json!({"type":"integer"}) }
}
#[cfg(test)]
impl Field for bool {
    fn schema() -> Value { json!({"type":"boolean"}) }
}

macro_rules! reply {
    ($name:ident { $($variant:ident { $($field:ident: $ty:ty => $key:literal),+ }),+ $(,)? }) => {
        pub enum $name {
            $($variant { $($field: $ty),+ }),+
        }

        impl Serialize for $name {
            fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                let mut map = serializer.serialize_map(None)?;
                match self {
                    $(Self::$variant { $($field),+ } => {
                        $(member(&mut map, $key, $field)?;)+
                    })+
                }
                map.end()
            }
        }

        #[cfg(test)]
        impl Field for $name {
            fn schema() -> Value {
                json!({"anyOf":[$(
                    {"type":"object","additionalProperties":false,
                        "properties":{ $($key: <$ty as Field>::schema()),+ },
                        "required":[$($key),+]}
                ),+]})
            }
        }
    };
}

// These three are themselves the Tauri return types. No URL can be attached.
reply!(EditorList {
    Installed { ok: Flag<true> => "ok", editors: Editors => "editors" },
    Refused { ok: Flag<false> => "ok", error: ListError => "error" },
});
reply!(OpenReply {
    Opened { ok: Flag<true> => "ok" },
    Refused { ok: Flag<false> => "ok", error: OpenError => "error" },
});
reply!(RevealReply {
    Revealed { ok: Flag<true> => "ok" },
    Refused { ok: Flag<false> => "ok", error: RevealError => "error" },
});

// HostInvoke transports a Value. Only the completed folder replies
// need a conversion at that boundary.
macro_rules! value_reply {
    ($name:ident { $($fields:tt)* }) => {
        reply!($name { $($fields)* });
        impl $name {
            pub fn wire(self) -> Value {
                serde_json::to_value(self).unwrap_or_default()
            }
        }
    };
}

value_reply!(Folder {
    Selected { ok: Flag<true> => "ok", canceled: Flag<false> => "canceled", path: String => "path" },
});
value_reply!(Import {
    Selected { ok: Flag<true> => "ok", canceled: Flag<false> => "canceled",
        path: String => "path", proof: String => "pickerProof" },
    Unsigned { ok: Flag<false> => "ok", canceled: Flag<false> => "canceled",
        path: () => "path", error: ProofError => "error" },
});
value_reply!(Dialog {
    Canceled { ok: Flag<true> => "ok", canceled: Flag<true> => "canceled", path: () => "path" },
    Refused { ok: Flag<false> => "ok", canceled: Flag<false> => "canceled",
        path: () => "path", error: DialogError => "error" },
});
value_reply!(Bridge {
    Refused { ok: Flag<false> => "ok", error: BridgeError => "error" },
});

pub const TOO_LARGE: &str = "too_large";
pub const TOO_MANY: &str = "too_many";
pub const UNREADABLE: &str = "unreadable";
scalar!(MeasuredReason, &'static str, json!({"enum":[TOO_LARGE, TOO_MANY]}));
scalar!(UnreadableReason, &'static str, json!({"enum":[UNREADABLE]}));
reply!(Skipped {
    Measured { name: String => "name", reason: MeasuredReason => "reason", size: u64 => "sizeBytes" },
    Unreadable { name: String => "name", reason: UnreadableReason => "reason" },
});
reply!(Attachment {
    File { name: String => "name", size: u64 => "sizeBytes", content: String => "contentBase64" },
});
reply!(Pick {
    Selected { ok: Flag<true> => "ok", canceled: Flag<false> => "canceled",
        files: Vec<Attachment> => "files", skipped: Vec<Skipped> => "skipped", truncated: bool => "truncated" },
    Canceled { ok: Flag<true> => "ok", canceled: Flag<true> => "canceled",
        files: [(); 0] => "files", skipped: [(); 0] => "skipped", truncated: Flag<false> => "truncated" },
    Refused { ok: Flag<false> => "ok", error: AttachmentError => "error" },
});

#[cfg(test)]
impl Field for [(); 0] {
    fn schema() -> Value { json!({"type":"array","items":{"type":"null"},"maxItems":0}) }
}

#[cfg(test)]
fn export() -> Value {
    fn picker<T: Field>() -> Value {
        json!({"anyOf":[T::schema(), Dialog::schema(), Bridge::schema()]})
    }
    json!({
        "commands":{
            "list_workspace_editors":EditorList::schema(),
            "open_workspace_in_editor":OpenReply::schema(),
            "reveal_workspace":RevealReply::schema(),
            "create_workspace_folder":picker::<Folder>(),
            "pick_workspace_folder":picker::<Folder>(),
            "pick_github_import_folder":picker::<Import>(),
            "attachment_selection_pick":Pick::schema()
        },
        "limits":{"files":attachments::MAX_FILES,"bytes":attachments::MAX_FILE_BYTES}
    })
}
