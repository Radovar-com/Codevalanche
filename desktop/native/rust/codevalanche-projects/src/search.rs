#[path = "search_validation.rs"]
pub mod validation;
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
#[derive(Clone)]
pub struct InventoryFile {
    pub path: String,
    pub content: Option<String>,
    pub size: u64,
    pub skip: Option<&'static str>,
}
const FILE_LIMIT: u64 = 256 * 1024;
const INVENTORY_LIMIT: u64 = 64 * 1024 * 1024;
pub fn inventory_entries(
    root: &Path,
    candidates: Option<&BTreeSet<String>>,
) -> ProjectsResult<Vec<InventoryFile>> {
    collect_inventory(root, InventoryRead::Search(candidates))
}

/// Keep complete short texts from the binary check for this invocation.
/// Larger files without a skip reason are deferred to inventory_body.
pub fn tool_inventory(root: &Path) -> ProjectsResult<Vec<InventoryFile>> {
    collect_inventory(root, InventoryRead::Deferred(None))
}

#[derive(Clone, Copy)]
enum InventoryRead<'a> {
    Search(Option<&'a BTreeSet<String>>),
    Deferred(Option<&'a BTreeSet<String>>),
}

fn collect_inventory(root: &Path, mode: InventoryRead<'_>) -> ProjectsResult<Vec<InventoryFile>> {
    let mut files = vec![];
    let mut bytes = 0;
    inventory_walk(root, "", 0, mode, &mut bytes, &mut files)?;
    files.sort_by(|a, b| crate::recovery::locale_compare(&a.path, &b.path));
    Ok(files)
}
fn binary_extension(path: &str) -> bool {
    let ext = Path::new(path)
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    [
        "bin", "class", "dll", "dylib", "exe", "gif", "gz", "ico", "jar", "jpeg", "jpg", "mp3",
        "mp4", "otf", "pdf", "png", "so", "tar", "ttf", "wav", "webp", "woff", "woff2", "zip",
    ]
    .contains(&ext.as_str())
}

fn inventory_walk(
    root: &Path,
    parent: &str,
    depth: usize,
    mode: InventoryRead<'_>,
    total: &mut u64,
    out: &mut Vec<InventoryFile>,
) -> ProjectsResult<()> {
    use std::io::Read;
    crate::read_scope::check()?;
    let dir = if parent.is_empty() {
        root.to_path_buf()
    } else {
        crate::fs::checked_path(root, parent, false)?
    };
    let mut entries = Vec::new();
    for entry in std::fs::read_dir(dir)? {
        crate::read_scope::check()?;
        let entry = entry?;
        entries.push((entry.file_name().to_string_lossy().into_owned(), entry));
    }
    entries.sort_by(|a, b| crate::recovery::locale_compare(&a.0, &b.0));
    for (name, e) in entries {
        crate::read_scope::check()?;
        let path = if parent.is_empty() {
            name.clone()
        } else {
            format!("{parent}/{name}")
        };
        let kind = e.file_type()?;
        if kind.is_symlink() {
            continue;
        }
        if kind.is_dir() {
            if !crate::files::tree::generated(&name, parent) {
                inventory_walk(root, &path, depth + 1, mode, total, out)?
            }
            continue;
        }
        let target = crate::fs::checked_path(root, &path, false)?;
        let metadata = std::fs::metadata(&target)?;
        let size = metadata.len();
        let mut f = InventoryFile {
            path: path.clone(),
            content: None,
            size,
            skip: None,
        };
        if depth > 12 {
            f.skip = Some("depth_cap");
            out.push(f);
            continue;
        }
        if binary_extension(&path) || !metadata.is_file() {
            f.skip = Some("binary");
            out.push(f);
            continue;
        }
        let mut file = std::fs::File::open(&target)?;
        let mut sniff = Vec::with_capacity(size.min(1024) as usize + 1);
        file.by_ref().take(1024).read_to_end(&mut sniff)?;
        if sniff.contains(&0) {
            f.skip = Some("binary")
        } else if size > FILE_LIMIT {
            f.skip = Some("size_cap")
        } else if total.saturating_add(size) > INVENTORY_LIMIT {
            f.skip = Some("total_cap")
        } else {
            let selected = match mode {
                InventoryRead::Search(candidates) => candidates.is_none_or(|p| p.contains(&path)),
                InventoryRead::Deferred(candidates) => {
                    size <= 1024 && candidates.is_none_or(|p| p.contains(&path)) && readable(&path)
                }
            };
            if selected {
                let limit = FILE_LIMIT.min(INVENTORY_LIMIT - *total);
                sniff.reserve_exact((size as usize).saturating_sub(sniff.len()) + 1);
                read_inventory_tail(&mut file, &mut sniff, limit)?;
                f.size = sniff.len() as u64;
                if f.size > limit {
                    f.size = file.metadata()?.len().max(f.size);
                    f.skip = Some(if f.size > FILE_LIMIT { "size_cap" } else { "total_cap" });
                    out.push(f);
                    continue;
                }
                f.content = Some(String::from_utf8(sniff)
                    .unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned()));
            } else if matches!(mode, InventoryRead::Search(_)) {
                f.content = Some(String::new())
            }
            *total += f.size;
        }
        out.push(f)
    }
    Ok(())
}

fn read_inventory_tail(
    file: &mut impl std::io::Read,
    bytes: &mut Vec<u8>,
    limit: u64,
) -> std::io::Result<()> {
    use std::io::Read;
    let remaining = (limit + 1).saturating_sub(bytes.len() as u64);
    file.take(remaining).read_to_end(bytes)?;
    Ok(())
}

#[cfg(test)]
mod inventory_read_tests {
    use super::*;

    #[test]
    fn inventory_stops_at_the_smaller_remaining_limit_even_when_a_file_grows() {
        for limit in [1250, 262144] {
            let data = vec![b'x'; 512 * 1024];
            let mut reader = &data[1024..];
            let mut prefix = data[..1024].to_vec();
            read_inventory_tail(&mut reader, &mut prefix, limit).unwrap();
            assert_eq!(prefix.len(), limit as usize + 1);
            assert_eq!(reader.len(), data.len() - prefix.len());
        }
    }

    #[test]
    fn regular_inventory_reads_text_across_the_sniff_boundary() {
        let parent = std::env::var_os("FN1_TEST_ROOT").expect("synthetic projects fixture root");
        std::fs::create_dir_all(&parent).unwrap();
        let fixture = tempfile::tempdir_in(parent).unwrap();
        let root = fixture.path();
        let mut text = "a".repeat(1023);
        text.push('€');
        text.push_str(&"b".repeat(262144 - text.len()));
        std::fs::write(root.join("text.txt"), &text).unwrap();
        std::fs::write(root.join("binary.txt"), b"a\0b").unwrap();
        std::fs::write(root.join("empty.txt"), "").unwrap();
        std::fs::write(root.join("too-large.txt"), "a".repeat(262145)).unwrap();

        let files = inventory_entries(root, None).unwrap();
        let find = |name| files.iter().find(|f| f.path == name).unwrap();
        assert_eq!(find("text.txt").content.as_deref(), Some(text.as_str()));
        assert_eq!(find("empty.txt").content.as_deref(), Some(""));
        assert_eq!(find("binary.txt").skip, Some("binary"));
        assert_eq!(find("too-large.txt").skip, Some("size_cap"));

        let candidates = BTreeSet::from(["empty.txt".to_owned()]);
        let selected = inventory_entries(root, Some(&candidates)).unwrap();
        let skipped_text = selected.iter().find(|f| f.path == "text.txt").unwrap();
        assert_eq!(skipped_text.content.as_deref(), Some(""));
    }
}

/// Read a previously admitted text candidate. Re-resolve the path for this
/// access and charge at most its reservation plus the overflow sentinel.
/// A changed size or classification invalidates the selection.
pub fn inventory_body(root: &Path, file: &InventoryFile) -> ProjectsResult<String> {
    let path = crate::files::tree::readable(&file.path)?;
    let target = crate::fs::checked_path(root, &path, false)?;
    let changed = || std::io::Error::from(std::io::ErrorKind::InvalidData);
    if path != file.path || file.skip.is_some() || file.size > FILE_LIMIT || !std::fs::metadata(&target)?.is_file() {
        return Err(changed().into());
    }
    let mut handle = std::fs::File::open(target)?;
    let mut bytes = Vec::with_capacity(file.size as usize + 1);
    read_inventory_tail(&mut handle, &mut bytes, file.size)?;
    if bytes.len() as u64 != file.size || bytes[..bytes.len().min(1024)].contains(&0) {
        return Err(changed().into());
    }
    Ok(String::from_utf8(bytes)
        .unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned()))
}

pub fn inventory(root: &Path) -> ProjectsResult<BTreeMap<String, Vec<u8>>> {
    Ok(inventory_entries(root, None)?
        .into_iter()
        .filter_map(|f| f.content.map(|s| (f.path, s.into_bytes())))
        .collect())
}
fn candidates(
    root: &Path,
    request: &validation::GetOptions<'_>,
) -> ProjectsResult<BTreeSet<String>> {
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
    let expand = |patterns: &[String]| {
        patterns
            .iter()
            .flat_map(|p| {
                let p = p.trim_matches('/');
                if p.chars().any(|c| "*?[{".contains(c)) {
                    vec![p.to_string()]
                } else {
                    vec![p.to_string(), format!("{p}/**")]
                }
            })
            .collect::<Vec<_>>()
    };
    let found = find_candidate_paths_while(
        root,
        &report.catalog,
        &GrepNeedle::Literal {
            text: request.query.to_string(),
            case_insensitive: !request.case,
        },
        &expand(&request.includes),
        &expand(&request.excludes),
        request.whole,
        &limits,
        &active,
    )
    .map_err(|e| ProjectsError::new(500, "", e.to_string()))?;
    crate::read_scope::check()?;
    if found.truncated || report.catalog.truncated {
        return Err(ProjectsError::new(500,"","the Rust pre-pass hit a budget before it finished; a short candidate list would silently remove real matches from the report"));
    }
    if !found.errors.is_empty() || !report.errors.is_empty() {
        let errors = found
            .errors
            .iter()
            .chain(&report.errors)
            .collect::<Vec<_>>();
        return Err(ProjectsError::new(500,"",format!("the Rust pre-pass reported {} refusal(s) it cannot attribute to a named file, so its list is short by an unknown amount: {}",errors.len(),errors.iter().take(3).map(|s|s.as_str()).collect::<Vec<_>>().join("; "))));
    }
    Ok(found
        .paths
        .into_iter()
        .chain(found.unscanned.into_iter().map(|s| s.path))
        .collect())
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
            literal::is_whole_word(content, original.start, original.end)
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
    let candidates = candidates(dir.path(), &request).unwrap();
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
    let request = validation::options(q).map_err(invalid_get)?;
    let root = ctx.root(m)?;
    crate::read_scope::check()?;
    let paths = candidates(&root, &request)?;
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
    let mut truncation: Option<&str> = None;
    for file in inventory {
        crate::read_scope::check()?;
        let p = &file.path;
        if !readable(p) {
            continue;
        }
        let scoped = paths.contains(p);
        if let Some(reason) = file.skip {
            if request.unfiltered() || scoped {
                skipped.push(json!({"path":p,"reason":reason}));
            }
            continue;
        }
        if !scoped {
            continue;
        }
        scanned += 1;
        if count >= request.max_matches {
            if truncation.is_none() {
                truncation = Some("match_cap")
            }
            continue;
        }
        let content = match file.content {
            Some(body) => body,
            None => inventory_body(&root, &file)?,
        };
        let remaining = request.per_file.min(request.max_matches - count);
        let found = matches(&content, request.query, request.case, request.whole, remaining)?;
        if found.is_empty() {
            continue;
        }
        let truncated = found.len() > remaining;
        if truncated && truncation.is_none() {
            truncation = Some(if remaining >= request.per_file {
                "file_match_cap"
            } else {
                "match_cap"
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
            results.push(json!({"byteStart":start,"byteEnd":end,"startOffset":offset,"endOffset":end_offset,"lineNumber":line,"columnNumber":column,"matchText":&content[start..end],"matchId":format!("{p}:{offset}"),"linePreview":line_preview,"previewMatchStart":preview_start,"previewMatchEnd":preview_end}));
        }
        count += results.len();
        files.push(json!({"path":p,"contentSha256":sha256(content.as_bytes()),"sizeBytes":file.size,"matchCount":results.len(),"matches":results,"truncated":truncated}));
    }
    Ok(
        json!({"workspaceId":id(m),"query":request.query,"caseSensitive":request.case,"wholeWord":request.whole,"includePatterns":request.includes,"excludePatterns":request.excludes,"files":files,"fileCount":files.len(),"matchCount":count,"scannedFileCount":scanned,"truncated":truncation.is_some(),"truncationReason":truncation,"skippedFiles":skipped,"generatedAt":ctx.timestamp()?}),
    )
}
struct Built {
    plan: Value,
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
    Ok(Built { plan, next })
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
pub fn plan(ctx: &ProjectsContext, m: &Value, body: &Value) -> ProjectsResult<Value> {
    Ok(build_plan(ctx, m, body)?.plan)
}
pub fn apply(ctx: &ProjectsContext, m: &Value, body: &Value) -> ProjectsResult<Value> {
    let built = build_plan(ctx, m, body)?;
    let plan = built.plan;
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
    let failures = plan["refusals"].as_array().unwrap().len();
    if failures > 0 {
        return Err(refused(
            "selection_refused",
            format!("{failures} selected file(s) cannot be replaced; nothing was written."),
        ));
    }
    let files = plan["files"].as_array().unwrap();
    if files.is_empty() {
        return Err(ProjectsError::new(
            400,
            "empty_replacement_set",
            "A replacement must change at least one file.",
        ));
    }
    let millis = chrono::DateTime::parse_from_rfc3339(&ctx.timestamp()?)
        .unwrap()
        .timestamp_millis();
    let run_id = format!(
        "cwsr_{}_{}",
        &plan["planSha256"].as_str().unwrap()[..24],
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
            (
                f["path"].as_str().unwrap().to_string(),
                Some(built.next[f["path"].as_str().unwrap()].clone()),
                f["preimageSha256"].as_str().map(str::to_string),
            )
        })
        .collect();
    let mutation = crate::files::apply_mutation_with_label(
        ctx,
        m,
        "file_operation",
        &summary,
        edits,
        Some(&run_id),
        &format!("workspace search and replace {run_id}"),
        false,
    )?;
    if mutation["mutationReceipt"]["verified"] != true {
        return Err(refused("verification_failed","The replacement was written but the resulting bytes did not verify; inspect the affected files.".into()));
    }
    let root = ctx.root(m)?;
    let mut verified = vec![];
    for f in files {
        let p = f["path"].as_str().unwrap();
        let actual = sha256(std::fs::read(crate::fs::checked_path(&root, p, false)?)?);
        if f["postimageSha256"] != actual {
            return Err(refused("verification_failed","The replacement was written but the resulting bytes did not verify; inspect the affected files.".into()));
        }
        verified.push(json!({"path":p,"contentSha256":actual}));
    }
    let undo = crate::snapshots::record(
        ctx,
        &mutation["workspace"],
        "file_operation",
        "user",
        &format!("Captured file state before search and replace run {run_id}."),
        mutation["preimageReceipt"]["files"]
            .as_array()
            .cloned()
            .unwrap_or_default(),
        Some(&run_id),
    )?;
    Ok(
        json!({"ok":true,"runId":run_id,"undoSnapshotId":undo["id"],"plan":plan,"changedPaths":files.iter().map(|f|f["path"].clone()).collect::<Vec<_>>(),"verifiedFiles":verified,"createdAt":mutation["createdAt"]}),
    )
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
pub fn undo(ctx: &ProjectsContext, m: &Value, body: &Value) -> ProjectsResult<Value> {
    let sid = body["undoSnapshotId"].as_str().unwrap_or("");
    let detail = crate::snapshots::read_detail(ctx, m, sid, true)?;
    let fail = |code: &str, reason: String, paths: Vec<String>| {
        let mut e = ProjectsError::new(409, code, reason);
        e.details = Some(json!({"divergedPaths":paths}));
        e
    };
    let run = detail["turnId"].as_str().ok_or_else(|| {
        fail(
            "undo_receipt_unavailable",
            "This undo point is not bound to a replace run.".into(),
            vec![],
        )
    })?;
    let index = crate::snapshots::read_index(ctx, m)?;
    let posts = index["snapshots"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|s| s["turnId"] == run && s["id"] != sid)
        .collect::<Vec<_>>();
    if posts.len() != 1 {
        return Err(fail("undo_receipt_unavailable","The post-replace state for this run is no longer available; undo cannot be proven safe.".into(),vec![]));
    }
    let post = crate::snapshots::read_detail(ctx, m, posts[0]["id"].as_str().unwrap(), true)?;
    let root = ctx.root(m)?;
    let mut diverged = vec![];
    let mut conflicts = vec![];
    for f in detail["files"].as_array().unwrap() {
        let p = f["path"].as_str().unwrap();
        let current = std::fs::read_to_string(crate::fs::checked_path(&root, p, false)?).ok();
        let expected_post = post["files"]
            .as_array()
            .unwrap()
            .iter()
            .find(|v| v["path"] == p)
            .and_then(|v| v["content"].as_str());
        if current.as_deref() != expected_post {
            diverged.push(p.to_string())
        }
        if current.as_deref() != f["content"].as_str() {
            conflicts.push(json!({"path":p,"expectedCurrentContentSha256":current.as_ref().map(sha256).unwrap_or("absent".into())}));
        }
    }
    if !diverged.is_empty() && body["acknowledgeExternalChanges"] != true {
        return Err(fail(
            "undo_stale",
            format!(
                "{} file(s) changed after this replace; undo was refused.",
                diverged.len()
            ),
            diverged,
        ));
    }
    conflicts.sort_by(|a, b| a["path"].as_str().cmp(&b["path"].as_str()));
    let authority = json!({"kind":"reviewed_snapshot_conflicts","workspaceId":id(m),"snapshotId":sid,"snapshotDetailSha256":crate::snapshots::detail_hash(&detail),"conflicts":conflicts});
    let result = crate::snapshots::restore(ctx, m, sid, Some(&authority))?;
    Ok(
        json!({"ok":true,"undoSnapshotId":sid,"restoredPaths":result["fileChanges"].as_array().unwrap().iter().map(|f|f["path"].clone()).collect::<Vec<_>>(),"createdAt":result["createdAt"]}),
    )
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
        "GET" => Ok(json!({"ok":true,"workspaceId":id(m),"report":search(ctx,m,q)?})),
        "POST" => match body["action"].as_str() {
            Some("plan") => Ok(json!({"ok":true,"workspaceId":id(m),"plan":plan(ctx,m,body)?})),
            Some("apply") => Ok(json!({"ok":true,"workspaceId":id(m),"result":apply(ctx,m,body)?})),
            Some("undo") => Ok(json!({"ok":true,"workspaceId":id(m),"result":undo(ctx,m,body)?})),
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
