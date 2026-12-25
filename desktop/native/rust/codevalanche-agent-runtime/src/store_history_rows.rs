//! The run-history rows kept between starts (28 Nov 2026): a disposable, signed file.
//!
//! Maintainer's installed app read the whole journal (485 MB, 783,067 events) at the first history
//! request of every start: 10 to 26 s and up to +887 MB, to rebuild a few facts per run that the
//! process before it had already worked out. They are now written next to the journal and read
//! back at the next start. The journal decides which of them can still be believed
//! (`Journal::current_history_rows`); a run it does not vouch for is read from the journal, as
//! before. Losing this file costs time, never the truth.
use super::*;
use std::io::Read;
use std::sync::atomic::Ordering;

const FILE: &str = "events.history-rows.json";
const SCHEMA: &str = "codevalanche-run-history-rows@1";
const MAX_BYTES: u64 = 64 * 1024 * 1024;

/// A kept run: its id, the event count its facts were worked out at, and the facts.
pub(crate) type KeptHistoryRow = (String, u64, Value);

fn read_envelope(root: &std::path::Path) -> Option<(String, Value)> {
    let path = codevalanche_projects::fs::checked_path(root, FILE, false).ok()?;
    let file = codevalanche_fs_journal::io_scope::File::open(path).ok()?;
    if file.metadata().ok()?.len() > MAX_BYTES {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(MAX_BYTES + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 > MAX_BYTES {
        return None;
    }
    let mut envelope: Value = serde_json::from_slice(&bytes).ok()?;
    let proof = envelope["proof"].take();
    match envelope["payload"].take() {
        Value::String(text) => Some((text, proof)),
        _ => None,
    }
}

impl RuntimeStore {
    /// Changes whenever the journal's past was rewritten (a compaction, expired archive details):
    /// facts worked out before it are never written to disk again.
    pub(crate) fn history_epoch(&self) -> u64 {
        self.history_epoch.load(Ordering::SeqCst)
    }

    /// Called by whoever rewrote the journal's past.
    pub(super) fn forget_history_rows(&self) {
        let epoch = self.history_epoch.fetch_add(1, Ordering::SeqCst) + 1;
        self.handoff_facts.rewritten(epoch);
        self.remove_history_rows_file();
    }

    fn remove_history_rows_file(&self) {
        if let Ok(path) = codevalanche_projects::fs::checked_path(&self.config.root_dir, FILE, true) {
            let _ = codevalanche_fs_journal::io_scope::remove_file(&path);
        }
    }

    /// Writes the kept rows, signed by the journal. Answers how many runs it vouched for: a run
    /// that moved on while its facts were worked out is left out and read again next time.
    ///
    /// `epoch`: the `history_epoch` the caller read before it chose the rows. If the journal's
    /// past was rewritten since, nothing is written.
    pub(crate) fn save_history_rows(&self, epoch: u64, rows: Vec<KeptHistoryRow>) -> AgentResult<usize> {
        let writer = self.writer.as_ref().ok_or_else(unsigned_mutation)?;
        if self.history_epoch() != epoch {
            return Err(unknown());
        }
        let mut counts = HashMap::new();
        let mut runs = serde_json::Map::new();
        for (id, count, facts) in rows {
            counts.insert(id.clone(), count);
            runs.insert(id, json!({"count": count, "facts": facts}));
        }
        let text = serde_json::to_string(&json!({"schema": SCHEMA, "runs": runs})).map_err(|_| unknown())?;
        // The text is written once more inside the envelope, as a JSON string.
        if text.len() as u64 > MAX_BYTES / 3 {
            return Err(unknown());
        }
        let (proof, text) = writer
            .exclusive(move |journal| journal.seal_history_rows(&counts, &text).map(|proof| (proof, text)))
            .map_err(AgentError::from)?
            .map_err(AgentError::from)?;
        let sealed = proof["runs"].as_object().map_or(0, |runs| runs.len());
        let envelope = serde_json::to_string(&json!({"payload": text, "proof": proof})).map_err(|_| unknown())?;
        if self.history_epoch() != epoch {
            return Err(unknown());
        }
        let path = codevalanche_projects::fs::checked_path(&self.config.root_dir, FILE, true)?;
        codevalanche_projects::fs::write_atomic(
            &path,
            codevalanche_projects::fs::private_stream(|file| Ok(file.write_all(envelope.as_bytes())?)),
        )?;
        // A rewrite that finished while this was being written removed the file before it
        // existed; it is removed again here.
        if self.history_epoch() != epoch {
            self.remove_history_rows_file();
            return Err(unknown());
        }
        Ok(sealed)
    }

    /// The kept rows the journal still vouches for.
    ///
    /// `Err`: the journal cannot say yet (its verification has not finished); ask again later.
    /// `Ok(None)`: there is no file, or it is not to be believed; nothing more to ask.
    pub(crate) fn load_history_rows(&self) -> AgentResult<Option<Vec<KeptHistoryRow>>> {
        let writer = self.writer.as_ref().ok_or_else(unsigned_mutation)?;
        self.require_verified()?;
        let Some((text, proof)) = read_envelope(&self.config.root_dir) else {
            return Ok(None);
        };
        let answer = writer
            .exclusive(move |journal| journal.current_history_rows(&proof, &text).map(|current| (current, text)))
            .map_err(AgentError::from)?;
        let Ok((current, text)) = answer else {
            return Ok(None);
        };
        let Ok(payload) = serde_json::from_str::<Value>(&text) else {
            return Ok(None);
        };
        let Some(runs) = payload["runs"].as_object().filter(|_| payload["schema"] == SCHEMA) else {
            return Ok(None);
        };
        Ok(Some(
            current
                .into_iter()
                .filter_map(|(id, count)| {
                    let entry = runs.get(&id)?;
                    (entry["count"] == count).then(|| (id, count, entry["facts"].clone()))
                })
                .collect(),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: &str = "2026-11-28T10:00:00.000Z";

    fn fixture() -> (PathBuf, JournalConfig) {
        let base = std::env::var_os("FN3_TEST_ROOT").expect("owned FN3_TEST_ROOT required");
        let tmp = tempfile::tempdir_in(base).unwrap().keep();
        let config = JournalConfig {
            root_dir: tmp.join("journal"),
            owner_id: "history-rows-fixture".into(),
            external_key: None,
            created_at: NOW.into(),
        };
        (tmp, config)
    }
    fn start(store: &RuntimeStore, run: &str) {
        store
            .append(
                run,
                "run.started",
                &json!({
                    "actor":{"id":"fixture","kind":"local_user"},
                    "workspace":{"id":"workspace_fixture","rootRef":"fixture-root"},
                    "permissionSnapshot":[], "goal":"fixture"
                }),
                NOW,
            )
            .unwrap();
    }
    fn step(store: &RuntimeStore, run: &str) {
        store.append(run, "run.checkpointed", &json!({}), NOW).unwrap();
    }
    fn sorted(rows: Option<Vec<KeptHistoryRow>>) -> Vec<KeptHistoryRow> {
        let mut rows = rows.expect("the kept file is believed");
        rows.sort_by(|a, b| a.0.cmp(&b.0));
        rows
    }
    fn kept() -> Vec<KeptHistoryRow> {
        vec![
            ("run_alpha".into(), 2, json!({"row": "alpha facts"})),
            ("run_bravo".into(), 1, json!({"row": "bravo facts"})),
        ]
    }

    #[test]
    fn rows_kept_before_a_restart_come_back_and_a_run_that_moved_does_not() {
        let (_tmp, config) = fixture();
        let store = RuntimeStore::open(config.clone()).unwrap();
        start(&store, "run_alpha");
        step(&store, "run_alpha");
        start(&store, "run_bravo");
        assert_eq!(store.load_history_rows().unwrap(), None, "nothing kept yet");
        assert_eq!(store.save_history_rows(store.history_epoch(), kept()).unwrap(), 2);
        assert_eq!(sorted(store.load_history_rows().unwrap()), kept());

        // A start: the store is opened again; nothing was read from the journal for these rows.
        drop(store);
        let store = RuntimeStore::open(config.clone()).unwrap();
        assert_eq!(sorted(store.load_history_rows().unwrap()), kept());

        // One run moves on: its kept row is no longer given; the other still is.
        step(&store, "run_bravo");
        assert_eq!(sorted(store.load_history_rows().unwrap()), kept()[..1].to_vec());
        drop(store);
        let store = RuntimeStore::open(config).unwrap();
        assert_eq!(sorted(store.load_history_rows().unwrap()), kept()[..1].to_vec());
    }

    #[test]
    fn a_count_the_journal_does_not_have_is_never_kept() {
        let (_tmp, config) = fixture();
        let store = RuntimeStore::open(config).unwrap();
        start(&store, "run_alpha");
        let rows = vec![
            ("run_alpha".into(), 9, json!({"row": "from a longer run"})),
            ("run_unknown".into(), 1, json!({"row": "of no run"})),
        ];
        assert_eq!(store.save_history_rows(store.history_epoch(), rows).unwrap(), 0);
        assert_eq!(sorted(store.load_history_rows().unwrap()), vec![]);
    }

    #[test]
    fn a_file_changed_by_hand_is_not_believed() {
        let (_tmp, config) = fixture();
        let store = RuntimeStore::open(config.clone()).unwrap();
        start(&store, "run_alpha");
        step(&store, "run_alpha");
        start(&store, "run_bravo");
        store.save_history_rows(store.history_epoch(), kept()).unwrap();
        let file = config.root_dir.join(FILE);
        let text = std::fs::read_to_string(&file).unwrap();
        assert!(text.contains("alpha facts"));
        // The facts changed.
        std::fs::write(&file, text.replace("alpha facts", "other facts")).unwrap();
        assert_eq!(store.load_history_rows().unwrap(), None);
        // The count changed, in the signed part.
        let forged = text.replace("[1,\"run.started\"]", "[2,\"run.started\"]");
        assert_ne!(forged, text);
        std::fs::write(&file, forged).unwrap();
        assert_eq!(store.load_history_rows().unwrap(), None);
        // Not JSON at all.
        std::fs::write(&file, b"{").unwrap();
        assert_eq!(store.load_history_rows().unwrap(), None);
        // The file as it was written is believed again.
        std::fs::write(&file, &text).unwrap();
        assert_eq!(sorted(store.load_history_rows().unwrap()), kept());
    }

    #[test]
    fn a_rewrite_of_the_journals_past_forgets_what_was_kept() {
        let (_tmp, config) = fixture();
        let store = RuntimeStore::open(config.clone()).unwrap();
        start(&store, "run_alpha");
        step(&store, "run_alpha");
        let epoch = store.history_epoch();
        store.save_history_rows(epoch, kept()).unwrap();
        store.forget_history_rows();
        assert_eq!(store.history_epoch(), epoch + 1);
        assert!(!config.root_dir.join(FILE).exists());
        assert_eq!(store.load_history_rows().unwrap(), None);
        // Rows chosen before the rewrite are not written after it.
        assert!(store.save_history_rows(epoch, kept()).is_err());
        assert!(!config.root_dir.join(FILE).exists());
        assert_eq!(store.save_history_rows(epoch + 1, kept()).unwrap(), 1);
    }

    /// Audit 1.1.85.2 #3: a run a previous process admitted stays known as
    /// such after this process rewrites the journal's past (the hourly
    /// expiry pass, a compaction); a run admitted here never counts.
    #[test]
    fn a_run_from_before_the_opening_stays_known_after_a_rewrite_of_the_past() {
        let (_tmp, config) = fixture();
        let store = RuntimeStore::open(config.clone()).unwrap();
        start(&store, "run_alpha");
        drop(store);
        let store = RuntimeStore::open(config.clone()).unwrap();
        start(&store, "run_bravo");
        assert!(store.run_predates_open("run_alpha").unwrap());
        assert!(!store.run_predates_open("run_bravo").unwrap());
        assert!(!store.run_predates_open("run_unknown").unwrap());
        store.forget_history_rows();
        assert!(store.history_epoch() > 0);
        assert!(store.run_predates_open("run_alpha").unwrap());
        assert!(!store.run_predates_open("run_bravo").unwrap());
    }
}
