use crate::{
    dates::{now_iso, timestamp},
    Utf16String,
};
use serde::{Serialize, Serializer};
use serde_json::{value::RawValue, Value};
use std::sync::atomic::{AtomicU64, Ordering};
use std::{
    collections::HashMap,
    fs, io,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock, Weak},
    time::{SystemTime, UNIX_EPOCH},
};
pub const HISTORY_FILE: &str = "browser-history.json";
pub const DOWNLOADS_FILE: &str = "browser-downloads.json";
pub const HISTORY_LIMIT: usize = 500;
pub const DOWNLOADS_LIMIT: usize = 200;
pub type RawFields = HashMap<String, Box<RawValue>>;

/// A finite integer with JavaScript's binary64 precision and JSON spelling.
#[derive(Clone, Copy, Debug)]
pub struct JsInteger(f64);
impl JsInteger {
    pub fn as_f64(self) -> f64 {
        self.0
    }
}
impl Serialize for JsInteger {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut buffer = ryu_js::Buffer::new();
        RawValue::from_string(buffer.format(self.0).to_owned())
            .map_err(serde::ser::Error::custom)?
            .serialize(serializer)
    }
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub workspace_id: Utf16String,
    pub url: Utf16String,
    pub title: Utf16String,
    pub visited_at: String,
    pub visit_count: JsInteger,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub opened_by: Option<Vec<String>>,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadEntry {
    pub id: Utf16String,
    pub workspace_id: Utf16String,
    pub origin: Utf16String,
    pub url: Utf16String,
    pub filename: Utf16String,
    pub saved_path: Utf16String,
    pub bytes: Option<JsInteger>,
    pub status: String,
    pub granted_by: Utf16String,
    pub started_at: String,
    pub completed_at: Option<String>,
    pub error: Option<Utf16String>,
}
pub(crate) fn trim(s: &str) -> &str {
    s.trim_matches(|c:char|matches!(c,'\u{0009}'..='\u{000d}'|'\u{0020}'|'\u{00a0}'|'\u{1680}'|'\u{2000}'..='\u{200a}'|'\u{2028}'|'\u{2029}'|'\u{202f}'|'\u{205f}'|'\u{3000}'|'\u{feff}'))
}
pub(crate) fn js_len(s: &str) -> usize {
    s.encode_utf16().count()
}
pub(crate) fn raw_fields(value: &Value) -> Option<RawFields> {
    parse_fields(&serde_json::to_string(value).ok()?)
}
/// Capture object values as raw JSON, accepting UTF-16 keys like JSON.parse.
/// Unknown keys are ignored by these routes; known schema keys are Unicode.
pub fn parse_fields(text: &str) -> Option<RawFields> {
    Some(
        scan_field_spans(text)?
            .into_iter()
            .filter_map(|field| field.key.map(|key| (key, field.value)))
            .collect(),
    )
}
struct FieldSpan {
    key: Option<String>,
    key_utf16: Utf16String,
    value: Box<RawValue>,
    range: std::ops::Range<usize>,
}
fn scan_field_spans(text: &str) -> Option<Vec<FieldSpan>> {
    let raw = serde_json::from_str::<Box<RawValue>>(text).ok()?;
    let text = raw.get();
    let bytes = text.as_bytes();
    if bytes.first() != Some(&b'{') {
        return None;
    }
    let mut i = 1;
    let mut fields = Vec::new();
    loop {
        while bytes.get(i).is_some_and(u8::is_ascii_whitespace) {
            i += 1
        }
        if bytes.get(i) == Some(&b'}') {
            return Some(fields);
        }
        if bytes.get(i) != Some(&b'"') {
            return None;
        }
        let start = i;
        i += 1;
        loop {
            match bytes.get(i)? {
                b'"' => {
                    i += 1;
                    break;
                }
                b'\\' => i += 2,
                _ => i += 1,
            }
        }
        let key_utf16 = Utf16String::from_json(&text[start..i])?;
        let key = key_utf16.to_unicode();
        while bytes.get(i).is_some_and(u8::is_ascii_whitespace) {
            i += 1
        }
        if bytes.get(i) != Some(&b':') {
            return None;
        }
        i += 1;
        while bytes.get(i).is_some_and(u8::is_ascii_whitespace) {
            i += 1;
        }
        let value_start = i;
        let mut stream =
            serde_json::Deserializer::from_str(&text[i..]).into_iter::<Box<RawValue>>();
        let value = stream.next()?.ok()?;
        i += stream.byte_offset();
        fields.push(FieldSpan {
            key,
            key_utf16,
            value,
            range: value_start..i,
        });
        while bytes.get(i).is_some_and(u8::is_ascii_whitespace) {
            i += 1
        }
        match bytes.get(i)? {
            b',' => i += 1,
            b'}' => return Some(fields),
            _ => return None,
        }
    }
}
/// Replace one known field while preserving every unrelated JSON token,
/// including keys and strings that cannot be represented as Unicode scalars.
pub fn replace_json_object_field(text: &str, key: &str, value: &RawValue) -> Option<String> {
    let raw = serde_json::from_str::<Box<RawValue>>(text).ok()?;
    let text = raw.get();
    let fields = scan_field_spans(text)?;
    if let Some(field) = fields
        .iter()
        .rev()
        .find(|field| field.key.as_deref() == Some(key))
    {
        let mut result = String::with_capacity(text.len() + value.get().len());
        result.push_str(&text[..field.range.start]);
        result.push_str(value.get());
        result.push_str(&text[field.range.end..]);
        Some(result)
    } else {
        let mut result = text[..text.len() - 1].to_owned();
        if !fields.is_empty() {
            result.push(',');
        }
        result.push_str(&serde_json::to_string(key).ok()?);
        result.push(':');
        result.push_str(value.get());
        result.push('}');
        Some(result)
    }
}
/// JSON.stringify(JSON.parse(text), null, 2), preserving JavaScript UTF-16.
pub fn pretty_json(text: &str) -> Option<String> {
    fn write(raw: &str, depth: usize) -> Option<String> {
        let raw = serde_json::from_str::<Box<RawValue>>(raw).ok()?;
        let raw = raw.get();
        let indent = "  ".repeat(depth);
        let child = "  ".repeat(depth + 1);
        match raw.as_bytes().first()? {
            b'"' => Some(Utf16String::from_json(raw)?.json_text()),
            b'[' => {
                let items = serde_json::from_str::<Vec<Box<RawValue>>>(raw).ok()?;
                if items.is_empty() {
                    return Some("[]".into());
                }
                let rows = items
                    .iter()
                    .map(|item| Some(format!("{child}{}", write(item.get(), depth + 1)?)))
                    .collect::<Option<Vec<_>>>()?;
                Some(format!("[\n{}\n{indent}]", rows.join(",\n")))
            }
            b'{' => {
                let spans = scan_field_spans(raw)?;
                let mut fields: Vec<(Utf16String, &RawValue)> = vec![];
                for span in &spans {
                    if let Some((_, value)) =
                        fields.iter_mut().find(|(key, _)| *key == span.key_utf16)
                    {
                        *value = &span.value;
                    } else {
                        fields.push((span.key_utf16.clone(), &span.value));
                    }
                }
                let index = |key: &Utf16String| {
                    let text = key.to_unicode()?;
                    let index = text.parse::<u32>().ok()?;
                    (index < u32::MAX && text == index.to_string()).then_some(index)
                };
                fields.sort_by(|left, right| match (index(&left.0), index(&right.0)) {
                    (Some(a), Some(b)) => a.cmp(&b),
                    (Some(_), None) => std::cmp::Ordering::Less,
                    (None, Some(_)) => std::cmp::Ordering::Greater,
                    _ => std::cmp::Ordering::Equal,
                });
                if fields.is_empty() {
                    return Some("{}".into());
                }
                let rows = fields
                    .iter()
                    .map(|(key, value)| {
                        Some(format!(
                            "{child}{}: {}",
                            key.json_text(),
                            write(value.get(), depth + 1)?
                        ))
                    })
                    .collect::<Option<Vec<_>>>()?;
                Some(format!("{{\n{}\n{indent}}}", rows.join(",\n")))
            }
            b't' | b'f' | b'n' => Some(raw.into()),
            _ => {
                let number = raw.parse::<f64>().ok()?;
                if !number.is_finite() {
                    Some("null".into())
                } else if number == 0.0 {
                    Some("0".into())
                } else {
                    Some(ryu_js::Buffer::new().format_finite(number).to_owned())
                }
            }
        }
    }
    write(text, 0)
}
pub fn field_utf(fields: &RawFields, key: &str) -> Option<Utf16String> {
    fields
        .get(key)
        .and_then(|v| Utf16String::from_json(v.get()))
}
fn field_value(fields: &RawFields, key: &str) -> Value {
    fields
        .get(key)
        .and_then(|v| serde_json::from_str(v.get()).ok())
        .unwrap_or(Value::Null)
}
fn bounded_utf(text: Option<Utf16String>, max: usize) -> Option<Utf16String> {
    let text = text?.trimmed();
    if text.is_empty() || text.len() > max || text.contains_null() {
        None
    } else {
        Some(text)
    }
}
fn bounded_field(fields: &RawFields, key: &str, max: usize) -> Option<Utf16String> {
    bounded_utf(field_utf(fields, key), max)
}
fn bounded_value(value: &Value, max: usize) -> Option<Utf16String> {
    bounded_utf(value.as_str().map(Utf16String::from_unicode), max)
}
fn is_url(s: &Utf16String) -> bool {
    url::Url::parse(&s.to_url_input()).is_ok_and(|u| {
        matches!(u.scheme(), "http" | "https") && u.host_str().is_some_and(|h| !h.is_empty())
    })
}
fn integer(v: &Value, minimum: f64) -> Option<JsInteger> {
    v.as_f64()
        .filter(|n| n.is_finite() && n.fract() == 0.0 && *n >= minimum)
        .map(JsInteger)
}
fn date(v: &Value) -> Option<String> {
    let s = v.as_str()?;
    timestamp(s)?;
    Some(s.to_owned())
}
pub fn sanitize_opened_by(v: &Value) -> Option<Vec<String>> {
    let a = v.as_array()?;
    let named = ["person", "agent"]
        .into_iter()
        .filter(|o| a.iter().any(|v| v.as_str() == Some(o)))
        .map(str::to_owned)
        .collect::<Vec<_>>();
    if named.is_empty() {
        None
    } else {
        Some(named)
    }
}
fn raw_opened_by(raw: &RawValue) -> Option<Vec<String>> {
    let values = serde_json::from_str::<Vec<Box<RawValue>>>(raw.get()).ok()?;
    let names = values
        .iter()
        .filter_map(|v| Utf16String::from_json(v.get()))
        .filter_map(|v| v.to_unicode())
        .collect::<Vec<_>>();
    let known = ["person", "agent"]
        .into_iter()
        .filter(|origin| names.iter().any(|n| n == origin))
        .map(str::to_owned)
        .collect::<Vec<_>>();
    if known.is_empty() {
        None
    } else {
        Some(known)
    }
}
pub fn read_opened_by(entry: Option<&Value>) -> Vec<String> {
    entry
        .and_then(|v| sanitize_opened_by(&v["openedBy"]))
        .unwrap_or_else(|| vec!["person".into()])
}
pub fn merge_opened_by(previous: Option<&Value>, origin: &str) -> Vec<String> {
    let known = previous
        .map(|p| read_opened_by(Some(p)))
        .unwrap_or_default();
    merge_origins(&known, origin)
}
fn merge_origins(known: &[String], origin: &str) -> Vec<String> {
    ["person", "agent"]
        .into_iter()
        .filter(|o| *o == origin || known.iter().any(|k| k == o))
        .map(str::to_owned)
        .collect()
}
pub fn sanitize_history(raw: &Value) -> Option<HistoryEntry> {
    sanitize_history_fields(&raw_fields(raw)?)
}
fn sanitize_history_fields(fields: &RawFields) -> Option<HistoryEntry> {
    let workspace_id = bounded_field(fields, "workspaceId", 160)?;
    let url = bounded_field(fields, "url", 2048)?;
    if !is_url(&url) {
        return None;
    }
    Some(HistoryEntry {
        workspace_id,
        url,
        title: field_utf(fields, "title")
            .unwrap_or_default()
            .trimmed()
            .clipped(240),
        visited_at: date(&field_value(fields, "visitedAt"))?,
        visit_count: integer(&field_value(fields, "visitCount"), 1.0).unwrap_or(JsInteger(1.0)),
        opened_by: fields.get("openedBy").and_then(|raw| raw_opened_by(raw)),
    })
}
pub fn sanitize_download(raw: &Value) -> Option<DownloadEntry> {
    sanitize_download_fields(&raw_fields(raw)?)
}
fn sanitize_download_fields(fields: &RawFields) -> Option<DownloadEntry> {
    Some(DownloadEntry {
        id: bounded_field(fields, "id", 128)?,
        workspace_id: bounded_field(fields, "workspaceId", 160)?,
        origin: bounded_field(fields, "origin", 2048).unwrap_or_default(),
        url: bounded_field(fields, "url", 2048)?,
        filename: bounded_field(fields, "filename", 256)?,
        saved_path: bounded_field(fields, "savedPath", 1024).unwrap_or_default(),
        bytes: integer(&field_value(fields, "bytes"), 0.0),
        status: match field_value(fields, "status").as_str() {
            Some("saved") => "saved",
            Some("cancelled") => "cancelled",
            _ => "failed",
        }
        .into(),
        granted_by: bounded_field(fields, "grantedBy", 160).unwrap_or_default(),
        started_at: date(&field_value(fields, "startedAt"))?,
        completed_at: date(&field_value(fields, "completedAt")),
        error: bounded_field(fields, "error", 400),
    })
}
fn millis() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
}
fn read_array(path: &Path) -> io::Result<Option<Vec<Box<RawValue>>>> {
    let bytes = fs::read(path)?;
    Ok(serde_json::from_str::<Vec<Box<RawValue>>>(&String::from_utf8_lossy(&bytes)).ok())
}
/// No file yet is an empty list; a file that cannot be read is not.
fn read_for_list(path: &Path) -> Option<Vec<Box<RawValue>>> {
    match read_array(path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Some(vec![]),
        read => read.ok().flatten(),
    }
}
fn read_for_write(path: &Path) -> Option<Vec<Box<RawValue>>> {
    match read_array(path) {
        Ok(Some(values)) => Some(values),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Some(vec![]),
        Err(_) => None,
        Ok(None) => {
            codevalanche_fs_atomic::atomic::move_entry(
                path,
                &PathBuf::from(format!("{}.corrupt-{}", path.display(), millis())),
            )
            .ok()?;
            Some(vec![])
        }
    }
}
static LOCKS: OnceLock<Mutex<HashMap<PathBuf, Weak<Mutex<()>>>>> = OnceLock::new();
fn lock_for(path: &Path) -> Arc<Mutex<()>> {
    let mut locks = LOCKS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if let Some(lock) = locks.get(path).and_then(Weak::upgrade) {
        return lock;
    }
    locks.retain(|_, v| v.strong_count() > 0);
    let lock = Arc::new(Mutex::new(()));
    locks.insert(path.to_owned(), Arc::downgrade(&lock));
    lock
}
static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);
fn publish(temp: &Path, path: &Path, bytes: &[u8]) -> io::Result<()> {
    // The stage stays where the caller put it (`.tmp-private` keeps its owner-only
    // ACL through the rename); it is created exclusively, written and synced first.
    let r = codevalanche_fs_atomic::atomic::create_new_file(temp, bytes)
        .and_then(|_| codevalanche_fs_atomic::atomic::move_entry(temp, path));
    if r.is_err() {
        let _ = fs::remove_file(temp);
    }
    r
}
fn write_array<T: Serialize>(path: &Path, values: &[T]) -> bool {
    let Some(parent) = path.parent() else {
        return false;
    };
    if fs::create_dir_all(parent).is_err() {
        return false;
    }
    let Ok(mut text) = serde_json::to_vec_pretty(values) else {
        return false;
    };
    text.push(b'\n');
    let staging = parent.join(".tmp-private");
    if fs::symlink_metadata(&staging).is_ok_and(|m| m.is_dir() && !m.file_type().is_symlink()) {
        let staged = staging.join(format!(
            "{}.tmp.{}.{}",
            path.file_name().unwrap_or_default().to_string_lossy(),
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        match publish(&staged, path, &text) {
            Ok(()) => return true,
            Err(e)
                if e.kind() == io::ErrorKind::NotFound
                    || e.raw_os_error() == Some(if cfg!(windows) { 17 } else { 18 }) => {}
            Err(_) => return false,
        }
    }
    let seq = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let temp = PathBuf::from(format!(
        "{}.{}.{}-{seq}.tmp",
        path.display(),
        std::process::id(),
        millis()
    ));
    publish(&temp, path, &text).is_ok()
}
fn history_rows(values: Vec<Box<RawValue>>) -> Vec<HistoryEntry> {
    values
        .iter()
        .filter_map(|v| parse_fields(v.get()))
        .filter_map(|v| sanitize_history_fields(&v))
        .collect()
}
fn download_rows(values: Vec<Box<RawValue>>) -> Vec<DownloadEntry> {
    values
        .iter()
        .filter_map(|v| parse_fields(v.get()))
        .filter_map(|v| sanitize_download_fields(&v))
        .collect()
}
fn sort_history(entries: &mut [HistoryEntry]) {
    entries.sort_by_cached_key(|v| std::cmp::Reverse(timestamp(&v.visited_at).unwrap_or(0)));
}
fn sort_downloads(entries: &mut [DownloadEntry]) {
    entries.sort_by_cached_key(|v| std::cmp::Reverse(timestamp(&v.started_at).unwrap_or(0)));
}
fn workspace(input: &Value) -> Option<Utf16String> {
    input["workspaceId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(Utf16String::from_unicode)
}
fn limit(input: &Value, max: usize) -> usize {
    input["limit"]
        .as_f64()
        .filter(|n| n.fract() == 0.0 && *n > 0.0)
        .map(|n| n.min(max as f64) as usize)
        .unwrap_or(max)
}
/// `None` when the history are there but cannot be read.
pub fn list_history(dir: &Path, input: &Value) -> Option<Vec<HistoryEntry>> {
    list_history_in_scope(dir, input, &mut |_| true)
}

pub(crate) fn list_history_in_scope(
    dir: &Path, input: &Value, visible: &mut dyn FnMut(&Utf16String) -> bool,
) -> Option<Vec<HistoryEntry>> {
    if dir.as_os_str().is_empty() {
        return Some(vec![]);
    }
    let mut rows = history_rows(read_for_list(&dir.join(HISTORY_FILE))?);
    if let Some(w) = workspace(input) {
        rows.retain(|v| v.workspace_id == w)
    }
    rows.retain(|row| visible(&row.workspace_id));
    sort_history(&mut rows);
    rows.truncate(limit(input, HISTORY_LIMIT));
    Some(rows)
}
/// `None` when the downloads are there but cannot be read.
pub fn list_downloads(dir: &Path, input: &Value) -> Option<Vec<DownloadEntry>> {
    list_downloads_in_scope(dir, input, &mut |_| true)
}

pub(crate) fn list_downloads_in_scope(
    dir: &Path, input: &Value, visible: &mut dyn FnMut(&Utf16String) -> bool,
) -> Option<Vec<DownloadEntry>> {
    if dir.as_os_str().is_empty() {
        return Some(vec![]);
    }
    let mut rows = download_rows(read_for_list(&dir.join(DOWNLOADS_FILE))?);
    if let Some(w) = workspace(input) {
        rows.retain(|v| v.workspace_id == w)
    }
    rows.retain(|row| visible(&row.workspace_id));
    sort_downloads(&mut rows);
    rows.truncate(limit(input, DOWNLOADS_LIMIT));
    Some(rows)
}
pub fn record_history(dir: &Path, input: &Value) -> bool {
    record_history_at(dir, input, &now_iso())
}
pub fn record_history_at(dir: &Path, input: &Value, now: &str) -> bool {
    raw_fields(input).is_some_and(|fields| record_history_fields(dir, &fields, now))
}
pub(crate) fn record_history_fields(dir: &Path, fields: &RawFields, now: &str) -> bool {
    let Some(w) = bounded_field(fields, "workspaceId", 160) else {
        return false;
    };
    let Some(url) = bounded_field(fields, "url", 2048) else {
        return false;
    };
    if dir.as_os_str().is_empty() || !is_url(&url) || timestamp(now).is_none() {
        return false;
    }
    let path = dir.join(HISTORY_FILE);
    let lock = lock_for(&path);
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    let Some(stored) = read_for_write(&path) else {
        return false;
    };
    let mut existing = history_rows(stored);
    let previous = existing
        .iter()
        .find(|v| v.workspace_id == w && v.url == url);
    let title = field_utf(fields, "title")
        .map(|t| t.trimmed())
        .filter(|t| !t.is_empty())
        .map(|t| t.clipped(240))
        .unwrap_or_else(|| previous.map(|p| p.title.clone()).unwrap_or_default());
    let origin = if field_value(fields, "origin") == "agent" {
        "agent"
    } else {
        "person"
    };
    let known = previous
        .map(|p| p.opened_by.clone().unwrap_or_else(|| vec!["person".into()]))
        .unwrap_or_default();
    let next = HistoryEntry {
        workspace_id: w.clone(),
        url: url.clone(),
        title,
        visited_at: now.into(),
        visit_count: JsInteger(previous.map(|v| v.visit_count.0).unwrap_or(0.0) + 1.0),
        opened_by: Some(merge_origins(&known, origin)),
    };
    existing.retain(|v| !(v.workspace_id == w && v.url == url));
    existing.insert(0, next);
    sort_history(&mut existing);
    existing.truncate(HISTORY_LIMIT);
    write_array(&path, &existing)
}
pub fn update_history_title(dir: &Path, input: &Value) -> bool {
    raw_fields(input).is_some_and(|f| update_history_fields(dir, &f))
}
pub(crate) fn update_history_fields(dir: &Path, fields: &RawFields) -> bool {
    let Some(w) = bounded_field(fields, "workspaceId", 160) else {
        return false;
    };
    let Some(url) = bounded_field(fields, "url", 2048) else {
        return false;
    };
    let title = field_utf(fields, "title")
        .unwrap_or_default()
        .trimmed()
        .clipped(240);
    if dir.as_os_str().is_empty() || !is_url(&url) || title.is_empty() || title.contains_null() {
        return false;
    }
    let path = dir.join(HISTORY_FILE);
    let lock = lock_for(&path);
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    let Some(stored) = read_for_write(&path) else {
        return false;
    };
    let mut existing = history_rows(stored);
    let Some(previous) = existing
        .iter_mut()
        .find(|v| v.workspace_id == w && v.url == url)
    else {
        return false;
    };
    if previous.title == title {
        return true;
    }
    previous.title = title;
    write_array(&path, &existing)
}

/// Keep unrelated rows in their original representation, including fields
/// unknown to the current reader. One lock covers the full read and publish.
pub(crate) fn clear_in_scope(
    dir: &Path, file: &str, input: &Value, visible: &mut dyn FnMut(&Utf16String) -> bool,
) -> bool {
    if dir.as_os_str().is_empty() { return false; }
    let target = workspace(input);
    let url = match input.get("url") {
        Some(raw) => match bounded_value(raw, 2048) {
            Some(url) => Some(url),
            None => return false,
        },
        None => None,
    };
    let path = dir.join(file);
    let lock = lock_for(&path);
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    let Some(mut rows) = read_for_list(&path) else { return false; };
    let old_len = rows.len();
    rows.retain(|raw| {
        let Some(fields) = parse_fields(raw.get()) else { return true; };
        let Some(id) = bounded_field(&fields, "workspaceId", 160) else { return true; };
        target.as_ref().is_some_and(|wanted| wanted != &id)
            || url.as_ref().is_some_and(|wanted| bounded_field(&fields, "url", 2048).as_ref() != Some(wanted))
            || !visible(&id)
    });
    old_len == rows.len() || write_array(&path, &rows)
}

pub fn remove_history(dir: &Path, input: &Value) -> bool {
    let Some(url) = bounded_value(&input["url"], 2048) else {
        return false;
    };
    if dir.as_os_str().is_empty() {
        return false;
    }
    let path = dir.join(HISTORY_FILE);
    let lock = lock_for(&path);
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    let Some(stored) = read_for_write(&path) else {
        return false;
    };
    let mut existing = history_rows(stored);
    let old = existing.len();
    let w = workspace(input);
    existing.retain(|v| v.url != url || w.as_ref().is_some_and(|w| v.workspace_id != *w));
    if old == existing.len() {
        true
    } else {
        write_array(&path, &existing)
    }
}
pub fn clear_history(dir: &Path, input: &Value) -> bool {
    if dir.as_os_str().is_empty() {
        return false;
    }
    let path = dir.join(HISTORY_FILE);
    let lock = lock_for(&path);
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    let Some(w) = workspace(input) else {
        return write_array::<HistoryEntry>(&path, &[]);
    };
    let Some(stored) = read_for_write(&path) else {
        return false;
    };
    let mut rows = history_rows(stored);
    rows.retain(|v| v.workspace_id != w);
    write_array(&path, &rows)
}
pub fn clear_downloads(dir: &Path, input: &Value) -> bool {
    if dir.as_os_str().is_empty() {
        return false;
    }
    let path = dir.join(DOWNLOADS_FILE);
    let lock = lock_for(&path);
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    let Some(w) = workspace(input) else {
        return write_array::<DownloadEntry>(&path, &[]);
    };
    let Some(stored) = read_for_write(&path) else {
        return false;
    };
    let mut rows = download_rows(stored);
    rows.retain(|v| v.workspace_id != w);
    write_array(&path, &rows)
}
pub fn record_download(dir: &Path, input: &Value) -> bool {
    let Some(row) = sanitize_download(input) else {
        return false;
    };
    write_download_row(dir, row)
}
/// The same sanitizer/store with lossless JavaScript strings at the boundary.
pub fn record_download_json(dir: &Path, input: &str) -> bool {
    let Some(fields) = parse_fields(input) else {
        return false;
    };
    let Some(row) = sanitize_download_fields(&fields) else {
        return false;
    };
    write_download_row(dir, row)
}
fn write_download_row(dir: &Path, row: DownloadEntry) -> bool {
    if dir.as_os_str().is_empty() {
        return false;
    }
    let path = dir.join(DOWNLOADS_FILE);
    let lock = lock_for(&path);
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    let Some(stored) = read_for_write(&path) else {
        return false;
    };
    let mut rows = download_rows(stored);
    rows.retain(|v| v.id != row.id);
    rows.insert(0, row);
    sort_downloads(&mut rows);
    rows.truncate(DOWNLOADS_LIMIT);
    write_array(&path, &rows)
}
