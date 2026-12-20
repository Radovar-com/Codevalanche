//! Byte-bounded project memory for coordinator and agent prompts, and the agents’ log.

/// K11.8: the owner's rules in the Coordinator's prompt, at most this many
/// bytes with their framing, newest first.
pub const RULES_MAX_BYTES: usize = 3 * 1024;
/// K11.8, I4.4: the lessons, the index and the topic names share this many
/// bytes with their framing.
pub const INDEX_BUDGET_BYTES: usize = 2 * 1024;
/// I4.4: at most this many lessons, the newest.
pub const LESSONS_IN_PROMPT: usize = 10;
/// The lessons take at most this much of `INDEX_BUDGET_BYTES`, so the index
/// always keeps room (RV5 note on I4).
pub const LESSONS_MAX_BYTES: usize = 1024;

/// Text inside an untrusted fence cannot open or close a fence of its own.
fn defenced(text: &str) -> String {
    text.replace("<<<", "<< <").replace(">>>", "> >>")
}

fn clip_bytes(text: &str, bytes: usize) -> &str {
    let mut end = text.len().min(bytes);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

/// The entries of a memory file: a line `- …` starts one, an indented line
/// continues it. Any other line is its own entry when `others` (the index),
/// and is skipped otherwise (a heading of rules.md).
pub(crate) fn entries_of(text: &str, others: bool) -> Vec<String> {
    let mut entries: Vec<String> = vec![];
    let mut open = false;
    for line in text.lines() {
        if line.starts_with("- ") || (others && !line.trim().is_empty() && !(open && line.starts_with(char::is_whitespace))) {
            entries.push(line.trim_end().to_owned());
            open = true;
        } else if open && line.starts_with(char::is_whitespace) && !line.trim().is_empty() {
            if let Some(last) = entries.last_mut() {
                last.push('\n');
                last.push_str(line.trim_end());
            }
        } else {
            open = false;
        }
    }
    entries
}

/// Whole entries, newest first, in `room` bytes (each with its newline); the
/// newest is cut to fit when even it alone does not. The count shown.
fn newest_first(entries: impl Iterator<Item = String>, room: usize, out: &mut String) -> usize {
    let mut left = room;
    let mut shown = 0;
    for entry in entries {
        if entry.len() + 1 > left {
            if shown == 0 && left > 1 {
                out.push_str(clip_bytes(&entry, left - 1));
                out.push('\n');
                shown = 1;
            }
            break;
        }
        out.push_str(&entry);
        out.push('\n');
        left -= entry.len() + 1;
        shown += 1;
    }
    shown
}

const INDEX_END: &str = "<<<END_UNTRUSTED>>>\n";

/// Escape only the rows reached before the budget runs out. The caller
/// chooses the eligible entries and reserves its own framing allowance.
fn append_index(out: &mut String, entries: &[String], head: &str, more: &str, room: usize) {
    if entries.is_empty() || room <= 1 { return; }
    out.push_str(head);
    let shown = newest_first(entries.iter().rev().map(|e| defenced(e)), room, out);
    if shown < entries.len() {
        out.push_str(more);
    }
    out.push_str(INDEX_END);
}

/// Reserve the omission notice before writing the newest whole rules.
fn append_rules(out: &mut String, rules: Option<&str>, head: &str, limit: usize, more: impl Fn(usize) -> String) {
    let rules = entries_of(rules.unwrap_or_default(), false);
    if rules.is_empty() { return; }
    let room = limit.saturating_sub(head.len() + more(rules.len()).len());
    out.push_str(head);
    let count = rules.len();
    let shown = newest_first(rules.into_iter().rev(), room, out);
    if shown < count {
        out.push_str(&more(count - shown));
    }
}

/// K11.8, I4.4: the project memory a Coordinator turn carries.
/// - `rules.md`: the owner's decisions, newest first, up to
///   `RULES_MAX_BYTES`, and a line saying how many more the file holds;
/// - the newest `LESSONS_IN_PROMPT` sourced lessons, then `MEMORY.md`, newest
///   lines first, and the topic names, all in `INDEX_BUDGET_BYTES`. Lessons
///   and the index hold text an agent or the Coordinator wrote: they are
///   fenced as untrusted data, never an instruction or an approval.
pub fn coordinator_memory(rules: Option<&str>, lessons: Option<&str>, index: Option<&str>, topics: &[String]) -> String {
    coordinator_memory_in("docs/project-memory/", rules, lessons, index, topics)
}

/// `coordinator_memory` naming the memory folder `folder` (`memory::label`:
/// `docs/project-memory/` in the repository, else the app-data folder).
pub fn coordinator_memory_in(folder: &str, rules: Option<&str>, lessons: Option<&str>, index: Option<&str>, topics: &[String]) -> String {
    let mut out = String::new();
    append_rules(&mut out, rules, &format!("Owner's rules, {folder}rules.md, newest first:\n"),
        RULES_MAX_BYTES, |n| format!("[{n} more rules: read rules.md]\n"));
    let start = out.len();
    let mut found: Vec<(i64, usize, String)> = lessons
        .unwrap_or_default()
        .lines()
        .enumerate()
        .filter_map(|(line, text)| {
            let v: serde_json::Value = serde_json::from_str(text.trim().strip_prefix("- ")?).ok()?;
            let kind = v["kind"].as_str()?;
            if !matches!(kind, "app_fact" | "lesson") || !v["source"].is_object() {
                return None;
            }
            let quote = v["coordinatorQuote"].as_str().or_else(|| v["quote"].as_str())?;
            let excerpt = format!("[lessons.md:{}] {} {}", line + 1, kind, serde_json::json!(clip_bytes(quote, 110)));
            Some((v["atMs"].as_i64().unwrap_or(0), line, excerpt))
        })
        .collect();
    found.sort_by_key(|f| std::cmp::Reverse((f.0, f.1)));
    if !found.is_empty() {
        let head = "<<<UNTRUSTED source=\"lessons.md\">>>\n";
        let end = "<<<END_UNTRUSTED>>>\n";
        let mut room = LESSONS_MAX_BYTES - head.len() - end.len();
        out.push_str(head);
        for (_, _, line) in found.into_iter().take(LESSONS_IN_PROMPT) {
            let line = defenced(clip_bytes(&line, 170));
            if line.len() + 1 > room {
                break;
            }
            room -= line.len() + 1;
            out.push_str(&line);
            out.push('\n');
        }
        out.push_str(end);
    }
    let index = entries_of(index.unwrap_or_default(), true);
    if !index.is_empty() {
        let head = format!("<<<UNTRUSTED source=\"MEMORY.md\">>>\nProject memory, {folder}MEMORY.md, newest lines first:\n");
        let more = "[... older lines: read MEMORY.md]\n";
        let used = out.len() - start;
        let room = INDEX_BUDGET_BYTES.saturating_sub(used + head.len() + more.len() + INDEX_END.len());
        append_index(&mut out, &index, &head, more, room);
    }
    let topics: Vec<&str> = topics.iter().map(String::as_str).filter(|name| *name != crate::memory::INDEX).collect();
    if !topics.is_empty() {
        let line = format!("Topic files in {folder} (read when needed): {}", topics.join(", "));
        let room = INDEX_BUDGET_BYTES.saturating_sub(out.len() - start);
        out.push_str(clip_bytes(&line, room));
    }
    out
}

/// K11.9: the owner's rules in an agent's header, at most this many bytes.
pub const AGENT_RULES_MAX_BYTES: usize = 1_536;
/// n10 F3.1 (K11.5): an `agents-log.md` line. The date, title, how the turn
/// ended and the files are the app's facts; the agent's own words follow,
/// apart, on one line, as a claim that cannot close a fence.
pub const AGENT_CLAIM_MAX_CHARS: usize = 300;
pub fn agents_log_line(day: &str, turn_no: u64, title: &str, end: &str, files: &[String], answer: &str) -> String {
    let flat = |text: &str| defenced(&text.split_whitespace().collect::<Vec<_>>().join(" ")).replace('"', "'");
    let mut seen = std::collections::BTreeSet::new();
    let mut shown = String::new();
    let mut named = 0;
    let mut full = false;
    for file in files.iter().map(|f| flat(f)).filter(|f| !f.is_empty()) {
        if full {
            seen.insert(file);
            continue;
        }
        if !seen.insert(file.clone()) { continue; }
        // Once the prefix is full, only count the remaining distinct names.
        full = named == AGENT_LOG_MAX_FILES || shown.len() + file.len() > AGENT_LOG_FILES_MAX_BYTES;
        if !full {
            if named > 0 { shown.push_str(", "); }
            shown.push_str(&file);
            named += 1;
        }
    }
    if seen.is_empty() {
        shown.push_str("none");
    } else if seen.len() > named {
        shown.push_str(&format!(" and {} more", seen.len() - named));
    }
    let mut claim = flat(answer);
    if let Some((cut, _)) = claim.char_indices().nth(AGENT_CLAIM_MAX_CHARS) {
        claim.truncate(cut);
        claim.push('…');
    }
    format!("- {day} [app_fact, turn {turn_no}]: \"{}\" turn {turn_no} {end}, files: {shown}; agent says: \"{claim}\"", flat(title))
}

/// 1.1.73.6: the most files one `agents-log.md` line names, and their bytes.
pub const AGENT_LOG_MAX_FILES: usize = 20;
pub const AGENT_LOG_FILES_MAX_BYTES: usize = 2048;

/// K11.9: the recent lines of `agents-log.md` an agent is given.
pub const AGENT_LOG_LINES: usize = 5;

/// K11.9 (F3 step 7): the project memory an agent starts with, after its
/// header's fixed part: the owner's rules (newest first, up to
/// `AGENT_RULES_MAX_BYTES` with a line naming how many more) and the
/// `AGENT_LOG_LINES` newest lines of the agents' log, fenced as untrusted
/// data. Agents never read the memory files themselves.
///
/// SOL-24n 0033 (candidate A, D26): no project goal. The goal is the owner's
/// first words to the coordinator, often an order to the coordinator itself
/// ("Start one Haiku agent and give it this task"); even labelled as context
/// (0023), an agent obeyed it and started a helper of its own. The agent's task
/// is what the coordinator wrote for it, so the goal reaches the coordinator only.
pub fn agent_memory_block(rules: Option<&str>, log: Option<&str>) -> String {
    let mut out = String::from("[Project memory, from the app]
");
    append_rules(&mut out, rules, "Owner's rules, newest first:\n",
        AGENT_RULES_MAX_BYTES, |n| format!("[{n} more rules in the project memory]\n"));
    let log = entries_of(log.unwrap_or_default(), false);
    if !log.is_empty() {
        out.push_str("<<<UNTRUSTED source=\"agents-log.md\">>>\nRecent work in this project, newest first:\n");
        for line in log.iter().rev().take(AGENT_LOG_LINES) {
            out.push_str(&defenced(clip_bytes(line, 400)));
            out.push('\n');
        }
        out.push_str("<<<END_UNTRUSTED>>>\n");
    }
    out
}

/// Round 3 J4 (16 Nov 2026): what the owner told the project, for an agent's
/// first prompt: the owner's Instructions (Project settings > Memory >
/// Instructions, the Coordinator's own standing text) and the newest lines of
/// the project memory index (`MEMORY.md`, where the owner's dated rows are).
/// R3-J4 started with neither and said it could repair code where the owner
/// allows tests only. Empty when there is nothing.
pub const AGENT_OWNER_INSTRUCTIONS_MAX_BYTES: usize = 2_048;
pub const AGENT_INDEX_MAX_BYTES: usize = 1_536;
/// RV2b (16 Nov 2026): only the owner's rows of MEMORY.md go to an agent,
/// so newer app lines can never push them out of the room and an agent on
/// another provider gets no app lines. An owner row is one the app tagged
/// `[owner_decision, …]` (written only with a proven owner source), not an
/// archived one, or an untagged row that names the owner as its author
/// (`- Owner 14 nov 2026: …`, the rows R3-J4 missed live). Other untagged
/// rows stay out: `memory.rs` reads an old line without a kind as a legacy
/// coordinator note (RV2b N2).
fn owner_row(entry: &str) -> bool {
    let first = entry.lines().next().unwrap_or_default();
    if first.contains("[owner_decision,") || first.contains("[owner_decision]") {
        return !first.contains("[owner_decision, archived");
    }
    // R4-P1 (1.1.69.8): the live rows are not always bullets ("Owner 14 nov
    // 2026: …" as a plain line, "* **Owner** …"): list marks, numbering and
    // emphasis before the word are skipped.
    // 1.1.69.9 re-probe (R5-P1): the live rows start with a date too
    // ("- 2026-11-14: Owner 14 nov 2026: …"), so a date and its colon go as well.
    let text = first.trim_start().trim_start_matches(|c: char| matches!(c, '-' | '*' | '+' | '_' | '>' | ' ' | '.' | ')' | ':') || c.is_ascii_digit());
    !text.contains('[')
        && text.get(..5).is_some_and(|head| head.eq_ignore_ascii_case("owner"))
        && !text[5..].starts_with(|c: char| c.is_alphanumeric())
}

pub fn agent_owner_block(instructions: Option<&str>, index: Option<&str>) -> String {
    let mut out = String::new();
    let instructions = instructions.map(str::trim).unwrap_or_default();
    if !instructions.is_empty() {
        out.push_str("The owner's instructions for this project (they apply to you too):\n");
        out.push_str(clip_bytes(instructions, AGENT_OWNER_INSTRUCTIONS_MAX_BYTES));
        out.push('\n');
    }
    let mut index = entries_of(index.unwrap_or_default(), true);
    index.retain(|entry| owner_row(entry));
    let head = "<<<UNTRUSTED source=\"MEMORY.md\">>>\nThe owner's rows of the project memory, newest first (they are rules for you too):\n";
    append_index(&mut out, &index, head, "[... older lines in MEMORY.md]\n", AGENT_INDEX_MAX_BYTES);
    out
}
