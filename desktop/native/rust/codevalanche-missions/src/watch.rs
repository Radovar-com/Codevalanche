//! The Coordinator watching its project's conversations (Coordinator
//! projects; owner, 9 Nov 2026).
//!
//! The app reads each settled turn of the project's ordinary conversations
//! and, without AI, wakes the Coordinator only when something needs the
//! owner: two conversations changed the same files and neither change is
//! committed yet; a conversation the owner asked it to watch finished or
//! failed; a conversation failed twice in a row (usage limits, sign-in and
//! network problems do not count: the app shows those itself). Its own
//! agents report through the ordinary wake. A quiet project never wakes it.
//! While the Coordinator already has `UNREAD_MAX` replies the owner has not
//! answered, notices wait. Requested results remain available for the next
//! decision while watched. Other notices expire after `WINDOW_MS`.

use std::collections::{BTreeSet, HashMap, HashSet};

use serde_json::{json, Value};

use crate::engine::Missions;
use crate::error::MissionsResult;
use crate::model::{InboxItem, Lifecycle, Project};
use crate::shared_files::{keep_recent, Pair, Write, Written};
use crate::text;

/// The inbox kind of a notice: `watch:<conversation id>`.
pub const KIND_PREFIX: &str = "watch:";
/// Replies the owner has not answered after which notices wait.
pub const UNREAD_MAX: usize = 2;
/// Two conversations' changes are concurrent within this long; a notice
/// older than this is set aside.
pub const WINDOW_MS: i64 = 2 * 60 * 60_000;
/// Failures in a row that are worth telling.
pub const FAILURES_TO_TELL: u32 = 2;
/// The most conversations the owner can ask it to watch.
pub const WATCHED_MAX: usize = 20;
/// `delivered_run_id` of a notice set aside because it got old.
pub const STALE: &str = "watch-stale";
/// Files named in one notice.
const FILES_SHOWN: usize = 8;

/// How a watched turn ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TurnEnd {
    Finished,
    /// The owner stopped it.
    Stopped,
    /// It failed with this code.
    Failed(String),
}

/// One settled turn of an ordinary conversation of the project.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WatchedTurn {
    pub conversation_id: String,
    pub title: String,
    pub end: TurnEnd,
    /// The turn's final answer (told only for a conversation the owner asked to watch).
    pub answer: String,
    /// The files this turn changed that are still not committed.
    pub changed_files: Vec<String>,
}

#[derive(Debug, Clone)]
struct Touch {
    title: String,
    files: Written,
}

/// What the app remembers of a project's conversations between turns. It
/// lives in memory: after a restart the counts start again from zero.
#[derive(Debug, Default)]
pub(crate) struct WatchState {
    touched: HashMap<String, Touch>,
    failures: HashMap<String, u32>,
    /// Agents' conversations a message from another agent just woke (`peer_lines`).
    pub(crate) peer_woken: HashSet<String>,
    /// What each agent in the project folder wrote lately (`shared_files`).
    pub(crate) agent_files: HashMap<String, Written>,
    /// Each agent's card warnings: the other agents that wrote the same files.
    pub(crate) shared_files: HashMap<String, Vec<crate::shared_files::SharedWith>>,
    /// When the warnings were last held against Git (`settle_shared_files`).
    pub(crate) shared_settled_at_ms: i64,
}

impl Missions {
    /// One project's watch. Its lock may be held while Git is asked; the map's never is.
    pub(crate) fn watch_of(&self, workspace_id: &str) -> std::sync::Arc<std::sync::Mutex<WatchState>> {
        self.watch.lock().unwrap_or_else(|p| p.into_inner()).entry(workspace_id.to_owned()).or_default().clone()
    }

    /// The same, when the project has one: a read keeps nothing in memory.
    pub(crate) fn watch_if_any(&self, workspace_id: &str) -> Option<std::sync::Arc<std::sync::Mutex<WatchState>>> {
        self.watch.lock().unwrap_or_else(|p| p.into_inner()).get(workspace_id).cloned()
    }
}

#[cfg(test)]
impl WatchState {
    /// n10 Z9: how many rows this project's watch keeps in memory.
    pub(crate) fn rows(&self) -> usize {
        self.touched.len() + self.failures.len() + self.peer_woken.len() + self.agent_files.len()
            + self.shared_files.values().map(|v| v.len() + 1).sum::<usize>()
    }
}

/// A failure the owner sees elsewhere (usage limits, sign-in, network) is
/// not one the Coordinator tells: it neither counts nor clears the count.
pub fn ordinary_failure(code: &str) -> bool {
    const ELSEWHERE: [&str; 22] = [
        "quota", "limit", "limited", "ratelimit", "ratelimited", "429", "auth", "oauth", "authenticate",
        "authentication", "unauthenticated", "login", "logged", "signin", "credential", "credentials", "network",
        "offline", "dns", "timeout", "econnreset", "econnrefused",
    ];
    let words: Vec<String> = code
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|w| !w.is_empty())
        .map(str::to_ascii_lowercase)
        .collect();
    let sign_in = words.windows(2).any(|w| w[0] == "sign" && w[1] == "in");
    !sign_in && !words.iter().any(|w| ELSEWHERE.contains(&w.as_str()))
}

fn named(title: &str, conversation_id: &str) -> String {
    format!("\"{}\" ({})", text::row_title(title), text::link(conversation_id))
}

fn files_line(files: &[String]) -> String {
    let mut shown: Vec<String> = files.iter().take(FILES_SHOWN).map(|f| f.to_string()).collect();
    if files.len() > FILES_SHOWN {
        shown.push(format!("and {} more", files.len() - FILES_SHOWN));
    }
    shown.join(", ")
}

/// The stored notice: the heading's conversation, the section and when the
/// app saw it (the ports' clock).
fn notice(title: &str, conversation_id: &str, section: String, at_ms: i64) -> String {
    json!({"title": title, "conversationId": conversation_id, "text": section, "atMs": at_ms}).to_string()
}

pub(crate) fn is_notice(item: &InboxItem) -> bool {
    item.kind.starts_with(KIND_PREFIX) || is_app_note(item)
}

/// n10 I2: a note from the app about the project (not about one agent), in
/// the notice's shape: the budget's announcements.
pub(crate) fn is_app_note(item: &InboxItem) -> bool {
    item.kind.starts_with(crate::budget::APP_KIND_PREFIX)
}

/// The last lines of a wake: the watch's, the app's notes', or the agents'.
pub(crate) fn trailer_for(pending: &[InboxItem]) -> &'static str {
    if pending.iter().any(crate::project_messages::is_message) {
        return crate::project_messages::TRAILER;
    }
    if !pending.iter().all(is_notice) {
        return text::WAKE_TRAILER;
    }
    if pending.iter().any(is_app_note) && !pending.iter().any(|i| i.kind.starts_with(KIND_PREFIX)) {
        return text::APP_NOTE_TRAILER;
    }
    WATCH_TRAILER
}

fn parsed(item: &InboxItem) -> Value {
    serde_json::from_str(&item.body).unwrap_or(Value::Null)
}

/// A notice's section of the wake, or the item's body as it is.
pub(crate) fn section(item: &InboxItem) -> String {
    if crate::project_messages::is_message(item) {
        return crate::project_messages::section(item);
    }
    match parsed(item)["text"].as_str() {
        Some(text) if is_notice(item) => text.to_owned(),
        _ => item.body.clone(),
    }
}

/// The heading of a wake whose first event is a notice: its conversation.
pub(crate) fn heading_of(item: &InboxItem) -> Option<(String, String)> {
    let body = parsed(item);
    Some((body["title"].as_str()?.to_owned(), body["conversationId"].as_str()?.to_owned()))
}

/// The last lines of a wake that carries only notices.
pub const WATCH_TRAILER: &str = "This message is from the app, not the owner. Tell the owner briefly what you noticed, \
naming each conversation with its link. Watching is reading: starting agents, messaging conversations or changing files \
is for when the owner asks.";

/// The environment variable that brings the long playbook back (`full`).
pub const COORDINATOR_TEXT_ENV: &str = "CODEVALANCHE_COORDINATOR_TEXT";

/// What the playbook says when the Coordinator watches the project.
pub const WATCH_RULES: &str = "Change watches via missions_watch only at the owner's request.";

impl Missions {
    /// The Coordinator's standing text.
    ///
    /// 1.1.82, point 4: the short text is the one sent. In the probe of
    /// 8 Dec 2026 on 1.1.81.2 it used fewer new tokens than the playbook in
    /// the same time, with no mistake the playbook avoided (Opus 5.5: 39,864
    /// against 43,995 a run over 3 runs each; Sonnet 5.5: 38,538 against
    /// 48,495 over 2 runs each). A model that runs on this computer was not
    /// probed, so the playbook stays for one release: the app started with
    /// `CODEVALANCHE_COORDINATOR_TEXT=full` sends it as before.
    pub fn playbook(&self, project: &Project, has_memory: bool) -> String {
        let full = std::env::var(COORDINATOR_TEXT_ENV).is_ok_and(|v| v.trim().eq_ignore_ascii_case("full"));
        self.playbook_as(project, has_memory, !full)
    }

    /// `playbook` with the text chosen by the caller.
    pub fn playbook_as(&self, project: &Project, has_memory: bool, short: bool) -> String {
        if short {
            // `missions_watch` says in its own description when watches change.
            return crate::short_text::playbook_short(project, has_memory, self.coordinator_on_device(project));
        }
        format!("{}\n{WATCH_RULES}", text::playbook(project, has_memory))
    }

    /// The Coordinator's model runs on this computer, as the models list
    /// says (`runsOn`); unknown is no.
    fn coordinator_on_device(&self, project: &Project) -> bool {
        let chosen = project.settings.coordinator_target.as_ref().and_then(|t| t["selectedModelId"].as_str());
        let Some(model) = chosen.or(project.model_id.as_deref()) else { return false };
        self.ports.models(project).is_ok_and(|rows| rows.iter().any(|row| row["model"] == model && row["runsOn"] == "device"))
    }

    /// n10 A1: a settled turn with its run. A turn the ledger knows ends
    /// there (K1.2), and only an owner's turn is "the owner wrote" (K1.5,
    /// said by `on_agent_turn_finished`); the rest of the watch is as before.
    ///
    /// n10 A1 0005 (R34-02, K1.3/K1.5): a run of an agent's conversation that
    /// the ledger does not know (or knows as another agent's) carries no
    /// owner mark, so it never says "the owner wrote"; its flags are spent.
    pub fn observe_turn_of_run(&self, workspace_id: &str, run_id: &str, turn: WatchedTurn) -> MissionsResult<bool> {
        if let Some(agent) = self.store.agent_by_conversation(workspace_id, &turn.conversation_id)? {
            if !self.store.turn_of_run(run_id)?.is_some_and(|t| t.agent_id == agent.agent_id) {
                self.note_direct_turn(workspace_id, run_id, &turn.conversation_id)?;
                let _ = self.peer_woke(workspace_id, &turn.conversation_id);
                let _ = self.self_woke(workspace_id, &turn.conversation_id);
                return Ok(false);
            }
            {
                // The flags were for this turn: consumed, whatever its origin.
                let _ = self.peer_woke(workspace_id, &turn.conversation_id);
                let _ = self.self_woke(workspace_id, &turn.conversation_id);
                let (end, error) = match &turn.end {
                    TurnEnd::Finished => (crate::turns::TurnEnd::Finished, None),
                    TurnEnd::Stopped => (crate::turns::TurnEnd::Stopped, None),
                    TurnEnd::Failed(code) => (crate::turns::TurnEnd::Failed, Some(code.as_str())),
                };
                self.on_agent_turn_finished(workspace_id, &turn.conversation_id, run_id, end, &turn.answer, error, None, None, serde_json::json!({}))?;
                return Ok(false);
            }
        }
        self.note_direct_turn(workspace_id, run_id, &turn.conversation_id)?;
        self.observe_settled(workspace_id, Some(run_id), turn)
    }

    /// A settled turn of a conversation of the project. Queues a notice for
    /// the Coordinator when it needs the owner; returns whether it did.
    /// Never fails the turn: the caller ignores errors.
    pub fn observe_turn(&self, workspace_id: &str, turn: WatchedTurn) -> MissionsResult<bool> {
        self.observe_settled(workspace_id, None, turn)
    }

    /// `run_id`: the settled turn waiting in the store. It is marked read in the
    /// transaction that writes its notices, so none is lost and none is told twice.
    fn observe_settled(&self, workspace_id: &str, run_id: Option<&str>, turn: WatchedTurn) -> MissionsResult<bool> {
        let Some(project) = self.store.project(workspace_id)? else { return Ok(false) };
        // A turn in an agent's conversation that the app did not start: the owner wrote there directly.
        if let Some(agent) = self.store.agent_by_conversation(workspace_id, &turn.conversation_id)? {
            // Maintainer, 14 Nov 2026: Claude Code woke the agent by itself after a
            // background wait; that turn is the agent's, never the owner's.
            if !self.peer_woke(workspace_id, &turn.conversation_id) && !self.self_woke(workspace_id, &turn.conversation_id) {
                self.owner_did(workspace_id, &agent.agent_id, crate::owner_actions::OwnerAction::Wrote, None)?;
            }
            return Ok(false);
        }
        if project.lifecycle != Lifecycle::Active
            || project.coordinator_run_id.is_none()
            || project.settings.watch_only_own
            || turn.conversation_id == project.coordinator_conversation_id
        {
            return Ok(false);
        }
        let now = self.ports.now_ms();
        let conv = turn.conversation_id.as_str();
        let (mut notices, mut marks) = (vec![], vec![]);
        let watch = self.watch_of(workspace_id);
        let mut kept = watch.lock().unwrap_or_else(|p| p.into_inner());
        let state = &mut *kept;
        let failed_before = state.failures.get(conv).copied();
        let watched = project.settings.watched_conversations.iter().any(|c| c == conv);
        match &turn.end {
            TurnEnd::Finished => {
                state.failures.remove(conv);
            }
            TurnEnd::Stopped => {}
            TurnEnd::Failed(code) if ordinary_failure(code) => {
                let count = state.failures.entry(conv.to_owned()).or_insert(0);
                *count += 1;
                if *count == FAILURES_TO_TELL && !watched {
                    notices.push((format!(
                        "Conversation {} failed {FAILURES_TO_TELL} times in a row (last error: {}).",
                        named(&turn.title, conv),
                        text::bound(code, 200)
                    ), crate::model::EventKind::WatchNotice));
                }
            }
            TurnEnd::Failed(_) => {}
        }
        if watched && turn.end != TurnEnd::Stopped {
            notices.push((self.watched_section(&project, &turn), crate::model::EventKind::WatchNotice));
        }
        state.touched.retain(|_, touch| keep_recent(&mut touch.files, now));
        let mine: BTreeSet<String> = turn.changed_files.iter().map(|f| f.trim().to_owned()).filter(|f| !f.is_empty()).collect();
        if !mine.is_empty() {
            let mut others: Vec<(&String, &Touch)> = state.touched.iter().filter(|(c, _)| c.as_str() != conv).collect();
            others.sort_by(|a, b| a.0.cmp(b.0));
            for (other, touch) in others {
                let shared = self.clashing(&project, &mine, &touch.files);
                if shared.is_empty() {
                    continue;
                }
                let pair = Pair { kind: "watch", ended: conv, ended_run: run_id, other };
                let clash = self.clash_news(&project, &pair, &shared, &touch.files)?;
                marks.extend(clash.marks);
                if !clash.new {
                    continue;
                }
                notices.push((format!(
                    "Conversations {} and {} both changed {} and neither change is committed yet. The owner decides which goes first; \
do not change these files yourself.",
                    named(&touch.title, other),
                    named(&turn.title, conv),
                    files_line(&shared)
                ), crate::model::EventKind::FileConflict));
            }
            let entry = state.touched.entry(conv.to_owned()).or_insert_with(|| Touch {
                title: turn.title.clone(),
                files: Written::default(),
            });
            entry.title = turn.title.clone();
            entry.files.extend(mine.into_iter().map(|file| (file, Write { at_ms: now, run: run_id.map(str::to_owned) })));
        }
        if notices.is_empty() && marks.is_empty() {
            return Ok(false);
        }
        let (ws, run, kind) = (workspace_id.to_owned(), run_id.map(str::to_owned), format!("{KIND_PREFIX}{conv}"));
        let rows: Vec<_> = notices.into_iter().map(|(section, event)| (notice(&turn.title, conv, section, now), event)).collect();
        let told = self.store.transaction(move |c, at| {
            for (key, value) in &marks {
                crate::store::set_told_in(c, &ws, key, value, at)?;
            }
            for (body, event) in &rows {
                crate::store::insert_event_row(c, &ws, crate::model::COORDINATOR, &kind, body, Some(*event), at)?;
            }
            if let Some(run) = &run {
                crate::wake_batches::settled_delivered_in(c, run, at)?;
            }
            Ok(!rows.is_empty())
        });
        if told.is_err() {
            // The turn is read again: its failure counts once.
            match failed_before {
                Some(count) => state.failures.insert(conv.to_owned(), count),
                None => state.failures.remove(conv),
            };
        }
        told
    }

    fn watched_section(&self, project: &Project, turn: &WatchedTurn) -> String {
        let name = named(&turn.title, &turn.conversation_id);
        let what = match &turn.end {
            TurnEnd::Failed(code) => format!("failed (error: {})", text::bound(code, 200)),
            _ => "finished its turn".to_owned(),
        };
        let mut out = format!("Conversation {name}, which the owner asked you to watch, {what}.");
        match turn.answer.trim() {
            "" => {}
            _ if project.device_only() => out.push_str(" The owner keeps results on this device; its answer is in that conversation."),
            answer => {
                out.push_str(" Its answer:\n");
                out.push_str(&self.ports.wrap_untrusted("a conversation of this project (its answer)", &text::bound(answer, 1_500)));
            }
        }
        out
    }

    /// Requested results wait for the owner. Time-sensitive notices expire.
    /// Both wait while the owner has `UNREAD_MAX` replies unanswered.
    /// The agents' own events are never held.
    pub(crate) fn watch_gate(&self, project: &Project, pending: Vec<InboxItem>) -> MissionsResult<Vec<InboxItem>> {
        // n10 E1: what may wake the coordinator and in which order is
        // `engine::wake_group` (K8.1); here only the watch's own notices.
        if !pending.iter().any(is_notice) {
            return Ok(pending);
        }
        let now = self.ports.now_ms();
        let (stale, pending): (Vec<InboxItem>, Vec<InboxItem>) = pending
            .into_iter()
            .partition(|i| {
                if !is_notice(i) {
                    return false;
                }
                let body = parsed(i);
                let Some(at) = body["atMs"].as_i64() else { return true };
                let requested = i.event == Some(crate::model::EventKind::WatchNotice)
                    && i.kind.strip_prefix(KIND_PREFIX).is_some_and(|id| {
                        body["conversationId"].as_str() == Some(id)
                            && project.settings.watched_conversations.iter().any(|c| c == id)
                    });
                !requested && now.saturating_sub(at) >= WINDOW_MS
            });
        if !stale.is_empty() {
            self.store.mark_delivered(stale.iter().map(|i| i.id).collect(), Some(STALE.into()))?;
        }
        let unread = self.ports.owner_message(project).map_or(0, |owner| owner.replies_since);
        if unread < UNREAD_MAX {
            return Ok(pending);
        }
        Ok(pending.into_iter().filter(|i| !is_notice(i)).collect())
    }

    /// `missions_watch`: the owner's words about what the Coordinator
    /// watches. `only_own` true watches only the conversations it started;
    /// `watch` / `unwatch` add or drop conversations (their id or link).
    pub fn set_watch(
        &self,
        workspace_id: &str,
        only_own: Option<bool>,
        watch: &[String],
        unwatch: &[String],
    ) -> MissionsResult<Project> {
        let project = self.project_of(workspace_id)?;
        let id = |reference: &String| {
            let reference = reference.trim();
            reference.strip_prefix(text::LINK_PREFIX).unwrap_or(reference).trim().to_owned()
        };
        let watch: Vec<String> = watch.iter().map(id).filter(|c| !c.is_empty()).collect();
        let unwatch: Vec<String> = unwatch.iter().map(id).collect();
        if watch.iter().any(|c| c == &project.coordinator_conversation_id) {
            return Err(crate::error::MissionsError::invalid(
                "missions_watch_invalid",
                "That is your own conversation; name another conversation of the project.",
            ));
        }
        let updated = self.store.update_project(workspace_id, move |p| {
            if let Some(only) = only_own {
                p.settings.watch_only_own = only;
            }
            let list = &mut p.settings.watched_conversations;
            list.retain(|c| !unwatch.contains(c));
            for conversation in watch {
                if !list.contains(&conversation) {
                    list.push(conversation);
                }
            }
            if list.len() > WATCHED_MAX {
                return Err(crate::error::MissionsError::invalid(
                    "missions_watch_invalid",
                    format!("You can watch at most {WATCHED_MAX} conversations; stop watching some first."),
                ));
            }
            Ok(())
        })?;
        self.ports.changed(&updated);
        Ok(updated)
    }
}
