//! HTTP only. Owned members move into the response (including the editor
//! buffer). Already encoded models retain their original order and extensions.
use crate::http::{listed_path, ROUTES};
use serde_json::{Map, Value};
#[cfg(test)]
use serde_json::json;

#[cfg(test)]
#[path = "files_reply_tests.rs"]
mod tests;

pub(crate) trait Field {
    fn emit(self) -> Value;
    #[cfg(test)]
    fn schema() -> Value;

    // Project fields from an existing domain value without decoding it back
    // into the current model. Old snapshot records may have extra fields.
    fn project(value: Value) -> Value { value }
}

macro_rules! scalar {
    ($ty:ty, $kind:literal) => {
        impl Field for $ty {
            fn emit(self) -> Value { self.into() }
            #[cfg(test)]
            fn schema() -> Value { json!({"type":$kind}) }
        }
    };
}
scalar!(String, "string");
scalar!(bool, "boolean");
scalar!(u64, "integer");
scalar!(i64, "integer");

pub(crate) struct Yes;
impl Field for Yes {
    fn emit(self) -> Value { Value::Bool(true) }
    #[cfg(test)]
    fn schema() -> Value { json!({"const":true}) }
}

impl<T: Field> Field for Option<T> {
    fn emit(self) -> Value { self.map_or(Value::Null, T::emit) }
    fn project(value: Value) -> Value { T::project(value) }
    #[cfg(test)]
    fn schema() -> Value { json!({"anyOf":[T::schema(),{"type":"null"}]}) }
}

impl<T: Field> Field for Vec<T> {
    fn emit(self) -> Value { Value::Array(self.into_iter().map(T::emit).collect()) }
    fn project(mut value: Value) -> Value {
        if let Some(rows) = value.as_array_mut() {
            for row in rows { *row = T::project(row.take()); }
        }
        value
    }
    #[cfg(test)]
    fn schema() -> Value { json!({"type":"array","items":T::schema()}) }
}

fn member(map: &mut Map<String, Value>, key: &'static str, value: Value) {
    #[cfg(test)]
    let (key, value) = match tests::writing(key) {
        Some(tests::Fault::Rename) => ("_unexpected", value),
        Some(tests::Fault::Omit) => return,
        Some(tests::Fault::Type) => (key, if value.is_number() { Value::Bool(false) } else { json!(17) }),
        None | Some(tests::Fault::Status) => (key, value),
    };
    map.insert(key.into(), value);
}

// A missing optional member and a supplied nullable one are distinct.
macro_rules! record {
    ($name:ident { $($field:ident: $ty:ty => $key:literal,)+ }
        $(optional { $($extra:ident: $inner:ty => $opt:literal,)+ })?) => {
        pub(crate) struct $name {
            $(pub(crate) $field: $ty,)+
            $($(pub(crate) $extra: Option<$inner>,)+)?
        }
        impl Field for $name {
            fn emit(self) -> Value {
                let mut out = Map::new();
                $(member(&mut out, $key, self.$field.emit());)+
                $($(if let Some(value) = self.$extra { member(&mut out, $opt, value.emit()); })+)?
                Value::Object(out)
            }
            #[cfg(test)]
            fn schema() -> Value {
                json!({"type":"object","additionalProperties":false,
                    "required":[$($key),+],
                    "properties":{ $($key: <$ty>::schema(),)+ $($($opt: <$inner>::schema(),)+)? }})
            }
        }
    };
}

// These objects already exist (occasionally with older or unknown data).
// Dispatch each known member through the same writer. Never filter, sort,
// or repair extensions, and never write the projection back to storage.
macro_rules! projection {
    ($name:ident { $($key:literal: $ty:ty,)* } $(optional { $($opt:literal: $inner:ty,)+ })?) => {
        pub(crate) struct $name(pub(crate) Value);
        impl Field for $name {
            fn emit(self) -> Value { Self::project(self.0) }
            fn project(value: Value) -> Value {
                let Value::Object(fields) = value else { return value };
                let mut out = Map::with_capacity(fields.len());
                for (key, value) in fields {
                    match key.as_str() {
                        $($key => member(&mut out, $key, <$ty>::project(value)),)*
                        $($($opt => member(&mut out, $opt, <$inner>::project(value)),)+)?
                        _ => { out.insert(key, value); }
                    }
                }
                Value::Object(out)
            }
            #[cfg(test)]
            fn schema() -> Value {
                json!({"type":"object","additionalProperties":true,
                    "required":[$($key),*],
                    "properties":{ $($key: <$ty>::schema(),)* $($($opt: <$inner>::schema(),)+)? }})
            }
        }
    };
}

pub(crate) struct OnboardingNo;
impl Field for OnboardingNo {
    fn emit(self) -> Value { Value::Bool(false) }
    #[cfg(test)]
    fn schema() -> Value { json!({"const":false}) }
}
record!(OnboardingSpace {
    ok: Yes => "ok", free: Option<u64> => "freeDiskBytes",
    label: Existing<Option<String>> => "starterModelLabel",
    size: Existing<Option<u64>> => "starterModelSizeBytes",
    memory: Existing<Option<u64>> => "starterModelMemoryBytes",
    kind: Existing<Option<String>> => "starterModelMemoryKind",
    error: Option<String> => "error",
});
record!(OnboardingRefused { ok: OnboardingNo => "ok", error: String => "error", });

record!(SampleProject {
    ok: Yes => "ok", path: Existing<String> => "path",
    created: bool => "created", written: Vec<String> => "writtenFiles",
});
record!(SampleRefused {
    ok: OnboardingNo => "ok", reason: String => "reason",
} optional { path: Existing<String> => "path", detail: String => "detail", });
record!(SampleInvalid { ok: OnboardingNo => "ok", error: String => "error", });

projection!(Workspace { "id": String, });
record!(Template {
    id: String => "id", label: String => "label",
    description: String => "description", default_path: String => "defaultPath",
});
projection!(Probe { "state": String, } optional {
    "kind": String, "sizeBytes": u64, "sha256": Option<String>,
});
projection!(Change {
    "path": String, "changeType": String, "previousLineCount": u64,
    "nextLineCount": u64, "lineDelta": i64,
});
projection!(Artifact {
    "kind": String, "workspaceId": String, "path": String, "selfSha256": String,
    "mutationReceiptSha256": String, "appliedResultSha256": Option<String>,
});
projection!(Unsupported { "kind": String, "sizeBytes": u64, });
projection!(Report { "workspaceId": String, });

// Warnings and checkpoint subdocuments have their own owners.
// Keep them intact, even when a row is unreadable by the current reader.
pub(crate) struct Object(pub(crate) Value);
impl Field for Object {
    fn emit(self) -> Value { self.0 }
    #[cfg(test)]
    fn schema() -> Value { json!({"type":"object","additionalProperties":true}) }
}

pub(crate) struct Rows(pub(crate) Value);
impl Field for Rows {
    fn emit(self) -> Value { self.0 }
    #[cfg(test)]
    fn schema() -> Value { json!({"type":"array","items":{}}) }
}

// Preserve even a malformed value from another owner. In particular an
// unavailable list is neither an empty list nor a successful empty string.
pub(crate) struct Existing<T>(Value, std::marker::PhantomData<T>);
impl<T: Field> From<Value> for Existing<T> {
    fn from(value: Value) -> Self { Self(value, std::marker::PhantomData) }
}
impl<T: Field> Field for Existing<T> {
    fn emit(self) -> Value { T::project(self.0) }
    #[cfg(test)]
    fn schema() -> Value { T::schema() }
}

pub(crate) enum TreeKind { File, Directory }
impl TreeKind {
    fn name(self) -> &'static str {
        match self { Self::File => "file", Self::Directory => "directory" }
    }
}
impl Field for TreeKind {
    fn emit(self) -> Value { Value::String(self.name().into()) }
    #[cfg(test)]
    fn schema() -> Value { json!({"type":"string","enum":[Self::File.name(), Self::Directory.name()]}) }
}

// Children come from the same walk, already projected one level below.
// The reader processes each level independently, including old damaged rows.
record!(TreeEntry {
    path: String => "path", name: String => "name", kind: TreeKind => "kind",
} optional {
    ignored: bool => "ignored", children: Rows => "children", size: u64 => "size", truncated: bool => "truncated",
});

projection!(Selection {
    "tree": Vec<TreeEntry>, "treeTruncated": bool, "intakeReport": Report,
    "selectedPath": Option<String>, "latestReviewCompare": Option<Report>,
    "latestReviewRunId": Option<String>, "selectedFileContent": Option<String>,
    "selectedFileUnsupported": Option<Unsupported>,
} optional { "agentCopy": Option<String>, });
projection!(Snapshot {
    "id": String, "workspaceId": String, "source": String, "actor": String,
    "summary": String, "changedPaths": Vec<String>, "fileCount": u64, "createdAt": String,
    "files": Vec<SnapshotFile>,
} optional { "turnId": Option<String>, "detailSha256": String, });
projection!(SnapshotFile {
    "path": String, "changeType": String, "previousLineCount": u64,
    "nextLineCount": u64, "lineDelta": i64, "content": Option<String>,
});
projection!(Surface { "surface": String, "state": String, } optional { "evidenceRef": String, });
projection!(Recovery {
    "version": u64, "operation": String, "result": String,
    "completedIntendedScope": bool, "surfaces": Vec<Surface>,
});
projection!(Check { "path": String, "verified": bool, });
projection!(Restoration {
    "workspace": Workspace, "snapshot": Snapshot, "fileChanges": Vec<Change>,
    "createdAt": String, "recoveryReport": Recovery,
} optional { "fileChecks": Vec<Check>, });

record!(Text { ok: Yes => "ok", path: String => "path", content: Existing<String> => "content", });
record!(Templates { ok: Yes => "ok", workspace_id: Existing<String> => "workspaceId", templates: Vec<Template> => "templates", });
record!(Status { ok: Yes => "ok", path: String => "path", probe: Probe => "probe", });
record!(Created {
    ok: Yes => "ok", workspace: Workspace => "workspace", path: String => "path",
    content: String => "content", changes: Existing<Vec<Change>> => "fileChanges", created_at: Existing<String> => "createdAt",
});
record!(Saved {
    ok: Yes => "ok", workspace: Workspace => "workspace", path: String => "path",
} optional {
    content: String => "content", completion: Option<Artifact> => "selectiveApplyCompletion",
    refusal: Existing<Option<String>> => "selectiveApplyCompletionRefusal",
});
record!(Operated {
    ok: Yes => "ok", operation: String => "operation", workspace: Workspace => "workspace",
    path: String => "path", content: Option<String> => "content",
    changes: Existing<Vec<Change>> => "fileChanges", created_at: Existing<String> => "createdAt",
} optional {
    completion: Option<Artifact> => "selectiveApplyCompletion",
    refusal: Existing<Option<String>> => "selectiveApplyCompletionRefusal",
});
pub(crate) struct No;
impl Field for No {
    fn emit(self) -> Value { Value::Bool(false) }
    #[cfg(test)]
    fn schema() -> Value { json!({"const":false}) }
}
record!(DesktopFolder {
    name: String => "name", path: String => "path", git: bool => "isGitRepository",
});
record!(DesktopFolders {
    ok: Yes => "ok", parent: Option<String> => "parentPath", group: String => "groupKind",
    path: String => "path", entries: Vec<DesktopFolder> => "entries",
});
record!(FolderRefusal { ok: No => "ok", reason: String => "reason", message: String => "message", });
record!(FolderQueryInvalid { ok: No => "ok", error: String => "error", });

record!(Folder {
    path: String => "path", entries: Existing<Vec<TreeEntry>> => "entries", truncated: bool => "truncated",
});
record!(Listing { ok: Yes => "ok", folder: Folder => "folder", });
record!(Selected { ok: Yes => "ok", details: Selection => "details", });
record!(Detail { ok: Yes => "ok", snapshot: Snapshot => "snapshot", });
record!(Reviewed { ok: bool => "ok", result: Restoration => "result", });

pub(crate) trait Receipt: Field {
    type Route;
}

pub(crate) struct Writer<R>(std::marker::PhantomData<R>);
impl<R> Writer<R> {
    pub(crate) fn send<T: Receipt<Route = R>>(body: T) -> Value {
        body.emit()
    }
}

// One local marker per method and route. The status is selected at the
// existing HTTP boundary, after admission, including partial restores.
macro_rules! routes {
    ($($route:ident: $method:literal $tail:tt => { $($reply:ident: $status:literal),+ }),+ $(,)?) => {
        $(
            pub(crate) enum $route {}
            $(impl Receipt for $reply { type Route = $route; })+
        )+
        pub(crate) fn status(method: &str, path: &str, request: &Value) -> Option<u16> {
            let tail = path.strip_prefix(crate::read_scope::WORKSPACE_ROUTES).unwrap_or(path);
            let code = match (method, tail) {
                $(($method, $tail) => routes!(@status request; $($reply: $status),+),)+
                _ => return None,
            };
            #[cfg(test)]
            let code = tests::status(code);
            Some(code)
        }
        #[cfg(test)]
        fn export() -> Value {
            let mut replies = Map::new();
            $($(
                let mut shape = <$reply>::schema();
                if $tail == "files" || $tail.starts_with("files/") {
                    shape["properties"]["agentCopy"] = Option::<String>::schema();
                }
                replies.insert(stringify!($reply).into(), json!({
                    "method":$method, "tail":$tail, "status":$status, "response":shape
                }));
            )+)+
            Value::Object(replies)
        }
    };
    (@status $request:ident; DesktopFolders: $list:literal, FolderRefusal: $refusal:literal, FolderQueryInvalid: $invalid:literal) => {{
        const _: () = assert!($refusal == $invalid);
        if $request["ok"] == false { $refusal } else { $list }
    }};
    (@status $request:ident; OnboardingSpace: $read:literal, OnboardingRefused: $denied:literal) => {
        if $request["ok"] == false { $denied } else { $read }
    };
    (@status $request:ident; SampleProject: $written:literal, SampleRefused: $failure:literal, SampleInvalid: $bad:literal) => {
        if $request["ok"] != false { $written }
        else if $request.get("error").is_some() { $bad }
        else { $failure }
    };
    (@status $request:ident; $reply:ident: $code:literal $(, $other:ident: $same:literal)*) => {{
        $(const _: () = assert!($same == $code);)*
        $code
    }};
}
const FOLDERS: &str = listed_path(ROUTES, "/folders");
const ONBOARDING: &str = listed_path(ROUTES, "/onboarding");

routes! {
    BrowseFolders: "GET" FOLDERS => {
        DesktopFolders: 200, FolderRefusal: 400, FolderQueryInvalid: 400
    },
    ReadFile: "GET" "files" => { Text: 200, Templates: 200 },
    FileStatus: "GET" "files/status" => { Status: 200 },
    CreateFile: "POST" "files" => { Created: 201 },
    SaveFile: "PUT" "files" => { Saved: 200 },
    FileOperation: "POST" "files/operation" => { Operated: 200 },
    StudioFiles: "GET" "studio-files" => { Listing: 200, Selected: 200 },
    ReadOnboarding: "GET" ONBOARDING => {
        OnboardingSpace: 200, OnboardingRefused: 503
    },
    CreateSample: "POST" ONBOARDING => {
        SampleProject: 200, SampleRefused: 500, SampleInvalid: 400
    },
    SnapshotDetail: "GET" "snapshots/[snapshotId]" => { Detail: 200 },
    SnapshotRestore: "POST" "snapshots/[snapshotId]" => { Reviewed: 200 },
}

include!("registry_wire.rs");
include!("recovery_wire.rs");
