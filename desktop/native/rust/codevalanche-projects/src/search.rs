#[path = "search_validation.rs"]
pub mod validation;
#[path = "search_undo.rs"]
mod undo;
#[path = "search_scope.rs"]
mod scope;
#[path = "search_words.rs"]
mod words;
pub use undo::undo;
#[path = "search_inventory.rs"]
mod project_text;
pub(crate) use project_text::UNREADABLE;
pub use project_text::{inventory, inventory_body, inventory_entries, tool_inventory, ProjectTextFile, AnswerGaps};
pub(crate) use project_text::left_out_count;
use project_text::{binary_extension, collect_inventory, nameable, unread_row, InventoryRead, FILE_LIMIT};
use crate::compare::replies::{self as wire, Field, Success};
use crate::read_scope::unless_unreadable_in;
use crate::snapshots::{id, sha256};
use crate::{ProjectsContext, ProjectsError, ProjectsResult};
use codevalanche_text_core::{
    replace::{self, ReplaceEdit},
    search::{literal, SearchOptions},
    ByteSpan, TextLimits,
};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
};

pub fn readable(p: &str) -> bool {
    crate::files::tree::readable(p).is_ok()
}
fn normalized(p: &str) -> String {
    crate::files::tree::normalize(p)
}
/// The paths worth reading and, among them, those this pass could not look at.
fn candidates(
    root: &Path,
    request: &validation::GetOptions<'_>,
) -> ProjectsResult<(BTreeSet<String>, BTreeSet<String>)> {
    use codevalanche_index_core::{
        candidates::find_candidate_paths_while,
        grep::GrepNeedle,
        limits::IndexLimits,
        walk::{walk_while, WalkOptions},
    };
    let limits = IndexLimits::default();
    let mut options =
        WalkOptions::default_for(root).map_err(|e| ProjectsError::new(500, "", e.to_string()))?;
    // Candidate matching reads the content itself. A catalog digest is
    // neither consumed here nor a valid replacement for the editor hash.
    options.hash_content = false;
    let gone = crate::read_scope::current();
    let active = || gone.as_ref().is_none_or(|flag| !flag.load(std::sync::atomic::Ordering::Acquire));
    let mut report = walk_while(root, &options, &limits, &active)
        .map_err(|e| ProjectsError::new(500, "", e.to_string()))?;
    crate::read_scope::check()?;
    // Unfiltered reports list all inventory skips regardless of a hit.
    // Filtered reports only list matching skips, so still need the scan.
    if request.unfiltered() {
        for entry in report.catalog.entries.values_mut() {
            entry.content_skipped |= entry.identity.size > FILE_LIMIT || binary_extension(&entry.path);
        }
    }
    // The scope is decided here, not by the shared matcher: its globs compare
    // only ASCII letters without case, which other callers rely on.
    let scope = scope::Scope::compile(&request.includes, &request.excludes, scope::PATHS_IGNORE_CASE)
        .map_err(|e| ProjectsError::new(500, "", e.to_string()))?;
    report.catalog.entries.retain(|path, _| scope.admits(path));
    let found = find_candidate_paths_while(
        root,
        &report.catalog,
        &GrepNeedle::Literal {
            text: request.query.to_string(),
            case_insensitive: !request.case,
        },
        &[],
        &[],
        request.whole,
        &limits,
        &active,
    )
    .map_err(|e| ProjectsError::new(500, "", e.to_string()))?;
    crate::read_scope::check()?;
    if found.truncated || report.catalog.truncated {
        return Err(ProjectsError::new(500,"","the Rust pre-pass hit a budget before it finished; a short candidate list would silently remove real matches from the report"));
    }
    // An entry that cannot be listed or stat'ed is a gap with a name, and the
    // caller reports it. Any other refusal leaves a gap of unknown size.
    let named = report.unlisted_dirs.len() + report.unstated.len();
    if !found.errors.is_empty() || report.errors.len() != named {
        let errors = found
            .errors
            .iter()
            .chain(&report.errors)
            .collect::<Vec<_>>();
        return Err(ProjectsError::new(500,"",format!("the Rust pre-pass reported {} refusal(s) it cannot attribute to a named file, so its list is short by an unknown amount: {}",errors.len(),errors.iter().take(3).map(|s|s.as_str()).collect::<Vec<_>>().join("; "))));
    }
    let gaps = report
        .unlisted_dirs
        .into_iter()
        .map(|dir| dir + "/")
        .chain(report.unstated)
        .collect::<BTreeSet<_>>();
    let paths = found
        .paths
        .into_iter()
        .chain(found.unscanned.into_iter().map(|s| s.path))
        .chain(gaps.iter().cloned())
        .collect();
    Ok((paths, gaps))
}
#[cfg(test)]
#[path = "search_position_tests.rs"]
mod position_tests;

fn full_utf16(s: &str) -> std::str::EncodeUtf16<'_> {
    #[cfg(test)]
    position_tests::FULL_UTF16_BYTES.set(position_tests::FULL_UTF16_BYTES.get() + s.len());
    s.encode_utf16()
}

fn utf16(s: &str) -> usize {
    full_utf16(s).count()
}
// Match spans are ordered byte ranges. Retain one UTF-16 prefix per file,
// just far enough for the final 240-unit window, its ellipsis and a CR.
fn preview_units(content: &str, hits: &[(usize, usize)]) -> Vec<u16> {
    let end = hits.iter().map(|&(_, end)| end).max().unwrap_or_default();
    let mut units = Vec::with_capacity(end + 242);
    units.extend(full_utf16(&content[..end]));
    units.extend(content[end..].encode_utf16().take(242));
    units
}

fn preview(units: &[u16], ls: usize, start: usize, end: usize) -> (String, usize, usize) {
    let tail = &units[end..units.len().min(end + 242)];
    let le = end + tail.iter().position(|&u| u == 10).unwrap_or(tail.len());
    let line = units[ls..le].strip_suffix(&[13]).unwrap_or(&units[ls..le]);
    let ms = start - ls;
    let me = end - ls;
    let ws = ms.saturating_sub(80);
    let len = line.len();
    if len <= 240 {
        return (String::from_utf16_lossy(line), ms, me.min(len));
    }
    let we = (ws + 240).min(len);
    let pre = if ws > 0 { "…" } else { "" };
    let suf = if we < len { "…" } else { "" };
    let text = format!("{pre}{}{suf}", String::from_utf16_lossy(&line[ws..we]));
    let shift = pre.len().min(1);
    let ps = ms.saturating_add(shift).saturating_sub(ws);
    let pe = me
        .saturating_add(shift)
        .saturating_sub(ws)
        .min(utf16(&text));
    (text, ps, pe)
}
fn matches(
    content: &str,
    query: &str,
    case: bool,
    whole: bool,
    remaining: usize,
) -> ProjectsResult<Vec<(usize, usize)>> {
    let limits = TextLimits::default();
    let options = SearchOptions {
        // One extra accepted span proves truncation. Rejected whole-word
        // candidates must not consume this budget.
        max_matches: remaining + 1,
        ..SearchOptions::default()
    };
    let fcontent = (!case).then(|| codevalanche_index_core::fold::parity_fold_mapped(content));
    let fquery = (!case).then(|| codevalanche_index_core::fold::parity_fold_mapped(query));
    let mut scan = literal::find_all_with_filter(
        fcontent.as_ref().map(|s| s.as_str()).unwrap_or(content),
        fquery.as_ref().map(|s| s.as_str()).unwrap_or(query),
        &options,
        &limits,
        |span| {
            if !whole {
                return true;
            }
            let original = fcontent.as_ref().map_or(span, |f| f.original_byte_span(span));
            words::is_whole_word(content, original.start, original.end)
        },
    )
    .map_err(|e| ProjectsError::new(400, "search_invalid", e.to_string()))?;
    if let Some(f) = fcontent {
        f.restore_original_spans(&mut scan.matches)
    }
    Ok(scan
        .matches
        .into_iter()
        .map(|m| (m.span.start, m.span.end))
        .collect())
}
#[cfg(test)]
#[test]
fn dense_search_rejected_partial_words_do_not_hide_a_late_whole_word() {
    let dir = tempfile::tempdir().unwrap();
    let content = format!("{} K", "k".repeat(120000));
    std::fs::write(dir.path().join("late.txt"), &content).unwrap();
    let q = BTreeMap::from([("query".into(), "k".into()), ("wholeWord".into(), "1".into())]);
    let request = validation::options(&q).unwrap();
    let (candidates, _) = candidates(dir.path(), &request).unwrap();
    assert!(candidates.contains("late.txt"));
    assert_eq!(matches(&content, "k", false, true, 1).unwrap(), [(120001, 120004)]);
}

#[cfg(test)]
#[test]
fn dense_search_materializes_one_overflow_match_and_keeps_original_offsets() {
    let subject = "a".repeat(262144);
    let start = std::time::Instant::now();
    let hits = matches(&subject, "a", true, false, 50).unwrap();
    let units = preview_units(&subject, &hits[..50]);
    for (a, b) in hits.iter().copied().take(50) {
        let (text, first, last) = preview(&units, 0, a, b);
        assert_eq!((first, last), (a, b));
        assert_eq!(text, format!("{}…", "a".repeat(240)));
    }
    eprintln!("dense search: {} spans, {} us", hits.len(), start.elapsed().as_micros());
    assert_eq!(hits.len(), 51);
    let words = "aXa İ K K xK";
    let hits = matches(words, "k", false, true, 1).unwrap();
    assert_eq!(hits.len(), 2);
    assert!(hits.iter().all(|&(a, b)| &words[a..b] == "K"));
}

fn invalid_get(error: validation::InvalidGet) -> ProjectsError {
    use validation::InvalidGet;
    const MESSAGE: &str = "Invalid workspace search request";
    match error {
        InvalidGet::QueryOrLimit => ProjectsError::new(400, "search_request_invalid", MESSAGE),
        InvalidGet::Patterns => ProjectsError::new(
            400,
            "",
            "Invalid glob pattern list: unbalanced braces or character class.",
        ),
        InvalidGet::Issues(issues) => validation::fail(MESSAGE, issues),
    }
}

pub fn search(
    ctx: &ProjectsContext,
    m: &Value,
    q: &BTreeMap<String, String>,
) -> ProjectsResult<Value> {
    report(ctx, m, q).map(Field::encode)
}

fn report(
    ctx: &ProjectsContext,
    m: &Value,
    q: &BTreeMap<String, String>,
) -> ProjectsResult<wire::Report> {
    let request = validation::options(q).map_err(invalid_get)?;
    let root = ctx.root(m)?;
    crate::read_scope::check()?;
    let (paths, mut gaps) = candidates(&root, &request)?;
    // The catalog has already checked every candidate. When there are
    // more hits than result slots, defer larger bodies until locale order
    // and inventory skips are known. Still count every admitted candidate.
    let inventory = if paths.len() > request.max_matches {
        collect_inventory(&root, InventoryRead::Deferred(Some(&paths)))?
    } else {
        inventory_entries(&root, Some(&paths))?
    };
    let mut files = vec![];
    let mut skipped = vec![];
    let mut count = 0;
    let mut scanned = 0;
    let mut truncation = None;
    for file in inventory {
        crate::read_scope::check()?;
        let p = &file.path;
        let bare = p.trim_end_matches('/');
        gaps.remove(p);
        gaps.remove(bare);
        if !nameable(p, file.skip) {
            continue;
        }
        // An unread folder is in scope for any candidate below it as well.
        let scoped = paths.contains(p)
            || paths.contains(bare)
            || (p.ends_with('/') && paths.range(p.clone()..).next().is_some_and(|c| c.starts_with(p)));
        if let Some(reason) = file.skip {
            if request.unfiltered() || scoped {
                skipped.push(wire::Skipped { path: p.clone(), reason: reason.into() });
            }
            continue;
        }
        if !scoped {
            continue;
        }
        scanned += 1;
        if count >= request.max_matches {
            if truncation.is_none() {
                truncation = Some(wire::Cap::Matches)
            }
            continue;
        }
        let content = match file.content {
            Some(body) => body,
            None => match unless_unreadable_in(&root, inventory_body(&root, &file))? {
                Some(body) => body,
                None => {
                    scanned -= 1;
                    skipped.extend(unread_row(&root, p));
                    continue;
                }
            },
        };
        let remaining = request.per_file.min(request.max_matches - count);
        let found = matches(&content, request.query, request.case, request.whole, remaining)?;
        if found.is_empty() {
            continue;
        }
        let truncated = found.len() > remaining;
        if truncated && truncation.is_none() {
            truncation = Some(if remaining >= request.per_file {
                wire::Cap::File
            } else {
                wire::Cap::Matches
            })
        }
        let visible = &found[..found.len().min(remaining)];
        let units = preview_units(&content, visible);
        let mut results = Vec::with_capacity(visible.len());
        let (mut byte, mut offset, mut line, mut ls) = (0, 0, 1usize, 0);
        for &(start, end) in visible {
            let previous = offset;
            offset += utf16(&content[byte..start]);
            byte = start;
            for (i, &unit) in units[previous..offset].iter().enumerate() {
                if unit == 10 {
                    line += 1;
                    ls = previous + i + 1;
                }
            }
            let end_offset = offset + utf16(&content[start..end]);
            let column = offset - ls + 1;
            let (line_preview, preview_start, preview_end) = preview(&units, ls, offset, end_offset);
            results.push(wire::Hit {
                byte_start: start, byte_end: end, start: offset, end: end_offset,
                line, column, text: content[start..end].into(), id: format!("{p}:{offset}"),
                preview: line_preview, preview_start, preview_end,
            });
        }
        count += results.len();
        files.push(wire::FileHits {
            path: file.path, hash: sha256(content.as_bytes()), size: file.size,
            count: results.len(), matches: results, truncated,
        });
    }
    // What only the first pass could not look at was not searched either.
    skipped.extend(gaps.iter().filter_map(|gap| unread_row(&root, gap)));
    Ok(wire::Report {
        workspace: id(m).into(), query: request.query.into(), case: request.case,
        whole: request.whole, includes: request.includes, excludes: request.excludes,
        file_count: files.len(), files, count, scanned, truncated: truncation.is_some(),
        reason: truncation, skipped, generated: ctx.timestamp()?,
    })
}
struct Built {
    plan: Value,
    previous: BTreeMap<String, String>,
    next: BTreeMap<String, String>,
}
fn refusal(out: &mut Vec<Value>, path: &str, code: &str, reason: &str) {
    if !out.iter().any(|v| v["path"] == path && v["code"] == code) {
        out.push(json!({"path":path,"code":code,"reason":reason}));
    }
}
fn build_plan(ctx: &ProjectsContext, m: &Value, input: &Value) -> ProjectsResult<Built> {
    let root = ctx.root(m)?;
    let replacement = input["replacement"].as_str().ok_or_else(|| {
        ProjectsError::new(
            400,
            "replacement_invalid",
            "Invalid search and replace request",
        )
    })?;
    let selections = input["selections"]
        .as_array()
        .filter(|a| !a.is_empty() && a.len() <= 1000)
        .ok_or_else(|| {
            ProjectsError::new(
                400,
                "selection_invalid",
                "Invalid search and replace request",
            )
        })?;
    let dirty = input["dirtyPaths"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .iter()
        .filter_map(Value::as_str)
        .map(|s| normalized(s).to_lowercase())
        .collect::<BTreeSet<_>>();
    let mut grouped: BTreeMap<String, Vec<Value>> = BTreeMap::new();
    let mut refusals = vec![];
    for s in selections {
        let p = normalized(s["path"].as_str().unwrap_or(""));
        if !readable(&p) {
            refusal(
                &mut refusals,
                &p,
                "protected_path",
                "Secret, credential, and internal workspace state files cannot be replaced.",
            );
            continue;
        }
        if dirty.contains(&p.to_lowercase()) {
            refusal(
                &mut refusals,
                &p,
                "open_editor_dirty",
                "This file has unsaved editor changes; save or discard them before replacing.",
            );
            continue;
        }
        grouped.entry(p).or_default().push(s.clone());
    }
    let mut files = vec![];
    let mut previous = BTreeMap::new();
    let mut next = BTreeMap::new();
    for (p, sels) in grouped {
        let path = match crate::fs::checked_path(&root, &p, false) {
            Ok(p) => p,
            Err(_) => {
                refusal(
                    &mut refusals,
                    &p,
                    "unreadable",
                    "This file cannot be replaced as lossless UTF-8 text.",
                );
                continue;
            }
        };
        let bytes = match std::fs::read(path) {
            Ok(b) => b,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                refusal(
                    &mut refusals,
                    &p,
                    "missing_file",
                    "This file no longer exists in the workspace.",
                );
                continue;
            }
            Err(_) => {
                refusal(
                    &mut refusals,
                    &p,
                    "unreadable",
                    "This file cannot be replaced as lossless UTF-8 text.",
                );
                continue;
            }
        };
        let content = match std::str::from_utf8(&bytes) {
            Ok(s) if !bytes.contains(&0) => s,
            _ => {
                refusal(
                    &mut refusals,
                    &p,
                    "unreadable",
                    "This file cannot be replaced as lossless UTF-8 text.",
                );
                continue;
            }
        };
        let pre = sha256(&bytes);
        if sels.iter().any(|s| s["preimageSha256"] != pre) {
            refusal(
                &mut refusals,
                &p,
                "stale_preimage",
                "This file changed after the search; run the search again before replacing.",
            );
            continue;
        }
        let mut unique = BTreeMap::new();
        for s in sels {
            unique.insert(
                (
                    s["byteStart"].as_u64().unwrap_or(u64::MAX),
                    s["byteEnd"].as_u64().unwrap_or(u64::MAX),
                ),
                s,
            );
        }
        let edits = unique
            .keys()
            .map(|(start, end)| {
                ReplaceEdit::new(
                    ByteSpan::new(*start as usize, *end as usize),
                    replacement.to_string(),
                )
            })
            .collect::<Vec<_>>();
        let limits = TextLimits::default();
        let previews = match replace::preview_edits(content, &edits, &limits) {
            Ok(p) => p,
            Err(e) => {
                let overlap = e.to_string().contains("overlap");
                refusal(
                    &mut refusals,
                    &p,
                    if overlap {
                        "overlapping_selection"
                    } else {
                        "match_text_mismatch"
                    },
                    if overlap {
                        "Selected matches overlap in this file; narrow the query and search again."
                    } else {
                        "A selected match no longer addresses the same text; run the search again."
                    },
                );
                continue;
            }
        };
        if unique.iter().any(|((start, end), s)| {
            content.get(*start as usize..*end as usize) != s["matchText"].as_str()
        }) {
            refusal(
                &mut refusals,
                &p,
                "match_text_mismatch",
                "A selected match no longer addresses the same text; run the search again.",
            );
            continue;
        }
        let output = replace::apply_edits(content, &edits, &limits)
            .map_err(|e| ProjectsError::new(400, "replacement_invalid", e.to_string()))?;
        let hunks = previews
            .iter()
            .take(20)
            .map(|p| {
                let b = p.before.trim_end_matches(['\r', '\n']);
                let a = p.after.trim_end_matches(['\r', '\n']);
                let (b, a) = replacement_preview(b, a);
                json!({"lineNumber":p.line,"before":b,"after":a})
            })
            .collect::<Vec<_>>();
        files.push(json!({"path":p,"preimageSha256":pre,"postimageSha256":sha256(output.as_bytes()),"matchCount":edits.len(),"previousSizeBytes":bytes.len(),"nextSizeBytes":output.len(),"byteDelta":output.len() as i64-bytes.len() as i64,"hunks":hunks,"hunksTruncated":previews.len()>hunks.len()}));
        previous.insert(p.clone(), content.to_string());
        next.insert(p, output);
    }
    refusals.sort_by(|a, b| {
        a["path"]
            .as_str()
            .cmp(&b["path"].as_str())
            .then(a["code"].as_str().cmp(&b["code"].as_str()))
    });
    let bare = json!({"workspaceId":id(m),"query":input["query"],"replacement":replacement,"files":files,"refusals":refusals});
    let digest = sha256(crate::fs::json_stringify(&bare, false));
    let mut plan = bare;
    plan["fileCount"] = json!(files.len());
    plan["matchCount"] = json!(files
        .iter()
        .map(|f| f["matchCount"].as_u64().unwrap())
        .sum::<u64>());
    plan["selectedCount"] = json!(selections.len());
    plan["totalByteDelta"] = json!(files
        .iter()
        .map(|f| f["byteDelta"].as_i64().unwrap())
        .sum::<i64>());
    plan["planSha256"] = json!(digest);
    plan["generatedAt"] = json!(ctx.timestamp()?);
    Ok(Built { plan, previous, next })
}
fn replacement_preview(before: &str, after: &str) -> (String, String) {
    let bu = before.encode_utf16().collect::<Vec<_>>();
    let au = after.encode_utf16().collect::<Vec<_>>();
    let diff = bu.iter().zip(&au).take_while(|(a, b)| a == b).count();
    let mut start = diff.saturating_sub(80);
    let low = |u: u16| (0xdc00..=0xdfff).contains(&u);
    if bu.get(start).is_some_and(|u| low(*u)) || au.get(start).is_some_and(|u| low(*u)) {
        start = start.saturating_sub(1)
    }
    let clip = |u: &Vec<u16>| {
        if u.len() <= 240 {
            return String::from_utf16_lossy(u);
        }
        let prefix = if start > 0 { "…" } else { "" };
        let mut end = (start + 240 - usize::from(start > 0)).min(u.len());
        if end < u.len() {
            end -= 1
        }
        if u.get(end).is_some_and(|u| low(*u)) {
            end = end.saturating_sub(1)
        }
        format!(
            "{prefix}{}{}",
            String::from_utf16_lossy(&u[start.min(u.len())..end.max(start.min(u.len()))]),
            if end < u.len() { "…" } else { "" }
        )
    };
    (clip(&bu), clip(&au))
}
const UNBOUND: &str = "This undo point is not bound to a replace run.";
const NO_AFTER_STATE: &str = "The post-replace state for this run is no longer available; undo cannot be proven safe.";
const UNVERIFIED: &str = "The replacement was written but the resulting bytes did not verify; inspect the affected files.";
fn undo_unavailable(reason: &str) -> ProjectsError {
    let mut e = ProjectsError::new(409, "undo_receipt_unavailable", reason);
    e.details = Some(json!({"divergedPaths":[]}));
    e
}
pub fn plan(ctx: &ProjectsContext, m: &Value, body: &Value) -> ProjectsResult<Value> {
    Ok(build_plan(ctx, m, body)?.plan)
}
pub fn apply(ctx: &ProjectsContext, m: &Value, body: &Value) -> ProjectsResult<Value> {
    apply_receipt(ctx, m, body).map(Field::encode)
}

fn apply_receipt(ctx: &ProjectsContext, m: &Value, body: &Value) -> ProjectsResult<wire::Applied> {
    let built = build_plan(ctx, m, body)?;
    let plan = &built.plan;
    let root = ctx.root(m)?;
    let refused = |code: &str, reason: String| {
        let mut e = ProjectsError::new(
            if code == "verification_failed" {
                500
            } else {
                409
            },
            code,
            reason,
        );
        e.details = Some(json!({"plan":plan}));
        e
    };
    if body["expectedPlanSha256"] != plan["planSha256"] {
        return Err(refused("plan_changed","The workspace changed since this preview was built; review the new preview before applying.".into()));
    }
    let incomplete = || std::io::Error::from(std::io::ErrorKind::InvalidData);
    let failures = plan["refusals"].as_array().ok_or_else(incomplete)?.len();
    if failures > 0 {
        return Err(refused(
            "selection_refused",
            format!("{failures} selected file(s) cannot be replaced; nothing was written."),
        ));
    }
    let files = plan["files"].as_array().ok_or_else(incomplete)?;
    let changed = files
        .iter()
        .filter(|f| f["preimageSha256"] != f["postimageSha256"])
        .filter_map(|f| f["path"].as_str())
        .collect::<Vec<_>>();
    if changed.is_empty() {
        return Err(ProjectsError::new(
            400,
            "empty_replacement_set",
            "A replacement must change at least one file.",
        ));
    }
    let millis = chrono::DateTime::parse_from_rfc3339(&ctx.timestamp()?)
        .map_err(|_| incomplete())?
        .timestamp_millis();
    let run_id = format!(
        "cwsr_{}_{}",
        plan["planSha256"].as_str().and_then(|hash| hash.get(..24)).ok_or_else(incomplete)?,
        radix36(millis as u64)
    );
    let summary = format!(
        "Replaced {} {} of \"{}\" across {} {}.",
        plan["matchCount"],
        if plan["matchCount"] == 1 {
            "match"
        } else {
            "matches"
        },
        plan["query"].as_str().unwrap_or(""),
        files.len(),
        if files.len() == 1 { "file" } else { "files" }
    );
    let edits = files
        .iter()
        .map(|f| {
            let path = f["path"].as_str().ok_or_else(incomplete)?;
            let next = built.next.get(path).ok_or_else(incomplete)?;
            let before = f["preimageSha256"].as_str().map(str::to_string);
            Ok((path.to_string(), Some(next.clone()), before))
        })
        .collect::<ProjectsResult<_>>()?;
    // The way back is kept before the first file changes, and it is given to the
    // person also when something fails after the files changed.
    let point = |summary: &str, before: bool| {
        let states = changed.iter().map(|p| {
            let (old, new) = (built.previous.get(*p), built.next.get(*p));
            let (from, to) = if before { (None, old) } else { (old, new) };
            crate::snapshots::snapshot_file(p, from.map(String::as_str), to.map(String::as_str))
        });
        crate::snapshots::record(ctx, m, "file_operation", "user", summary, states.collect(), Some(&run_id))
    };
    let undo = point(&format!("Captured file state before search and replace run {run_id}."), true)?;
    let mut result = wire::Applied {
        ok: Success, run: run_id.clone(), snapshot: serde_json::from_value(undo["id"].clone())?,
        plan: wire::object(plan.clone())?, changed: changed.iter().copied().map(String::from).collect(),
        verified: None, created: None,
    };
    let current = |p: &str| -> ProjectsResult<String> {
        Ok(sha256(std::fs::read(crate::fs::checked_path(&root, p, false)?)?))
    };
    let written = (|| {
        let mutation = crate::files::apply_mutation_exact(
            ctx,
            m,
            "file_operation",
            &summary,
            edits,
            Some(&run_id),
            &format!("workspace search and replace {run_id}"),
        )?;
        let mut verified = vec![];
        for f in files {
            let p = f["path"].as_str().unwrap_or("");
            let actual = current(p)?;
            if mutation["mutationReceipt"]["verified"] != true || f["postimageSha256"] != actual {
                return Err(refused("verification_failed",UNVERIFIED.into()));
            }
            verified.push(wire::Verified { path: p.into(), hash: actual });
        }
        Ok((verified, serde_json::from_value::<String>(mutation["createdAt"].clone())?))
    })();
    match written {
        Ok((verified, created)) => {
            result.verified = Some(verified);
            result.created = Some(created);
            Ok(result)
        }
        Err(mut error) => {
            let replaced = files.iter().any(|f| {
                f["preimageSha256"] != f["postimageSha256"]
                    && current(f["path"].as_str().unwrap_or("")).is_ok_and(|now| f["postimageSha256"] == now)
            });
            // Undo compares the files with the state after the run, so it needs that one too.
            let has_after = || -> ProjectsResult<()> {
                let index = crate::snapshots::read_index(ctx, m)?;
                let mut points = index["snapshots"].as_array().into_iter().flatten();
                if !points.any(|s| s["turnId"] == run_id && s["id"] != undo["id"]) {
                    point(&summary, false)?;
                }
                Ok(())
            };
            if replaced && has_after().is_ok() {
                let mut details = error.details.take().unwrap_or_else(|| json!({}));
                details["result"] = result.encode();
                error.details = Some(details);
            }
            Err(error)
        }
    }
}
fn radix36(mut v: u64) -> String {
    if v == 0 {
        return "0".into();
    }
    let mut s = vec![];
    while v > 0 {
        s.push(b"0123456789abcdefghijklmnopqrstuvwxyz"[(v % 36) as usize] as char);
        v /= 36
    }
    s.iter().rev().collect()
}
pub fn handle(
    ctx: &ProjectsContext,
    m: &Value,
    method: &str,
    _tail: &str,
    q: &BTreeMap<String, String>,
    body: &Value,
) -> ProjectsResult<Value> {
    if q.get("expectedWorkspaceId")
        .is_some_and(|v| !v.trim().is_empty() && v.trim() != id(m).trim())
    {
        let mut e = ProjectsError::new(
            409,
            "workspace_authority_mismatch",
            "This request was made for a different workspace.",
        );
        e.details = Some(json!({"workspaceId":id(m)}));
        return Err(e);
    }
    if method == "POST" {
        validation::post(body)?;
    }
    match method {
        "GET" => Ok(wire::Find::write(wire::Search {
            ok: Success, workspace: id(m).into(), report: report(ctx, m, q)?,
        })),
        "POST" => match body["action"].as_str() {
            Some("plan") => Ok(wire::Replace::write(wire::Replacement::Plan(wire::Planned {
                ok: Success, workspace: id(m).into(), plan: wire::object(plan(ctx, m, body)?)?,
            }))),
            Some("apply") => Ok(wire::Replace::write(wire::Replacement::Apply(wire::Written {
                ok: Success, workspace: id(m).into(), result: apply_receipt(ctx, m, body)?,
            }))),
            Some("undo") => Ok(wire::Replace::write(wire::Replacement::Undo(wire::Restored {
                ok: Success, workspace: id(m).into(), result: wire::object(undo(ctx, m, body)?)?,
            }))),
            _ => Err(ProjectsError::new(
                400,
                "search_request_invalid",
                "Invalid search and replace request",
            )),
        },
        _ => Err(ProjectsError::new(
            405,
            "method_not_allowed",
            "Method not allowed",
        )),
    }
}

// Compare the actual literal search with Studio's check of a proposed hit.
// Unique delimiters give the document exactly one candidate, even on a miss.
#[cfg(test)]
#[test]
fn export_studio_literal_matches() {
    let fixed = [
        ("", "CAFÉ", "café", false, true),
        ("", "CAFÉ", "café", true, false),
        ("😀K", "Ⱥ", "ⱥ", false, true),
        ("Ⱥ😃", "K", "k", false, true),
        ("Å", "ΟΣ", "οσ", false, true),
        ("Å", "ΟΣ", "ος", false, false),
        ("k", "İ", "i", false, false),
        ("i", "é", "e\u{301}", false, false),
        ("e\u{301}", "𐐀", "𐐨", false, false),
        ("🚀", "𐐀", "𐐀", true, true),
        ("Ω", "ß", "ẞ", false, true),
        ("K", "a", "ab", false, false),
    ];
    let mut rows = Vec::new();
    let mut probe = |prefix: &str, text: &str, query: &str, case: bool, known: Option<bool>| {
        let hit = format!("«{text}»");
        let query = format!("«{query}»");
        let document = format!("{prefix}{hit}");
        let spans = matches(&document, &query, case, false, 1).expect("literal search");
        if let Some(expected) = known {
            assert_eq!(spans.len(), if expected { 1 } else { 0 }, "{text:?} / {query:?}");
        }
        let result: Vec<_> = spans.into_iter().map(|(start, end)| {
            (start, end, utf16(&document[..start]), utf16(&document[..end]), &document[start..end])
        }).collect();
        rows.push(json!([prefix, hit, query, case, result]));
    };
    for &(prefix, text, query, case, expected) in &fixed {
        probe(prefix, text, query, case, Some(expected));
    }
    let seed = 0x41c7_b93d_u32;
    let mut state = seed;
    let alphabet = ["K", "Ⱥ", "ẞ", "CAFÉ", "Ω", "Å", "İ", "Σ", "e\u{301}", "𐐀", "👩‍💻", "Ș"];
    let mut pick = || {
        state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        alphabet[(state >> 16) as usize % alphabet.len()]
    };
    for index in 0..160 {
        let prefix = format!("{index}:{}{}", pick(), pick());
        let text = format!("{}{}{}", pick(), pick(), pick());
        let query = match index % 4 {
            0 => text.clone(),
            1 => text.to_lowercase(),
            2 => format!("{text}x"),
            _ => text.to_uppercase(),
        };
        probe(&prefix, &text, &query, index % 5 == 0, None);
    }
    println!("\nCV_STUDIO_LITERAL_MATCHES {}", json!([seed, fixed.len(), rows]));
}
