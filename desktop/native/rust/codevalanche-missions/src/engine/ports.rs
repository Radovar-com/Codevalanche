//! What the engine asks of the app around it (the `Ports` trait).
//! Moved out of `engine.rs` unchanged (28 Nov 2026).

use super::*;
use serde_json::Value;

pub trait Ports: Send + Sync {
    /// I3: the existing automation owner; never a second scheduler in Missions.
    fn create_routine(&self, _project: &Project, _proposal: &crate::routines::RoutineProposal) -> MissionsResult<serde_json::Value> {
        Err(MissionsError::conflict("missions_routine_engine_unavailable", "The automation engine is unavailable."))
    }
    fn list_routines(&self, _project: &Project) -> MissionsResult<Vec<serde_json::Value>> {
        Err(MissionsError::conflict("missions_routine_engine_unavailable", "The automation engine is unavailable."))
    }
    fn now_ms(&self) -> i64;
    /// 1.1.73.7: whether a run still executes now, asked of what the runtime
    /// holds in memory (no replay of the run's journal). The 1.1.73.6 card
    /// state replayed every idle or done agent's whole run on each view, and
    /// opening a project with many past agents never finished loading.
    fn run_executing(&self, run_id: &str) -> bool {
        self.observe(run_id).is_some_and(|o| matches!(o.phase, Phase::Running | Phase::Waiting | Phase::QuotaPaused))
    }
    /// Actual admitted run identity, when reported by the runtime; never the
    /// project's mutable default. Used only for historical attribution.
    fn model_of_run(&self,_run_id:&str)->Option<String> {None}
    /// Round 3 (H5): the run's journal events, oldest first, for the context
    /// reading the meter on screen shows (`context_use`). `None`: unreadable.
    fn run_events(&self, _run_id: &str) -> Option<Vec<serde_json::Value>> { None }
    /// A terminal wake can be replayed automatically only if the runtime
    /// proves it never dispatched to the model. An unreadable run is uncertain.
    fn wake_proven_not_dispatched(&self, _run_id: &str) -> bool { false }
    /// K9.1 (n10 A2): the class of a run failure code (`code`, without its
    /// detail), from the runtime's one table; `None` when it has none.
    fn failure_class(&self, _code: &str) -> Option<FailureClass> {
        None
    }
    /// A new normal conversation for an agent (idempotent per `key`).
    fn create_conversation(&self, project: &Project, title: &str, key: &str) -> MissionsResult<String>;
    /// Read-only list of non-archived conversations started directly by the owner
    /// in this same workspace (e.g. manual tasks like "Astra 6.2"), so the
    /// Coordinator can inspect them via `missions_list_agents` / `missions_read_agent`
    /// without gaining stop/write/close control over them.
    fn owner_project_tasks(&self, _project: &Project) -> Vec<serde_json::Value> {
        Vec::new()
    }
    /// The agent's own checkout (`isolation: "worktree"`); returns its folder.
    fn create_worktree(&self, project: &Project, conversation_id: &str) -> MissionsResult<String>;
    /// n10 D2.2: an own checkout that starts at `start_point` (a commit), not
    /// at the branch's head. A host that cannot says so; it never starts
    /// the checkout somewhere else.
    fn create_worktree_at(&self, project: &Project, conversation_id: &str, start_point: &str) -> MissionsResult<String> {
        if start_point == "HEAD" {
            return self.create_worktree(project, conversation_id);
        }
        Err(MissionsError::conflict("missions_worktree_failed", "This app cannot start a checkout at a given commit."))
    }
    fn create_worktree_from_local(&self, _project: &Project, _conversation_id: &str) -> MissionsResult<String> {
        Err(MissionsError::conflict("missions_worktree_failed", "This app cannot prepare a copy with local files."))
    }
    fn worktree_source(&self, _path: &str) -> Option<serde_json::Value> { None }
    /// G4: one read requested by the coordinator, never a background poll.
    fn pr_status(&self, _project: &Project, _agent: &Agent, _repository: &str, _branch: &str) -> MissionsResult<serde_json::Value> {
        Ok(serde_json::json!({"available":false}))
    }
    fn publication_repository(&self, project: &Project, agent: &Agent, remote: &str) -> MissionsResult<Option<String>> {
        let root = agent.worktree_path.as_ref().map(std::path::PathBuf::from).or_else(|| match self.repo_choice(project) {
            crate::repo_roots::RepoChoice::Repo { root, .. } => Some(root), _ => None,
        });
        Ok(root.and_then(|p| crate::remote::repository_for_push(&p, remote)))
    }
    /// Whether the project folder can give an agent its own checkout (a Git
    /// repository with a commit).
    fn worktrees_supported(&self, _project: &Project) -> bool {
        false
    }
    /// n10-G1a (K10.1, K10.2): the repository agents' own checkouts come
    /// from, the owner's `repoRoots` choice first. Without a host answer, the
    /// project folder is that repository when it can give checkouts.
    /// n10 F2 (F2.1 (1)): the project's name and folder as the owner sees
    /// them. `None`: the header says "this project" and the repository root.
    fn project_place(&self, _project: &Project) -> Option<(String, String)> {
        None
    }
    /// n10 F2 (F2.1 (2)): the branch and commit an agent starts from: the
    /// project repository's branch, and the commit of `folder` (the agent's
    /// fresh checkout) or of the repository. `None` without a commit.
    fn start_base(&self, project: &Project, folder: Option<&str>) -> Option<(String, String)> {
        let root = match self.repo_choice(project) {
            crate::repo_roots::RepoChoice::Repo { root, .. } if !root.as_os_str().is_empty() => Some(root),
            _ => None,
        };
        // 1.1.73.6 (retest 23 Nov): an agent given its own repository in a
        // project with several (Creator\Creator inside Creator) read "the folder
        // has no Git commit yet". Its copy knows its commit and its repository.
        let root = root.or_else(|| folder.and_then(|copy| crate::repo_roots::source_repository(std::path::Path::new(copy))))?;
        let dir = folder.map(std::path::PathBuf::from).unwrap_or_else(|| root.clone());
        let branch = crate::repo_roots::git(&root, &["symbolic-ref", "--short", "-q", "HEAD"]).unwrap_or_else(|| "(detached)".into());
        let commit = crate::repo_roots::git(&dir, &["rev-parse", "--short=12", "HEAD"])?;
        Some((branch, commit))
    }
    fn repo_choice(&self, project: &Project) -> crate::repo_roots::RepoChoice {
        if self.worktrees_supported(project) {
            crate::repo_roots::RepoChoice::Repo { root: Default::default(), relative: Default::default(), announce: false }
        } else {
            crate::repo_roots::RepoChoice::Folder { code: crate::repo_roots::NOT_FOUND_CODE }
        }
    }
    /// Removes an agent's own checkout when it changed nothing (no
    /// uncommitted file, no commit outside the project's branch), as Claude
    /// does with a worktree agent. `true` only when it is gone.
    fn remove_unchanged_worktree(&self, _project: &Project, _path: &str) -> bool {
        false
    }
    /// Startup compensation needs positive proof that this copy was created
    /// for this attempt and has never started preparation or native admission.
    fn compensate_new_worktree(&self, _project: &Project, _path: &str) -> bool { false }
    /// Whether this host polls every project on the steady two-second beat,
    /// so a long gap between two polls is time the PC was asleep. Fakes that
    /// jump the clock between polls say no.
    fn steady_poll(&self) -> bool {
        false
    }
    /// n10-G2b: what the journal saw the run's turn change; `None` when it
    /// kept no turn for the run (or this host keeps no journal).
    fn turn_files(&self, _project: &Project, _run_id: &str) -> Option<TurnFiles> {
        None
    }
    /// n10-G2b.6: `path` back to its content before the turn of `run_id`, as
    /// a new turn in the journal.
    fn restore_file(&self, _project: &Project, _run_id: &str, _path: &str, _folder: Option<&str>) -> MissionsResult<FileRestore> {
        Ok(FileRestore::NoSnapshot)
    }
    /// The app holds every new run for now (Safe Reset is stopping them): a
    /// start refused meanwhile says nothing about the agent, which keeps waiting.
    fn starts_held(&self) -> bool {
        false
    }
    /// Starts a run; returns its id.
    fn start_run(&self, project: &Project, start: &RunStart) -> MissionsResult<String>;
    /// A3 0005: the project's open owner cards (failed or refused wakes)
    /// changed, so a screen showing them reads them again.
    fn owner_cards_changed(&self, _workspace_id: &str) {}
    /// n10 A3 (K8.11): the run the runtime already admitted for exactly this
    /// saved request (`project` as the request was saved, its start, its
    /// hash), if any; asked before a saved wake group is sent again. `None`
    /// by default: the resend itself finds it (admission is idempotent).
    fn lookup_admission(&self, _project: &Project, _start: &RunStart, _request_hash: &str) -> MissionsResult<Option<String>> {
        Ok(None)
    }
    /// The conversation picker at an explicit restart, if this host has one.
    fn coordinator_picker_snapshot(&self, _project: &Project) -> MissionsResult<Option<Value>> { Ok(None) }
    /// Takes the next selection once, before a new wake is saved.
    fn coordinator_wake_target(&self, project: &Project) -> MissionsResult<Option<Value>> {
        Ok(project.settings.coordinator_target.clone())
    }
    /// n10 A3 (K8.11): the run id the runtime gives this start, when the
    /// host derives it from the request key; so a wake group's turn is known
    /// by its run even before its start was confirmed. `None`: not known.
    fn expected_run_id(&self, _start: &RunStart) -> Option<String> {
        None
    }
    /// The run now, `None` when the journal has no such run.
    fn observe(&self, run_id: &str) -> Option<Observation>;
    /// n10 A1 0004 (RV2 M5): `observe` with its three answers apart: the run
    /// (`Ok(Some)`), no such run (`Ok(None)`), or the runtime could not be
    /// read now (`Err`). Only a run surely gone may be closed for good.
    #[allow(clippy::result_unit_err)]
    fn observe_known(&self, run_id: &str) -> Result<Option<Observation>, ()> {
        Ok(self.observe(run_id))
    }
    /// N10 (23 Dec 2026): the work of this conversation goes to another agent: what its agent left
    /// running (a background command, a kept CLI) ends, and only that. True only once that is
    /// proven; asked again until it is. A host that keeps nothing after a turn has nothing to end.
    fn close_conversation(&self, _project: &Project, _conversation_id: &str) -> bool {
        true
    }
    /// Asked directly, now: whether the runtime has admitted or is running a
    /// turn in this conversation, even one Missions has not seen start yet
    /// (K5.4 a). `None` when this host cannot tell: nothing is merged then.
    fn conversation_admitted(&self, _project: &Project, _conversation_id: &str) -> Option<bool> {
        None
    }

    /// Serialize the final journal check and archive commit against native
    /// admission. Ports without concurrent admissions need no guard.
    fn archive_admission_guard(&self, _project: &Project, _conversations: &[(String, String)]) -> MissionsResult<Box<dyn Send>> {
        Ok(Box::new(()))
    }
    /// Steers a running turn; `false` when the harness cannot.
    fn steer(&self, run_id: &str, message: &str) -> bool;
    /// Receipt-aware delivery. Recovery only looks up the original intent.
    fn steer_outcome(&self, run_id: &str, message: &str, _intent: &str, reconcile: bool) -> crate::steering::SteerOutcome {
        use crate::steering::SteerOutcome;
        if reconcile { SteerOutcome::Unknown }
        else if self.steer(run_id, message) { SteerOutcome::Accepted }
        else { SteerOutcome::Refused }
    }
    fn cancel(&self, run_id: &str);
    /// An explicit archive must stop the mission before the ordinary watchdog grace.
    fn cancel_for_archive(&self, _project: &Project, run_id: &str) {
        self.cancel(run_id);
    }
    /// Appends one row to the coordinator chat (idempotent per `message_id`).
    fn post(&self, project: &Project, message_id: &str, body: &str) -> MissionsResult<()>;
    /// 1.1.73.9 (Maintainer's retest P5, 23 Nov 2026): a coordinator message the
    /// CLI took into an agent's running turn is written in that agent's own
    /// chat (idempotent per `message_id`), so each delivery is saved and seen.
    fn post_in(&self, _project: &Project, _conversation_id: &str, _message_id: &str, _body: &str) -> MissionsResult<()> {
        Ok(())
    }
    /// n10 F3 (d), F3.14: the project was just made; the host makes its
    /// memory files. Never refuses: a project is made either way.
    fn project_created(&self, _project: &Project) {}
    /// Appends a line to the project's memory file `file`; returns where it
    /// is, as the coordinator is told.
    fn append_memory(&self, project: &Project, file: &str, line: &str) -> MissionsResult<String>;
    /// n10 F3b (K11.4): the words of the owner's message `message_id` in the
    /// project's coordinator chat; `None` when it is no such message (or one
    /// the app wrote), or this host cannot tell.
    fn owner_said(&self, _project: &Project, _message_id: &str) -> Option<String> {
        None
    }
    /// n10 F3: the owner's own last `limit` messages in the coordinator chat
    /// (not the app's rows, not the coordinator's), oldest first, each with
    /// its id; empty when this host cannot tell.
    fn owner_messages(&self, _project: &Project, _limit: usize) -> MissionsResult<Vec<OwnerSaid>> {
        Ok(vec![])
    }
    /// n10 F3b (K11.10): `docs/project-memory/<file>` as it is now; `None`
    /// when absent or this host has none. A file that is there and cannot be
    /// read is an error: nobody takes the owner's rules for none.
    fn memory_text(&self, _project: &Project, _file: &str) -> MissionsResult<Option<String>> {
        Ok(None)
    }
    /// Whether `memory_text` reads this project's memory: then `None` is a file that is not there.
    fn reads_memory(&self) -> bool {
        false
    }
    /// The names of the project's memory files.
    fn memory_files(&self, _project: &Project) -> Vec<String> {
        vec![]
    }
    /// Round 3 J4: the owner's Instructions for the project (Project
    /// settings > Memory > Instructions); `None` when this host has none, an
    /// error when they cannot be read.
    fn owner_instructions(&self, _project: &Project) -> MissionsResult<Option<String>> {
        Ok(None)
    }
    /// n10 F3 (F3.3 `replaces`, F3.4): replaces a whole memory file (the
    /// rules without the one replaced, the current goal); its relative path.
    fn rewrite_memory(&self, _project: &Project, _file: &str, _content: &str) -> MissionsResult<String> {
        Err(MissionsError::conflict("missions_memory_unavailable", "This host cannot rewrite a memory file."))
    }
    /// n10 F3.3: takes one entry, exactly as it is in the file, out of a
    /// memory file, under the memory's one lock.
    fn remove_memory_entry(&self, _project: &Project, _file: &str, _entry: &str) -> MissionsResult<()> {
        Err(MissionsError::conflict("missions_memory_unavailable", "This host cannot change a memory file."))
    }
    /// Another agent's words, enveloped as untrusted data.
    fn wrap_untrusted(&self, source: &str, content: &str) -> String {
        format!("<<<UNTRUSTED source=\"{source}\">>>\n{content}\n<<<END_UNTRUSTED>>>")
    }
    /// The provider's redaction of text leaving a run.
    fn redact(&self, text: &str) -> String {
        text.to_owned()
    }
    /// The project changed (views, the sidebar summary, the attention stream).
    fn changed(&self, _project: &Project) {}
    /// n10 I2: the plan readings the usage page last stored, by connection
    /// (`{"anthropic-cli": {"rateLimitWindows": [...]}}`), never read from a
    /// provider here. `Null` without any: every plan percentage is then
    /// "unavailable", never estimated.
    fn plan_usage(&self) -> serde_json::Value {
        serde_json::Value::Null
    }
    /// The owner's latest message in the coordinator chat, if any.
    fn owner_message(&self, _project: &Project) -> Option<OwnerMessage> {
        None
    }
    /// The last `limit` rows of a conversation, oldest first.
    fn read_conversation(&self, _project: &Project, _conversation_id: &str, _limit: usize) -> MissionsResult<Vec<ChatRow>> {
        Ok(vec![])
    }
    /// What a waiting agent asks the owner now, oldest first, as `views::request_cards` draws
    /// it. `None`: it could not be read, which never means that nothing waits any more.
    fn pending_requests(&self, _project: &Project, _agent: &Agent) -> Option<Vec<serde_json::Value>> { None }
    /// f26: passes the coordinator's answer (the runtime's answer shape) into the
    /// agent's open question `request_id`; `Err` is a sentence the model can act on.
    fn answer_question(&self, _project: &Project, _agent: &Agent, _request_id: &str, _answers: &serde_json::Value) -> Result<(), String> {
        Err("this app cannot pass an answer to the agent; tell the owner what to answer in its conversation".into())
    }
    /// Whether a message of the owner waits to start in the coordinator
    /// conversation (queued, or claimed and starting). It goes before any wake.
    fn owner_queued(&self, _project: &Project) -> bool {
        false
    }
    /// Whether `path` was committed at or after `since_ms` (its change of
    /// then is no longer uncommitted).
    fn committed_since(&self, _project: &Project, _path: &str, _since_ms: i64) -> bool {
        false
    }
    /// n10 H3.4: why the run's turn has no snapshot (no Undo for it), or
    /// `None` when it has one or nothing is known. The turn itself is never
    /// held for it.
    fn turn_snapshot_missing(&self, _project: &Project, _run_id: &str) -> Option<String> {
        None
    }
    /// The project files a run wrote, relative to the project folder (`shared_files`).
    fn files_written(&self, _project: &Project, _run_id: &str) -> Vec<String> {
        vec![]
    }
    /// n10 A1 (K3.1): the tasks the runtime reports for the agent's session
    /// after its turn (Claude: the parked work's task count). `None`: this
    /// harness cannot say (K3.3), so the agent is never held on "background".
    fn active_tasks(&self, _conversation_id: &str) -> Option<u64> {
        None
    }
    /// n10 D1: the project folder on this PC (where an agent without its own
    /// checkout works and its check command runs). `None`: unknown here.
    fn project_folder(&self, _project: &Project) -> Option<String> {
        None
    }
    /// The project's name as the owner knows it; a host that keeps no other gives its folder's.
    fn project_name(&self, project: &Project) -> Option<String> {
        let folder = self.project_folder(project)?;
        folder.rsplit(['/', '\\']).find(|part| !part.is_empty()).map(str::to_owned)
    }
    /// n10 D1.5 (native rule, 15 Nov 2026): the environment the host gives
    /// the agents' processes; the check command runs with exactly it (no
    /// more, no less). `None`: the app's own environment, inherited.
    fn check_environment(&self, _project: &Project) -> Option<Vec<(String, String)>> {
        None
    }
    /// n10 D1 (K6.4): where the whole output of each check command is kept.
    fn check_output_dir(&self, _project: &Project) -> std::path::PathBuf {
        std::env::temp_dir().join("codevalanche-checks")
    }
    /// n10 D1 step 3 (K6.12): the commands the run's harness reported it ran
    /// (command, exit code), kept as facts labelled "run by the agent".
    /// `None`: this harness reports none (the facts then hold only files).
    fn agent_commands(&self, _run_id: &str) -> Option<Vec<serde_json::Value>> {
        None
    }
    /// The models an agent can run on now, as the coordinator reads them (`models::listed`).
    fn models(&self, _project: &Project) -> MissionsResult<Vec<serde_json::Value>> { Ok(vec![]) }
    /// How long the step the run is in (a command, an edit) has been running; `None` between steps.
    fn step_running_ms(&self, _run_id: &str) -> Option<i64> { None }
    /// n10 T3: what the run's CLI reported after its answer, from the
    /// runtime's own durable channel (`occurrenceId`, `content`, `at`, ...).
    fn late_observations(&self, _run_id: &str) -> Vec<serde_json::Value> { vec![] }
    /// n10 F4 (F4.2): the files a run read, where its harness says which;
    /// `None` when it does not (then only attached files are scanned).
    fn files_read(&self, _project: &Project, _run_id: &str) -> Option<Vec<String>> { None }
    /// n10 E1 (E1.4): the run's current step as the app reads it from the
    /// run's own plan lines, without a model turn: what it is (when the
    /// harness says) and for how long it has been running.
    fn step_now(&self, run_id: &str) -> Option<StepNow> {
        self.step_running_ms(run_id).map(|running_ms| StepNow { label: None, running_ms })
    }
    /// N17: why this saved target can no longer run (`models::gone`); `None`
    /// also when the offer cannot be read now.
    fn target_gone(&self, _project: &Project, _target: &serde_json::Value) -> Option<String> { None }
    /// The run target of the model the coordinator named for an agent (`models::pick`).
    fn resolve_model(&self, _project: &Project, _model: &str, _effort: Option<&str>) -> MissionsResult<serde_json::Value> {
        Err(MissionsError::conflict("missions_model_unavailable", "This app cannot give an agent a model of its own."))
    }
}
