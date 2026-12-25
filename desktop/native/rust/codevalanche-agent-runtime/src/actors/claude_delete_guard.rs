//! The owning Claude pipe answers shell hooks before the CLI starts a command.
use super::{write, ControlReply, LiveControls};
use codevalanche_agent_process::{
    delete_scope::ProjectFolders, AgentProcess, ProcessEvent,
};
use serde_json::{json, Value};
use std::{
    io,
    path::Path,
    sync::mpsc,
    time::{Duration, Instant},
};

#[path = "claude_local_helpers.rs"]
mod local_helpers;
use local_helpers::LocalHelpers;

pub(super) const FULL_MODE: &str = "bypassPermissions";
/// Seconds Claude waits for this app before it refuses the command. The same
/// as its own default today, stated so that a new default changes nothing.
pub(super) const ANSWER_LIMIT: u64 = 600;

struct Initialization {
    response: mpsc::Receiver<ControlReply>,
    live_full: Option<mpsc::SyncSender<ControlReply>>,
    before_prompt: bool,
    deadline: Instant,
}

pub(super) struct DeleteGuard {
    project: ProjectFolders,
    callback_id: Option<String>,
    initialized: bool,
    initializing: Option<Initialization>,
    /// Its hook travels in the same request; it answers for itself.
    helpers: LocalHelpers,
}

impl DeleteGuard {
    pub(super) fn new(project: ProjectFolders, local_engine: bool) -> Self {
        Self {
            project,
            callback_id: None,
            initialized: false,
            initializing: None,
            helpers: LocalHelpers::new(local_engine),
        }
    }

    pub(super) fn initialize(
        &mut self,
        controls: &mut LiveControls,
        process: &mut AgentProcess,
        live_full: Option<mpsc::SyncSender<ControlReply>>,
    ) -> Result<(), String> {
        let (reply, response) = mpsc::sync_channel(1);
        let callback_id = format!("{:032x}", rand::random::<u128>());
        let deadline = LiveControls::deadline();
        let hooks: Vec<Value> = [json!({"matcher":"Bash|PowerShell","hookCallbackIds":[callback_id],"timeout":ANSWER_LIMIT})]
            .into_iter()
            .chain(self.helpers.matcher())
            .collect();
        let frame = controls.begin_until(
            "initialize",
            json!({"hooks":{"PreToolUse":hooks}}),
            reply,
            deadline,
        );
        self.callback_id = Some(callback_id);
        self.initializing = Some(Initialization {
            response,
            before_prompt: live_full.is_none(),
            live_full,
            deadline,
        });
        write(process, &frame)
    }

    /// A session without the guard still tells the CLI the helper rule. Not
    /// waited for: a refusal leaves the CLI as it was, and the guard, if the
    /// person turns Full on later, sends its own request with both.
    pub(super) fn initialize_helpers(&self, controls: &mut LiveControls, process: &mut AgentProcess) -> Result<(), String> {
        let Some(hook) = self.helpers.matcher() else { return Ok(()) };
        let (reply, _) = mpsc::sync_channel(1);
        write(process, &controls.begin("initialize", json!({"hooks":{"PreToolUse":[hook]}}), reply))
    }

    pub(super) fn idle(&self) -> bool { self.initializing.is_none() }
    pub(super) fn ready(&self) -> bool {
        self.initialized
    }

    pub(super) fn next_initialization_event(
        process: &mut AgentProcess,
    ) -> Result<Option<ProcessEvent>, String> {
        match process.recv_timeout(Duration::from_millis(10)) {
            Ok(ProcessEvent::Exit(_)) => Err("claude_stdin_closed".into()),
            Ok(event) => Ok(Some(event)),
            Err(error)
                if error.kind() == io::ErrorKind::TimedOut
                    && process.child_exit_code().is_none() =>
            {
                Ok(None)
            }
            Err(_) => Err("claude_stdin_closed".into()),
        }
    }

    pub(super) fn advance(
        &mut self,
        controls: &mut LiveControls,
        process: &mut AgentProcess,
    ) -> Result<(), String> {
        let Some(initializing) = &self.initializing else {
            return Ok(());
        };
        let response = match initializing.response.try_recv() {
            Ok(reply) => reply,
            Err(mpsc::TryRecvError::Empty) => return Ok(()),
            Err(mpsc::TryRecvError::Disconnected) => ControlReply::Indeterminate,
        };
        let Some(initializing) = self.initializing.take() else {
            return Ok(());
        };
        if response != ControlReply::Accepted {
            if initializing.before_prompt {
                return Err("native_control_refused".into());
            }
            if let Some(reply) = initializing.live_full {
                let _ = reply.try_send(ControlReply::NextTurn);
            }
            return Ok(());
        }
        self.initialized = true;
        if let Some(reply) = initializing.live_full {
            if Instant::now() < initializing.deadline {
                let frame = controls.begin_until(
                    "set_permission_mode",
                    json!({"mode":FULL_MODE}),
                    reply,
                    initializing.deadline,
                );
                write(process, &frame)?;
            } else {
                let _ = reply.try_send(ControlReply::NextTurn);
            }
        }
        Ok(())
    }

    pub(super) fn cancel_live(&mut self) {
        if let Some(reply) = self
            .initializing
            .as_mut()
            .and_then(|pending| pending.live_full.take())
        {
            let _ = reply.try_send(ControlReply::NextTurn);
        }
    }

    pub(super) fn permission(
        &mut self,
        controls: &mut LiveControls,
        process: &mut AgentProcess,
        mode: &str,
        reply: mpsc::SyncSender<ControlReply>,
    ) -> Result<(), String> {
        if mode != FULL_MODE {
            self.cancel_live();
        } else if !self.ready() {
            if let Some(pending) = self.initializing.as_mut() {
                if let Some(previous) = pending.live_full.replace(reply) {
                    let _ = previous.try_send(ControlReply::NextTurn);
                }
                return Ok(());
            }
            if self.callback_id.is_some() {
                let _ = reply.try_send(ControlReply::NextTurn);
                return Ok(());
            }
            return self.initialize(controls, process, Some(reply));
        }
        write(
            process,
            &controls.begin("set_permission_mode", json!({"mode":mode}), reply),
        )
    }

    pub(super) fn response(&self, id: &str, request: &Value) -> Option<Value> {
        if let Some(answer) = self.helpers.response(id, request) {
            return Some(answer);
        }
        if request["subtype"] != "hook_callback"
            || request["callback_id"] != self.callback_id.as_deref()?
        {
            return None;
        }
        let input = &request["input"];
        let cwd = input["cwd"]
            .as_str()
            .map(Path::new)
            .filter(|path| path.is_absolute());
        let allowed = input["hook_event_name"] == "PreToolUse"
            && matches!(input["tool_name"].as_str(), Some("Bash" | "PowerShell"))
            && cwd
                .zip(input["tool_input"]["command"].as_str())
                .is_some_and(|(cwd, command)| {
                    let refuses = if input["tool_name"] == "PowerShell" { ProjectFolders::refuses_powershell_delete } else { ProjectFolders::refuses_delete };
                    !refuses(&self.project, command, cwd)
                });
        let response = if allowed {
            json!({"continue":true})
        } else {
            json!({"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":codevalanche_agent_process::codex_delete_guard::REASON}})
        };
        Some(
            json!({"type":"control_response","response":{"subtype":"success","request_id":id,"response":response}}),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_delete_in_an_added_folder_runs_and_its_neighbour_is_refused() {
        let root = tempfile::tempdir().unwrap();
        let top = root.path().canonicalize().unwrap();
        for folder in ["project", "shared/dist", "other/dist"] {
            std::fs::create_dir_all(top.join(folder)).unwrap();
        }
        let refused = |added: Vec<std::path::PathBuf>, command: &str| {
            let mut guard = DeleteGuard::new(ProjectFolders::new(&top.join("project"), added), false);
            guard.callback_id = Some("hook".into());
            let request = json!({"subtype":"hook_callback","callback_id":"hook","input":{
                "hook_event_name":"PreToolUse","tool_name":"Bash","cwd":top.join("project"),"tool_input":{"command":command}}});
            guard.response("1", &request).unwrap()["response"]["response"]["continue"] != true
        };
        assert!(refused(vec![], "rm -r ../shared/dist"));
        assert!(!refused(vec![top.join("shared")], "rm -r ../shared/dist"));
        assert!(refused(vec![top.join("shared")], "rm -r ../other/dist"));
        assert!(refused(vec![top.join("shared")], "rm -r ../shared"));
    }
}
