//! Run-events query (`desktop/bridge/run-events-query.mjs`): an explicit
//! version opt-in; bridge transport knobs (`wait`, `since`) never travel upstream.

use crate::policy::js::{encode_query, parse_path, utf16_len, Query};
use crate::policy::RouteRefusal;

/// A validated run-events read.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PageRead {
    /// A legacy read: no `pageVersion`, the whole list as before.
    Unpaged,
    /// `?afterSeq=&pageVersion=1&pageSize=&projection=control`.
    Page { query: String, after_seq: u64, page_size: u64 },
    /// `/events/detail?pageVersion=1&seq=&offset=&journalLogId=`.
    Detail { query: String, seq: u64, offset: u64, journal_log_id: Option<String> },
}

impl PageRead {
    pub fn is_paged(&self) -> bool {
        !matches!(self, PageRead::Unpaged)
    }
    /// The rebuilt upstream query.
    pub fn query(&self) -> &str {
        match self {
            PageRead::Unpaged => "",
            PageRead::Page { query, .. } | PageRead::Detail { query, .. } => query,
        }
    }
}

/// `^(0|[1-9][0-9]*)$` and a safe integer.
pub fn cursor(raw: Option<&str>) -> Option<u64> {
    let raw = raw?;
    let canonical = raw == "0" || (!raw.is_empty() && !raw.starts_with('0') && raw.bytes().all(|b| b.is_ascii_digit()));
    if !canonical {
        return None;
    }
    raw.parse::<u64>().ok().filter(|n| *n <= 9_007_199_254_740_991)
}

fn refusal(reason: &str) -> RouteRefusal {
    RouteRefusal {
        status: 400,
        reason: reason.to_owned(),
        supported_page_versions: (reason == "page_version_unsupported").then(|| vec![1]),
    }
}

/// `readRunEventsQuery(query, detail, upstream)`.
pub fn read_run_events_query(query: &Query, detail: bool, upstream: bool) -> Result<PageRead, RouteRefusal> {
    if !detail && !query.has("pageVersion") {
        return Ok(PageRead::Unpaged);
    }
    let allowed: &[&str] = if detail {
        &["pageVersion", "seq", "offset", "journalLogId"]
    } else if upstream {
        &["afterSeq", "pageVersion", "pageSize", "projection"]
    } else {
        &["afterSeq", "pageVersion", "pageSize", "projection", "wait", "since"]
    };
    for key in query.keys() {
        if !allowed.contains(&key) || query.get_all(key) != 1 {
            return Err(refusal("page_query_invalid"));
        }
    }
    if query.get("pageVersion") != Some("1") {
        return Err(refusal("page_version_unsupported"));
    }
    if detail {
        let Some(seq) = cursor(query.get("seq")).filter(|seq| *seq >= 1) else { return Err(refusal("detail_seq_invalid")) };
        let Some(offset) = cursor(query.get("offset")) else { return Err(refusal("detail_offset_invalid")) };
        let journal = query.get("journalLogId");
        if let Some(journal) = journal {
            let len = utf16_len(journal);
            if !(1..=512).contains(&len) || journal.chars().any(crate::policy::js::is_control) {
                return Err(refusal("detail_journal_invalid"));
            }
        }
        let seq_text = seq.to_string();
        let offset_text = offset.to_string();
        let mut pairs = vec![("pageVersion", "1"), ("seq", seq_text.as_str()), ("offset", offset_text.as_str())];
        if let Some(journal) = journal {
            pairs.push(("journalLogId", journal));
        }
        return Ok(PageRead::Detail { query: encode_query(pairs), seq, offset, journal_log_id: journal.map(str::to_owned) });
    }
    if !query.has("afterSeq") {
        return Err(refusal("page_requires_after_seq"));
    }
    let Some(after_seq) = cursor(query.get("afterSeq")) else { return Err(refusal("after_seq_invalid")) };
    let raw_size = query.get("pageSize").unwrap_or("128");
    let Some(page_size) = cursor(Some(raw_size)).filter(|size| (1..=128).contains(size)) else { return Err(refusal("page_size_invalid")) };
    if query.has("projection") && query.get("projection") != Some("control") {
        return Err(refusal("projection_invalid"));
    }
    if query.has("since") && (cursor(query.get("since")).is_none() || query.get("since") != query.get("afterSeq")) {
        return Err(refusal("page_since_invalid"));
    }
    if query.has("wait") && cursor(query.get("wait")).is_none() {
        return Err(refusal("page_wait_invalid"));
    }
    let after_text = after_seq.to_string();
    let size_text = page_size.to_string();
    let mut pairs = vec![("afterSeq", after_text.as_str()), ("pageVersion", "1"), ("pageSize", size_text.as_str())];
    if query.has("projection") {
        pairs.push(("projection", "control"));
    }
    Ok(PageRead::Page { query: encode_query(pairs), after_seq, page_size })
}

/// `isRunEventsUpstreamAllowed(path)`.
pub fn is_run_events_upstream_allowed(path: &str) -> bool {
    let Some(parsed) = parse_path(path) else { return false };
    if path != format!("{}{}", parsed.pathname, parsed.search) {
        return false;
    }
    let Some(rest) = parsed.pathname.strip_prefix("/api/codevalanche-desktop/agent/runs/") else { return false };
    let (run, detail) = if let Some(run) = rest.strip_suffix("/events/detail") {
        (run, true)
    } else if let Some(run) = rest.strip_suffix("/events") {
        (run, false)
    } else {
        return false;
    };
    if !crate::policy::contracts::run_id(run) {
        return false;
    }
    match read_run_events_query(&parsed.query, detail, true) {
        Ok(read) => read.is_paged() || parsed.search.is_empty(),
        Err(_) => false,
    }
}
