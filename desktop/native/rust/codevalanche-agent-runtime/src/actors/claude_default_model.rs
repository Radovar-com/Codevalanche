//! "Automatic": the conversation keeps its Claude Code session. A resumed or
//! kept session stays on the model it last ran on, so before each message the
//! CLI is asked for the settings in force and told the model a new session
//! would start on: the environment's, else the settings', else its own default.
//! A CLI that does not answer is told nothing and keeps the session's model.
use super::{write, LiveControls};
use crate::actors::controls::ControlReply;
use codevalanche_agent_process::AgentProcess;
use serde_json::{json, Value};
use std::{
    sync::mpsc,
    time::{Duration, Instant},
};

/// A starting CLI answers once it is up; a kept one is up already, and its
/// hand-over is itself waited for only a few seconds.
pub(super) const WHILE_STARTING: Duration = Duration::from_secs(20);
pub(super) const WHILE_KEPT: Duration = Duration::from_secs(4);
const MODEL_VARIABLE: &str = "ANTHROPIC_MODEL";

pub(super) struct DefaultModel {
    /// The model the CLI's own launch environment names.
    launched: Option<String>,
    asked: mpsc::Receiver<ControlReply>,
    named: bool,
    done: bool,
    deadline: Instant,
}

fn text(value: &Value) -> Option<String> {
    value.as_str().filter(|text| !text.trim().is_empty()).map(str::to_owned)
}

/// The model a new session starts on, by a `get_settings` answer.
fn model(answer: &Value, launched: Option<&str>) -> String {
    let settings = &answer["effective"];
    text(&settings["env"][MODEL_VARIABLE])
        .or_else(|| launched.map(str::to_owned))
        .or_else(|| text(&settings["model"]))
        .unwrap_or_else(|| "default".into())
}

pub(super) fn launched(environment: &std::collections::BTreeMap<String, String>) -> Option<String> {
    environment.get(MODEL_VARIABLE).filter(|name| !name.trim().is_empty()).cloned()
}

impl DefaultModel {
    pub(super) fn ask(
        controls: &mut LiveControls,
        process: &mut AgentProcess,
        launched: Option<String>,
        limit: Duration,
    ) -> Result<Self, String> {
        let (reply, asked) = mpsc::sync_channel(1);
        let deadline = Instant::now() + limit;
        let frame = controls.begin_until("get_settings", json!({}), reply, deadline);
        write(process, &frame)?;
        Ok(Self { launched, asked, named: false, done: false, deadline })
    }

    pub(super) fn done(&self) -> bool {
        self.done
    }

    pub(super) fn advance(&mut self, controls: &mut LiveControls, process: &mut AgentProcess) -> Result<(), String> {
        let reply = match self.asked.try_recv() {
            Err(mpsc::TryRecvError::Empty) => return Ok(()),
            Ok(reply) => reply,
            Err(mpsc::TryRecvError::Disconnected) => ControlReply::Indeterminate,
        };
        let settings = controls.take_settings();
        let (false, ControlReply::Accepted, Some(settings)) = (self.named, reply, settings) else {
            self.done = true;
            return Ok(());
        };
        let (reply, asked) = mpsc::sync_channel(1);
        let name = model(&settings, self.launched.as_deref());
        let frame = controls.begin_until("set_model", json!({"model":name}), reply, self.deadline);
        write(process, &frame)?;
        (self.asked, self.named) = (asked, true);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_environment_then_the_settings_then_the_clis_own_default() {
        let both = json!({"effective":{"model":"opus","env":{"ANTHROPIC_MODEL":"haiku"}},"applied":{"model":"last-one"}});
        assert_eq!(model(&both, Some("sonnet")), "haiku");
        let settings = json!({"effective":{"model":"opus"},"applied":{"model":"last-one"}});
        assert_eq!(model(&settings, Some("sonnet")), "sonnet");
        assert_eq!(model(&settings, None), "opus");
        for empty in [json!({"effective":{},"applied":{"model":"last-one"}}), json!({"effective":{"model":" "}}), json!({})] {
            assert_eq!(model(&empty, None), "default", "never the model the session last ran on");
        }
    }
}
