//! These handlers return JSON values. HTTP status, HEAD and cache headers
//! belong to http.rs. Keep the writer here: agent-runtime depends on Projects.
use crate::{http::{listed_path, ROUTES}, ProjectsResult};
use serde_json::{json, Map, Value};

pub(crate) trait Field {
    fn encode(self) -> Value;
    fn schema() -> Value;
}

macro_rules! scalar {
    ($ty:ty, $kind:literal) => {
        impl Field for $ty {
            fn encode(self) -> Value { Value::from(self) }
            fn schema() -> Value { json!({"type": $kind}) }
        }
    };
}

scalar!(String, "string");
scalar!(bool, "boolean");
scalar!(usize, "integer");
scalar!(u64, "integer");

impl<T: Field> Field for Option<T> {
    fn encode(self) -> Value { self.map_or(Value::Null, Field::encode) }
    fn schema() -> Value { json!({"anyOf":[T::schema(), {"type":"null"}]}) }
}

impl<T: Field> Field for Vec<T> {
    fn encode(self) -> Value { Value::Array(self.into_iter().map(Field::encode).collect()) }
    fn schema() -> Value { json!({"type":"array","items":T::schema()}) }
}

// Move projections owned by other writers without re-serializing or filtering
// them (in particular the signed receipt and the hashed replacement plan).
pub(crate) type Object = Map<String, Value>;
pub(crate) fn object(value: Value) -> ProjectsResult<Object> {
    match value {
        Value::Object(map) => Ok(map),
        _ => Err(std::io::Error::from(std::io::ErrorKind::InvalidData).into()),
    }
}

impl Field for Object {
    fn encode(self) -> Value { Value::Object(self) }
    fn schema() -> Value { json!({"type":"object","additionalProperties":true}) }
}

pub(crate) struct Success;
impl Field for Success {
    fn encode(self) -> Value { Value::Bool(true) }
    fn schema() -> Value { json!({"const":true}) }
}

fn member<T: Field>(out: &mut Object, key: &'static str, field: T) {
    let value = field.encode();
    #[cfg(test)]
    if tests::intercept(out, key, &value) { return; }
    out.insert(key.into(), value);
}

macro_rules! record {
    ($name:ident { $($field:ident: $ty:ty => $key:literal,)+ }
        $(omit_none { $($opt:ident: $inner:ty => $extra:literal,)+ })?) => {
        pub(crate) struct $name {
            $(pub(crate) $field: $ty,)+
            $($(pub(crate) $opt: Option<$inner>,)+)?
        }
        impl Field for $name {
            fn encode(self) -> Value {
                let mut out = Map::new();
                $(member(&mut out, $key, self.$field);)+
                $($(if let Some(value) = self.$opt { member(&mut out, $extra, value); })+)?
                Value::Object(out)
            }
            fn schema() -> Value {
                json!({
                    "type":"object","additionalProperties":false,
                    "required":[$($key),+],
                    "properties":{ $($key: <$ty>::schema(),)+ $($($extra: <$inner>::schema(),)+)? }
                })
            }
        }
    }
}

macro_rules! alternatives {
    ($name:ident { $($variant:ident($ty:ty)),+ }) => {
        pub(crate) enum $name { $($variant($ty)),+ }
        impl Field for $name {
            fn encode(self) -> Value {
                match self { $(Self::$variant(body) => body.encode()),+ }
            }
            fn schema() -> Value { json!({"anyOf":[$(<$ty>::schema()),+]}) }
        }
    }
}

macro_rules! literals {
    ($name:ident { $($variant:ident => $text:literal),+ }) => {
        pub(crate) enum $name { $($variant),+ }
        impl $name {
            pub(crate) fn text(&self) -> &'static str {
                match self { $(Self::$variant => $text),+ }
            }
        }
        impl Field for $name {
            fn encode(self) -> Value { Value::from(self.text()) }
            fn schema() -> Value { json!({"enum":[$($text),+]}) }
        }
    }
}

literals!(Cap { Matches => "match_cap", File => "file_match_cap" });
record!(Hit {
    byte_start: usize => "byteStart",
    byte_end: usize => "byteEnd",
    start: usize => "startOffset",
    end: usize => "endOffset",
    line: usize => "lineNumber",
    column: usize => "columnNumber",
    text: String => "matchText",
    id: String => "matchId",
    preview: String => "linePreview",
    preview_start: usize => "previewMatchStart",
    preview_end: usize => "previewMatchEnd",
});
record!(FileHits {
    path: String => "path",
    hash: String => "contentSha256",
    size: u64 => "sizeBytes",
    count: usize => "matchCount",
    matches: Vec<Hit> => "matches",
    truncated: bool => "truncated",
});
record!(Skipped {
    path: String => "path",
    reason: String => "reason",
});
record!(Report {
    workspace: String => "workspaceId",
    query: String => "query",
    case: bool => "caseSensitive",
    whole: bool => "wholeWord",
    includes: Vec<String> => "includePatterns",
    excludes: Vec<String> => "excludePatterns",
    files: Vec<FileHits> => "files",
    file_count: usize => "fileCount",
    count: usize => "matchCount",
    scanned: usize => "scannedFileCount",
    truncated: bool => "truncated",
    reason: Option<Cap> => "truncationReason",
    skipped: Vec<Skipped> => "skippedFiles",
    generated: String => "generatedAt",
});
record!(Search {
    ok: Success => "ok",
    workspace: String => "workspaceId",
    report: Report => "report",
});
record!(Planned {
    ok: Success => "ok",
    workspace: String => "workspaceId",
    plan: Object => "plan",
});
record!(Verified {
    path: String => "path",
    hash: String => "contentSha256",
});
record!(Applied {
    ok: Success => "ok",
    run: String => "runId",
    snapshot: String => "undoSnapshotId",
    plan: Object => "plan",
    changed: Vec<String> => "changedPaths",
} omit_none {
    verified: Vec<Verified> => "verifiedFiles",
    created: String => "createdAt",
});
record!(Written {
    ok: Success => "ok",
    workspace: String => "workspaceId",
    result: Applied => "result",
});
record!(Restored {
    ok: Success => "ok",
    workspace: String => "workspaceId",
    result: Object => "result",
});
alternatives!(Replacement { Plan(Planned), Apply(Written), Undo(Restored) });

literals!(Source { Override => "override", Default => "default" });
record!(Whitespace {
    ignore: bool => "ignoreWhitespace",
    source: Source => "source",
    persisted: bool => "persistedDefault",
});
record!(Review {
    file_count: usize => "fileCount",
    added: u64 => "addedLineCount",
    deleted: u64 => "deletedLineCount",
    first: Option<String> => "firstChangedPath",
} omit_none {
    skipped: usize => "skippedFileCount",
    partial: usize => "partialLineFileCount",
});
record!(Running {
    ok: Success => "ok",
    review: Review => "runningReview",
});
literals!(Side { Snapshot => "snapshot", Current => "current" });
record!(Endpoint {
    kind: Side => "type",
    snapshot: Option<String> => "snapshotId",
    label: String => "label",
});
record!(Counts {
    added: usize => "addedFileCount",
    removed: usize => "removedFileCount",
    modified: usize => "modifiedFileCount",
    unchanged: usize => "unchangedFileCount",
    changed: usize => "changedFileCount",
});
record!(DiffReport {
    workspace: String => "workspaceId",
    base: Endpoint => "base",
    target: Endpoint => "target",
    summary: Counts => "summary",
    files: Vec<Object> => "files",
    created: String => "createdAt",
} omit_none {
    skipped_files: Vec<Skipped> => "skippedFiles",
    skipped_count: usize => "skippedFileCount",
});
record!(Full {
    ok: Success => "ok",
    report: DiffReport => "compare",
    whitespace: Whitespace => "whitespace",
});
alternatives!(Comparison { Full(Full), Running(Running) });

literals!(NoChange { None => "none" });
literals!(Remove { Delete => "delete" });
literals!(Save { Write => "write", Create => "create" });
record!(Unchanged {
    action: NoChange => "action",
    path: String => "path",
    diff: String => "diffSha256",
});
record!(Delete {
    action: Remove => "action",
    path: String => "path",
    diff: String => "diffSha256",
    receipt: Object => "receipt",
    previous: String => "expectedContentSha256",
});
record!(Write {
    action: Save => "action",
    path: String => "path",
    diff: String => "diffSha256",
    receipt: Object => "receipt",
    content: String => "content",
    previous: String => "expectedPreviousContentSha256",
});
alternatives!(Proposal { None(Unchanged), Delete(Delete), Write(Write) });
record!(Selective {
    ok: Success => "ok",
    proposal: Proposal => "proposal",
});

literals!(Journal {
    Clear => "clear", Present => "present", Corrupt => "corrupt", Unavailable => "unavailable"
});
literals!(Step { Write => "write", Delete => "delete" });
record!(JournalFile {
    path: String => "relativePath",
    action: Step => "action",
});
record!(Durability {
    interrupted: bool => "interruptedMutation",
    journal: Journal => "journalStatus",
    run: Option<String> => "runId",
    count: usize => "fileCount",
    files: Vec<JournalFile> => "files",
});
impl Durability {
    /// `None` for a status the recovery pass did not write: the screen must
    /// not be told that nothing was interrupted.
    pub(crate) fn read(status: &Value, unavailable: bool) -> Option<Self> {
        let record = &status["journal"]["journal"];
        let file = |f: &Value| Some(JournalFile {
            path: f["relativePath"].as_str()?.into(),
            action: match f["action"].as_str()? {
                "write" => Step::Write,
                "delete" => Step::Delete,
                _ => return None,
            },
        });
        let files = record["files"].as_array().into_iter().flatten().map(file).collect::<Option<Vec<_>>>()?;
        Some(Self {
            interrupted: status["interruptedMutation"].as_bool()?,
            journal: match status["journal"]["status"].as_str()? {
                _ if unavailable => Journal::Unavailable,
                "clear" => Journal::Clear,
                "present" => Journal::Present,
                "corrupt" => Journal::Corrupt,
                _ => return None,
            },
            run: record["runId"].as_str().map(str::to_owned),
            count: files.len(),
            files,
        })
    }
}
record!(PanelStatus {
    preview: Object => "previewSession",
    snapshot: Option<String> => "latestWorkspaceSnapshotId",
    durability: Durability => "workspaceDurability",
    ledger: Object => "activityLedgerReport",
});
record!(PanelReply {
    ok: Success => "ok",
    panels: PanelStatus => "panels",
});

macro_rules! operation {
    ($route:ident, $method:literal, $tail:literal, $body:ty) => {
        pub(crate) enum $route {}
        impl $route {
            pub(crate) fn write(body: $body) -> Value { body.encode() }
            fn export() -> Value {
                let path = listed_path(ROUTES, concat!("/", $tail)).replace("[workspaceId]", ":param");
                json!({"method":$method, "path":path, "response":<$body>::schema()})
            }
        }
    };
}

operation!(Compare, "GET", "compare", Comparison);
operation!(Select, "POST", "compare/selective-apply", Selective);
operation!(Find, "GET", "search-replace", Search);
operation!(Replace, "POST", "search-replace", Replacement);
operation!(Panels, "GET", "studio-panels", PanelReply);

pub fn contracts() -> Value {
    json!([Compare::export(), Select::export(), Find::export(), Replace::export(), Panels::export()])
}

#[cfg(test)]
mod tests;
