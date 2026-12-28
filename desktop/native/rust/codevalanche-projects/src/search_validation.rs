use crate::{ProjectsError, ProjectsResult};
use serde_json::{json, Value};
use std::collections::BTreeMap;

pub fn fail(message: &str, issues: Vec<Value>) -> ProjectsError {
    ProjectsError::new(400, "", message).with_details(json!({"issues":issues}))
}
pub fn kind(v: Option<&Value>) -> &'static str {
    match v {
        None => "undefined",
        Some(Value::Null) => "null",
        Some(Value::Bool(_)) => "boolean",
        Some(Value::Number(_)) => "number",
        Some(Value::String(_)) => "string",
        Some(Value::Array(_)) => "array",
        _ => "object",
    }
}
pub fn type_issue(expected: &str, v: Option<&Value>, path: Value) -> Value {
    json!({"expected":expected,"code":"invalid_type","path":path,"message":format!("Invalid input: expected {expected}, received {}",kind(v))})
}
pub fn string(v: Option<&Value>, path: Value, min: usize, max: usize, out: &mut Vec<Value>) {
    let Some(s) = v.and_then(Value::as_str) else {
        out.push(type_issue("string", v, path));
        return;
    };
    // zod 4 counts code points, not UTF-16 units.
    let n = s.chars().count();
    if n < min {
        out.push(json!({"origin":"string","code":"too_small","minimum":min,"inclusive":true,"path":path,"message":format!("Too small: expected string to have >={min} characters")}))
    }
    if n > max {
        out.push(json!({"origin":"string","code":"too_big","maximum":max,"inclusive":true,"path":path,"message":format!("Too big: expected string to have <={max} characters")}))
    }
}
pub fn hash(v: Option<&Value>, path: Value, out: &mut Vec<Value>) {
    if v.and_then(Value::as_str).is_none() {
        out.push(type_issue("string", v, path));
        return;
    }
    let s = v.unwrap().as_str().unwrap();
    if s.len() != 64
        || !s
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        out.push(json!({"origin":"string","code":"invalid_format","format":"regex","pattern":"/^[a-f0-9]{64}$/","path":path,"message":"Invalid string: must match pattern /^[a-f0-9]{64}$/"}))
    }
}
pub fn boolean(v: Option<&Value>, path: Value, out: &mut Vec<Value>) {
    if let Some(v) = v {
        if !v.is_boolean() {
            out.push(type_issue("boolean", Some(v), path))
        }
    }
}
pub fn integer(
    v: Option<&Value>,
    path: Value,
    min: i64,
    exclusive: bool,
    max: Option<i64>,
    out: &mut Vec<Value>,
) {
    let Some(n) = v.and_then(Value::as_f64) else {
        out.push(type_issue("number", v, path));
        return;
    };
    if n.fract() != 0.0 {
        out.push(json!({"expected":"int","format":"safeint","code":"invalid_type","path":path,"message":"Invalid input: expected int, received number"}));
        return;
    }
    if n < (min as f64) || exclusive && n == (min as f64) {
        out.push(json!({"origin":"number","code":"too_small","minimum":min,"inclusive":!exclusive,"path":path,"message":format!("Too small: expected number to be >{}{min}",if exclusive{""}else{"="})}))
    }
    if let Some(max) = max {
        if n > max as f64 {
            out.push(json!({"origin":"number","code":"too_big","maximum":max,"inclusive":true,"path":path,"message":format!("Too big: expected number to be <={max}")}))
        }
    }
}
pub fn array<'a>(
    v: Option<&'a Value>,
    path: Value,
    min: usize,
    max: usize,
    out: &mut Vec<Value>,
) -> Option<&'a Vec<Value>> {
    let Some(a) = v.and_then(Value::as_array) else {
        out.push(type_issue("array", v, path));
        return None;
    };
    if a.len() < min {
        out.push(json!({"origin":"array","code":"too_small","minimum":min,"inclusive":true,"path":path,"message":format!("Too small: expected array to have >={min} items")}))
    }
    if a.len() > max {
        out.push(json!({"origin":"array","code":"too_big","maximum":max,"inclusive":true,"path":path,"message":format!("Too big: expected array to have <={max} items")}))
    }
    Some(a)
}
pub fn unknown(v: &Value, keys: &[&str], path: Value, out: &mut Vec<Value>) {
    if let Some(o) = v.as_object() {
        let keys = o
            .keys()
            .filter(|k| !keys.contains(&k.as_str()))
            .cloned()
            .collect::<Vec<_>>();
        if !keys.is_empty() {
            out.push(json!({"code":"unrecognized_keys","keys":keys,"path":path,"message":format!("Unrecognized key{}: {}",if keys.len()==1{""}else{"s"},keys.iter().map(|s|format!("\"{s}\"")).collect::<Vec<_>>().join(", "))}))
        }
    }
}
pub fn post(body: &Value) -> ProjectsResult<()> {
    let mut out = vec![];
    if !body.is_object() {
        let mut issue = type_issue("object", Some(body), json!([]));
        let mut ordered =
            json!({"code":"invalid_type","expected":"object","path":[],"message":issue["message"]});
        std::mem::swap(&mut issue, &mut ordered);
        return Err(fail("Invalid search and replace request", vec![issue]));
    }
    let action = body["action"].as_str().unwrap_or("");
    if !["plan", "apply", "undo"].contains(&action) {
        return Err(fail(
            "Invalid search and replace request",
            vec![
                json!({"code":"invalid_union","errors":[],"note":"No matching discriminator","discriminator":"action","options":["plan","apply","undo"],"path":["action"],"message":"Invalid discriminator value. Expected 'plan' | 'apply' | 'undo'"}),
            ],
        ));
    }
    if action == "undo" {
        string(
            body.get("undoSnapshotId"),
            json!(["undoSnapshotId"]),
            1,
            128,
            &mut out,
        );
        boolean(
            body.get("acknowledgeExternalChanges"),
            json!(["acknowledgeExternalChanges"]),
            &mut out,
        );
        if body.get("reviewedStateSha256").is_some() {
            hash(body.get("reviewedStateSha256"), json!(["reviewedStateSha256"]), &mut out);
        }
        unknown(
            body,
            &["action", "undoSnapshotId", "acknowledgeExternalChanges", "reviewedStateSha256"],
            json!([]),
            &mut out,
        );
    } else {
        string(body.get("query"), json!(["query"]), 1, 400, &mut out);
        string(
            body.get("replacement"),
            json!(["replacement"]),
            0,
            400,
            &mut out,
        );
        if let Some(a) = array(
            body.get("selections"),
            json!(["selections"]),
            1,
            1000,
            &mut out,
        ) {
            for (i, s) in a.iter().enumerate() {
                let base = |k: &str| json!(["selections", i, k]);
                if !s.is_object() {
                    out.push(type_issue("object", Some(s), json!(["selections", i])));
                    continue;
                }
                string(s.get("path"), base("path"), 1, 240, &mut out);
                hash(s.get("preimageSha256"), base("preimageSha256"), &mut out);
                for (k, positive) in [
                    ("startOffset", false),
                    ("endOffset", true),
                    ("byteStart", false),
                    ("byteEnd", true),
                ] {
                    integer(s.get(k), base(k), 0, positive, None, &mut out)
                }
                string(s.get("matchText"), base("matchText"), 1, 400, &mut out);
                unknown(
                    s,
                    &[
                        "path",
                        "preimageSha256",
                        "startOffset",
                        "endOffset",
                        "byteStart",
                        "byteEnd",
                        "matchText",
                    ],
                    json!(["selections", i]),
                    &mut out,
                );
            }
        }
        if let Some(v) = body.get("dirtyPaths") {
            if let Some(a) = array(Some(v), json!(["dirtyPaths"]), 0, 64, &mut out) {
                for (i, p) in a.iter().enumerate() {
                    string(Some(p), json!(["dirtyPaths", i]), 1, 240, &mut out)
                }
            }
        }
        if action == "apply" {
            hash(
                body.get("expectedPlanSha256"),
                json!(["expectedPlanSha256"]),
                &mut out,
            )
        }
        let mut keys = vec!["action", "query", "replacement", "selections", "dirtyPaths"];
        if action == "apply" {
            keys.push("expectedPlanSha256")
        }
        unknown(body, &keys, json!([]), &mut out);
    }
    if out.is_empty() {
        Ok(())
    } else {
        Err(fail("Invalid search and replace request", out))
    }
}

const QUERY_LIMIT: usize = 400;
const PATTERN_LIMIT: usize = 240;
const PATTERN_COUNT_LIMIT: usize = 20;
const MATCH_LIMIT: u16 = 500;
const FILE_MATCH_LIMIT: u16 = 50;

#[derive(Debug)]
pub(super) enum InvalidGet {
    QueryOrLimit,
    Patterns,
    Issues(Vec<Value>),
}

pub(super) struct GetOptions<'a> {
    pub(super) query: &'a str,
    pub(super) case: bool,
    pub(super) whole: bool,
    pub(super) includes: Vec<String>,
    pub(super) excludes: Vec<String>,
    pub(super) max_matches: usize,
    pub(super) per_file: usize,
}

impl GetOptions<'_> {
    pub(super) fn unfiltered(&self) -> bool {
        self.includes.is_empty() && self.excludes.is_empty()
    }
}

pub(super) fn options(q: &BTreeMap<String, String>) -> Result<GetOptions<'_>, InvalidGet> {
    let query = q.get("query").map(String::as_str).unwrap_or("");
    // This earlier UTF-16 guard also implies the schema's code-point bounds.
    if query.is_empty() || super::utf16(query) > QUERY_LIMIT {
        return Err(InvalidGet::QueryOrLimit);
    }
    let includes = patterns(q.get("include"))?;
    let excludes = patterns(q.get("exclude"))?;
    let (max, per) = validate_filters(q, &includes, &excludes, Vec::new())?.ok_or(InvalidGet::QueryOrLimit)?;
    Ok(GetOptions {
        query,
        case: q.get("caseSensitive").map(String::as_str) == Some("1"),
        whole: q.get("wholeWord").map(String::as_str) == Some("1"),
        includes,
        excludes,
        max_matches: max,
        per_file: per,
    })
}

pub fn get(
    q: &BTreeMap<String, String>,
    includes: &[String],
    excludes: &[String],
) -> ProjectsResult<()> {
    let mut out = vec![];
    string(
        Some(&json!(q.get("query").map(String::as_str).unwrap_or(""))),
        json!(["query"]),
        1,
        QUERY_LIMIT,
        &mut out,
    );
    validate_filters(q, includes, excludes, out)
        .map(|_| ())
        .map_err(super::invalid_get)
}

// Detailed issues take precedence over a schema-valid spelling such as "1e1"
// that cannot be used as a match count by the search endpoint.
fn validate_filters(
    q: &BTreeMap<String, String>,
    includes: &[String],
    excludes: &[String],
    mut out: Vec<Value>,
) -> Result<Option<(usize, usize)>, InvalidGet> {
    for (name, patterns) in [("includePatterns", includes), ("excludePatterns", excludes)] {
        let v = json!(patterns);
        if let Some(a) = array(Some(&v), json!([name]), 0, PATTERN_COUNT_LIMIT, &mut out) {
            for (i, p) in a.iter().enumerate() {
                string(Some(p), json!([name, i]), 1, PATTERN_LIMIT, &mut out)
            }
        }
    }
    let max = match_limit(q, "maxMatches", MATCH_LIMIT, &mut out);
    let per = match_limit(q, "maxMatchesPerFile", FILE_MATCH_LIMIT, &mut out);
    if out.is_empty() {
        Ok(max.zip(per))
    } else {
        Err(InvalidGet::Issues(out))
    }
}

fn match_limit(
    q: &BTreeMap<String, String>,
    name: &str,
    maximum: u16,
    out: &mut Vec<Value>,
) -> Option<usize> {
    let Some(raw) = q.get(name) else {
        return Some(usize::from(maximum));
    };
    let count = raw.parse::<usize>().ok();
    // Only the integer parser supplies an executable limit. The fallback
    // preserves the schema's numeric diagnostics for all other spellings.
    let number = match count {
        Some(n) => Some(json!(n)),
        None if raw.trim().is_empty() => Some(json!(0)),
        None => raw.parse::<f64>().ok().filter(|n| n.is_finite()).map(|n| json!(n)),
    };
    if let Some(value) = number {
        integer(Some(&value), json!([name]), 1, false, Some(i64::from(maximum)), out);
    } else {
        out.push(json!({"expected":"number","code":"invalid_type","received":"NaN","path":[name],"message":"Invalid input: expected number, received NaN"}))
    }
    count
}

fn patterns(value: Option<&String>) -> Result<Vec<String>, InvalidGet> {
    let Some(value) = value else {
        return Ok(vec![]);
    };
    let (mut braces, mut in_class, mut start) = (0i32, false, 0usize);
    let mut result = vec![];
    for (i, c) in value.char_indices() {
        if c == '[' && !in_class {
            in_class = true;
            continue;
        }
        if c == ']' && in_class {
            in_class = false;
            continue;
        }
        if in_class {
            continue;
        }
        if c == '{' {
            braces += 1
        } else if c == '}' {
            braces -= 1;
            if braces < 0 {
                return Err(InvalidGet::Patterns);
            }
        } else if c == ',' && braces == 0 {
            let entry = super::normalized(value[start..i].trim());
            if !entry.is_empty() && !result.contains(&entry) {
                result.push(entry)
            }
            start = i + 1
        }
    }
    if braces != 0 || in_class {
        return Err(InvalidGet::Patterns);
    }
    let last = super::normalized(value[start..].trim());
    if !last.is_empty() && !result.contains(&last) {
        result.push(last)
    }
    Ok(result)
}

pub fn selective(body: &Value) -> ProjectsResult<()> {
    let message = "Invalid selective hunk apply request.";
    if !body.is_object() {
        return Err(fail(
            message,
            vec![type_issue("object", Some(body), json!([]))],
        ));
    }
    let mut out = vec![];
    if let Some(v) = body.get("conversationId") {
        string(Some(v), json!(["conversationId"]), 1, 96, &mut out)
    }
    for (k, max) in [("runId", 200), ("snapshotId", usize::MAX), ("path", 260)] {
        string(body.get(k), json!([k]), 1, max, &mut out)
    }
    hash(body.get("diffSha256"), json!(["diffSha256"]), &mut out);
    if let Some(a) = array(body.get("choices"), json!(["choices"]), 1, 64, &mut out) {
        for (i, c) in a.iter().enumerate() {
            if !c.is_object() {
                out.push(type_issue("object", Some(c), json!(["choices", i])));
                continue;
            }
            let p = json!(["choices", i, "hunkId"]);
            if let Some(s) = c["hunkId"].as_str() {
                if !regex::Regex::new(r"^hunk_[a-f0-9]{32}$")
                    .unwrap()
                    .is_match(s)
                {
                    out.push(json!({"origin":"string","code":"invalid_format","format":"regex","pattern":"/^hunk_[a-f0-9]{32}$/","path":p,"message":"Invalid string: must match pattern /^hunk_[a-f0-9]{32}$/"}))
                }
            } else {
                out.push(type_issue("string", c.get("hunkId"), p))
            }
            if !c["decision"]
                .as_str()
                .is_some_and(|s| ["accepted", "rejected"].contains(&s))
            {
                out.push(json!({"code":"invalid_value","values":["accepted","rejected"],"path":["choices",i,"decision"],"message":"Invalid option: expected one of \"accepted\"|\"rejected\""}))
            }
            unknown(c, &["hunkId", "decision"], json!(["choices", i]), &mut out);
        }
    }
    unknown(
        body,
        &[
            "conversationId",
            "runId",
            "snapshotId",
            "path",
            "diffSha256",
            "choices",
        ],
        json!([]),
        &mut out,
    );
    if out.is_empty() {
        Ok(())
    } else {
        Err(fail(message, out))
    }
}

#[test]
fn search_get_limits_count_query_units_and_pattern_scalars_separately() {
    let mut q = BTreeMap::from([
        ("query".to_string(), "🌏".repeat(200)),
        ("include".to_string(), "🌏".repeat(240)),
    ]);
    let parsed = options(&q).unwrap();
    assert_eq!((parsed.max_matches, parsed.per_file), (500, 50));
    for (name, value) in [
        ("query", format!("{}x", "🌏".repeat(200))),
        ("include", "🌏".repeat(241)),
        ("exclude", (0..21).map(|i| i.to_string()).collect::<Vec<_>>().join(",")),
        ("maxMatches", "501".to_string()),
        ("maxMatchesPerFile", "51".to_string()),
    ] {
        let mut invalid = q.clone();
        invalid.insert(name.to_string(), value);
        assert!(options(&invalid).is_err(), "{name}");
    }
    q.insert("exclude".to_string(), (0..20).map(|i| i.to_string()).collect::<Vec<_>>().join(","));
    assert!(options(&q).is_ok());
}
