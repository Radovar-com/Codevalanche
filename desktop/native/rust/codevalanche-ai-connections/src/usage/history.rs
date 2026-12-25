//! Bounded transcript/session metadata readers. Only projects/**/*.jsonl and
//! sessions/*/*/*/rollout-*.jsonl are opened; no authentication file is read.
use crate::Context;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File, Metadata, OpenOptions},
    io::{Read, Seek, SeekFrom},
    path::{Component, Path, PathBuf},
    sync::Mutex,
    time::UNIX_EPOCH,
};
const DAY: i64 = 86_400_000;
const MONTH: i64 = 30 * DAY;
/// Transcripts are read this much at a time, so a long one is never held whole.
const CLAUDE_BYTES: usize = 32 * 1024 * 1024;
/// About what one count reads at most. A first count of a very long history says it
/// is partial, and the next one goes on from where it stopped.
const CLAUDE_COUNT_BYTES: u64 = 512 * 1024 * 1024;
/// `projects/<p>/<session>/subagents/workflows/<run>` is five deep.
const CLAUDE_DEPTH: usize = 16;
const CODEX_BYTES: usize = 4 * 1024 * 1024;
#[derive(Clone)]
struct FileEntry {
    path: PathBuf,
    mtime: f64,
    size: u64,
}
#[derive(Default)]
struct ParsedFile {
    mtime: f64,
    size: u64,
    entries: Vec<Usage>,
    /// A line longer than one read was left out.
    truncated: bool,
    /// Bytes looked at so far, an unterminated last line included.
    seen: u64,
    /// Bytes of the file read so far, through its last complete line.
    read_to: u64,
    /// The last of `entries` that came from a line with no newline yet: read
    /// again with what follows it.
    pending: usize,
}
/// One assistant turn's usage, as `parse_claude_lines` reads it. Owner, 9 Nov
/// 2026 (Codevalanche at 2.8 GB): a month of Claude transcripts is ~340,000
/// turns, kept as JSON objects (~455 MB) and copied again on every count.
/// This keeps the same numbers in ~60 bytes a turn.
struct Usage {
    at: i64,
    key: Option<Box<str>>,
    counts: [f64; 4],
}
const USAGE_FIELDS: [(&str, &str); 4] = [
    ("inputTokens", "input"),
    ("outputTokens", "output"),
    ("cacheCreationInputTokens", "cacheCreation"),
    ("cacheReadInputTokens", "cacheRead"),
];
impl Usage {
    fn of(entry: &Value) -> Option<Self> {
        Some(Self {
            at: entry["at"].as_i64()?,
            key: entry["key"].as_str().map(Into::into),
            counts: USAGE_FIELDS.map(|(_, key)| entry[key].as_f64().unwrap_or(0.0)),
        })
    }
}
#[derive(Default)]
struct ClaudeCache {
    files: BTreeMap<PathBuf, ParsedFile>,
    result: Option<(PathBuf, i64, Option<Value>)>,
}
#[derive(Default)]
struct CodexCache {
    result: Option<(Vec<super::WindowSource>, i64, Value)>,
}
#[derive(Default)]
pub struct History {
    claude: Mutex<ClaudeCache>,
    codex: Mutex<CodexCache>,
}
impl History {
    pub fn new() -> Self {
        Self::default()
    }
    pub fn claude_totals(&self, c: &Context) -> Option<Value> {
        let root = claude_root(c)?;
        let mut cache = self.claude.lock().unwrap_or_else(|p| p.into_inner());
        if let Some((cached, at, result)) = &cache.result {
            if cached == &root && c.now_ms >= *at && c.now_ms - *at < 60000 {
                return result.clone();
            }
        }
        let result = claude_compute(&root, c.now_ms, &mut cache);
        // A count that has more to read goes on at the next request.
        let whole = cache.files.values().all(|file| file.seen == file.size);
        cache.result = whole.then(|| (root, c.now_ms, result.clone()));
        result
    }
    pub fn codex_windows(&self, c: &Context) -> Value {
        let homes = super::window_sources(c);
        let mut cache = self.codex.lock().unwrap_or_else(|p| p.into_inner());
        if let Some((cached, at, result)) = &cache.result {
            if cached == &homes && c.now_ms >= *at && c.now_ms - *at < 30000 {
                return result.clone();
            }
        }
        let mut best: Option<Value> = None;
        for source in &homes {
            if let Some(found) = newest_home(&source.home)
                .filter(|value| value["at"].as_i64().is_some_and(|at| at > source.since_ms && at <= c.now_ms))
            {
                if best
                    .as_ref()
                    .is_none_or(|prior| found["at"].as_i64() > prior["at"].as_i64())
                {
                    best = Some(found)
                }
            }
        }
        let windows = best
            .map(|value| value["windows"].clone())
            .unwrap_or(json!([]));
        if super::window_sources(c) != homes {
            return json!([]);
        }
        cache.result = Some((homes, c.now_ms, windows.clone()));
        windows
    }
}
fn normalized(path: &Path) -> PathBuf {
    let mut result = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                result.pop();
            }
            other => result.push(other.as_os_str()),
        }
    }
    result
}
fn absolute(value: Option<&str>) -> Option<PathBuf> {
    let value = crate::trim_ecma(value?).to_owned();
    let path = PathBuf::from(value);
    path.is_absolute().then(|| normalized(&path))
}
fn user_home(c: &Context) -> Option<PathBuf> {
    absolute(
        c.env("USERPROFILE")
            .map(crate::trim_ecma)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                c.env("HOME")
                    .map(crate::trim_ecma)
                    .filter(|s| !s.is_empty())
            }),
    )
}
fn claude_root(c: &Context) -> Option<PathBuf> {
    absolute(c.env("CLAUDE_CONFIG_DIR"))
        .or_else(|| user_home(c).map(|home| home.join(".claude")))
        .map(|home| home.join("projects"))
}
pub fn codex_homes(c: &Context) -> Vec<PathBuf> {
    use crate::accounts::codex_home;
    if codex_home::is_qa_profile(c) {
        return codex_home::validated_qa_home(c).into_iter().collect();
    }
    let mut homes = Vec::new();
    let mut push = |path: Option<PathBuf>| {
        if let Some(path) = path {
            if !homes.iter().any(|prior: &PathBuf| {
                prior.to_string_lossy().to_lowercase() == path.to_string_lossy().to_lowercase()
            }) {
                homes.push(path)
            }
        }
    };
    push(absolute(c.env("CODEVALANCHE_DESKTOP_CODEX_HOME")));
    push(absolute(c.env("CODEX_HOME")));
    push(Some(
        absolute(c.env("CODEVALANCHE_DESKTOP_USER_DATA_DIR"))
            .unwrap_or_else(|| c.user_data.clone())
            .join("providers/codex-subscription"),
    ));
    // ~/.codex only when CODEX_HOME is not set: the Codex CLI then writes nowhere
    // else, and a test profile (which names its own) never reads the person's (Ș4).
    if c.env("CODEX_HOME").is_none() {
        push(user_home(c).map(|home| home.join(".codex")));
    }
    homes
}
fn plain(path: &Path) -> bool {
    path.is_absolute()
        && path
            .ancestors()
            .all(|path| fs::symlink_metadata(path).is_ok_and(|m| plain_metadata(&m)))
}
fn plain_metadata(metadata: &Metadata) -> bool {
    if metadata.file_type().is_symlink() {
        return false;
    }
    if codevalanche_platform::paths::is_reparse(&metadata) {
        return false;
    }
    true
}
fn single_file(file: &File) -> bool {
    let Ok(metadata) = file.metadata() else {
        return false;
    };
    if !metadata.is_file() || !plain_metadata(&metadata) {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if metadata.nlink() != 1 {
            return false;
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
        };
        let mut info = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::uninit();
        // SAFETY: File owns the live handle and the API initializes one sized record.
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), info.as_mut_ptr()) } == 0 {
            return false;
        }
        // SAFETY: A successful call above initialized the complete record.
        let info = unsafe { info.assume_init() };
        if info.nNumberOfLinks != 1 || info.dwFileAttributes & 0x400 != 0 {
            return false;
        }
    }
    true
}
fn file_entry(path: PathBuf) -> Option<FileEntry> {
    if !plain(&path) {
        return None;
    }
    let metadata = fs::symlink_metadata(&path).ok()?;
    if !metadata.is_file() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if metadata.nlink() != 1 {
            return None;
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        let file = OpenOptions::new()
            .access_mode(0x80)
            .custom_flags(0x00200000)
            .open(&path)
            .ok()?;
        if !single_file(&file) {
            return None;
        }
    }
    let modified = metadata.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;
    Some(FileEntry {
        path,
        mtime: modified.as_secs() as f64 * 1000.0
            + f64::from(modified.subsec_nanos()) / 1_000_000.0,
        size: metadata.len(),
    })
}
fn tail(entry: &FileEntry, maximum: usize) -> Option<(String, bool)> {
    if !plain(&entry.path) {
        return None;
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x00200000);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    let mut file = options.open(&entry.path).ok()?;
    if !single_file(&file) || !plain(&entry.path) {
        return None;
    }
    let length = entry.size.min(maximum as u64) as usize;
    let mut bytes = vec![0; length];
    file.seek(SeekFrom::Start(entry.size - length as u64))
        .ok()?;
    let _ = file.read(&mut bytes).ok()?;
    Some((
        String::from_utf8_lossy(&bytes).into_owned(),
        entry.size > length as u64,
    ))
}
/// The bytes of `entry` from `start` to its listed size, at most `maximum`.
fn read_from(entry: &FileEntry, start: u64, maximum: usize) -> Option<Vec<u8>> {
    if !plain(&entry.path) {
        return None;
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x00200000);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    let mut file = options.open(&entry.path).ok()?;
    if !single_file(&file) || !plain(&entry.path) {
        return None;
    }
    let length = entry.size.checked_sub(start)?.min(maximum as u64) as usize;
    let mut bytes = vec![0; length];
    file.seek(SeekFrom::Start(start)).ok()?;
    file.read_exact(&mut bytes).ok()?;
    Some(bytes)
}
/// The usage rows of `bytes`, how many came from its unterminated last line,
/// and how many bytes its complete lines (through the last newline) span.
fn usage_rows(bytes: &[u8]) -> (Vec<Usage>, usize, u64) {
    let end = bytes.iter().rposition(|b| *b == b'\n').map_or(0, |i| i + 1);
    let rows = |part: &[u8]| -> Vec<Usage> {
        parse_claude_lines(&String::from_utf8_lossy(part)).iter().filter_map(Usage::of).collect()
    };
    let mut entries = rows(&bytes[..end]);
    let pending = rows(&bytes[end..]);
    let count = pending.len();
    entries.extend(pending);
    (entries, count, end as u64)
}
fn entries(directory: &Path) -> Vec<fs::DirEntry> {
    if !plain(directory) || !fs::symlink_metadata(directory).is_ok_and(|m| m.is_dir()) {
        return Vec::new();
    }
    let mut entries = fs::read_dir(directory)
        .ok()
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .collect::<Vec<_>>();
    entries.sort_by_key(fs::DirEntry::file_name);
    entries
}
fn directories(path: &Path) -> Vec<PathBuf> {
    entries(path)
        .into_iter()
        .filter_map(|entry| {
            let path = entry.path();
            fs::symlink_metadata(&path)
                .is_ok_and(|m| m.is_dir() && plain_metadata(&m))
                .then_some(path)
        })
        .collect()
}
fn mtime_ms(metadata: &Metadata) -> Option<f64> {
    let modified = metadata.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;
    Some(modified.as_secs() as f64 * 1000.0 + f64::from(modified.subsec_nanos()) / 1_000_000.0)
}
/// Owner, 9 Nov 2026 ("the limits load extremely slowly"): every refresh of
/// Your AIs opened and re-checked each of ~1,400 transcripts (and every
/// ancestor folder of each), month-old ones included, and re-read the last
/// 32 MB of each one that grew: 0.9-3 s a refresh. A transcript older than
/// the month is now skipped from its listing alone, and one whose time and
/// size are unchanged is taken from what was read before.
fn visit_claude(
    directory: &Path,
    depth: usize,
    now: i64,
    known: &BTreeMap<PathBuf, ParsedFile>,
    files: &mut Vec<FileEntry>,
    truncated: &mut bool,
) {
    if depth > CLAUDE_DEPTH {
        *truncated = true;
        return;
    }
    for entry in entries(directory) {
        let path = entry.path();
        let Ok(metadata) = fs::symlink_metadata(&path) else {
            continue;
        };
        if !plain_metadata(&metadata) {
            continue;
        }
        if metadata.is_dir() {
            visit_claude(&path, depth + 1, now, known, files, truncated)
        } else if metadata.is_file()
            && path
                .extension()
                .and_then(|v| v.to_str())
                .is_some_and(|s| s.eq_ignore_ascii_case("jsonl"))
        {
            let Some(listed) = mtime_ms(&metadata) else {
                continue;
            };
            if now as f64 - listed > MONTH as f64 {
                continue;
            }
            if known.get(&path).is_some_and(|cached| cached.mtime == listed && cached.size == metadata.len()) {
                files.push(FileEntry { path, mtime: listed, size: metadata.len() });
                continue;
            }
            if let Some(file) = file_entry(path) {
                if now as f64 - file.mtime <= MONTH as f64 {
                    files.push(file)
                }
            }
        }
    }
}
fn empty_window() -> Value {
    json!({"inputTokens":0,"outputTokens":0,"cacheCreationInputTokens":0,"cacheReadInputTokens":0})
}
fn number(value: f64) -> Value {
    if value >= 0.0 && value < u64::MAX as f64 && value.fract() == 0.0 {
        json!(value as u64)
    } else {
        json!(value)
    }
}
fn claude_compute(root: &Path, now: i64, cache: &mut ClaudeCache) -> Option<Value> {
    claude_compute_within(root, now, cache, CLAUDE_BYTES, CLAUDE_COUNT_BYTES)
}
/// Brings `parsed` up to `file`, one `chunk` at a time, while `budget` lasts.
/// A transcript only grows: what was read stays, and only its new lines are
/// read. A shorter or rewritten file is read again.
fn read_transcript(file: &FileEntry, parsed: &mut ParsedFile, chunk: usize, budget: &mut u64) {
    let rewritten = file.size < parsed.size || file.size == parsed.size && file.mtime != parsed.mtime;
    if rewritten {
        *parsed = ParsedFile::default();
    }
    (parsed.mtime, parsed.size) = (file.mtime, file.size);
    while parsed.seen < file.size && *budget > 0 {
        let Some(bytes) = read_from(file, parsed.read_to, chunk) else { return };
        *budget = budget.saturating_sub(bytes.len() as u64);
        let (entries, pending, mut consumed) = usage_rows(&bytes);
        parsed.seen = parsed.read_to + bytes.len() as u64;
        if consumed == 0 && parsed.seen < file.size {
            consumed = bytes.len() as u64;
            parsed.truncated = true;
        }
        let kept = parsed.entries.len() - parsed.pending;
        parsed.entries.truncate(kept);
        parsed.entries.extend(entries);
        parsed.pending = pending;
        parsed.read_to += consumed;
    }
}
fn claude_compute_within(root: &Path, now: i64, cache: &mut ClaudeCache, chunk: usize, mut budget: u64) -> Option<Value> {
    let mut files = Vec::new();
    let mut truncated = false;
    visit_claude(root, 0, now, &cache.files, &mut files, &mut truncated);
    if files.is_empty() {
        return None;
    }
    let live: Vec<PathBuf> = files.iter().map(|file| file.path.clone()).collect();
    // The newest first: a partial count then holds the recent turns.
    files.sort_by(|a, b| b.mtime.total_cmp(&a.mtime));
    for file in files {
        let parsed = cache.files.entry(file.path.clone()).or_default();
        read_transcript(&file, parsed, chunk, &mut budget);
        truncated |= parsed.truncated || parsed.seen < file.size;
    }
    let kept: BTreeSet<&PathBuf> = live.iter().collect();
    cache.files.retain(|path, _| kept.contains(path));
    let mut result = json!({"day":empty_window(),"week":empty_window(),"month":empty_window(),"computedAt":now,"truncated":truncated});
    let mut sums = [[0.0f64; 4]; 3];
    let mut seen = BTreeSet::new();
    for entry in live.iter().flat_map(|path| cache.files[path].entries.iter()) {
        let age = i128::from(now) - i128::from(entry.at);
        if age < 0 || age > i128::from(MONTH) {
            continue;
        }
        if let Some(key) = entry.key.as_deref() {
            if !seen.insert(key) {
                continue;
            }
        }
        for (w, window) in ["day", "week", "month"].iter().enumerate() {
            if *window == "day" && age > i128::from(DAY)
                || *window == "week" && age > i128::from(7 * DAY)
            {
                continue;
            }
            for (i, count) in entry.counts.iter().enumerate() {
                sums[w][i] += count;
            }
        }
    }
    for (w, window) in ["day", "week", "month"].iter().enumerate() {
        for (i, (field, _)) in USAGE_FIELDS.iter().enumerate() {
            result[*window][*field] = number(sums[w][i]);
        }
    }
    Some(result)
}
fn timestamp(value: &Value) -> Option<i64> {
    let s = value.as_str()?;
    chrono::DateTime::parse_from_rfc3339(s)
        .ok()
        .map(|d| d.timestamp_millis())
        .or_else(|| {
            chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d")
                .ok()
                .and_then(|date| date.and_hms_opt(0, 0, 0))
                .map(|d| d.and_utc().timestamp_millis())
        })
}
fn count(value: &Value) -> u64 {
    value
        .as_f64()
        .filter(|n| n.is_finite() && *n > 0.0 && n.fract() == 0.0 && *n <= 9_007_199_254_740_991.0)
        .map(|n| n as u64)
        .unwrap_or(0)
}
pub fn parse_claude_lines(text: &str) -> Vec<Value> {
    let mut entries = Vec::new();
    for line in text.lines() {
        if !line.contains("\"usage\"") || !line.contains("\"assistant\"") {
            continue;
        }
        let Ok(record) = crate::json_compat::from_str(line) else {
            continue;
        };
        if record["type"] != "assistant"
            || !record["message"].is_object()
            || record["message"]["model"] == "<synthetic>"
            || !record["message"]["usage"].is_object()
        {
            continue;
        }
        let Some(at) = timestamp(&record["timestamp"]) else {
            continue;
        };
        let usage = &record["message"]["usage"];
        let key = record["message"]["id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .zip(record["requestId"].as_str().filter(|s| !s.is_empty()))
            .map(|(id, request)| format!("{id}:{request}"));
        entries.push(json!({"at":at,"key":key,"input":count(&usage["input_tokens"]),"output":count(&usage["output_tokens"]),"cacheCreation":count(&usage["cache_creation_input_tokens"]),"cacheRead":count(&usage["cache_read_input_tokens"])}));
    }
    entries
}
pub fn parse_codex_rollout(text: &str) -> Option<Value> {
    for line in text.lines().rev() {
        if !line.contains("\"token_count\"") || !line.contains("\"rate_limits\"") {
            continue;
        }
        let Ok(record) = crate::json_compat::from_str(line) else {
            continue;
        };
        if !record["payload"].is_object()
            || record["payload"]["type"] != "token_count"
            || !record["payload"]["rate_limits"].is_object()
        {
            continue;
        }
        let Some(at) = timestamp(&record["timestamp"]) else {
            continue;
        };
        let limits = &record["payload"]["rate_limits"];
        let windows = super::read_codex_windows(
            &json!({"rate_limits":{"primary":limits["primary"],"secondary":limits["secondary"]}}),
            at,
        );
        let windows = windows
            .as_array()
            .unwrap()
            .iter()
            .filter(|window| !window["usedPercent"].is_null())
            .cloned()
            .collect::<Vec<_>>();
        if !windows.is_empty() {
            return Some(json!({"at":at,"windows":windows}));
        }
    }
    None
}
fn newest_home(home: &Path) -> Option<Value> {
    let sessions = home.join("sessions");
    let mut days = BTreeSet::new();
    for year in directories(&sessions) {
        for month in directories(&year) {
            for day in directories(&month) {
                days.insert(day);
                if days.len() > 8 {
                    days.pop_first();
                }
            }
        }
    }
    let mut files = Vec::new();
    for day in days.into_iter().rev() {
        for entry in entries(&day) {
            let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
            if !name.starts_with("rollout-") || !name.ends_with(".jsonl") {
                continue;
            }
            if let Some(file) = file_entry(entry.path()) {
                files.push(file)
            }
        }
    }
    files.sort_by(|a, b| b.mtime.total_cmp(&a.mtime));
    for file in files.into_iter().take(6) {
        let (text, _) = tail(&file, CODEX_BYTES)?;
        if let Some(found) = parse_codex_rollout(&text) {
            return Some(found);
        }
    }
    None
}
fn same_window(left: &Value, right: &Value) -> bool {
    if left.get("windowMinutes").is_none_or(|v| !v.is_null())
        && right.get("windowMinutes").is_none_or(|v| !v.is_null())
    {
        if let (Some(left), Some(right)) = (
            left["windowMinutes"].as_f64(),
            right["windowMinutes"].as_f64(),
        ) {
            return left == right;
        }
        return left.get("windowMinutes") == right.get("windowMinutes");
    }
    let name = |v: &Value| {
        v.get("windowName")
            .filter(|v| !v.is_null())
            .cloned()
            .unwrap_or(json!(""))
    };
    name(left) == name(right)
}
pub fn merge_windows(stored: &Value, from: &Value) -> Value {
    let mut merged = stored.as_array().cloned().unwrap_or_default();
    for candidate in from.as_array().into_iter().flatten() {
        if let Some(index) = merged
            .iter()
            .position(|existing| same_window(existing, candidate))
        {
            if candidate["observedAt"].as_f64().unwrap_or(0.0)
                > merged[index]["observedAt"].as_f64().unwrap_or(0.0)
            {
                merged[index] = candidate.clone()
            }
        } else {
            merged.push(candidate.clone())
        }
    }
    merged.into()
}
#[cfg(test)]
mod tests {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/limits/fn2-usage-history.rs"
    ));
}
#[cfg(test)]
mod claude_usage_tests {
    use serde_json::json;

    fn line(id: &str, request: &str, at: &str, input: u64, output: u64, read: u64) -> String {
        json!({"type":"assistant","timestamp":at,"requestId":request,"message":{
            "id":id,"model":"m","usage":{"input_tokens":input,"output_tokens":output,
            "cache_creation_input_tokens":1,"cache_read_input_tokens":read}}}).to_string()
    }

    /// Owner, 9 Nov 2026: the totals are counted from compact rows now; a
    /// turn written twice (in two transcripts) still counts once, a synthetic
    /// or month-old turn not at all, and day/week/month windows stay apart.
    #[test]
    fn claude_totals_count_each_turn_once_per_window_from_compact_rows() {
        let tmp = tempfile::tempdir().unwrap();
        let now = chrono::DateTime::parse_from_rfc3339("2026-11-09T12:00:00Z").unwrap().timestamp_millis();
        let project = tmp.path().join("p");
        std::fs::create_dir_all(&project).unwrap();
        let synthetic = json!({"type":"assistant","timestamp":"2026-11-09T11:00:00Z","requestId":"r9",
            "message":{"id":"m9","model":"<synthetic>","usage":{"input_tokens":1000}}}).to_string();
        let a = [
            line("m1", "r1", "2026-11-09T11:00:00Z", 10, 20, 100),
            line("m2", "r2", "2026-11-05T11:00:00Z", 1, 2, 3),
            synthetic,
            "not json \"usage\" \"assistant\"".to_owned(),
        ];
        let b = [
            line("m1", "r1", "2026-11-09T11:00:00Z", 10, 20, 100),
            line("m3", "r3", "2026-10-20T11:00:00Z", 5, 5, 5),
            line("m4", "r4", "2026-09-01T11:00:00Z", 999, 999, 999),
        ];
        std::fs::write(project.join("a.jsonl"), a.join("\n")).unwrap();
        std::fs::write(project.join("b.jsonl"), b.join("\n")).unwrap();
        let mut cache = super::ClaudeCache::default();
        let result = super::claude_compute(tmp.path(), now, &mut cache).unwrap();
        assert_eq!(result["day"], json!({"inputTokens":10,"outputTokens":20,"cacheCreationInputTokens":1,"cacheReadInputTokens":100}));
        assert_eq!(result["week"], json!({"inputTokens":11,"outputTokens":22,"cacheCreationInputTokens":2,"cacheReadInputTokens":103}));
        assert_eq!(result["month"], json!({"inputTokens":16,"outputTokens":27,"cacheCreationInputTokens":3,"cacheReadInputTokens":108}));
        assert_eq!(result["truncated"], false);
        assert_eq!(super::claude_compute(tmp.path(), now, &mut cache).unwrap(), result, "a cached recount is the same");
    }

    /// Owner, 9 Nov 2026: a transcript that grew is read from where the last
    /// read stopped; a line still being written counts once it is complete,
    /// and a rewritten (shorter) transcript is read again from scratch.
    #[test]
    fn a_growing_transcript_is_read_from_where_the_last_read_stopped() {
        let tmp = tempfile::tempdir().unwrap();
        let now = chrono::DateTime::parse_from_rfc3339("2026-11-09T12:00:00Z").unwrap().timestamp_millis();
        let file = tmp.path().join("p").join("s.jsonl");
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        let first = line("m1", "r1", "2026-11-09T11:00:00Z", 1, 1, 1);
        let second = line("m2", "r2", "2026-11-09T11:01:00Z", 2, 2, 2);
        std::fs::write(&file, format!("{first}\n")).unwrap();
        let mut cache = super::ClaudeCache::default();
        let input = |cache: &mut super::ClaudeCache| super::claude_compute(tmp.path(), now, cache).unwrap()["day"]["inputTokens"].clone();
        assert_eq!(input(&mut cache), 1);
        let half = second.len() / 2;
        let mut handle = std::fs::OpenOptions::new().append(true).open(&file).unwrap();
        std::io::Write::write_all(&mut handle, second[..half].as_bytes()).unwrap();
        drop(handle);
        assert_eq!(input(&mut cache), 1, "half a line is not a usage row yet");
        let mut handle = std::fs::OpenOptions::new().append(true).open(&file).unwrap();
        std::io::Write::write_all(&mut handle, format!("{}\n", &second[half..]).as_bytes()).unwrap();
        drop(handle);
        assert_eq!(input(&mut cache), 3, "the completed line counts once");
        assert_eq!(cache.files.values().next().unwrap().read_to, std::fs::metadata(&file).unwrap().len());
        std::fs::write(&file, format!("{second}\n")).unwrap();
        assert_eq!(input(&mut cache), 2, "a rewritten transcript is read again");
    }

    /// 23 Dec 2026: past 4,000 transcripts, 32 MB in one of them, or the depth
    /// of a workflow's own agents, turns were left out and nothing said so.
    #[test]
    fn claude_totals_leave_out_no_transcript_and_no_beginning_of_one() {
        let tmp = tempfile::tempdir().unwrap();
        let now = chrono::DateTime::parse_from_rfc3339("2026-11-09T12:00:00Z").unwrap().timestamp_millis();
        let project = tmp.path().join("p");
        let agents = project.join("session/subagents/workflows/wf_1");
        std::fs::create_dir_all(&agents).unwrap();
        let turn = |id: &str, input| line(id, id, "2026-11-09T11:00:00Z", input, 0, 0);
        for index in 0..4_100 {
            std::fs::write(project.join(format!("{index}.jsonl")), turn(&format!("m{index}"), 1)).unwrap();
        }
        std::fs::write(agents.join("agent-1.jsonl"), turn("agent", 10_000)).unwrap();
        let other = format!("{}\n", json!({"type":"user","message":{"content":"x".repeat(1 << 20)}}));
        let long = [turn("first", 100_000), "\n".into(), other.repeat(33), turn("last", 1_000_000)].concat();
        std::fs::write(project.join("long.jsonl"), long).unwrap();
        let mut cache = super::ClaudeCache::default();
        let result = super::claude_compute(tmp.path(), now, &mut cache).unwrap();
        assert_eq!((&result["month"]["inputTokens"], &result["truncated"]), (&json!(1_114_100), &json!(false)));
    }

    /// A long first count stops, says it is partial, and goes on from there.
    #[test]
    fn a_count_that_ran_out_of_its_share_is_partial_until_the_next_ones_finish() {
        let tmp = tempfile::tempdir().unwrap();
        let now = chrono::DateTime::parse_from_rfc3339("2026-11-09T12:00:00Z").unwrap().timestamp_millis();
        std::fs::create_dir_all(tmp.path().join("p")).unwrap();
        for name in ["a", "b"] {
            let turns = ["1", "2", "3"].map(|n| line(&format!("{name}{n}"), "r", "2026-11-09T11:00:00Z", 1, 0, 0) + "\n");
            std::fs::write(tmp.path().join("p").join(name).with_extension("jsonl"), turns.concat()).unwrap();
        }
        let chunk = line("a1", "r", "2026-11-09T11:00:00Z", 1, 0, 0).len() + 20;
        let mut cache = super::ClaudeCache::default();
        let mut counts = Vec::new();
        for _ in 0..4 {
            let result = super::claude_compute_within(tmp.path(), now, &mut cache, chunk, 2 * chunk as u64).unwrap();
            counts.push((result["day"]["inputTokens"].as_u64().unwrap(), result["truncated"] == true));
        }
        assert_eq!(counts, [(2, true), (5, true), (6, false), (6, false)]);
        let unread = super::claude_compute_within(tmp.path(), now, &mut super::ClaudeCache::default(), 50, 1 << 20).unwrap();
        assert_eq!(unread["truncated"], true, "a line too long to read is said");
    }
}
