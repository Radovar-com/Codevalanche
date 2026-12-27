//! Emoji reactions under chat messages (Maintainer, 22 Dec 2026): the person reacts
//! to the agent's answers, the agent to the person's messages.
//!
//! One small file per conversation, `.creator/message-reactions/<key>.json`,
//! apart from the transcript: a reaction never rewrites a message, and a
//! conversation nobody reacted in costs a turn one missing-file check.
//!
//! A reaction names its message by `target`, which is the same while a run is
//! live and after a restart: `answer:<runId>`, `prompt:<runId>`, or
//! `message:<id>` for a message without a run of its own.
//!
//! The person's reaction starts no turn. [`take_note`] gives the next turn one
//! model-only line about the reactions the agent has not heard of yet.
use crate::{attachments::disk, conversations, messages, Context, Error, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{path::{Path, PathBuf}, sync::Mutex};

/// The names on the wire and on disk, each with the emoji the agent reads.
/// The Studio draws the same ones (`codevalancheMessageReactions.ts`).
pub const EMOJI: [(&str, &str); 8] = [
    ("like", "👍"), ("heart", "❤️"), ("celebrate", "🎉"), ("eyes", "👀"),
    ("laugh", "😄"), ("thanks", "🙏"), ("fire", "🔥"), ("dislike", "👎"),
];
const FOLDER: &str = ".creator/message-reactions";
/// The oldest reactions of a conversation leave first past this many.
const MAX: usize = 1000;
const TARGET_KINDS: &[&str] = &["answer", "prompt", "message"];
const TARGET_LIMIT: usize = 200;
pub(crate) mod wire;
const EXCERPT_CHARS: usize = 80;
/// One process owns the store. Held only for a read and a write of one small file.
static WRITES: Mutex<()> = Mutex::new(());

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum By {
    User,
    Agent,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Reaction {
    pub target: String,
    pub emoji: String,
    pub by: By,
    pub at: String,
    /// The first words of the message, so the agent knows which one is meant.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub excerpt: String,
    /// The run whose turn told the agent about it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub told_run_id: Option<String>,
}
#[derive(Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Document {
    schema_version: u8,
    reactions: Vec<Reaction>,
}

fn bad() -> Error {
    Error::new(400, "invalid_input", "Invalid message reaction.")
}
fn emoji(name: &str) -> Option<&'static str> {
    EMOJI.iter().find(|(key, _)| *key == name).map(|(_, emoji)| *emoji)
}
fn relative(cid: &str) -> String {
    format!("{FOLDER}/{}.json", messages::journal::key(cid))
}
/// The conversation's file, for the permanent delete.
pub(crate) fn file(metadata_root: &Path, cid: &str) -> Result<PathBuf> {
    disk::path(metadata_root, &relative(cid), false)
}
fn load(root: &Path, cid: &str) -> Result<Vec<Reaction>> {
    // A file that cannot be read as reactions shows none; it never breaks the chat.
    Ok(match std::fs::read(file(root, cid)?) {
        Ok(bytes) => serde_json::from_slice::<Document>(&bytes).map(|d| d.reactions).unwrap_or_default(),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(e) => return Err(e.into()),
    })
}
fn save(root: &Path, cid: &str, mut reactions: Vec<Reaction>) -> Result<Vec<Reaction>> {
    let excess = reactions.len().saturating_sub(MAX);
    reactions.drain(..excess);
    let value = serde_json::to_value(Document { schema_version: 1, reactions: reactions.clone() })?;
    disk::write_json(root, &relative(cid), &value)?;
    Ok(reactions)
}
fn known(ctx: &Context, wid: &str, cid: &str, action: &str) -> Result<(PathBuf, String)> {
    let cid = messages::normalize_id(cid);
    if conversations::get_import(ctx, wid, &cid)?.is_none() {
        return Err(Error::new(404, "conversation_not_found", "Conversation not found."));
    }
    Ok((ctx.metadata_root(wid, action)?, cid))
}

pub fn read(ctx: &Context, wid: &str, cid: &str) -> Result<Vec<Reaction>> {
    let (root, cid) = known(ctx, wid, cid, "workspace.read")?;
    load(&root, &cid)
}

fn valid_target(target: &str) -> bool {
    target.split_once(':').is_some_and(|(kind, id)| {
        TARGET_KINDS.contains(&kind) && !id.trim().is_empty() && id.chars().count() <= TARGET_LIMIT && !id.chars().any(char::is_control)
    })
}
/// One quiet line of the message: no line breaks, no quote or bracket that
/// could close the note it is written in.
fn excerpt(words: &str) -> String {
    let flat = words.split_whitespace().collect::<Vec<_>>().join(" ");
    let clean: String = flat.chars().map(|c| match c { '"' => '\'', '[' => '(', ']' => ')', c => c }).filter(|c| !c.is_control()).collect();
    if clean.chars().count() <= EXCERPT_CHARS { return clean; }
    format!("{}…", clean.chars().take(EXCERPT_CHARS).collect::<String>().trim_end())
}

#[derive(Deserialize)]
#[cfg_attr(test, derive(Serialize))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Change {
    target: String,
    emoji: String,
    on: bool,
    #[serde(default)]
    excerpt: String,
}
/// The person's reaction, put on or taken off. Saying the same thing twice changes nothing.
pub fn change(ctx: &Context, wid: &str, cid: &str, request: &Value) -> Result<Vec<Reaction>> {
    let change: Change = serde_json::from_value(request.clone()).map_err(|_| bad())?;
    if !valid_target(&change.target) || emoji(&change.emoji).is_none() { return Err(bad()); }
    let (root, cid) = known(ctx, wid, cid, "workspace.edit")?;
    let _held = WRITES.lock().unwrap_or_else(|p| p.into_inner());
    let mut reactions = load(&root, &cid)?;
    let at = reactions.iter().position(|r| r.by == By::User && r.target == change.target && r.emoji == change.emoji);
    match (at, change.on) {
        (Some(at), false) => { reactions.remove(at); }
        (None, true) => reactions.push(Reaction {
            target: change.target, emoji: change.emoji, by: By::User, at: ctx.now()?, excerpt: excerpt(&change.excerpt), told_run_id: None,
        }),
        _ => return Ok(reactions),
    }
    save(&root, &cid, reactions)
}

/// The agent's one reaction to the message its run is answering: the last
/// message steered into the run, else the one that started it. A second
/// reaction to the same message replaces the first.
pub fn react_as_agent(ctx: &Context, wid: &str, cid: &str, run_id: &str, name: &str) -> Result<()> {
    if emoji(name).is_none() || name == "dislike" { return Err(bad()); }
    let (root, cid) = known(ctx, wid, cid, "workspace.edit")?;
    let steered = format!("desktop-run-steer:{run_id}:");
    let target = messages::list(ctx, wid, &cid)?.iter().rev()
        .map(|m| m.id.strip_prefix("message:").unwrap_or(&m.id))
        .find(|id| id.starts_with(&steered))
        .map_or_else(|| format!("prompt:{run_id}"), |id| format!("message:{id}"));
    let _held = WRITES.lock().unwrap_or_else(|p| p.into_inner());
    let mut reactions = load(&root, &cid)?;
    reactions.retain(|r| r.by != By::Agent || r.target != target);
    reactions.push(Reaction { target, emoji: name.into(), by: By::Agent, at: ctx.now()?, excerpt: String::new(), told_run_id: None });
    save(&root, &cid, reactions).map(|_| ())
}

/// What `take_note` marked as told to `run_id`, pending again: that run's turn
/// was refused before any model read it, and the person's retry is a new run.
pub fn give_back_note(ctx: &Context, wid: &str, cid: &str, run_id: &str) -> Result<()> {
    let cid = messages::normalize_id(cid);
    let root = ctx.metadata_root(wid, "workspace.read")?;
    let told = |r: &Reaction| r.told_run_id.as_deref() == Some(run_id);
    if !load(&root, &cid)?.iter().any(told) { return Ok(()); }
    let _held = WRITES.lock().unwrap_or_else(|p| p.into_inner());
    let mut reactions = load(&root, &cid)?;
    for reaction in reactions.iter_mut().filter(|r| told(r)) {
        reaction.told_run_id = None;
    }
    save(&root, &cid, reactions).map(|_| ())
}

/// The line before the person's next words, for the model only, or `None`
/// when there is nothing new to say. Asked again for the same run (a turn
/// prepared twice), it answers the same.
pub fn take_note(ctx: &Context, wid: &str, cid: &str, run_id: &str) -> Result<Option<String>> {
    let cid = messages::normalize_id(cid);
    let root = ctx.metadata_root(wid, "workspace.read")?;
    let pending = |r: &Reaction| r.by == By::User && r.told_run_id.as_deref().is_none_or(|told| told == run_id);
    if !load(&root, &cid)?.iter().any(pending) { return Ok(None); }
    let _held = WRITES.lock().unwrap_or_else(|p| p.into_inner());
    let mut reactions = load(&root, &cid)?;
    let mut said: Vec<(String, String, String)> = Vec::new();
    let mut fresh = false;
    for reaction in reactions.iter_mut().filter(|r| pending(r)) {
        let Some(sign) = emoji(&reaction.emoji) else { continue };
        match said.iter_mut().find(|(target, _, _)| *target == reaction.target) {
            Some((_, signs, _)) => signs.push_str(sign),
            None => said.push((reaction.target.clone(), sign.into(), reaction.excerpt.clone())),
        }
        fresh |= reaction.told_run_id.is_none();
        reaction.told_run_id = Some(run_id.into());
    }
    if said.is_empty() { return Ok(None); }
    if fresh { save(&root, &cid, reactions)?; }
    // The newest few say enough; a long run of them would only cost tokens.
    let lines = said.iter().rev().take(5).rev().map(|(_, signs, words)| {
        if words.is_empty() { format!("{signs} on an answer of yours") } else { format!("{signs} on your answer \"{words}\"") }
    }).collect::<Vec<_>>().join("; ");
    Ok(Some(format!("[Codevalanche note: since your last turn the person reacted {lines}. This is feedback, not a request.]")))
}
