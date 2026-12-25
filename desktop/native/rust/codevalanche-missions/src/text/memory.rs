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

/// The first line of an entry with words of its own, short, for a list on screen.
fn excerpt_line(entry: &str) -> String {
    let line = entry.lines().find(|line| !line.starts_with("```") && !line.starts_with("~~~")).unwrap_or_default().trim_start_matches("- ");
    match line.char_indices().nth(160) {
        Some((end, _)) => format!("{}…", &line[..end]),
        None => line.to_owned(),
    }
}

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

/// `text` in `bytes`, the "…" that says it was cut included.
fn shortened(text: &str, bytes: usize) -> std::borrow::Cow<'_, str> {
    if text.len() <= bytes { text.into() } else { format!("{}…", clip_bytes(text, bytes.saturating_sub("…".len()))).into() }
}

/// The entries of a memory file: a line `- …` starts one, an indented line
/// continues it. Any other line is its own entry when `others` (the index),
/// and is skipped otherwise (a heading). The owner's rules: `rules_of`.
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
/// newest is cut to fit, and says so with "…", when even it alone does not.
/// The count shown, and whether that one was cut.
fn newest_first(entries: impl Iterator<Item = String>, room: usize, out: &mut String) -> (usize, bool) {
    let mut left = room;
    let mut shown = 0;
    for entry in entries {
        if entry.len() + 1 > left {
            if shown == 0 && left > "…\n".len() {
                out.push_str(clip_bytes(&entry, left - "…\n".len()));
                out.push_str("…\n");
                return (1, true);
            }
            break;
        }
        out.push_str(&entry);
        out.push('\n');
        left -= entry.len() + 1;
        shown += 1;
    }
    (shown, false)
}

/// What a Coordinator turn is told of the memory files (`names`) that are there
/// and could not be read.
pub(crate) fn memory_unread(folder: &str, names: &[&str]) -> String {
    if names.is_empty() { return String::new(); }
    let rules = if names.contains(&"rules.md") {
        " The owner may have rules you do not know now: tell them, and ask before you do anything a rule could forbid."
    } else { "" };
    format!("[Could not be read now in {folder}: {}. Not empty, only unread.{rules}]\n", names.join(", "))
}

/// The topic names keep at least this much of `INDEX_BUDGET_BYTES`: a long
/// index left no room for them, and the Coordinator never heard of the files.
const TOPICS_KEPT_BYTES: usize = 400;

const INDEX_END: &str = "<<<END_UNTRUSTED>>>\n";

/// Escape only the rows reached before the budget runs out. The caller
/// chooses the eligible entries and reserves its own framing allowance.
fn append_index(out: &mut String, entries: &[String], head: &str, more: &str, room: usize) -> (usize, bool) {
    if entries.is_empty() || room <= 1 { return (0, false); }
    out.push_str(head);
    let (shown, cut) = newest_first(entries.iter().rev().map(|e| defenced(e)), room, out);
    if shown < entries.len() {
        out.push_str(more);
    }
    out.push_str(INDEX_END);
    (shown, cut)
}

/// Reserve the omission notice before writing the newest whole rules. `more`
/// says how many are left out and whether the one shown lost its end; the
/// notice of a cut rule is never longer than the one reserved.
fn append_rules(out: &mut String, rules: &[String], head: &str, limit: usize, more: impl Fn(usize, bool) -> String) -> (usize, bool) {
    if rules.is_empty() { return (0, false); }
    let room = limit.saturating_sub(head.len() + more(rules.len(), false).len());
    out.push_str(head);
    let count = rules.len();
    let (shown, cut) = newest_first(rules.iter().rev().cloned(), room, out);
    if cut || shown < count {
        out.push_str(&more(count - shown, cut));
    }
    (shown, cut)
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
    append_rules(&mut out, &super::rules::rules_of(rules.unwrap_or_default()), &format!("Owner's rules, {folder}rules.md, newest first:\n"),
        RULES_MAX_BYTES, |n, cut| match (n, cut) {
            (0, true) => "[cut here: read rules.md]\n".into(),
            (n, true) => format!("[cut; {n} more: read rules.md]\n"),
            (n, false) => format!("[{n} more rules: read rules.md]\n"),
        });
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
    let topics: Vec<&str> = topics.iter().map(String::as_str).filter(|name| *name != crate::memory::INDEX).collect();
    let topics_head = format!("Topic files in {folder} (read when needed): ");
    let topics_room = if topics.is_empty() { 0 } else { topics_head.len() + topics.join(", ").len().min(TOPICS_KEPT_BYTES) };
    let index = entries_of(index.unwrap_or_default(), true);
    if !index.is_empty() {
        let head = format!("<<<UNTRUSTED source=\"MEMORY.md\">>>\nProject memory, {folder}MEMORY.md, newest lines first:\n");
        let more = "[... older lines: read MEMORY.md]\n";
        let used = out.len() - start;
        let room = INDEX_BUDGET_BYTES.saturating_sub(used + head.len() + more.len() + INDEX_END.len() + topics_room);
        append_index(&mut out, &index, &head, more, room);
    }
    if !topics.is_empty() {
        let more = |n: usize| if n == 0 { String::new() } else { format!(" [and {n} more: list that folder]") };
        let mut room = INDEX_BUDGET_BYTES.saturating_sub(out.len() - start + topics_head.len());
        out.push_str(&topics_head);
        for (i, name) in topics.iter().enumerate() {
            let name = if i == 0 { (*name).to_owned() } else { format!(", {name}") };
            if name.len() + more(topics.len() - i - 1).len() > room {
                out.push_str(&more(topics.len() - i));
                break;
            }
            room -= name.len();
            out.push_str(&name);
        }
    }
    out
}

/// K11.9: the owner's rules an agent starts with, at most this many bytes.
/// F08 (23 Dec 2026): 1,536 bytes held a dozen rules and an agent has no way
/// to read the rest, so an older rule was simply not known to it. The room is
/// now what a long-lived project fills; past it the agent is told how many are
/// missing and what to do about them, and the owner sees which ones. One rule
/// is never sent without its end: one longer than this holds the start
/// (`start_memory`).
pub const AGENT_RULES_MAX_BYTES: usize = 32 * 1024;

/// F08: one part of the project's memory as it was put in an agent's first
/// message. `bytes` counts what was sent, the app's own framing included.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MemoryPart {
    pub kind: &'static str,
    /// Of exactly what was read, so a later change can be told.
    pub version: String,
    pub bytes: usize,
    /// `None`: always sent whole.
    pub limit: Option<usize>,
    pub included: usize,
    pub total: usize,
    /// The only entry there was room for, or a long line of the log, did not fit whole.
    pub cut: bool,
    /// The start of the entries left out, newest first, at most `OMITTED_SHOWN`.
    pub omitted: Vec<String>,
    /// Entries that never go to an agent (the index: not the owner's, or
    /// archived): how many, and the start of the newest, as `omitted`.
    pub withheld: usize,
    pub withheld_shown: Vec<String>,
}
pub const OMITTED_SHOWN: usize = 20;

/// The start of the newest entries after the first `skipped`.
fn excerpts(entries: &[String], skipped: usize) -> Vec<String> {
    entries.iter().rev().skip(skipped).take(OMITTED_SHOWN).map(|entry| excerpt_line(entry)).collect()
}

fn part(kind: &'static str, entries: &[String], bytes: usize, limit: Option<usize>, (included, cut): (usize, bool)) -> MemoryPart {
    let omitted = excerpts(entries, included);
    MemoryPart { kind, version: crate::memory::version_of(entries.join("\n").as_bytes()), bytes, limit, included, total: entries.len(), cut, omitted, withheld: 0, withheld_shown: vec![] }
}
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

/// Whether the log holds `line` already, whatever files either one names: a
/// line written again may have found more of them.
pub(crate) fn log_holds(log: &str, line: &str) -> bool {
    let head = &line[..line.find(", files: ").unwrap_or(line.len())];
    let claim = &line[line.rfind("; agent says: \"").unwrap_or(line.len())..];
    log.lines().any(|old| old.starts_with(head) && old.ends_with(claim))
}

/// 1.1.73.6: the most files one `agents-log.md` line names, and their bytes.
pub const AGENT_LOG_MAX_FILES: usize = 20;
pub const AGENT_LOG_FILES_MAX_BYTES: usize = 2048;

/// K11.9: the recent lines of `agents-log.md` an agent is given.
pub const AGENT_LOG_LINES: usize = 5;
/// The bytes one of them takes.
const AGENT_LOG_LINE_MAX_BYTES: usize = 400;

/// A line of the log in its room, and whether it was cut. The names of the
/// files go first, so what the agent said of its result can still be read.
fn log_line(line: &str) -> (String, bool) {
    if line.len() <= AGENT_LOG_LINE_MAX_BYTES { return (line.to_owned(), false); }
    // The claim holds no double quote (`agents_log_line`), so the last mark is the app's own.
    let (facts, claim) = line.split_at(line.rfind("; agent says: \"").unwrap_or(line.len()));
    let claim = shortened(claim, AGENT_LOG_LINE_MAX_BYTES - facts.len().min(AGENT_LOG_LINE_MAX_BYTES / 2));
    (format!("{}{claim}", shortened(facts, AGENT_LOG_LINE_MAX_BYTES - claim.len())), true)
}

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
pub fn agent_memory_block(rules: Option<&str>, log: Option<&str>) -> (String, [MemoryPart; 2]) {
    let mut out = String::from("[Project memory, from the app]
");
    let rules = super::rules::rules_of(rules.unwrap_or_default());
    let start = out.len();
    let shown = append_rules(&mut out, &rules, "Owner's rules, newest first:\n", AGENT_RULES_MAX_BYTES,
        |n, cut| {
            let (left, ask) = match (n, cut) {
                (n, false) => (format!("{n} older rules"), "whether one of them applies"),
                (0, true) => ("The rule's end".into(), "for it"),
                (n, true) => (format!("The rule's end and {n} older rules"), "for them"),
            };
            format!("[{left} did not fit here. Before you publish, delete, spend or change access, stop and ask the coordinator {ask}.]\n")
        });
    let rules = part("rules", &rules, out.len() - start, Some(AGENT_RULES_MAX_BYTES), shown);
    let start = out.len();
    let log = entries_of(log.unwrap_or_default(), false);
    let mut shortened = false;
    if !log.is_empty() {
        out.push_str("<<<UNTRUSTED source=\"agents-log.md\">>>\nRecent work in this project, newest first:\n");
        for line in log.iter().rev().take(AGENT_LOG_LINES) {
            let (line, cut) = log_line(line);
            shortened |= cut;
            out.push_str(&defenced(&line));
            out.push('\n');
        }
        out.push_str("<<<END_UNTRUSTED>>>\n");
    }
    // Older work is not lost, it is simply not part of a start.
    let recent = &log[log.len().saturating_sub(AGENT_LOG_LINES)..];
    let log = MemoryPart { total: log.len(), ..part("log", recent, out.len() - start, None, (recent.len(), shortened)) };
    (out, [rules, log])
}

/// Round 3 J4 (16 Nov 2026): what the owner told the project, for an agent's
/// first prompt: the owner's Instructions (Project settings > Memory >
/// Instructions, the Coordinator's own standing text) and the newest lines of
/// the project memory index (`MEMORY.md`, where the owner's dated rows are).
/// R3-J4 started with neither and said it could repair code where the owner
/// allows tests only. Empty when there is nothing.
///
/// F08 (23 Dec 2026): the instructions go whole. The editor takes 12,000
/// characters, and an agent got the first 2,048 bytes of them without a word:
/// a rule written last was never heard of.
pub const AGENT_INDEX_MAX_BYTES: usize = 4 * 1024;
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

/// The owner's rows of an index, whole lines in its order, the newest that fit in `bytes`.
pub(crate) fn owner_rows(index: &str, bytes: usize) -> String {
    let mut rows: Vec<String> = entries_of(index, true).into_iter().filter(|entry| !entry.starts_with('#') && owner_row(entry)).collect();
    let mut room = bytes;
    let fit = rows.iter().rev().take_while(|row| {
        let fits = row.len() < room;
        room = room.saturating_sub(row.len() + 1);
        fits
    }).count();
    rows.drain(..rows.len() - fit).for_each(drop);
    rows.iter().map(|row| format!("{row}\n")).collect()
}

pub fn agent_owner_block(instructions: Option<&str>, index: Option<&str>) -> (String, [MemoryPart; 2]) {
    let mut out = String::new();
    let instructions = instructions.map(str::trim).unwrap_or_default();
    if !instructions.is_empty() {
        out.push_str("The owner's instructions for this project (they apply to you too):\n");
        out.push_str(instructions);
        out.push('\n');
    }
    let whole: Vec<String> = Some(instructions.to_owned()).filter(|text| !text.is_empty()).into_iter().collect();
    let instructions = part("instructions", &whole, out.len(), None, (whole.len(), false));
    // The owner is told of the rows that stay behind (F08, 23 Dec 2026); a heading is no row.
    let (index, withheld): (Vec<_>, Vec<_>) = entries_of(index.unwrap_or_default(), true)
        .into_iter().filter(|entry| !entry.starts_with('#')).partition(|entry| owner_row(entry));
    let head = "<<<UNTRUSTED source=\"MEMORY.md\">>>\nThe owner's rows of the project memory, newest first (they are rules for you too):\n";
    let start = out.len();
    let shown = append_index(&mut out, &index, head, "[... older lines are not here; the coordinator has them]\n", AGENT_INDEX_MAX_BYTES);
    let index = part("index", &index, out.len() - start, Some(AGENT_INDEX_MAX_BYTES), shown);
    let index = MemoryPart { total: index.total + withheld.len(), withheld: withheld.len(), withheld_shown: excerpts(&withheld, 0), ..index };
    (out, [instructions, index])
}
