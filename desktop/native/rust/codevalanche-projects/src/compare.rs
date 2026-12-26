#[path = "compare_current.rs"]
mod current;
use crate::snapshots::{id, sha256};
use crate::{ProjectsContext, ProjectsError, ProjectsResult};
use hmac::{Hmac, Mac};
use rand::RngCore;
use serde_json::{json, Value};
use sha2::Sha256;
use std::{
    borrow::Borrow,
    collections::{BTreeMap, BTreeSet},
    sync::{Mutex, OnceLock},
};

fn hash_parts(parts: &[String]) -> String {
    let mut bytes = Vec::new();
    for s in parts {
        bytes.extend_from_slice(s.len().to_string().as_bytes());
        bytes.push(b':');
        bytes.extend_from_slice(s.as_bytes());
        bytes.push(b';');
    }
    sha256(bytes)
}
#[path = "compare_wide.rs"]
mod wide;
use wide::{content_id, line_key};
fn hunk_id(path: &str, core: String, n: usize) -> String {
    format!(
        "hunk_{}",
        &hash_parts(&[
            "codevalanche.diff_hunk.v1".into(),
            path.into(),
            core,
            n.to_string()
        ])[..32]
    )
}
#[derive(Clone)]
struct Row {
    kind: &'static str,
    value: String,
    old: Option<usize>,
    new: Option<usize>,
    oc: usize,
    nc: usize,
}
impl Row {
    fn json(&self) -> Value {
        json!({"type":self.kind,"value":self.value})
    }
}
fn trimmed(rows: &[Row]) -> Vec<Value> {
    let mut out = vec![];
    let mut i = 0;
    while i < rows.len() {
        if rows[i].kind != "context" {
            out.push(rows[i].json());
            i += 1;
            continue;
        }
        let start = i;
        while i < rows.len() && rows[i].kind == "context" {
            i += 1
        }
        let block = &rows[start..i];
        if start == 0 || i == rows.len() {
            out.extend(block[block.len().saturating_sub(3)..].iter().map(Row::json));
        } else if block.len() <= 6 {
            out.extend(block.iter().map(Row::json));
        } else {
            out.extend(block[..3].iter().map(Row::json));
            out.push(json!({"type":"context","value":"..."}));
            out.extend(block[block.len() - 3..].iter().map(Row::json));
        }
    }
    out.truncate(120);
    out
}
#[cfg(test)]
#[path = "compare_read_tests.rs"]
mod read_tests;

struct FileComparison {
    body: Value,
    line_counts: Option<(usize, usize)>,
}

pub fn file_diff(path: &str, before: Option<&str>, after: Option<&str>, ignore: bool) -> Value {
    let FileComparison { mut body, line_counts } = compare_file(path, before, after, ignore);
    if let Some((added, deleted)) = line_counts {
        body["addedLineCount"] = json!(added);
        body["deletedLineCount"] = json!(deleted);
    } else {
        body["lineCountsUnavailable"] = json!(true);
    }
    body
}

/// Keep the content digest independent of preview size and line counts.
fn compare_file(path: &str, before: Option<&str>, after: Option<&str>, ignore: bool) -> FileComparison {
    #[cfg(test)]
    read_tests::DIFF_CALLS.set(read_tests::DIFF_CALLS.get() + 1);
    let status = match (before, after) {
        (None, Some(_)) => "added",
        (Some(_), None) => "removed",
        (Some(a), Some(b)) if a != b => "modified",
        _ => "unchanged",
    };
    let old = crate::snapshots::count_lines(before);
    let new = crate::snapshots::count_lines(after);
    let bh = before.map(sha256);
    let ah = after.map(sha256);
    let mut parts = vec![
        "codevalanche.file_diff.v1".into(),
        path.into(),
        status.into(),
        bh.clone().unwrap_or("absent".into()),
        ah.clone().unwrap_or("absent".into()),
    ];
    if ignore {
        parts.push("ignore_whitespace".into())
    }
    let dh = hash_parts(&parts);
    let mut preview = vec![];
    let mut hunks = vec![];
    let mut counts = Some((0, 0));
    if let (None, Some(content)) | (Some(content), None) = (before, after) {
        counts = Some((new, old));
        let (kind, os, oc, ns, nc) = if before.is_none() {
            ("add", 0, 0, 1, new)
        } else {
            ("remove", 1, old, 0, 0)
        };
        preview = content.lines()
            .take(120)
            .map(|v| json!({"type":kind,"value":v}))
            .collect();
        let core = hash_parts(&[kind.into(), content_id(content)]);
        hunks.push(json!({"id":hunk_id(path,core,0),"header":format!("@@ -{os},{oc} +{ns},{nc} @@"),"oldStart":os,"oldCount":oc,"newStart":ns,"newCount":nc,"lines":content.lines().take(1024).map(|v|json!({"type":kind,"value":v})).collect::<Vec<_>>(),"truncated":new.max(old) + usize::from(content.ends_with('\n'))>1024}));
    } else if let (Some(before), Some(after), "modified") = (before, after, status) {
        let equal = |(a, b): &(&str, &str)| {
            if ignore { a.split_whitespace().eq(b.split_whitespace()) } else { a == b }
        };
        let pre = before.lines().zip(after.lines()).take_while(equal).count();
        let suf = before.lines().rev().zip(after.lines().rev()).take(old.min(new) - pre)
            .take_while(equal).count();
        let kp = pre.saturating_sub(3);
        let ks = suf.saturating_sub(3);
        // Count terminal separators conservatively at the existing edit
        // boundary, even though they are not lines in the review totals.
        let ends = usize::from(before.ends_with('\n')) + usize::from(after.ends_with('\n'));
        if old + new - 2 * (kp + ks) + ends > 1000 {
            counts = wide::compare(before, after, pre, old - pre - suf, new - pre - suf, ignore, &mut preview);
            hunks.push(json!({"id":hunk_id(path,hash_parts(&[bh.clone().unwrap_or_default(),ah.clone().unwrap_or_default()]),0),"header":format!("@@ -1,{old} +1,{new} @@"),"oldStart":if old>0{1}else{0},"oldCount":old,"newStart":if new>0{1}else{0},"newCount":new,"lines":preview,"truncated":true}));
        } else {
            let bm = before.lines().skip(kp).take(old - kp - ks).collect::<Vec<_>>();
            let am = after.lines().skip(kp).take(new - kp - ks).collect::<Vec<_>>();
            let bk = bm.iter().map(|s| line_key(s, ignore)).collect::<Vec<_>>();
            let ak = am.iter().map(|s| line_key(s, ignore)).collect::<Vec<_>>();
            let mut table = vec![vec![0usize; am.len() + 1]; bm.len() + 1];
            for i in (0..bm.len()).rev() {
                for j in (0..am.len()).rev() {
                    table[i][j] = if bk[i] == ak[j] {
                        table[i + 1][j + 1] + 1
                    } else {
                        table[i + 1][j].max(table[i][j + 1])
                    }
                }
            }
            let (mut i, mut j, mut ol, mut nl) = (0, 0, kp + 1, kp + 1);
            let mut rows = vec![];
            while i < bm.len() || j < am.len() {
                let (kind, value) = if i < bm.len() && j < am.len() && bk[i] == ak[j] {
                    let v = am[j].to_owned();
                    i += 1;
                    j += 1;
                    ("context", v)
                } else if i < bm.len() && (j == am.len() || table[i + 1][j] >= table[i][j + 1]) {
                    let v = bm[i].to_owned();
                    i += 1;
                    ("remove", v)
                } else {
                    let v = am[j].to_owned();
                    j += 1;
                    ("add", v)
                };
                rows.push(Row {
                    kind,
                    value,
                    old: if kind == "add" { None } else { Some(ol) },
                    new: if kind == "remove" { None } else { Some(nl) },
                    oc: ol,
                    nc: nl,
                });
                if kind != "add" {
                    ol += 1
                }
                if kind != "remove" {
                    nl += 1
                }
            }
            counts = Some((am.len() - table[0][0], bm.len() - table[0][0]));
            preview = trimmed(&rows);
            let mut ranges: Vec<(usize, usize)> = vec![];
            for (idx, row) in rows.iter().enumerate() {
                if row.kind == "context" {
                    continue;
                }
                let start = idx.saturating_sub(3);
                let end = (idx + 4).min(rows.len());
                if let Some(last) = ranges.last_mut() {
                    if start <= last.1 {
                        last.1 = last.1.max(end);
                        continue;
                    }
                }
                ranges.push((start, end));
            }
            let mut occurrences = BTreeMap::new();
            let mut remaining = 1024;
            for (index, (start, end)) in ranges.iter().enumerate() {
                if hunks.len() >= 64 || remaining == 0 {
                    break;
                }
                let complete = &rows[*start..*end];
                let shown = &complete[..remaining.min(complete.len())];
                let oc = complete.iter().filter(|r| r.kind != "add").count();
                let nc = complete.iter().filter(|r| r.kind != "remove").count();
                let os = if oc > 0 {
                    complete
                        .iter()
                        .find_map(|r| r.old)
                        .unwrap_or(complete[0].oc)
                } else {
                    complete[0].oc.saturating_sub(1)
                };
                let ns = if nc > 0 {
                    complete
                        .iter()
                        .find_map(|r| r.new)
                        .unwrap_or(complete[0].nc)
                } else {
                    complete[0].nc.saturating_sub(1)
                };
                let core = hash_parts(
                    &complete
                        .iter()
                        .filter(|r| r.kind != "context")
                        .flat_map(|r| [r.kind.to_string(), r.value.clone()])
                        .collect::<Vec<_>>(),
                );
                let n = occurrences.entry(core.clone()).or_insert(0usize);
                let hid = hunk_id(path, core, *n);
                *n += 1;
                hunks.push(json!({"id":hid,"header":format!("@@ -{os},{oc} +{ns},{nc} @@"),"oldStart":os,"oldCount":oc,"newStart":ns,"newCount":nc,"lines":shown.iter().map(Row::json).collect::<Vec<_>>(),"truncated":shown.len()<complete.len() || index<ranges.len()-1&&hunks.len()==63}));
                remaining -= shown.len();
            }
            if ranges.len() > hunks.len() {
                if let Some(h) = hunks.last_mut() {
                    h["truncated"] = json!(true)
                }
            }
        }
    }
    FileComparison {
        body: json!({"status":status,"beforeLineCount":old,"afterLineCount":new,"lineDelta":new as i64-old as i64,"previewLines":preview,"beforeSha256":bh,"afterSha256":ah,"diffSha256":dh,"hunks":hunks}),
        line_counts: counts,
    }
}
pub fn snapshot_tree(
    ctx: &ProjectsContext,
    m: &Value,
    snapshot_id: &str,
) -> ProjectsResult<BTreeMap<String, String>> {
    let index = crate::snapshots::read_index(ctx, m)?;
    snapshot_tree_from_index(ctx, m, snapshot_id, &index)
}

fn snapshot_entry_id(entry: &Value) -> ProjectsResult<&str> {
    entry["id"]
        .as_str()
        .ok_or_else(crate::snapshots::invalid_id_error)
}

fn snapshot_tree_from_index(
    ctx: &ProjectsContext,
    m: &Value,
    snapshot_id: &str,
    index: &Value,
) -> ProjectsResult<BTreeMap<String, String>> {
    let items = index["snapshots"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    let n = items
        .iter()
        .position(|s| s["id"] == snapshot_id)
        .ok_or_else(|| {
            ProjectsError::new(
                404,
                "snapshot_not_found",
                format!(
                    "Snapshot {snapshot_id} was not found in workspace {}.",
                    id(m)
                ),
            )
        })?;
    let mut tree = BTreeMap::new();
    for s in &items[..=n] {
        crate::read_scope::check()?;
        let detail = crate::snapshots::read_detail(ctx, m, snapshot_entry_id(s)?, false)?;
        let files = detail["files"]
            .as_array()
            .ok_or_else(crate::snapshots::invalid_record_error)?;
        for file in files {
            crate::read_scope::check()?;
            let p = file["path"].as_str().unwrap_or("");
            if !crate::search::readable(p) {
                continue;
            }
            if let Some(c) = file["content"].as_str() {
                tree.insert(p.into(), c.into());
            } else {
                tree.remove(p);
            }
        }
    }
    Ok(tree)
}
/// Whether `path` may be missing from a snapshot only because a version before
/// 1.1.91 skipped every path containing "..". Snapshots do not say which version
/// wrote them. Such a file is still compared as added, but it may be removed
/// only if it is in [`created_after`].
fn may_be_skipped(path: &str, base: &BTreeMap<String, String>) -> bool {
    path.contains("..") && !base.contains_key(path)
}
/// The paths with two dots whose first record after this snapshot creates them.
/// A record that cannot be read proves nothing about the paths it changed.
fn created_after(
    ctx: &ProjectsContext,
    m: &Value,
    snapshot_id: &str,
) -> ProjectsResult<BTreeSet<String>> {
    let index = crate::snapshots::read_index(ctx, m).unwrap_or_default();
    let mut first = BTreeMap::<String, bool>::new();
    let later = index["snapshots"]
        .as_array()
        .into_iter()
        .flatten()
        .skip_while(|s| s["id"] != snapshot_id)
        .skip(1);
    for s in later {
        crate::read_scope::check()?;
        let changed = s["changedPaths"].as_array().into_iter().flatten();
        let dotted = changed
            .filter_map(Value::as_str)
            .filter(|p| p.contains(".."))
            .collect::<Vec<_>>();
        if dotted.is_empty() {
            continue;
        }
        let detail = snapshot_entry_id(s)
            .and_then(|sid| crate::snapshots::read_detail(ctx, m, sid, false))
            .unwrap_or_default();
        let creates = |p: &str| {
            let mut files = detail["files"].as_array().into_iter().flatten();
            files.any(|f| f["path"] == p && f["changeType"] == "created")
        };
        for p in dotted {
            first.entry(p.to_owned()).or_insert_with(|| creates(p));
        }
    }
    Ok(first
        .into_iter()
        .filter(|(_, created)| *created)
        .map(|(p, _)| p)
        .collect())
}
pub fn build(
    ctx: &ProjectsContext,
    m: &Value,
    snapshot_id: &str,
    unchanged: bool,
    ignore: bool,
) -> ProjectsResult<Value> {
    build_compare(ctx, m, snapshot_id, unchanged, ignore, false)
}

#[derive(Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct RunningReviewSummary {
    file_count: usize,
    added_line_count: u64,
    deleted_line_count: u64,
    first_changed_path: Option<String>,
    #[serde(skip_serializing_if = "nothing")]
    skipped_file_count: usize,
    #[serde(skip_serializing_if = "nothing")]
    partial_line_file_count: usize,
}

fn nothing(count: &usize) -> bool {
    *count == 0
}

impl RunningReviewSummary {
    fn record(&mut self, path: String, counts: Option<(usize, usize)>) {
        self.file_count += 1;
        self.first_changed_path.get_or_insert(path);
        if let Some((added, deleted)) = counts {
            self.added_line_count += added as u64;
            self.deleted_line_count += deleted as u64;
        } else {
            self.partial_line_file_count += 1;
        }
    }
}

fn build_compare(
    ctx: &ProjectsContext,
    m: &Value,
    snapshot_id: &str,
    unchanged: bool,
    ignore: bool,
    running_review: bool,
) -> ProjectsResult<Value> {
    let index = crate::snapshots::read_index(ctx, m)?;
    let base = snapshot_tree_from_index(ctx, m, snapshot_id, &index)?;
    build_compare_from_tree(ctx, m, snapshot_id, unchanged, ignore, running_review, base, current::saved_at(&index, snapshot_id))
}

#[allow(clippy::too_many_arguments)]
fn build_compare_from_tree(
    ctx: &ProjectsContext,
    m: &Value,
    snapshot_id: &str,
    unchanged: bool,
    ignore: bool,
    running_review: bool,
    base: BTreeMap<String, String>,
    since: Option<std::time::SystemTime>,
) -> ProjectsResult<Value> {
    let root = ctx.root(m)?;
    let (target, left_out) =
        current::files(&root, crate::search::inventory_entries(&root, None)?, &base, since)?;
    let mut review = running_review.then(|| RunningReviewSummary {
        skipped_file_count: crate::search::left_out_count(&left_out),
        ..RunningReviewSummary::default()
    });
    let skipped = if running_review {
        crate::search::AnswerGaps::default()
    } else {
        crate::search::AnswerGaps::of(&left_out)
    };
    // Nothing is known about an unread entry, nor about a snapshot file below
    // an unread folder. Neither side may turn that into a claim.
    let unread = left_out.into_iter().map(|f| f.path).collect::<BTreeSet<_>>();
    let known = |p: &str| {
        !unread.contains(p)
            && !p.match_indices('/').any(|(i, _)| {
                // The kind of the entry may be unknown too, then without a `/`.
                unread.contains(&p[..i]) || unread.contains(&p[..=i])
            })
    };
    let mut paths = base
        .keys()
        .chain(target.keys())
        .filter(|p| known(p))
        .cloned()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect::<Vec<_>>();
    paths.sort_by(|a, b| crate::recovery::locale_compare(a, b));
    let mut files = vec![];
    let mut created = None;
    let mut summary = json!({"addedFileCount":0,"removedFileCount":0,"modifiedFileCount":0,"unchangedFileCount":0,"changedFileCount":0});
    for p in paths {
        crate::read_scope::check()?;
        if p == "next-env.d.ts" || p.ends_with(".tsbuildinfo") {
            continue;
        }
        let before = base.get(&p).map(String::as_str);
        let after = target.get(&p).map(String::as_str);
        if let Some(review) = &mut review {
            if before != after {
                let comparison = compare_file(&p, before, after, ignore);
                review.record(p, comparison.line_counts);
            }
            continue;
        }
        // Studio requests counts but no unchanged details. A byte equality
        // check is sufficient here even when whitespace is ignored in hunks.
        if !unchanged && before == after {
            summary["unchangedFileCount"] = json!(summary["unchangedFileCount"].as_u64().unwrap_or(0) + 1);
            continue;
        }
        let mut d = file_diff(&p, before, after, ignore);
        if d["status"] == "added" && may_be_skipped(&p, &base) {
            if created.is_none() {
                created = Some(created_after(ctx, m, snapshot_id)?);
            }
            if !created.as_ref().is_some_and(|paths| paths.contains(&p)) {
                d["baselineUnknown"] = json!(true);
            }
        }
        let s = d["status"]
            .as_str()
            .filter(|status| matches!(*status, "added" | "removed" | "modified" | "unchanged"))
            .ok_or_else(|| std::io::Error::from(std::io::ErrorKind::InvalidData))?;
        let k = format!("{s}FileCount");
        summary[&k] = json!(summary[&k].as_u64().unwrap_or(0) + 1);
        if s != "unchanged" {
            summary["changedFileCount"] = json!(summary["changedFileCount"].as_u64().unwrap_or(0) + 1);
        }
        d["path"] = Value::String(p);
        files.push(d)
    }
    if let Some(review) = review {
        return Ok(json!(review));
    }
    let mut report = json!({"workspaceId":id(m),"base":{"type":"snapshot","snapshotId":snapshot_id,"label":format!("Snapshot {}",snapshot_id.chars().take(12).collect::<String>())},"target":{"type":"current","snapshotId":null,"label":"Current workspace"},"summary":summary,"files":null,"createdAt":ctx.timestamp()?});
    report["files"] = Value::Array(files);
    skipped.write_to(&mut report);
    Ok(report)
}
pub fn latest(ctx: &ProjectsContext, m: &Value) -> ProjectsResult<Value> {
    latest_with_index_reader(ctx, m, || crate::snapshots::read_index(ctx, m))
}

pub(crate) fn latest_with_index_reader<T: Borrow<Value>>(
    ctx: &ProjectsContext,
    m: &Value,
    mut read_index: impl FnMut() -> ProjectsResult<T>,
) -> ProjectsResult<Value> {
    let index = read_index()?;
    let index: &Value = index.borrow();
    let a = index["snapshots"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    if a.is_empty() {
        return Ok(Value::Null);
    }
    let snapshot_id = snapshot_entry_id(&a[a.len().saturating_sub(2)])?;
    let base = {
        let index = read_index()?;
        snapshot_tree_from_index(ctx, m, snapshot_id, index.borrow())?
    };
    build_compare_from_tree(ctx, m, snapshot_id, false, false, false, base, current::saved_at(index, snapshot_id))
}
pub fn whitespace(ctx: &ProjectsContext, query: &BTreeMap<String, String>) -> Value {
    let persisted = crate::preferences::application_settings(ctx)
        .ok()
        .is_some_and(|store| store.diff_ignores_whitespace_by_default());
    let over = query
        .get("ignoreWhitespace")
        .and_then(|s| match s.as_str() {
            "1" => Some(true),
            "0" => Some(false),
            _ => None,
        });
    json!({"ignoreWhitespace":over.unwrap_or(persisted),"source":if over.is_some(){"override"}else{"default"},"persistedDefault":persisted})
}
#[path = "compare_materialize.rs"]
mod selection;
use selection::{materialize, records};

fn range_mismatch() -> ProjectsError {
    refusal("Selective hunk ranges do not match the exact file bytes.")
}
fn refusal(msg: &str) -> ProjectsError {
    ProjectsError::new(422, "selective_apply_refused", msg)
}
pub fn proposal(ctx: &ProjectsContext, m: &Value, body: &Value) -> ProjectsResult<Value> {
    let p = body["path"].as_str().unwrap_or("");
    if !crate::search::readable(p) {
        return Err(refusal("Selective apply refused an invalid path."));
    }
    let sid = body["snapshotId"].as_str().unwrap_or("");
    let run = body["runId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| refusal("Selective hunk apply requires the exact run identity."))?;
    let base = snapshot_tree(ctx, m, sid)?;
    let before = base.get(p).map(String::as_str);
    let root = ctx.root(m)?;
    let path = crate::fs::checked_path(&root, p, false)?;
    let after = match std::fs::read_to_string(path) {
        Ok(content) => Some(content),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(_) => return Err(refusal("selective_apply_text_unreadable")),
    };
    let after = after.as_deref();
    let unknown = may_be_skipped(p, &base) && !created_after(ctx, m, sid)?.contains(p);
    if before.is_none() && (after.is_none() || unknown) {
        return Err(refusal(
            "Selective hunk apply requires a file present in the compared snapshot or workspace.",
        ));
    }
    if before.into_iter().chain(after).any(|s| {
        s.as_bytes().contains(&0)
            || s.as_bytes()
                .windows(2)
                .any(|w| w[0] == b'\r' && w[1] != b'\n')
            || s.ends_with('\r')
    }) {
        return Err(refusal(
            "Selective hunk apply does not support lone CR line endings.",
        ));
    }
    let d = file_diff(p, before, after, false);
    if body["diffSha256"] != d["diffSha256"] {
        return Err(ProjectsError::new(
            409,
            "stale_diff",
            "Selective hunk apply refused a stale diff generation.",
        ));
    }
    let hs = d["hunks"].as_array().unwrap();
    if hs.is_empty() {
        return Err(refusal(
            "The byte change is not represented by complete hunks.",
        ));
    }
    if hs.iter().any(|h| h["truncated"] == true) {
        return Err(refusal("Selective hunk apply refused a truncated hunk."));
    }
    let mut choices = BTreeMap::new();
    for c in body["choices"]
        .as_array()
        .ok_or_else(|| refusal("Invalid selective hunk decision."))?
    {
        let hid = c["hunkId"].as_str().unwrap_or("");
        if !hs.iter().any(|h| h["id"] == hid) {
            return Err(refusal("Selective hunk apply refused an unknown hunk."));
        }
        if choices
            .insert(hid.to_string(), c["decision"] == "accepted")
            .is_some()
        {
            return Err(refusal(
                "Selective hunk apply refused a duplicate hunk decision.",
            ));
        }
    }
    if choices.len() != hs.len() {
        return Err(refusal(
            "Selective hunk apply requires exactly one decision for every hunk.",
        ));
    }
    let (action, content, previous) = if let (Some(b), Some(a)) = (before, after) {
        let br = records(b);
        let ar = records(a);
        let accepted = choices.keys().map(|k| (k.clone(), true)).collect();
        let rejected = choices.keys().map(|k| (k.clone(), false)).collect();
        if materialize(hs, &br, &ar, &accepted)? != a || materialize(hs, &br, &ar, &rejected)? != b
        {
            return Err(refusal(
                "The byte change is not represented by complete hunks.",
            ));
        }
        (
            "write",
            Some(materialize(hs, &br, &ar, &choices)?),
            sha256(a),
        )
    } else if *choices.values().next().unwrap() {
        return Ok(json!({"action":"none","path":p,"diffSha256":d["diffSha256"]}));
    } else if after.is_some() {
        ("delete", None, sha256(after.unwrap()))
    } else {
        ("create", before.map(str::to_string), "absent".to_string())
    };
    let receipt = sign_receipt(
        json!({"version":1,"workspaceId":id(m),"conversationId":body["conversationId"].as_str().unwrap_or("default"),"runId":run,"path":p,"snapshotId":sid,"action":action,"diffSha256":d["diffSha256"],"beforeSha256":d["beforeSha256"],"afterSha256":d["afterSha256"],"hunkIds":hs.iter().map(|h|h["id"].clone()).collect::<Vec<_>>(),"choices":body["choices"],"proposalContentSha256":content.as_ref().map(sha256),"expectedPreviousContentSha256":previous,"issuedAt":ctx.timestamp()?}),
    );
    let mut result =
        json!({"action":action,"path":p,"diffSha256":d["diffSha256"],"receipt":receipt});
    if action == "delete" {
        result["expectedContentSha256"] = json!(previous)
    } else {
        result["content"] = json!(content);
        result["expectedPreviousContentSha256"] = json!(previous)
    }
    Ok(result)
}
struct Authority {
    key: [u8; 32],
    consumed: BTreeMap<String, i64>,
}
fn authority() -> &'static Mutex<Authority> {
    static STATE: OnceLock<Mutex<Authority>> = OnceLock::new();
    STATE.get_or_init(|| {
        let mut key = [0; 32];
        rand::thread_rng().fill_bytes(&mut key);
        Mutex::new(Authority {
            key,
            consumed: BTreeMap::new(),
        })
    })
}
fn receipt_bytes(v: &Value) -> Vec<u8> {
    let keys = [
        "version",
        "workspaceId",
        "conversationId",
        "runId",
        "path",
        "snapshotId",
        "action",
        "diffSha256",
        "beforeSha256",
        "afterSha256",
        "hunkIds",
        "choices",
        "proposalContentSha256",
        "expectedPreviousContentSha256",
        "issuedAt",
    ];
    let mut out = String::from("{");
    for (i, k) in keys.iter().enumerate() {
        if i > 0 {
            out.push(',')
        }
        out.push_str(&serde_json::to_string(k).unwrap());
        out.push(':');
        if *k == "choices" {
            out.push('[');
            for (n, c) in v[k].as_array().unwrap_or(&vec![]).iter().enumerate() {
                if n > 0 {
                    out.push(',')
                }
                out.push_str(&format!(
                    "{{\"hunkId\":{},\"decision\":{}}}",
                    c["hunkId"], c["decision"]
                ));
            }
            out.push(']')
        } else {
            out.push_str(&crate::fs::json_stringify(&v[k], false))
        }
    }
    out.push('}');
    out.into_bytes()
}
fn sign_receipt(mut v: Value) -> Value {
    let state = authority().lock().unwrap();
    let mut mac = Hmac::<Sha256>::new_from_slice(&state.key).unwrap();
    mac.update(&receipt_bytes(&v));
    v["signature"] = json!(format!("{:x}", mac.finalize().into_bytes()));
    v
}
fn receipt_shape(r: &Value) -> bool {
    let Some(o) = r.as_object() else { return false };
    let known = [
        "version",
        "workspaceId",
        "conversationId",
        "runId",
        "path",
        "snapshotId",
        "action",
        "diffSha256",
        "beforeSha256",
        "afterSha256",
        "hunkIds",
        "choices",
        "proposalContentSha256",
        "expectedPreviousContentSha256",
        "issuedAt",
        "signature",
    ];
    let valid_hash = |v: &Value| {
        v.as_str().is_some_and(|s| {
            s.len() == 64
                && s.bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        })
    };
    let hid = regex::Regex::new(r"^hunk_[a-f0-9]{32}$").unwrap();
    o.len() == known.len()
        && o.keys().all(|k| known.contains(&k.as_str()))
        && r["version"] == 1
        && [
            "workspaceId",
            "conversationId",
            "runId",
            "path",
            "snapshotId",
            "issuedAt",
        ]
        .iter()
        .all(|k| r[k].as_str().is_some_and(|s| !s.is_empty()))
        && r["action"]
            .as_str()
            .is_some_and(|s| ["write", "create", "delete"].contains(&s))
        && valid_hash(&r["signature"])
        && valid_hash(&r["diffSha256"])
        && ["beforeSha256", "afterSha256", "proposalContentSha256"]
            .iter()
            .all(|k| r[k].is_null() || valid_hash(&r[k]))
        && (r["expectedPreviousContentSha256"] == "absent"
            || valid_hash(&r["expectedPreviousContentSha256"]))
        && r["hunkIds"].as_array().is_some_and(|a| {
            !a.is_empty()
                && a.iter()
                    .all(|h| h.as_str().is_some_and(|s| hid.is_match(s)))
        })
        && r["choices"].as_array().is_some_and(|a| {
            !a.is_empty()
                && a.iter().all(|c| {
                    c.as_object().is_some_and(|o| {
                        o.len() == 2 && o.contains_key("hunkId") && o.contains_key("decision")
                    }) && c["hunkId"].as_str().is_some_and(|s| hid.is_match(s))
                        && c["decision"]
                            .as_str()
                            .is_some_and(|s| ["accepted", "rejected"].contains(&s))
                })
        })
}
pub fn verify_consume_receipt(
    ctx: &ProjectsContext,
    m: &Value,
    r: &Value,
    path: &str,
    action: &str,
    content_hash: Option<&str>,
    preimage: &str,
) -> ProjectsResult<Value> {
    let fail = |reason: &str| {
        let mut e = ProjectsError::new(
            403,
            "selective_apply_receipt_rejected",
            format!(
                "Selective apply receipt rejected ({reason}); the file was not {}.",
                if action == "delete" {
                    "deleted"
                } else {
                    "modified"
                }
            ),
        );
        e.details = Some(json!({"reason":reason}));
        e
    };
    if !receipt_shape(r) {
        return Err(fail("invalid_shape"));
    }
    let signature = r["signature"].as_str().unwrap();
    let decoded = (0..signature.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&signature[i..i + 2], 16).unwrap())
        .collect::<Vec<_>>();
    let mut state = authority().lock().unwrap();
    let mut mac = Hmac::<Sha256>::new_from_slice(&state.key).unwrap();
    mac.update(&receipt_bytes(r));
    if mac.verify_slice(&decoded).is_err() {
        return Err(fail("forged"));
    }
    let now = chrono::DateTime::parse_from_rfc3339(&ctx.timestamp()?)
        .unwrap()
        .timestamp_millis();
    let issued = chrono::DateTime::parse_from_rfc3339(r["issuedAt"].as_str().unwrap_or(""))
        .map_err(|_| fail("expired"))?
        .timestamp_millis();
    if now - issued > 600000 || issued > now + 60000 {
        return Err(fail("expired"));
    }
    for (k, v, why) in [
        ("workspaceId", id(m), "workspace_mismatch"),
        ("path", path, "path_mismatch"),
        ("action", action, "action_mismatch"),
    ] {
        if r[k] != v {
            return Err(fail(why));
        }
    }
    if r["proposalContentSha256"] != json!(content_hash) {
        return Err(fail("content_mismatch"));
    }
    if r["expectedPreviousContentSha256"] != preimage {
        return Err(fail("preimage_mismatch"));
    }
    if state.consumed.contains_key(signature) {
        return Err(fail("consumed"));
    }
    state.consumed.retain(|_, t| now - *t <= 660000);
    if state.consumed.len() >= 4096 {
        return Err(fail("saturated"));
    }
    state.consumed.insert(signature.into(), now);
    Ok(r.clone())
}
pub fn record_completion(
    ctx: &ProjectsContext,
    m: &Value,
    r: &Value,
    mutation: &Value,
) -> ProjectsResult<Value> {
    let receipt = if mutation.get("mutationReceipt").is_some() {
        &mutation["mutationReceipt"]
    } else {
        mutation
    };
    let path = r["path"].as_str().unwrap_or("");
    let run = r["runId"].as_str().unwrap_or("");
    let found = receipt["files"]
        .as_array()
        .and_then(|a| a.iter().find(|e| e["relativePath"] == path));
    let failure = if receipt.is_null() {
        Some("mutation_missing")
    } else if receipt["verified"] != true {
        Some("mutation_unverified")
    } else if found.is_none() {
        Some("path_not_in_mutation")
    } else {
        let f = found.unwrap();
        if r["action"] == "delete" {
            if f["action"] != "delete" || !f["actualContentSha256"].is_null() {
                Some("mutation_mismatch")
            } else {
                None
            }
        } else if f["action"] != "write"
            || f["actualContentSha256"].is_null()
            || f["actualContentSha256"] != r["proposalContentSha256"]
        {
            Some("mutation_mismatch")
        } else {
            None
        }
    };
    let now = ctx.timestamp()?;
    if let Some(reason) = failure {
        crate::files::record_activity(ctx,m,"file_operation","user",&format!("Selective apply chain refused for {path} (run {run}): {reason}. The apply-set was not certified."),&[],Some(run),&now,Some(json!({"selectiveApplyFailure":{"kind":"review.apply_set_failed","reason":reason,"path":path,"runId":run,"diffSha256":r["diffSha256"],"receiptSignature":r["signature"]}})))?;
        return Ok(json!({"ok":false,"reason":reason}));
    }
    let entry = found.unwrap();
    let mut artifact = json!({"version":1,"kind":"review.apply_set_materialized","workspaceId":r["workspaceId"],"conversationId":r["conversationId"],"runId":r["runId"],"path":r["path"],"snapshotId":r["snapshotId"],"action":r["action"],"diffSha256":r["diffSha256"],"beforeSha256":r["beforeSha256"],"afterSha256":r["afterSha256"],"hunkIds":r["hunkIds"],"choices":r["choices"],"proposalContentSha256":r["proposalContentSha256"],"expectedPreviousContentSha256":r["expectedPreviousContentSha256"],"receiptSignature":r["signature"],"mutationReceiptSha256":sha256(crate::fs::json_stringify(receipt,false)),"mutationVerified":true,"appliedResultSha256":entry["actualContentSha256"],"appliedAt":receipt["createdAt"]});
    artifact["selfSha256"] = json!(sha256(crate::fs::json_stringify(&artifact, false)));
    crate::files::record_activity(
        ctx,
        m,
        "file_operation",
        "user",
        &format!(
            "Applied reviewed hunk selection to {path} (run {run}, result {}, chain {}).",
            entry["actualContentSha256"]
                .as_str()
                .map(|s| &s[..12])
                .unwrap_or("deleted"),
            &artifact["selfSha256"].as_str().unwrap()[..12]
        ),
        &[],
        Some(run),
        &now,
        Some(json!({"selectiveApplyCompletion":artifact})),
    )?;
    Ok(json!({"ok":true,"artifact":artifact}))
}
pub fn handle(
    ctx: &ProjectsContext,
    m: &Value,
    method: &str,
    tail: &str,
    query: &BTreeMap<String, String>,
    body: &Value,
) -> ProjectsResult<Value> {
    if method == "POST" && tail == "compare/selective-apply" {
        crate::search::validation::selective(body)?;
        return Ok(json!({"ok":true,"proposal":proposal(ctx,m,body)?}));
    }
    if method != "GET" {
        return Err(ProjectsError::new(
            405,
            "method_not_allowed",
            "Method not allowed",
        ));
    }
    if [
        ("snapshotId", 256),
        ("includeUnchanged", 16),
        ("ignoreWhitespace", 16),
    ]
    .iter()
    .any(|(k, n)| query.get(*k).is_some_and(|s| s.chars().count() > *n))
    {
        return Err(ProjectsError::new(
            400,
            "",
            "Invalid snapshotId for workspace compare.",
        ));
    }
    let sid = query
        .get("snapshotId")
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ProjectsError::new(400, "", "Missing snapshotId for workspace compare."))?;
    let ws = whitespace(ctx, query);
    if query.get("view").map(String::as_str) == Some("running-review") {
        // A readable path has at most 240 UTF-16 units. The counters and the
        // first path fit without shipping file contents or the diff preview.
        const RESPONSE_BUDGET_BYTES: usize = 2 * 1024;
        let summary = build_compare(ctx, m, sid, false, ws["ignoreWhitespace"] == true, true)?;
        let response = json!({"ok":true,"runningReview":summary});
        if crate::fs::json_stringify(&response, false).len() > RESPONSE_BUDGET_BYTES {
            return Err(std::io::Error::from(std::io::ErrorKind::InvalidData).into());
        }
        return Ok(response);
    }
    Ok(
        json!({"ok":true,"compare":build(ctx,m,sid,query.get("includeUnchanged").map(String::as_str)==Some("1"),ws["ignoreWhitespace"]==true)?,"whitespace":ws}),
    )
}

#[cfg(test)]
#[path = "compare_snapshot_tests.rs"]
mod snapshot_tests;
