//! PR HTTP envelopes. Provider documents are borrowed, not normalized here.
//! The workspace host uses NativeResponse and cannot depend on the agent runtime.
use super::{GithubError, Response};
use serde::{ser::SerializeMap, Serialize, Serializer};
use serde_json::{json, Map, Value};

#[cfg(test)]
mod tests;

type Object = Map<String, Value>;

fn invalid() -> GithubError {
    GithubError::payload("")
}

fn object(value: &Value) -> Result<&Object, GithubError> {
    value.as_object().ok_or_else(invalid)
}

trait Field: Serialize {
    #[cfg(test)]
    fn schema() -> Value;
}

macro_rules! leaf {
    ($ty:ty, $shape:tt) => {
        impl Field for $ty {
            #[cfg(test)]
            fn schema() -> Value { json!($shape) }
        }
    };
}

leaf!(&str, {"type":"string"});
leaf!(usize, {"type":"integer","minimum":0});
leaf!(bool, {"type":"boolean"});
leaf!(&Object, {"type":"object"});
leaf!(&[String], {"type":"array","items":{"type":"string"}});

impl<T: Field> Field for Option<T> {
    #[cfg(test)]
    fn schema() -> Value { json!({"anyOf":[T::schema(),{"type":"null"}]}) }
}

struct Flag<const B: bool>;

impl<const B: bool> Serialize for Flag<B> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_bool(B)
    }
}

impl<const B: bool> Field for Flag<B> {
    #[cfg(test)]
    fn schema() -> Value { json!({"const":B}) }
}

fn member<M: SerializeMap, T: Field>(
    map: &mut M, key: &'static str, value: &T,
) -> Result<(), M::Error> {
    #[cfg(test)]
    match tests::writing(key) {
        Some(tests::Fault::Rename) => return map.serialize_entry("_unexpected", value),
        Some(tests::Fault::Omit) => return Ok(()),
        Some(tests::Fault::Type) if T::schema()["type"] == "integer" => {
            return map.serialize_entry(key, &false);
        }
        Some(tests::Fault::Type) => return map.serialize_entry(key, &17_i32),
        Some(tests::Fault::Status) | None => {}
    }
    map.serialize_entry(key, value)
}

macro_rules! record {
    ($vis:vis $name:ident $(<$lt:lifetime>)? { $($attr:vis $field:ident: $ty:ty => $key:literal,)+ }) => {
        $vis struct $name $(<$lt>)? { $($attr $field: $ty,)+ }

        impl $(<$lt>)? Serialize for $name $(<$lt>)? {
            fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                let mut map = serializer.serialize_map(None)?;
                $(member(&mut map, $key, &self.$field)?;)+
                map.end()
            }
        }

        impl $(<$lt>)? Field for $name $(<$lt>)? {
            #[cfg(test)]
            fn schema() -> Value {
                json!({"type":"object","properties":{$($key: <$ty as Field>::schema(),)+},
                    "required":[$($key),+],"additionalProperties":false})
            }
        }
    };
}

trait Reply: Field {
    type Route;
    #[cfg(test)]
    const NAME: &'static str;
    #[cfg(test)]
    const STATUSES: &'static [u16];
}

macro_rules! replies {
    ($route:ident { $($name:ident $(<$lt:lifetime>)? [$($status:literal),+] { $($fields:tt)+ })+ }) => {
        enum $route {}
        $(record! { $name $(<$lt>)? { $($fields)+ } }
        impl $(<$lt>)? Reply for $name $(<$lt>)? {
            type Route = $route;
            #[cfg(test)]
            const NAME: &'static str = stringify!($name);
            #[cfg(test)]
            const STATUSES: &'static [u16] = &[$($status),+];
        })+
    };
}

fn send<R>(status: u16, reply: impl Reply<Route = R>) -> Response {
    #[cfg(test)]
    let status = tests::begin(status, &reply);
    Response::json(status, json!(reply))
}

record! { Published<'a> {
    url: &'a str => "url",
    template: Option<&'a Object> => "template",
} }
record! { Draft<'a> {
    title: &'a str => "title",
    body: &'a str => "body",
    template: Option<&'a Object> => "template",
    model: &'a str => "modelId",
    applied: bool => "instructionsApplied",
    source: &'a str => "instructionsSource",
} }
record! { Preferences<'a> {
    enabled: bool => "watchAndFixPullRequests",
    auto_merge: bool => "autoMergeWhenReady",
    method: &'a str => "pullRequestMergeMethod",
} }

// The list borrows normalized provider rows. The number-only branch lookup
// predates the full panel, so only its identity is common to every reply.
trait Column<'a>: Field + Sized {
    fn read(value: &'a Value) -> Option<Self>;
}
impl Column<'_> for u64 {
    fn read(value: &Value) -> Option<Self> { value.as_u64() }
}
impl Column<'_> for bool {
    fn read(value: &Value) -> Option<Self> { value.as_bool() }
}
impl<'a> Column<'a> for &'a str {
    fn read(value: &'a Value) -> Option<Self> { value.as_str() }
}
impl<'a> Column<'a> for Option<&'a str> {
    fn read(value: &'a Value) -> Option<Self> {
        if value.is_null() { Some(None) } else { value.as_str().map(Some) }
    }
}
impl<'a> Column<'a> for Vec<&'a str> {
    fn read(value: &'a Value) -> Option<Self> {
        value.as_array()?.iter().map(Value::as_str).collect()
    }
}
leaf!(u64, {"type":"integer","minimum":0});
leaf!(Vec<&str>, {"type":"array","items":{"type":"string"}});

struct Summary<'a>(&'a Value);
struct Summaries<'a>(&'a [Value]);

impl Serialize for Summaries<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_seq(self.0.iter().map(Summary))
    }
}

macro_rules! summary {
    ($id:literal: $number:ty, $($key:literal: $ty:ty,)+) => {
        impl Field for Summaries<'_> {
            #[cfg(test)]
            fn schema() -> Value {
                json!({"type":"array","items":{"type":"object","additionalProperties":true,
                    "required":[$id],"properties":{ $id: <$number>::schema(), $($key: <$ty>::schema(),)+ }}})
            }
        }
        impl Serialize for Summary<'_> {
            fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                let Some(row) = self.0.as_object() else { return self.0.serialize(serializer) };
                let mut out = serializer.serialize_map(Some(row.len()))?;
                for (key, value) in row {
                    // Forward damaged values verbatim so the panel can report
                    // incomplete results and still display neighboring rows.
                    match key.as_str() {
                        $id => match <$number>::read(value) {
                            Some(n) => out.serialize_entry($id, &n)?,
                            None => out.serialize_entry($id, value)?,
                        },
                        $($key => match <$ty>::read(value) {
                            Some(column) => out.serialize_entry($key, &column)?,
                            None => out.serialize_entry($key, value)?,
                        },)+
                        _ => out.serialize_entry(key, value)?,
                    }
                }
                out.end()
            }
        }
    };
}

summary! {
    "number": u64, "title": &str, "state": &str, "draft": bool, "url": &str,
    "authorLogin": Option<&str>, "headRefName": &str, "baseRefName": &str,
    "createdAtIso": &str, "updatedAtIso": &str, "labels": Vec<&str>,
}

replies! { List {
    Page<'a> [200] {
        ok: Flag<true> => "ok",
        state: &'a str => "state",
        count: usize => "count",
        rows: Summaries<'a> => "pullRequests",
    }
    Template<'a> [200] {
        ok: Flag<true> => "ok",
        template: Option<&'a Object> => "template",
        body: &'a str => "body",
        can_generate: bool => "canGenerate",
    }
} }
replies! { Create {
    Created<'a> [201] {
        ok: Flag<true> => "ok",
        pr: Published<'a> => "pullRequest",
    }
    Lifecycle<'a> [201] {
        ok: Flag<true> => "ok",
        pr: Published<'a> => "pullRequest",
        receipt: &'a Object => "receipt",
    }
    Suggestion<'a> [200] {
        ok: Flag<true> => "ok",
        suggestion: Draft<'a> => "suggestion",
    }
    Failed<'a> [400,409,502,503] {
        ok: Flag<false> => "ok",
        code: &'a str => "code",
        error: &'a str => "error",
        receipt: &'a Object => "receipt",
    }
    Blocked<'a> [409] {
        ok: Flag<false> => "ok",
        code: &'a str => "code",
        error: &'a str => "error",
        receipt: &'a Object => "receipt",
        files: &'a [String] => "files",
    }
} }
replies! { Detail {
    Item<'a> [200] {
        ok: Flag<true> => "ok",
        pr: &'a Object => "pullRequest",
    }
} }
replies! { Review {
    Acknowledged [200] { ok: Flag<true> => "ok", }
    Merged<'a> [200] {
        ok: Flag<true> => "ok",
        sync: &'a Object => "localSync",
    }
} }
leaf!(String, {"type":"string"});

record! { pub(crate) FileCounts {
    pub(crate) added: u64 => "added",
    pub(crate) deleted: u64 => "deleted",
} }
record! { pub(crate) FileChanges {
    pub(crate) path: String => "path",
    pub(crate) origin: Option<String> => "originPath",
    pub(crate) added: u64 => "added",
    pub(crate) deleted: u64 => "deleted",
} }

impl Field for Vec<FileChanges> {
    #[cfg(test)]
    fn schema() -> Value {
        json!({"type":"array","items":FileChanges::schema()})
    }
}

record! { pub(crate) FileReport {
    pub(crate) repository: String => "repository",
    pub(crate) base: String => "baseSha",
    pub(crate) head: String => "headSha",
    pub(crate) totals: FileCounts => "sourceTotals",
    pub(crate) expected: u64 => "expectedFiles",
    pub(crate) files: Vec<FileChanges> => "files",
    pub(crate) completeness: &'static str => "completeness",
    pub(crate) reason: Option<&'static str> => "partialReason",
} }

replies! { Files {
    Statistics [200] {
        ok: Flag<true> => "ok",
        stats: FileReport => "statistics",
    }
} }
replies! { WatchRead {
    Status<'a> [200] {
        ok: Flag<true> => "ok",
        watch: Option<&'a Object> => "watch",
        settings: Preferences<'a> => "settings",
    }
} }
replies! { WatchWrite {
    Watched<'a> [200] {
        ok: Flag<true> => "ok",
        watch: Option<&'a Object> => "watch",
    }
    NotSaved<'a> [500] {
        ok: Flag<false> => "ok",
        code: &'a str => "code",
        error: &'a str => "error",
        watch: Option<&'a Object> => "watch",
    }
} }
replies! { Refused {
    Refusal<'a> [400,404,409,500,502,503] {
        ok: Flag<false> => "ok",
        code: &'a str => "code",
        error: &'a str => "error",
        detail: Option<&'a str> => "detail",
    }
    Problem<'a> [400,404,409] {
        ok: Flag<false> => "ok",
        code: &'a str => "code",
        error: &'a str => "error",
    }
    Code<'a> [409,500] {
        ok: Flag<false> => "ok",
        code: &'a str => "code",
    }
} }

pub(crate) fn page(state: &str, rows: &Value) -> Result<Response, GithubError> {
    let rows = rows.as_array().ok_or_else(invalid)?;
    Ok(send::<List>(200, Page { ok: Flag, state, count: rows.len(), rows: Summaries(rows) }))
}

pub(crate) fn preview(template: &Value, draft: &Value, model: &str) -> Result<Response, GithubError> {
    Ok(send::<List>(200, Template {
        ok: Flag, template: template.as_object(), body: draft["body"].as_str().ok_or_else(invalid)?,
        can_generate: !model.is_empty() && model != "auto",
    }))
}

pub(crate) fn item(detail: &Value) -> Result<Response, GithubError> {
    Ok(send::<Detail>(200, Item { ok: Flag, pr: object(detail)? }))
}

pub(crate) fn statistics(stats: FileReport) -> Response {
    send::<Files>(200, Statistics { ok: Flag, stats })
}

pub(crate) fn merged(sync: &Value) -> Result<Response, GithubError> {
    Ok(send::<Review>(200, Merged { ok: Flag, sync: object(sync)? }))
}

pub(crate) fn acknowledged() -> Response {
    send::<Review>(200, Acknowledged { ok: Flag })
}

pub(crate) fn created(url: &str, template: &Value) -> Response {
    send::<Create>(201, Created { ok: Flag, pr: Published { url, template: template.as_object() } })
}

pub(crate) fn published(receipt: &Value, template: &Value) -> Result<Response, GithubError> {
    let url = receipt["pullRequest"]["url"].as_str().ok_or_else(invalid)?;
    let pr = Published { url, template: template.as_object() };
    Ok(send::<Create>(201, Lifecycle { ok: Flag, pr, receipt: object(receipt)? }))
}

pub(crate) fn failed(
    status: u16, code: &str, error: &str, receipt: &Value, files: &[String],
) -> Result<Response, GithubError> {
    let receipt = object(receipt)?;
    Ok(if files.is_empty() {
        send::<Create>(status, Failed { ok: Flag, code, error, receipt })
    } else {
        send::<Create>(status, Blocked { ok: Flag, code, error, receipt, files })
    })
}

pub(crate) fn suggestion(
    title: &str, body: &str, template: &Value, model: &str, applied: bool, source: &Value,
) -> Result<Response, GithubError> {
    Ok(send::<Create>(200, Suggestion {
        ok: Flag,
        suggestion: Draft {
            title, body, template: template.as_object(), model, applied,
            source: source.as_str().ok_or_else(invalid)?,
        },
    }))
}

pub(crate) fn status(watch: &Value, effective: &Value) -> Result<Response, GithubError> {
    Ok(send::<WatchRead>(200, Status {
        ok: Flag, watch: watch.as_object(),
        settings: Preferences {
            enabled: effective["watchAndFixPullRequests"].as_bool().ok_or_else(invalid)?,
            auto_merge: effective["autoMergeWhenReady"].as_bool().ok_or_else(invalid)?,
            method: effective["pullRequestMergeMethod"].as_str().ok_or_else(invalid)?,
        },
    }))
}

pub(crate) fn watched(watch: &Value) -> Response {
    send::<WatchWrite>(200, Watched { ok: Flag, watch: watch.as_object() })
}

pub(crate) fn stop_not_saved(watch: &Value) -> Response {
    send::<WatchWrite>(500, NotSaved {
        ok: Flag, code: "watch_stop_not_saved",
        error: "Watching stopped for now, but the stop could not be saved, so it may resume after a restart. Try Stop again.",
        watch: watch.as_object(),
    })
}

pub(crate) fn refusal(status: u16, code: &str, error: &str, detail: &str) -> Response {
    send::<Refused>(status, Refusal {
        ok: Flag, code, error, detail: (!detail.is_empty()).then_some(detail),
    })
}

pub(crate) fn problem(status: u16, code: &str, error: &str) -> Response {
    send::<Refused>(status, Problem { ok: Flag, code, error })
}

pub(crate) fn code(status: u16, code: &str) -> Response {
    send::<Refused>(status, Code { ok: Flag, code })
}
