//! Complete read-only AI usage route: query validation, ledger admission,
//! subject filtering, ordering, pagination and aggregation.
pub mod js_values;
mod response;
mod schema;
use crate::studio_app_ui_state::js_json::{self, JsValueGuard};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};

pub fn error(status: u16, message: &str) -> Value {
    json!({"status":status,"bodyJson":response::stringify(&json!({"ok":false,"error":message}))})
}
pub fn success(body: Value) -> Value {
    json!({"status":200,"bodyJson":response::stringify(&body)})
}
pub fn text(v: &Value, key: &str) -> String {
    v[key].as_str().unwrap_or("").to_owned()
}
pub fn number(v: &Value, key: &str) -> f64 {
    v[key].as_f64().unwrap_or(0.0)
}
pub fn trimmed(s: &str) -> &str {
    s.trim_matches(|c: char| matches!(c as u32, 0x0009..=0x000d|0x0020|0x00a0|0x1680|0x2000..=0x200a|0x2028|0x2029|0x202f|0x205f|0x3000|0xfeff))
}
pub fn query(input: &Value) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    if let Some(pairs) = input["query"].as_array() {
        for pair in pairs {
            if let (Some(k), Some(v)) = (pair[0].as_str(), pair[1].as_str()) {
                out.entry(k.to_owned()).or_insert_with(|| v.to_owned());
            }
        }
    }
    out
}
pub fn string_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    js_values::units(a).cmp(&js_values::units(b))
}
pub fn cursor(event: &Value) -> String {
    format!("{}|{}", text(event, "createdAt"), text(event, "id"))
}
fn path_error(operation: &str, path: &Path, error: &std::io::Error) -> String {
    // raw_os_error() is an errno on Unix but a Win32 code on Windows; map each
    // to the code Node reports for the same open/scandir failure.
    #[cfg(not(windows))]
    let code = match error.raw_os_error() {
        Some(20) => "ENOTDIR",
        Some(13) => "EACCES",
        Some(1) => "EPERM",
        Some(40) => "ELOOP",
        Some(21) => "EISDIR",
        Some(2) => "ENOENT",
        Some(16) => "EBUSY",
        _ => "UNKNOWN",
    };
    #[cfg(windows)]
    let code = match error.raw_os_error() {
        // ERROR_DIRECTORY
        Some(267) => "ENOTDIR",
        // ERROR_NOACCESS, ERROR_CANT_ACCESS_FILE, ERROR_ELEVATION_REQUIRED
        Some(998 | 1920 | 740) => "EACCES",
        // ERROR_ACCESS_DENIED, ERROR_PRIVILEGE_NOT_HELD
        Some(5 | 1314) => "EPERM",
        // ERROR_CANT_RESOLVE_FILENAME
        Some(1921) => "ELOOP",
        // ERROR_INVALID_FUNCTION, ERROR_DIRECTORY_NOT_SUPPORTED
        Some(1 | 336) => "EISDIR",
        // ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND, ERROR_INVALID_DRIVE,
        // ERROR_INVALID_NAME, ERROR_BAD_PATHNAME
        Some(2 | 3 | 15 | 123 | 161) => "ENOENT",
        // ERROR_SHARING_VIOLATION, ERROR_LOCK_VIOLATION
        Some(32 | 33) => "EBUSY",
        _ => "UNKNOWN",
    };
    let reason = match code {
        "ENOTDIR" => "not a directory",
        "EACCES" => "permission denied",
        "EPERM" => "operation not permitted",
        "ELOOP" => "too many symbolic links encountered",
        "EISDIR" => "illegal operation on a directory",
        "ENOENT" => "no such file or directory",
        "EBUSY" => "resource busy or locked",
        _ => "unknown error",
    };
    format!("{code}: {reason}, {operation} '{}'", path.display())
}
#[derive(Debug)]
pub enum LedgerError {
    Message(String),
    JsonParse(String),
}
pub fn ledger_error(error: LedgerError) -> Value {
    match error {
        LedgerError::Message(message) => error_response(&message),
        LedgerError::JsonParse(source) => {
            json!({"status":500,"bodyJson":"{\"ok\":false,\"error\":\"Invalid JSON\"}","jsonParseDiagnostic":source})
        }
    }
}
fn error_response(message: &str) -> Value {
    error(500, message)
}
fn tenant_path(root: &Path, tenant: &str) -> Result<PathBuf, LedgerError> {
    let normalized = tenant.replace('\\', "/");
    if normalized.is_empty()
        || normalized.contains('/')
        || normalized == "."
        || normalized == ".."
        || normalized.chars().any(|c| ":*?\"<>|".contains(c))
    {
        return Err(LedgerError::Message(format!(
            "Invalid AI usage path segment: {tenant}"
        )));
    }
    Ok(root
        .join("tenants")
        .join(String::from_utf16_lossy(&js_values::units(&normalized))))
}
pub fn read_events(
    root: &Path,
    tenant: &str,
    from: Option<&str>,
    to: Option<&str>,
) -> Result<Vec<Value>, LedgerError> {
    let dir = tenant_path(root, tenant)?;
    let entries = match fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
        Err(e) => return Err(LedgerError::Message(path_error("scandir", &dir, &e))),
    };
    let re = regex::Regex::new(r"^ai-usage-[0-9]{4}-[0-9]{2}\.jsonl$").unwrap();
    let mut files = vec![];
    for entry in entries {
        let entry = entry.map_err(|e| LedgerError::Message(path_error("scandir", &dir, &e)))?;
        if !entry.file_type().is_ok_and(|t| t.is_file()) {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if !re.is_match(&name) {
            continue;
        }
        let month = &name[9..16];
        if from.is_some_and(|date| month < &date[..date.len().min(7)])
            || to.is_some_and(|date| month > &date[..date.len().min(7)])
        {
            continue;
        }
        files.push(entry.path());
    }
    files.sort();
    let mut output = vec![];
    for file in files {
        let bytes = match fs::read(&file) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(LedgerError::Message(path_error("open", &file, &e))),
        };
        let source = String::from_utf8_lossy(&bytes);
        let lines: Vec<_> = source.split('\n').collect();
        for (index, line) in lines.iter().enumerate() {
            let line = trimmed(line);
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            let final_line = !lines[index + 1..]
                .iter()
                .any(|l| !trimmed(l).is_empty() && !trimmed(l).starts_with('#'));
            let raw = match js_json::parse(line) {
                Ok(v) => v,
                Err(_) => {
                    if final_line {
                        break;
                    }
                    return Err(LedgerError::JsonParse(line.to_owned()));
                }
            };
            let raw_guard = JsValueGuard::new(raw);
            let record = match schema::validate(&raw_guard) {
                Ok(v) => v,
                Err(message) => {
                    if final_line {
                        break;
                    }
                    return Err(LedgerError::Message(message));
                }
            };
            if record["eventType"] == "usage" {
                output.push(record)
            }
        }
    }
    Ok(latest(output))
}
/// One event per id: the writer tells a launch again when it learns more
/// (a stopped answer's tokens come after its Stop). The latest line counts, at
/// the time of the first; a line without counts never takes counts away.
fn latest(events: Vec<Value>) -> Vec<Value> {
    let mut output: Vec<Value> = Vec::with_capacity(events.len());
    let mut places: BTreeMap<String, usize> = BTreeMap::new();
    for mut event in events {
        match places.get(event["id"].as_str().unwrap_or("")) {
            Some(place) => {
                let before = &mut output[*place];
                if reported(&event) || !reported(before) {
                    event["createdAt"] = before["createdAt"].clone();
                    *before = event;
                }
            }
            None => {
                places.insert(text(&event, "id"), output.len());
                output.push(event);
            }
        }
    }
    output
}
/// Whether the agent said how many tokens it used; else the zeros of the line
/// only mean "not known".
pub fn reported(event: &Value) -> bool {
    event["usageStatus"] != "unavailable" && event["tokenCompleteness"] != "none"
}
const PROVIDERS: &[&str] = &[
    "openai",
    "gemini",
    "anthropic",
    "grok",
    "zai",
    "zai-plan",
    "moonshot",
    "meta",
    "deepseek",
    "codex",
    "anthropic-cli",
    "creator-local",
    "lmstudio",
    "openai-compatible-local",
    "mock",
    "unknown",
];
const SURFACES: &[&str] = &[
    "codevalanche_agent_loop_plan",
    "codevalanche_agent_loop_evaluate",
    "codevalanche_agent_loop_write",
    "codevalanche_external_agent",
    "codevalanche_desktop_text_chat",
    "codevalanche_assistant",
    "project_assistant",
    "spec_assistant",
];
const STATUSES: &[&str] = &[
    "complete",
    "partial_aborted",
    "cache_hit",
    "estimated",
    "unavailable",
    "failed",
];
fn aliases(value: &str) -> String {
    if value == "codevalanche-local" {
        "creator-local".to_owned()
    } else {
        value
            .replace("creator_agent_loop_", "codevalanche_agent_loop_")
            .replace("creator_external_agent", "codevalanche_external_agent")
            .replace(
                "creator_desktop_text_chat",
                "codevalanche_desktop_text_chat",
            )
            .replace("creator_assistant", "codevalanche_assistant")
    }
}
fn numeric(s: &str) -> f64 {
    for (prefix, radix) in [
        ("0x", 16),
        ("0X", 16),
        ("0b", 2),
        ("0B", 2),
        ("0o", 8),
        ("0O", 8),
    ] {
        if let Some(digits) = s.strip_prefix(prefix) {
            if digits.is_empty() {
                return f64::NAN;
            }
            let mut number = 0.0;
            for c in digits.chars() {
                let Some(digit) = c.to_digit(radix) else {
                    return f64::NAN;
                };
                number = number * radix as f64 + digit as f64;
            }
            return number;
        }
    }
    if !regex::Regex::new(r"^[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$")
        .unwrap()
        .is_match(s)
    {
        return f64::NAN;
    }
    s.parse().unwrap_or(f64::NAN)
}

fn matches(event: &Value, filters: &BTreeMap<String, String>) -> bool {
    filters.iter().all(|(key, value)| {
        let actual = match key.as_str() {
            "workspaceId" | "projectId" | "specId" | "conversationId" | "runId" | "turnId" => {
                event["context"][key].as_str()
            }
            "promptVersion" => event["metadata"]["promptVersion"].as_str(),
            "from" => return text(event, "createdAt") >= *value,
            "to" => return text(event, "createdAt") <= *value,
            _ => event[key].as_str(),
        };
        actual == Some(value)
    })
}
fn aggregate(events: &[Value]) -> Value {
    let mut result = json!({"totalEvents":events.len(),"totalInputTokens":events.iter().map(|e|number(e,"inputTokens")).sum::<f64>(),"totalOutputTokens":events.iter().map(|e|number(e,"outputTokens")).sum::<f64>()});
    for (group, key) in [
        ("byDay", "createdAt"),
        ("byUser", "userId"),
        ("byProvider", "provider"),
        ("byModel", "modelId"),
        ("bySurface", "surface"),
        ("byBillableStatus", "billableStatus"),
        ("byUsageStatus", "usageStatus"),
    ] {
        let mut buckets: BTreeMap<String, (u64, f64, f64)> = BTreeMap::new();
        let mut insertion = vec![];
        for event in events {
            let mut value = text(event, key);
            if group == "byDay" {
                value = value.chars().take(10).collect()
            }
            if !buckets.contains_key(&value) {
                insertion.push(value.clone());
            }
            let bucket = buckets.entry(value).or_default();
            bucket.0 += 1;
            bucket.1 += number(event, "inputTokens");
            bucket.2 += number(event, "outputTokens");
        }
        result[group]=json!(insertion.into_iter().map(|key|{let(count,input,output)=buckets[&key];(key,(count,input,output))}).map(|(key,(count,input,output))|json!({"key":key,"totalEvents":count,"totalInputTokens":input,"totalOutputTokens":output})).collect::<Vec<_>>());
    }
    result
}
pub fn sort_buckets(result: &mut Value, ranks: &Value) {
    let rank = |key: &str| {
        ranks
            .as_array()
            .and_then(|r| {
                r.iter().position(|v| {
                    v.as_str() == Some(key)
                        || v.as_array()
                            .is_some_and(|group| group.iter().any(|s| s.as_str() == Some(key)))
                })
            })
            .unwrap_or(usize::MAX)
    };
    if let Some(agg) = result["aggregate"].as_object_mut() {
        for buckets in agg.values_mut().filter_map(Value::as_array_mut) {
            buckets.sort_by_key(|v| rank(v["key"].as_str().unwrap_or("")));
        }
    }
}
pub fn handle(input: &Value) -> Value {
    if let Some(mut continuation) = input.get("continuation").cloned() {
        sort_buckets(&mut continuation, &input["collationPrimitives"]);
        return success(json!({"ok":true,"result":continuation}));
    }
    let query = query(input);
    let get = |key: &str| query.get(key).map(|s| trimmed(s)).filter(|s| !s.is_empty());
    let subject = &input["subject"];
    let tenant = get("tenantId").unwrap_or(subject["tenantId"].as_str().unwrap_or(""));
    let mut filters = BTreeMap::new();
    filters.insert("tenantId".to_owned(), tenant.to_owned());
    for key in ["from", "to"] {
        if get(key).is_some() {
            let Some(iso) = input["datePrimitives"][key].as_str() else {
                return error(400, &format!("Invalid {key} timestamp."));
            };
            filters.insert(key.to_owned(), iso.to_owned());
        }
    }
    for key in [
        "workspaceId",
        "projectId",
        "specId",
        "conversationId",
        "runId",
        "turnId",
        "userId",
        "modelId",
        "promptVersion",
        "cursor",
    ] {
        if let Some(v) = get(key) {
            filters.insert(key.to_owned(), v.to_owned());
        }
    }
    for (key, values) in [
        ("surface", SURFACES),
        ("provider", PROVIDERS),
        ("usageStatus", STATUSES),
    ] {
        if let Some(v) = get(key) {
            let value = aliases(v);
            if !values.contains(&value.as_str()) {
                return error(400, &format!("Invalid {key} filter."));
            }
            filters.insert(key.to_owned(), value);
        }
    }
    let limit = if let Some(limit) = get("limit") {
        let n = numeric(limit);
        if !n.is_finite() || n < 1.0 {
            return error(400, "Invalid limit.");
        }
        n.floor().min(200.0) as usize
    } else {
        100
    };
    if tenant != subject["tenantId"].as_str().unwrap_or("") {
        return error(404, "AI usage scope not found.");
    }
    let admin = subject["roles"].as_array().is_some_and(|r| {
        r.iter()
            .any(|r| r == "tenant_admin" || r == "tenant_operator")
    });
    if !admin {
        filters.insert("userId".to_owned(), text(subject, "userId"));
        if let Some(project) = filters.get("projectId") {
            if !subject["projectIds"]
                .as_array()
                .is_some_and(|p| p.iter().any(|p| p.as_str() == Some(project)))
            {
                return error(404, "AI usage scope not found.");
            }
        }
    }
    let events = match read_events(
        Path::new(&text(input, "rootPath")),
        tenant,
        filters.get("from").map(String::as_str),
        filters.get("to").map(String::as_str),
    ) {
        Ok(v) => v,
        Err(e) => return ledger_error(e),
    };
    let requested_cursor = filters.remove("cursor");
    let mut events: Vec<_> = events
        .into_iter()
        .filter(|e| matches(e, &filters))
        .collect();
    events.sort_by(|a, b| string_cmp(&cursor(a), &cursor(b)));
    let agg = aggregate(&events);
    let after: Vec<_> = events
        .into_iter()
        .filter(|e| {
            requested_cursor
                .as_ref()
                .is_none_or(|c| string_cmp(&cursor(e), c).is_gt())
        })
        .collect();
    let has_more = after.len() > limit;
    let page: Vec<_> = after.into_iter().take(limit).collect();
    let mut result = json!({"events":page,"aggregate":agg,"hasMore":has_more});
    if has_more {
        result["nextCursor"] = json!(cursor(result["events"].as_array().unwrap().last().unwrap()));
    }
    let mut values = BTreeSet::new();
    for buckets in result["aggregate"]
        .as_object()
        .unwrap()
        .values()
        .filter_map(Value::as_array)
    {
        for bucket in buckets {
            values.insert(text(bucket, "key"));
        }
    }
    json!({"continuation":result,"collationValues":values})
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn an_answer_told_again_counts_once_with_its_latest_tokens() {
        let line = |id: &str, at: &str, status: &str, tokens: u64| json!({"id":id,"createdAt":at,"usageStatus":status,"totalTokens":tokens});
        let read = latest(vec![
            line("a", "1", "unavailable", 0),
            line("b", "2", "complete", 5),
            line("a", "3", "partial_aborted", 90),
            line("b", "4", "unavailable", 0),
            line("a", "5", "partial_aborted", 90),
        ]);
        assert_eq!(read, vec![line("a", "1", "partial_aborted", 90), line("b", "2", "complete", 5)]);
    }
    #[test]
    fn invalid_query_is_a_domain_refusal() {
        assert_eq!(
            handle(&json!({"query":[["limit","0"]],"subject":{"tenantId":"t"}}))["status"],
            400
        );
    }
    #[test]
    fn codepoint_and_utf16_order_differ() {
        assert!(string_cmp("\u{10000}", "\u{e000}").is_lt());
    }
    #[test]
    fn provider_unknown_is_rejected() {
        assert_eq!(
            handle(&json!({"query":[["provider","future"]],"subject":{"tenantId":"t"}}))["status"],
            400
        );
    }
}
