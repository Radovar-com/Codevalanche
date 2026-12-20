//! n10 F3b: `missions_remember`, the one function that writes a memory line
//! for the Coordinator (K11.10).
//!
//! - K11.4: `rules.md` and `goal.md` hold the owner's decisions only. An entry
//!   for them is the owner's when `sourceMessageId` names a real owner
//!   message of the coordinator chat and `quote` (at least 20 characters)
//!   is in it, compared as corrections compare. Otherwise it is kept as a
//!   coordinator note in `MEMORY.md`, and the answer says why.
//! - K11.10: the same note, up to spacing, is not written twice to a file:
//!   the file decides when the host can read it, else what this tool wrote.
//! - n10 F3: `missions_read_owner` gives the Coordinator the owner's own
//!   messages with their ids, so it can cite the one that decided.

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::engine::{date, Missions, NOTE_MAX};
use crate::{MissionsError, MissionsResult};

/// The files only the owner's decisions go into (K11.2, F3.4).
pub const OWNER_FILES: &[&str] = &["rules.md", "goal.md"];
/// K11.4: the shortest quote that may prove an owner decision.
pub const QUOTE_MIN_CHARS: usize = 20;
/// The notes the tool remembers having written, for hosts that cannot read
/// the files back (the newest are kept).
pub const WRITTEN_KEEP: usize = 1_000;

/// What `missions_remember` was given.
#[derive(Debug, Default, Clone, Copy)]
pub struct Remember<'a> {
    pub text: &'a str,
    pub file: Option<&'a str>,
    pub kind: Option<&'a str>,
    pub source_message_id: Option<&'a str>,
    pub quote: Option<&'a str>,
    /// F3.3: the rule (its words) this owner decision replaces; it moves to
    /// `rules-archive.md` with a pointer to the new one.
    pub replaces: Option<&'a str>,
}

/// F3.3: where replaced rules (and earlier goals) are kept.
pub const ARCHIVE: &str = "rules-archive.md";

/// The one entry of `content` whose words are `words` (or contain them):
/// the entry exactly as it is in the file, and its words.
fn find_entry(content: &str, words: &str) -> Result<(String, String), &'static str> {
    let wanted = comparable(words);
    if wanted.is_empty() {
        return Err("replaces names no rule.");
    }
    let mut found = vec![];
    for (i, line) in content.lines().enumerate() {
        if !line.starts_with("- ") {
            continue;
        }
        let mut entry = line.to_owned();
        for next in content.lines().skip(i + 1).take_while(|l| l.starts_with(char::is_whitespace) && !l.trim().is_empty()) {
            entry.push('\n');
            entry.push_str(next);
        }
        let note = note_of(&entry);
        let said = comparable(&note);
        if said == wanted || said.contains(&wanted) {
            found.push((entry, note));
        }
    }
    match found.len() {
        1 => Ok(found.remove(0)),
        0 => Err("replaces names no rule of rules.md."),
        _ => Err("replaces matches more than one rule of rules.md; give more of its words."),
    }
}

fn invalid(message: impl Into<String>) -> MissionsError {
    MissionsError::invalid("missions_tool_invalid", message)
}

/// Spacing (and, for quotes, markdown emphasis and case) do not count.
pub fn normalized(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn comparable(text: &str) -> String {
    normalized(&text.replace(['*', '`'], "")).to_lowercase()
}

/// The note of a memory line (`- YYYY-MM-DD: note`, or with a source in
/// brackets), normalized; a line of another shape as it is.
fn note_of(line: &str) -> String {
    let rest = line.trim_start().strip_prefix("- ").unwrap_or(line);
    let after_date = rest.get(10..).filter(|_| rest.get(..10).is_some_and(|d| d.bytes().filter(u8::is_ascii_digit).count() == 8 && d.as_bytes()[4] == b'-' && d.as_bytes()[7] == b'-'));
    let note = match after_date {
        Some(tail) => match tail.strip_prefix(": ") {
            Some(note) => note,
            None => tail.split_once("]: ").map_or(tail, |(_, note)| note),
        },
        None => rest,
    };
    normalized(note)
}

/// Each note in a memory file; continuation lines (`  …`) join their entry.
fn notes_in(content: &str) -> Vec<String> {
    let mut entries: Vec<String> = vec![];
    for line in content.lines() {
        if line.starts_with("  ") && !entries.is_empty() {
            let last = entries.last_mut().unwrap();
            last.push('\n');
            last.push_str(line);
        } else {
            entries.push(line.to_owned());
        }
    }
    entries.iter().map(|e| note_of(e)).collect()
}

fn written_key(file: &str, note: &str) -> String {
    let digest = Sha256::digest(format!("{file}\u{0}{note}").as_bytes());
    digest.iter().take(8).map(|b| format!("{b:02x}")).collect::<String>() + ":" + file
}

impl Missions {
    /// `missions_remember`: a dated line in `docs/project-memory/<file>`.
    /// The answer: `{ok, file, kind, note?, alreadySaved?}`.
    /// n10 F3: `missions_read_owner`, read only: the owner's own last
    /// messages (20 by default, at most 100), oldest first, each with its id.
    pub fn read_owner(&self, workspace_id: &str, limit: Option<usize>) -> MissionsResult<Value> {
        let project = self.project_of(workspace_id)?;
        let limit = limit.unwrap_or(crate::engine::READ_DEFAULT).clamp(1, crate::engine::READ_MAX);
        let messages = self.ports.owner_messages(&project, limit)?;
        let skip = messages.len().saturating_sub(limit);
        Ok(json!({"ok": true, "messages": messages[skip..].iter().map(|m| json!({
            "id": m.id, "at": m.at, "text": crate::text::bound(&m.text, crate::text::ANSWER_MAX_CHARS),
        })).collect::<Vec<_>>()}))
    }

    pub fn remember(&self, workspace_id: &str, input: Remember<'_>) -> MissionsResult<Value> {
        let text = input.text.trim();
        if text.is_empty() || text.chars().count() > NOTE_MAX {
            return Err(invalid(format!("The note must have 1 to {NOTE_MAX} characters.")));
        }
        let file = match input.file.map(str::trim).filter(|f| !f.is_empty()).unwrap_or(crate::memory::INDEX) {
            // F3.4: `file = "goal"` names goal.md (and "rules" rules.md).
            "goal" => "goal.md",
            "rules" => "rules.md",
            other => other,
        };
        let valid = file.len() <= 64
            && file.ends_with(".md")
            && file.len() > 3
            && file.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
            && !file.starts_with('.');
        if !valid {
            return Err(invalid(
                "The file must be a plain name ending in .md (letters, digits, '.', '_' or '-'), for example MEMORY.md.",
            ));
        }
        let kind = input.kind.map(str::trim).filter(|k| !k.is_empty()).unwrap_or("coordinator_note");
        if !matches!(kind, "owner_decision" | "coordinator_note" | "lesson") {
            return Err(invalid("kind is owner_decision, coordinator_note or lesson."));
        }
        let _guard = self.serial();
        let project = self.project_of(workspace_id)?;
        let owners = OWNER_FILES.contains(&file);
        // K11.4: the owner's decision, proven by the owner's own words.
        let proven = if kind == "owner_decision" || owners { self.owner_source(&project, input) } else { Err("") };
        let (file, kind, note, source) = match (owners, kind, proven) {
            (_, "owner_decision", Ok(source)) | (true, _, Ok(source)) => (file, "owner_decision", None, Some(source)),
            (true, _, Err(why)) => (
                crate::memory::INDEX,
                "coordinator_note",
                Some(format!("Kept as a coordinator note in MEMORY.md, not in {file}: only the owner's decisions go there, and {why}")),
                None,
            ),
            (false, "owner_decision", Err(why)) => (file, "coordinator_note", Some(format!("Kept as a coordinator note, not an owner decision: {why}")), None),
            (false, kind, _) => (file, kind, None, None),
        };
        let flat = text.split('\n').map(str::trim_end).collect::<Vec<_>>().join("\n  ");
        let day = date(self.ports.now_ms());
        if let (Some(id), "goal.md") = (&source, file) {
            return self.set_goal(workspace_id, &project, id, text, &flat, &day);
        }
        // F3.3: the rule an owner decision replaces, found before anything is written.
        let replaced = match (&source, input.replaces.map(str::trim).filter(|r| !r.is_empty())) {
            (Some(_), Some(words)) if file == "rules.md" => {
                let rules = self.ports.memory_text(&project, "rules.md").ok_or_else(|| invalid("rules.md could not be read, so no rule was replaced. Nothing was written."))?;
                Some(find_entry(&rules, words).map_err(invalid)?)
            }
            _ => None,
        };
        let key = written_key(file, &normalized(text));
        let already = match self.ports.memory_text(&project, file) {
            Some(content) => notes_in(&content).contains(&normalized(text)),
            None => project.settings.memory_written.contains(&key),
        };
        let path = crate::memory::path_of(file)?;
        let mut answer = json!({"ok": true, "file": path, "kind": kind});
        if let Some(note) = note {
            answer["note"] = json!(note);
        }
        if already {
            answer["alreadySaved"] = json!(true);
            return Ok(answer);
        }
        let line = match &source {
            Some(id) => format!("- {day} [owner_decision, message {id}]: {flat}"),
            None => format!("- {day}: {flat}"),
        };
        // The new rule is written first: if that fails, the old one is still
        // in rules.md and nothing moved (RV5 C1).
        answer["file"] = json!(self.ports.append_memory(&project, file, &line)?);
        if let Some((entry, note)) = replaced {
            let old = note.split('\n').map(str::trim).collect::<Vec<_>>().join(" ");
            let moved = self
                .ports
                .append_memory(&project, ARCHIVE, &format!("- {day} [owner_decision, archived]: {old} (replaced by: {})", normalized(text)))
                .and_then(|_| self.ports.remove_memory_entry(&project, "rules.md", &entry));
            match moved {
                Ok(()) => answer["replaced"] = json!(old),
                Err(error) => {
                    answer["note"] = json!(format!("The new rule is saved, but the old one could not be moved to {ARCHIVE} ({}); it is still in rules.md.", error.message));
                }
            }
        }
        self.store.update_project(workspace_id, move |p| {
            p.settings.memory_written.retain(|k| *k != key);
            p.settings.memory_written.push(key.clone());
            let extra = p.settings.memory_written.len().saturating_sub(WRITTEN_KEEP);
            p.settings.memory_written.drain(..extra);
            Ok(())
        })?;
        Ok(answer)
    }

    /// F3.4: the owner's new goal replaces goal.md whole; the goal before it
    /// is kept in the archive, and the project's goal (the playbook's) follows.
    fn set_goal(&self, workspace_id: &str, project: &crate::Project, id: &str, text: &str, flat: &str, day: &str) -> MissionsResult<Value> {
        let path = crate::memory::path_of("goal.md")?;
        let mut answer = json!({"ok": true, "file": path, "kind": "owner_decision"});
        let before = self.ports.memory_text(project, "goal.md").unwrap_or_default();
        let old: Vec<String> = notes_in(&before).into_iter().filter(|n| !n.is_empty() && !n.starts_with('#')).collect();
        if old.last().is_some_and(|n| *n == normalized(text)) {
            answer["alreadySaved"] = json!(true);
            return Ok(answer);
        }
        for previous in &old {
            self.ports.append_memory(project, ARCHIVE, &format!("- {day} [owner_decision, archived goal]: {previous} (replaced by: {})", normalized(text)))?;
        }
        answer["file"] = json!(self.ports.rewrite_memory(project, "goal.md", &format!("- {day} [owner_decision, message {id}]: {flat}\n"))?);
        let goal: String = text.chars().take(8_000).collect();
        self.store.update_project(workspace_id, move |p| {
            p.settings.goal = goal;
            Ok(())
        })?;
        Ok(answer)
    }

    /// K11.4: the owner message that proves the entry, or why there is none.
    fn owner_source(&self, project: &crate::Project, input: Remember<'_>) -> Result<String, &'static str> {
        let id = input.source_message_id.map(str::trim).filter(|id| !id.is_empty()).ok_or("no sourceMessageId of the owner's message was given.")?;
        let quote = input.quote.map(comparable).filter(|q| !q.is_empty()).ok_or("no quote of the owner's words was given.")?;
        if quote.chars().count() < QUOTE_MIN_CHARS {
            return Err("the quote is shorter than 20 characters.");
        }
        let said = self.ports.owner_said(project, id).ok_or("sourceMessageId is not a message the owner wrote in this project.")?;
        if !comparable(&said).contains(&quote) {
            return Err("the quote is not in that message of the owner.");
        }
        Ok(id.to_owned())
    }
}
