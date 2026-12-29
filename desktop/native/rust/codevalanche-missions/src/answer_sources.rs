//! F03 and the reasons of a wake (F04), 23 Dec 2026: what each turn of the
//! coordinator was told, as recorded when it was delivered. The five threads of
//! a summary are these five, never the five that happen to work now.
use crate::engine::Missions;
use crate::model::{EventKind, InboxItem, COORDINATOR};
use crate::{MissionsResult, MissionsStore};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

/// The answers whose sources are given, latest first, each with all of its own:
/// the overview is read again and again, so it does not grow with the project.
const ANSWERS: usize = 400;

/// What the screen has words for; an update with none is shown without a reason.
fn event_name(event: EventKind) -> &'static str {
    match event {
        EventKind::AgentFailed => "failed",
        EventKind::AgentFinished | EventKind::CallFinished => "finished",
        EventKind::QuestionUnanswered => "asked",
        EventKind::OwnerAnswered | EventKind::QuestionAnswered => "answered",
        EventKind::OwnerWrote => "owner_wrote",
        EventKind::OwnerAction => "owner_action",
        EventKind::FileConflict => "file_conflict",
        EventKind::EvidenceStale => "check_stale",
        EventKind::DeliveryProblem => "merge_problem",
        EventKind::Delivered => "merged",
        EventKind::DeliveryWaiting => "merge_waits",
        EventKind::PossiblyStuck => "silent",
        EventKind::LongStep => "long_step",
        EventKind::PeerNote => "peer",
        EventKind::ProjectMessage => "project_message",
        EventKind::WatchNotice => "watched",
        EventKind::AppSignal => "app_signal",
    }
}

struct Told {
    id: i64,
    run: String,
    kind: String,
    event: Option<EventKind>,
    at_ms: i64,
    /// A watched conversation is no agent of the project: its notice names it (title, id).
    watched: Option<(String, String)>,
    incoming: Option<(String, String)>,
}

impl Told {
    fn of(item: InboxItem) -> Self {
        let incoming = crate::project_messages::is_unasked(&item).then(|| {
            let body = serde_json::from_str::<Value>(&item.body).ok()?;
            Some((body["title"].as_str()?.to_owned(), body["message"].as_str()?.to_owned()))
        }).flatten();
        Told {
            incoming, id: item.id, event: item.event, at_ms: item.created_at_ms,
            kind: crate::owner_actions::note_agent(&item).unwrap_or(&item.kind).to_owned(),
            watched: item.kind.starts_with(crate::watch::KIND_PREFIX).then(|| crate::watch::heading_of(&item)).flatten(),
            run: item.delivered_run_id.unwrap_or_default(),
        }
    }
}

impl MissionsStore {
    /// The coordinator's delivered updates, oldest first. Read back from the
    /// latest delivery, along the index, only as far as `answers` turns go.
    fn told(&self, workspace: &str, answers: usize) -> MissionsResult<Vec<Told>> {
        let ws = workspace.to_owned();
        self.read(move |conn| {
            let mut stmt = conn.prepare(&format!(
                "SELECT {} FROM missions_inbox WHERE workspace_id = ?1 AND recipient = ?2 AND delivered_at_ms IS NOT NULL \
                 AND delivered_run_id LIKE 'run\\_%' ESCAPE '\\' ORDER BY delivered_at_ms DESC, id DESC",
                crate::store::INBOX_COLUMNS))?;
            let (mut runs, mut told) = (HashSet::new(), vec![]);
            for row in stmt.query_map(rusqlite::params![ws, COORDINATOR], crate::store::inbox_row)? {
                let item = Told::of(row?);
                if !runs.contains(&item.run) {
                    if runs.len() == answers {
                        break;
                    }
                    runs.insert(item.run.clone());
                }
                told.push(item);
            }
            told.sort_by_key(|item| item.id);
            Ok(told)
        })
    }

    /// The turn each report since `since_ms` was about, by its agent and its
    /// moment: an agent's report and the update it leaves are written together.
    fn reported_turns(&self, workspace: &str, since_ms: i64) -> MissionsResult<HashMap<(String, i64), String>> {
        let ws = workspace.to_owned();
        self.read(move |conn| {
            let mut stmt = conn.prepare(
                "SELECT agent_id, created_at_ms, run_id FROM missions_posts WHERE workspace_id = ?1 AND created_at_ms >= ?2 AND run_id IS NOT NULL")?;
            let rows = stmt.query_map(rusqlite::params![ws, since_ms], |r| Ok(((r.get(0)?, r.get(1)?), r.get(2)?)))?;
            rows.collect()
        })
    }
}

impl Missions {
    /// `[{runId, sources: [{agentId, conversationId, title, event, atMs, messageId}]}]`,
    /// one source per agent (its last update of that turn). An update of nobody in
    /// particular (a scheduled task's answer) has no agent. `messageId`: the answer
    /// of the agent's turn the update was about, when it was a turn's.
    pub fn answer_sources(&self, workspace: &str) -> MissionsResult<Value> {
        let told = self.store.told(workspace, ANSWERS)?;
        let sent = self.store.sent_project_messages(workspace, ANSWERS)?;
        if told.is_empty() && sent.is_empty() { return Ok(json!([])); }
        let reported = match told.iter().map(|item| item.at_ms).min() {
            Some(since) => self.store.reported_turns(workspace, since)?,
            None => HashMap::new(),
        };
        let agents: HashMap<String, crate::Agent> = self.store.agents(workspace)?.into_iter().map(|a| (a.agent_id.clone(), a)).collect();
        let (mut turns, mut places): (Vec<(String, Vec<Told>)>, HashMap<String, usize>) = Default::default();
        for item in told {
            let at = *places.entry(item.run.clone()).or_insert_with(|| {
                turns.push((item.run.clone(), vec![]));
                turns.len() - 1
            });
            let sources = &mut turns[at].1;
            if let Some(same) = sources.iter_mut().find(|other| other.kind == item.kind) {
                *same = item;
            } else {
                sources.push(item);
            }
        }
        let mut turns: Vec<Value> = turns.into_iter().map(|(run, sources)| json!({"runId": run, "sources": sources.into_iter().map(|item| {
            if let Some((title, message)) = item.incoming {
                return json!({"agentId":null, "conversationId":null, "title":title, "event":"project_message",
                    "atMs":item.at_ms, "projectMessage":{"kind":"from","message":message}});
            }
            let agent = agents.get(&item.kind);
            let (title, conversation) = agent.map(|a| (a.title.clone(), a.conversation_id.clone())).or(item.watched).unzip();
            json!({
                "agentId": agent.map(|a| &a.agent_id), "conversationId": conversation, "title": title,
                "event": item.event.map(event_name), "atMs": item.at_ms,
                "messageId": reported.get(&(item.kind, item.at_ms)).map(|run| format!("desktop-run-assistant:{run}")),
            })
        }).collect::<Vec<_>>()})).collect();
        for (run, source) in sent {
            if let Some(sources) = places.get(&run).and_then(|i| turns.get_mut(*i)).and_then(|t| t["sources"].as_array_mut()) {
                sources.push(source);
            } else {
                places.insert(run.clone(), turns.len());
                turns.push(json!({"runId":run, "sources":[source]}));
            }
        }
        Ok(Value::Array(turns))
    }
}

#[cfg(test)]
mod tests {
    use crate::engine_tests::{setup, start, WS};
    use crate::Phase;

    #[test]
    fn a_summary_keeps_the_exact_threads_it_was_told_about() {
        let dir = tempfile::tempdir().unwrap();
        let (missions, fake) = setup(&dir);
        start(&missions, "c1", 6);
        fake.set("run_coord_1", Phase::Finished, "Started.", 2);
        let agents = missions.store.agents(WS).unwrap();
        for agent in agents.iter().take(5) {
            fake.finish(agent.run_id.as_deref().unwrap());
        }
        fake.set(agents[5].run_id.as_deref().unwrap(), Phase::Failed, "", 3);
        for _ in 0..6 {
            fake.advance_for_tests(60_000);
            missions.tick(WS).unwrap();
        }
        let run = missions.store.project(WS).unwrap().unwrap().coordinator_run_id.unwrap();
        assert_ne!(run, "run_coord_1");
        let first = missions.answer_sources(WS).unwrap();
        let of = |view: &serde_json::Value| view.as_array().unwrap().iter().find(|turn| turn["runId"] == run.as_str()).unwrap()["sources"].clone();
        let told: std::collections::BTreeSet<&str> = agents.iter().take(5).map(|a| a.agent_id.as_str()).collect();
        let named = of(&first);
        let named: std::collections::BTreeSet<&str> = named.as_array().unwrap().iter()
            .filter(|s| s["event"] == "finished").filter_map(|s| s["agentId"].as_str()).collect();
        assert_eq!(named, told, "{first}");
        // Later work changes who is active, not what that answer was about.
        start(&missions, "c2", 3);
        missions.stop_agent(WS, &agents[0].agent_id, true).ok();
        assert_eq!(of(&missions.answer_sources(WS).unwrap()), of(&first));
    }

    /// The sources recorded for the coordinator's turn `run`.
    fn sources(missions: &crate::Missions, run: &str) -> serde_json::Value {
        let view = missions.answer_sources(WS).unwrap();
        view.as_array().unwrap().iter().find(|turn| turn["runId"] == run).map(|turn| turn["sources"].clone()).unwrap_or_default()
    }

    #[test]
    fn a_source_names_the_answer_of_the_turn_it_was_about() {
        let dir = tempfile::tempdir().unwrap();
        let (missions, fake) = setup(&dir);
        start(&missions, "c1", 1);
        fake.set("run_coord_1", Phase::Finished, "Started.", 2);
        let agent = missions.store.agents(WS).unwrap().remove(0);
        let worked = agent.run_id.clone().unwrap();
        fake.finish(&worked);
        for _ in 0..3 {
            fake.advance_for_tests(60_000);
            missions.tick(WS).unwrap();
        }
        let run = missions.store.project(WS).unwrap().unwrap().coordinator_run_id.unwrap();
        // The agent works again since: the source is still the answer that was told.
        missions.message_agent(WS, &agent.agent_id, "One more thing.", false).unwrap();
        missions.tick(WS).unwrap();
        assert_ne!(missions.store.agent(&agent.agent_id).unwrap().unwrap().run_id.unwrap(), worked);
        assert_eq!(sources(&missions, &run)[0]["messageId"], format!("desktop-run-assistant:{worked}"));
        // An update that is about no turn names none.
        let id = missions.store.push_event(WS, &agent.agent_id, "note", crate::model::EventKind::AppSignal).unwrap();
        missions.store.mark_delivered(vec![id], Some("run_note".into())).unwrap();
        assert!(sources(&missions, "run_note")[0]["messageId"].is_null());
    }

    #[test]
    fn a_watched_conversation_is_a_source_that_can_be_opened() {
        let dir = tempfile::tempdir().unwrap();
        let (missions, fake) = setup(&dir);
        missions.set_watch(WS, None, &["cwc_mine".into()], &[]).unwrap();
        let ended = |id: &str, title: &str, files: &[&str]| missions.observe_turn(WS, crate::watch::WatchedTurn {
            conversation_id: id.into(), title: title.into(), end: crate::watch::TurnEnd::Finished,
            answer: "Done.".into(), changed_files: files.iter().map(|f| f.to_string()).collect(),
        }).unwrap();
        // The end of a watched turn waits for news that needs a decision: two chats changed one file.
        assert!(ended("cwc_mine", "My chat", &[]));
        ended("cwc_a", "Chat A", &["src/pay.rs"]);
        assert!(ended("cwc_b", "Chat B", &["src/pay.rs"]));
        missions.tick(WS).unwrap();
        let run = fake.w().started.last().unwrap().0.clone();
        let named: Vec<_> = sources(&missions, &run).as_array().unwrap().iter()
            .map(|s| (s["conversationId"].clone(), s["title"].clone(), s["event"].clone(), s["agentId"].is_null())).collect();
        assert_eq!(named, [("cwc_mine".into(), "My chat".into(), "watched".into(), true), ("cwc_b".into(), "Chat B".into(), "file_conflict".into(), true)]);
        // A notice kept without its conversation stays as it was shown.
        let id = missions.store.push_event(WS, "watch:cwc_old", "It failed.", crate::model::EventKind::WatchNotice).unwrap();
        missions.store.mark_delivered(vec![id], Some("run_old".into())).unwrap();
        assert!(sources(&missions, "run_old")[0]["conversationId"].is_null());
    }

    #[test]
    fn an_answer_keeps_all_its_sources_and_only_the_latest_answers_are_read() {
        let dir = tempfile::tempdir().unwrap();
        let (missions, _fake) = setup(&dir);
        start(&missions, "c1", 3);
        let agents = missions.store.agents(WS).unwrap();
        // 20,000 updates, 20 to an answer, each with the text of a real one.
        missions.store.transaction(move |conn, _| {
            let body = "The report. ".repeat(250);
            for n in 0..20_000_i64 {
                conn.execute(
                    "INSERT INTO missions_inbox (workspace_id, recipient, kind, body, created_at_ms, delivered_at_ms, delivered_run_id, event_kind) \
                     VALUES (?1, 'coordinator', ?2, ?3, ?4, ?5, ?6, 'agent_finished')",
                    rusqlite::params![WS, agents[n as usize % 3].agent_id, body, n, n / 20, format!("run_n{}", n / 20)],
                )?;
            }
            Ok(())
        }).unwrap();
        let began = std::time::Instant::now();
        let view = missions.answer_sources(WS).unwrap();
        eprintln!("answer_sources over 20000 updates: {:?}, {} bytes", began.elapsed(), view.to_string().len());
        let turns = view.as_array().unwrap();
        assert_eq!(turns.len(), super::ANSWERS);
        assert!(turns.iter().all(|turn| turn["sources"].as_array().unwrap().len() == 3), "each list is whole");
        assert_eq!((&turns[0]["runId"], &turns[turns.len() - 1]["runId"]), (&"run_n600".into(), &"run_n999".into()));
    }
}
