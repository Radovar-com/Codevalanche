//! Archive catalog scanner, projections and ephemeral snapshots. Projects' live
//! root authority and the application's ICU collation arrive as explicit inputs.
use crate::studio_app_ui_state::js_json::{self, JsValue as J, JsValueGuard};
use codevalanche_native_protocol::bulk::{base64_decode, base64_encode};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};

mod identity;
mod schema;
mod storage;
#[cfg(test)]
use self::schema::date;
use self::schema::{conversation, manifest, set, summary};
use self::storage::{exists, is_deleted, read_bounded, read_deleted};

const MAX_ENTRIES: usize = 25_000;
const MAX_BYTES: usize = 32 * 1024 * 1024;
const TTL: u64 = 60_000;
#[derive(Clone)]
struct Entry {
    workspace: J,
    conversation: J,
    file_names: Vec<J>,
}
#[derive(Clone)]
struct Snapshot {
    id: String,
    tenant: Vec<u16>,
    user: Value,
    details: bool,
    entries: Vec<Entry>,
    failed: Vec<String>,
    expires: u64,
    bytes: usize,
}
struct Plan {
    root: PathBuf,
    tenant: Vec<u16>,
    user: Value,
    details: bool,
    ids: Vec<String>,
    limit: usize,
    cursor: Option<(String, usize)>,
    entries: Vec<Entry>,
    failed: Vec<String>,
}
#[derive(Default)]
struct State {
    snapshots: Vec<Snapshot>,
    plans: HashMap<String, (u64, Plan)>,
}
static STATE: OnceLock<Mutex<State>> = OnceLock::new();
#[derive(Debug)]
enum Error {
    Unavailable,
    Capacity,
    Restart,
}
type Result<T> = std::result::Result<T, Error>;
fn io<T>(value: std::io::Result<T>) -> Result<T> {
    value.map_err(|_| Error::Unavailable)
}
fn text(value: &J) -> Option<String> {
    if let J::String(value) = value {
        Some(String::from_utf16_lossy(value))
    } else {
        None
    }
}
fn field(value: &J, name: &str) -> String {
    value.get(name).and_then(text).unwrap_or_default()
}
fn s(value: &str) -> J {
    J::String(js_json::utf16(value))
}
fn object(fields: Vec<(&str, J)>) -> J {
    J::Object(
        fields
            .into_iter()
            .map(|(name, value)| (js_json::utf16(name), value))
            .collect(),
    )
}
fn response(status: u16, body: J) -> Value {
    json!({"status":status,"bodyJson":js_json::stringify(&body,false)})
}
fn error(error: Error) -> Value {
    let (status, code, message) = match error {
        Error::Restart => (
            409,
            "archive_catalog_restart_required",
            "Archive catalog changed. Reloading from the beginning is required.",
        ),
        Error::Capacity => (
            503,
            "archive_catalog_capacity_exceeded",
            "Archived conversations exceed the safe listing limit.",
        ),
        Error::Unavailable => (
            500,
            "archive_catalog_unavailable",
            "Archived conversations could not be loaded.",
        ),
    };
    response(
        status,
        object(vec![
            ("ok", J::Bool(false)),
            ("errorCode", s(code)),
            ("error", s(message)),
        ]),
    )
}
fn now(input: &Value) -> u64 {
    input["nowMs"].as_u64().unwrap_or(0)
}
fn parse(source: &str) -> Result<J> {
    js_json::parse(source).map_err(|_| Error::Unavailable)
}
fn get<'a>(input: &'a Value, name: &str) -> &'a str {
    input[name].as_str().unwrap_or("")
}

pub fn handle(input: &Value) -> Value {
    let mut state = STATE
        .get_or_init(|| Mutex::new(State::default()))
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let token = get(input, "token").to_owned();
    if get(input, "operation") == "discard" {
        state.plans.remove(&token);
        return json!({"discarded":true});
    }
    let result = match get(input, "operation") {
        "prepare" => prepare(&mut state, input, &token),
        "scan" => scan(&mut state, input, &token),
        "publish" => publish(&mut state, input, &token),
        _ => Err(Error::Unavailable),
    };
    result.unwrap_or_else(error)
}
fn query(input: &Value) -> std::result::Result<(usize, Option<(String, usize)>, bool), Value> {
    let raw = JsValueGuard::new(parse(get(input, "queryJson")).map_err(error)?);
    let mut issues = Vec::new();
    if let Some(value) = raw.get("limit") {
        if let Some(value) = text(value) {
            if value.is_empty() || value.len() > 6 || !value.bytes().all(|b| b.is_ascii_digit()) {
                issues.push(object(vec![
                    ("code", s("invalid_format")),
                    ("path", J::Array(vec![s("limit")])),
                    (
                        "message",
                        s("Invalid string: must match pattern /^\\d{1,6}$/u"),
                    ),
                ]));
            }
        }
    }
    if let Some(J::String(value)) = raw.get("cursor") {
        if value.len() > 8192 {
            issues.push(object(vec![
                ("code", s("too_big")),
                ("path", J::Array(vec![s("cursor")])),
                (
                    "message",
                    s("Too big: expected string to have <=8192 characters"),
                ),
            ]));
        }
    }
    if !issues.is_empty() {
        return Err(response(
            400,
            object(vec![
                ("ok", J::Bool(false)),
                ("error", s("Invalid archive catalog query.")),
                ("errorCode", s("archive_catalog_query_invalid")),
                ("issues", J::Array(issues)),
            ]),
        ));
    }
    let limit = raw
        .get("limit")
        .and_then(text)
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(200);
    let limit = if limit == 0 { 100 } else { limit.min(200) };
    let cursor = raw
        .get("cursor")
        .and_then(text)
        .filter(|v| !v.is_empty())
        .map(|value| decode_cursor(&value))
        .transpose()
        .map_err(error)?;
    Ok((limit, cursor, raw.get("details") == Some(&s("1"))))
}
fn prepare(state: &mut State, input: &Value, token: &str) -> Result<Value> {
    let (limit, cursor, details) = match query(input) {
        Ok(value) => value,
        Err(frame) => return Ok(frame),
    };
    let now = now(input);
    state.snapshots.retain(|snapshot| snapshot.expires > now);
    state.plans.retain(|_, (expires, _)| *expires > now);
    let root = PathBuf::from(get(input, "tenantRoot"));
    let tenant = input["tenantIdUnits"]
        .as_array()
        .ok_or(Error::Unavailable)?
        .iter()
        .map(|unit| {
            unit.as_u64()
                .and_then(|unit| u16::try_from(unit).ok())
                .ok_or(Error::Unavailable)
        })
        .collect::<Result<Vec<_>>>()?;
    let user = input["userScope"].clone();
    let ids = if let Some((id, offset)) = &cursor {
        let snapshot = state
            .snapshots
            .iter()
            .find(|snapshot| {
                snapshot.id == *id
                    && snapshot.tenant == tenant
                    && snapshot.user == user
                    && snapshot.details == details
                    && *offset < snapshot.entries.len()
            })
            .ok_or(Error::Restart)?;
        let mut ids = Vec::new();
        for entry in snapshot.entries.iter().skip(*offset).take(limit) {
            let id = field(&entry.workspace, "id");
            if !ids.contains(&id) {
                ids.push(id);
            }
        }
        ids
    } else {
        match fs::read_dir(&root) {
            Ok(directory) => {
                let mut ids = Vec::new();
                for entry in directory {
                    let entry = io(entry)?;
                    let kind = io(entry.file_type())?;
                    let name = entry.file_name().to_string_lossy().into_owned();
                    if !name.starts_with('.') && (kind.is_dir() || kind.is_symlink()) {
                        ids.push(name);
                        if ids.len() > MAX_ENTRIES {
                            return Err(Error::Capacity);
                        }
                    }
                }
                ids
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(_) => return Err(Error::Unavailable),
        }
    };
    let result = json!({"workspaceIds":ids});
    state.plans.insert(
        token.to_owned(),
        (
            now + TTL,
            Plan {
                root,
                tenant,
                user,
                details,
                ids,
                limit,
                cursor,
                entries: Vec::new(),
                failed: Vec::new(),
            },
        ),
    );
    Ok(result)
}
fn scan(state: &mut State, input: &Value, token: &str) -> Result<Value> {
    let (expires, mut plan) = state.plans.remove(token).ok_or(Error::Unavailable)?;
    let mut policies = HashMap::new();
    for policy in input["policies"].as_array().ok_or(Error::Unavailable)? {
        policies.insert(
            get(policy, "workspaceId").to_owned(),
            policy["path"].as_str().map(PathBuf::from),
        );
    }
    if let Some((snapshot_id, offset)) = &plan.cursor {
        let snapshot = state
            .snapshots
            .iter()
            .find(|snapshot| {
                snapshot.id == *snapshot_id
                    && snapshot.tenant == plan.tenant
                    && snapshot.user == plan.user
                    && snapshot.details == plan.details
            })
            .ok_or(Error::Restart)?;
        let mut deleted = HashMap::new();
        for id in &plan.ids {
            let path = policies
                .get(id)
                .and_then(|path| path.as_deref())
                .ok_or(Error::Unavailable)?;
            deleted.insert(id.clone(), read_deleted(path)?);
        }
        let page = page(snapshot, *offset, plan.limit, Some(&deleted));
        return Ok(response(200, page));
    }
    let real_root = if plan.ids.is_empty() {
        None
    } else {
        Some(io(fs::canonicalize(&plan.root))?)
    };
    let mut budget = 0usize;
    for id in &plan.ids {
        let result = (|| -> Result<Vec<Entry>> {
            let directory = plan.root.join(id);
            if exists(&directory.join("registry-removed.json"))?
                && fs::symlink_metadata(directory.join(".creator")).is_err()
            {
                if fs::symlink_metadata(directory.join("registry-deletion-intent.json")).is_ok() {
                    return Err(Error::Unavailable);
                }
                return Ok(Vec::new());
            }
            let metadata = io(fs::symlink_metadata(&directory))?;
            if !metadata.is_dir() || metadata.file_type().is_symlink() {
                return Err(Error::Unavailable);
            }
            let real = io(fs::canonicalize(&directory))?;
            if real.parent() != real_root.as_deref() {
                return Err(Error::Unavailable);
            }
            let meta = directory.join(".creator");
            let stat = io(fs::symlink_metadata(&meta))?;
            if !stat.is_dir()
                || stat.file_type().is_symlink()
                || io(fs::canonicalize(&meta))? != real.join(".creator")
            {
                return Err(Error::Unavailable);
            }
            let raw = JsValueGuard::new(read_bounded(
                &meta.join("workspace.json"),
                1024 * 1024,
                &mut budget,
                &real,
            )?);
            let manifest = manifest(&raw)?;
            if manifest.get("id") != Some(&s(id))
                || manifest.get("tenantId") != Some(&J::String(plan.tenant.clone()))
            {
                return Err(Error::Unavailable);
            }
            if field(&manifest, "lifecycle") == "creating" {
                return Ok(Vec::new());
            }
            let ledger_path = meta.join("conversations.json");
            let raw = JsValueGuard::new(
                match read_bounded(&ledger_path, 64 * 1024 * 1024, &mut budget, &real) {
                    Ok(raw) => raw,
                    Err(Error::Unavailable)
                        if fs::symlink_metadata(&ledger_path)
                            .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound) =>
                    {
                        return Ok(Vec::new())
                    }
                    Err(error) => return Err(error),
                },
            );
            if raw.get("workspaceId") != Some(&s(id)) {
                return Err(Error::Unavailable);
            }
            let Some(J::Array(rows)) = raw.get("conversations") else {
                return Err(Error::Unavailable);
            };
            let mut conversations = Vec::new();
            for raw in rows {
                let mut row = conversation(raw)?;
                if plan.details && row.get("archived") == Some(&J::Bool(true)) {
                    identity::project_recap(raw, &mut row);
                }
                if row.get("workspaceId") != Some(&s(id)) {
                    return Err(Error::Unavailable);
                }
                conversations.push(row);
            }
            let path = policies
                .get(id)
                .and_then(|path| path.as_deref())
                .ok_or(Error::Unavailable)?;
            let deleted = read_deleted(path)?;
            let mut workspace = summary(&manifest);
            set(
                &mut workspace,
                "removedFromRegistry",
                J::Bool(exists(&directory.join("registry-removed.json"))?),
            );
            Ok(conversations
                .into_iter()
                .filter(|row| {
                    row.get("archived") == Some(&J::Bool(true))
                        && row.get("deletedAt") == Some(&J::Null)
                        && !is_deleted(&deleted, row)
                })
                .map(|conversation| Entry {
                    workspace: workspace.clone(),
                    file_names: Vec::new(),
                    conversation,
                })
                .collect())
        })();
        match result {
            Ok(entries) => {
                plan.entries.extend(entries);
                if plan.entries.len() > MAX_ENTRIES {
                    return Err(Error::Capacity);
                }
            }
            Err(Error::Capacity) => return Err(Error::Capacity),
            Err(_) => plan.failed.push(id.clone()),
        }
    }
    // Sorting cannot change the serialized byte count. Refuse an oversized
    // snapshot before an intermediate collation frame can hit transport limits.
    if plan.details {
        if let Some(root) = real_root {
            identity::add_files(&root, &mut plan.entries, &mut budget);
        }
    }
    if let Err(error) = snapshot_bytes(&plan.entries, &plan.failed) {
        if !plan.details {
            return Err(error);
        }
        // Optional hints must never make a previously listable archive unavailable.
        identity::omit_optional(&mut plan.entries);
        snapshot_bytes(&plan.entries, &plan.failed)?;
    }
    let mut values = Vec::new();
    let mut seen = HashSet::new();
    for entry in &plan.entries {
        for (value, name) in [
            (&entry.workspace, "id"),
            (&entry.conversation, "id"),
            (&entry.conversation, "updatedAt"),
        ] {
            if let Some(J::String(value)) = value.get(name) {
                if seen.insert(value.clone()) {
                    values.push(J::String(value.clone()));
                }
            }
        }
    }
    for id in &plan.failed {
        let value = js_json::utf16(id);
        if seen.insert(value.clone()) {
            values.push(J::String(value));
        }
    }
    let result = json!({"sortValuesJson":js_json::stringify(&J::Array(values),false)});
    state.plans.insert(token.to_owned(), (expires, plan));
    Ok(result)
}
fn publish(state: &mut State, input: &Value, token: &str) -> Result<Value> {
    let (_, mut plan) = state.plans.remove(token).ok_or(Error::Unavailable)?;
    let collation = parse(get(input, "collationJson"))?;
    let J::Array(keys) = collation else {
        return Err(Error::Unavailable);
    };
    let mut ranks = HashMap::new();
    for key in keys {
        if let J::Array(pair) = key {
            if let (Some(J::String(value)), Some(J::Number(rank))) = (pair.first(), pair.get(1)) {
                ranks.insert(value.clone(), *rank as usize);
            }
        }
    }
    let rank = |value: &J| {
        if let J::String(value) = value {
            ranks.get(value).copied().unwrap_or(usize::MAX)
        } else {
            usize::MAX
        }
    };
    plan.entries.sort_by(|left, right| {
        rank(right.conversation.get("updatedAt").unwrap())
            .cmp(&rank(left.conversation.get("updatedAt").unwrap()))
            .then_with(|| {
                rank(left.workspace.get("id").unwrap())
                    .cmp(&rank(right.workspace.get("id").unwrap()))
            })
            .then_with(|| {
                rank(left.conversation.get("id").unwrap())
                    .cmp(&rank(right.conversation.get("id").unwrap()))
            })
    });
    plan.failed.sort_by_key(|id| rank(&s(id)));
    let bytes = snapshot_bytes(&plan.entries, &plan.failed)?;
    let now = now(input);
    state.snapshots.retain(|snapshot| snapshot.expires > now);
    while !state.snapshots.is_empty()
        && (state.snapshots.len() >= 32
            || state
                .snapshots
                .iter()
                .map(|s| s.entries.len())
                .sum::<usize>()
                + plan.entries.len()
                > MAX_ENTRIES
            || state.snapshots.iter().map(|s| s.bytes).sum::<usize>() + bytes > MAX_BYTES)
    {
        state.snapshots.remove(0);
    }
    let snapshot = Snapshot {
        id: token.to_owned(),
        tenant: plan.tenant,
        user: plan.user,
        details: plan.details,
        entries: plan.entries,
        failed: plan.failed,
        expires: now + TTL,
        bytes,
    };
    let result = response(200, page(&snapshot, 0, plan.limit, None));
    state.snapshots.push(snapshot);
    Ok(result)
}
fn snapshot_bytes(entries: &[Entry], failed: &[String]) -> Result<usize> {
    let mut bytes = b"{\"entries\":[],\"failedWorkspaceIds\":[]}".len();
    for (index, entry) in entries.iter().enumerate() {
        bytes += js_json::stringify(&entry_json(entry), false).len() + usize::from(index > 0);
        if bytes > MAX_BYTES {
            return Err(Error::Capacity);
        }
    }
    for (index, id) in failed.iter().enumerate() {
        bytes += js_json::stringify(&s(id), false).len() + usize::from(index > 0);
        if bytes > MAX_BYTES {
            return Err(Error::Capacity);
        }
    }
    Ok(bytes)
}
fn entry_json(entry: &Entry) -> J {
    let mut fields = vec![
        ("workspace", entry.workspace.clone()),
        ("conversation", entry.conversation.clone()),
    ];
    if !entry.file_names.is_empty() {
        fields.push(("fileNames", J::Array(entry.file_names.clone())));
    }
    object(fields)
}
fn page(
    snapshot: &Snapshot,
    offset: usize,
    limit: usize,
    deleted: Option<&HashMap<String, HashSet<Vec<u16>>>>,
) -> J {
    let end = (offset + limit).min(snapshot.entries.len());
    let mut entries = Vec::new();
    for entry in &snapshot.entries[offset..end] {
        if deleted.is_some_and(|map| {
            map.get(&field(&entry.workspace, "id"))
                .is_some_and(|ids| is_deleted(ids, &entry.conversation))
        }) {
            continue;
        }
        entries.push(entry_json(entry));
    }
    let next = if end < snapshot.entries.len() {
        s(&encode_cursor(&snapshot.id, end))
    } else {
        J::Null
    };
    object(vec![
        ("ok", J::Bool(true)),
        ("entries", J::Array(entries)),
        (
            "failedWorkspaceIds",
            J::Array(snapshot.failed.iter().map(|id| s(id)).collect()),
        ),
        ("nextCursor", next),
    ])
}
fn encode_cursor(id: &str, offset: usize) -> String {
    base64_encode(
        format!(
            "{{\"v\":2,\"snapshotId\":{},\"offset\":{offset}}}",
            serde_json::to_string(id).unwrap()
        )
        .as_bytes(),
    )
    .trim_end_matches('=')
    .replace('+', "-")
    .replace('/', "_")
}
fn decode_cursor(value: &str) -> Result<(String, usize)> {
    // Buffer.from(base64url) accepts whitespace, non-alphabet bytes and missing padding.
    let mut normalized: String = value
        .split('=')
        .next()
        .unwrap_or("")
        .chars()
        .filter_map(|c| match c {
            '-' => Some('+'),
            '_' => Some('/'),
            c if c.is_ascii_alphanumeric() || c == '+' || c == '/' => Some(c),
            _ => None,
        })
        .collect();
    if normalized.len() % 4 == 1 {
        normalized.pop();
    }
    while normalized.len() % 4 != 0 {
        normalized.push('=');
    }
    let bytes = base64_decode(&normalized).map_err(|_| Error::Restart)?;
    let cursor =
        JsValueGuard::new(parse(&String::from_utf8_lossy(&bytes)).map_err(|_| Error::Restart)?);
    if cursor.get("v") != Some(&J::Number(2.0)) {
        return Err(Error::Restart);
    }
    let Some(J::String(id)) = cursor.get("snapshotId") else {
        return Err(Error::Restart);
    };
    let Some(J::Number(offset)) = cursor.get("offset") else {
        return Err(Error::Restart);
    };
    if id.len() < 16
        || !offset.is_finite()
        || *offset < 1.0
        || offset.fract() != 0.0
        || *offset > 9_007_199_254_740_991.0
    {
        return Err(Error::Restart);
    }
    Ok((String::from_utf16_lossy(id), *offset as usize))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn validation_retains_utf16_and_prefaults() {
        let row=conversation(&parse(r#"{"id":"a","workspaceId":"w","title":"\ud800","createdAt":"2026-08-01T10:00:00.000Z","updatedAt":"2026-08-01T10:00:00.000Z"}"#).unwrap()).unwrap();
        assert_eq!(row.get("title"), Some(&J::String(vec![0xd800])));
        assert_eq!(row.get("titleSource"), Some(&s("user")));
        assert_eq!(row.get("deletedAt"), Some(&J::Null));
    }
    #[test]
    fn cursor_round_trip_and_refusals() {
        let id = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
        assert_eq!(
            decode_cursor(&encode_cursor(id, 3)).unwrap(),
            (id.to_owned(), 3)
        );
        assert!(decode_cursor("not-a-cursor").is_err());
    }
    #[test]
    fn dates_validate_calendar_and_fraction() {
        assert!(date(&js_json::utf16("2024-02-29T23:59:59.123Z")));
        assert!(!date(&js_json::utf16("2025-02-29T23:59:59Z")));
        assert!(!date(&js_json::utf16("2026-01-01T24:00:00Z")));
    }
    fn sample_snapshot(id: &str) -> Snapshot {
        Snapshot {
            id: id.to_owned(),
            tenant: js_json::utf16("tenant-a"),
            user: json!([1]),
            details: false,
            entries: vec![
                Entry {
                    workspace: object(vec![("id", s("w"))]),
                    file_names: Vec::new(),
                    conversation: object(vec![
                        ("id", s("a")),
                        ("updatedAt", s("2026-08-01T10:00:00Z")),
                    ]),
                },
                Entry {
                    workspace: object(vec![("id", s("w"))]),
                    file_names: Vec::new(),
                    conversation: object(vec![
                        ("id", s("b")),
                        ("updatedAt", s("2026-08-01T10:00:00Z")),
                    ]),
                },
            ],
            failed: vec![],
            expires: 100,
            bytes: 100,
        }
    }
    #[test]
    fn snapshot_cursor_enforces_ttl_scope_and_offset() {
        let id = "snapshot-123456789";
        let request = |tenant: &str, user: Value, offset: usize, now: u64| json!({"queryJson":serde_json::to_string(&json!({"cursor":encode_cursor(id,offset)})).unwrap(),"tenantRoot":"unused","tenantIdUnits":js_json::utf16(tenant),"userScope":user,"nowMs":now});
        for (tenant, user, offset, now, allowed) in [
            ("tenant-a", json!([1]), 1, 99, true),
            ("tenant-b", json!([1]), 1, 99, false),
            ("tenant-a", json!([2]), 1, 99, false),
            ("tenant-a", json!([1]), 2, 99, false),
            ("tenant-a", json!([1]), 1, 100, false),
        ] {
            let mut state = State::default();
            state.snapshots.push(sample_snapshot(id));
            let result = prepare(&mut state, &request(tenant, user, offset, now), "test-plan");
            assert_eq!(result.is_ok(), allowed);
        }
    }
    #[test]
    fn snapshot_publication_evicts_oldest_at_existing_32_snapshot_bound() {
        let mut state = State::default();
        for index in 0..32 {
            state
                .snapshots
                .push(sample_snapshot(&format!("old-{index}")));
        }
        let example = sample_snapshot("unused");
        state.plans.insert(
            "new-snapshot".to_owned(),
            (
                100,
                Plan {
                    root: PathBuf::new(),
                    tenant: example.tenant,
                    user: example.user,
                    details: false,
                    ids: vec![],
                    limit: 1,
                    cursor: None,
                    entries: example.entries,
                    failed: vec![],
                },
            ),
        );
        let request = json!({"nowMs":1,"collationJson":"[[\"2026-08-01T10:00:00Z\",0],[\"w\",1],[\"a\",2],[\"b\",3]]"});
        assert_eq!(
            publish(&mut state, &request, "new-snapshot").unwrap()["status"],
            200
        );
        assert_eq!(state.snapshots.len(), 32);
        assert_eq!(state.snapshots[0].id, "old-1");
        assert_eq!(state.snapshots.last().unwrap().expires, 60_001);
    }
}

#[cfg(test)]
mod identity_tests;
