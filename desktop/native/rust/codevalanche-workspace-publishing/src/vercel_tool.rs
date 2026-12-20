//! The `vercel_publish` agent tool over the native publisher: the same question to the
//! person, the same refusals and the same answer shape as the incumbent host
//! (`_runtimePreviewTools.ts`), with the run's questions and records behind a trait.
use crate::vercel::{Confirmation, DeployInput, VercelPublisher};
use crate::{PublishError, Result};
use codevalanche_workspace_web_core::Context;
use serde_json::{json, Map, Value};
use std::{
    path::Path,
    sync::atomic::{AtomicBool, Ordering},
};

/// What the run around the tool provides.
pub trait RunHost: Sync {
    /// The run no longer executes (the person stopped it, or it ended).
    fn stopped(&self) -> bool;
    /// Puts the card to the person inside the run; `false` for a denial or an unanswered stop.
    fn confirm(&self, card: &Value) -> bool;
    /// Keeps the full result (log included) on the run for the conversation view.
    fn record(&self, result: &Value);
}

pub struct ToolInput<'a> {
    pub publisher: &'a VercelPublisher,
    pub ctx: &'a Context,
    pub folder: &'a Path,
    /// The folder's link: project and scope names.
    pub link: (&'a str, &'a str),
}

fn failure(error: &PublishError) -> Value {
    let code = error.code.as_str();
    let valid = code.starts_with("vercel_")
        && code.len() > "vercel_".len()
        && code.bytes().all(|b| b.is_ascii_lowercase() || b == b'_');
    json!({"ok":false,"error":if valid{code}else{"vercel_request_failed"}})
}

/// The tool's own argument refusal (`executeCodevalanchePreviewTool`): one key, a known environment.
pub fn check_arguments(arguments: &Map<String, Value>) -> std::result::Result<&'static str, &'static str> {
    if arguments.keys().any(|key| key != "environment") {
        return Err("preview_tool_arguments_invalid");
    }
    match arguments.get("environment").and_then(Value::as_str) {
        Some("preview") => Ok("preview"),
        Some("production") => Ok("production"),
        _ => Err("preview_tool_arguments_invalid"),
    }
}

/// `{ ok, result | error }` exactly as the host answers; the build log never reaches the model.
pub fn publish(input: &ToolInput<'_>, host: &dyn RunHost, environment: &'static str) -> Value {
    if host.stopped() {
        return json!({"ok":false,"error":"vercel_run_inactive"});
    }
    // Node's `signal`: raised when the run stops, watched while the deployment runs.
    let cancelled = AtomicBool::new(false);
    let done = AtomicBool::new(false);
    struct Ask<'a>(&'a dyn RunHost);
    impl Confirmation for Ask<'_> {
        fn confirm(&self, card: &Value, cancelled: &AtomicBool) -> Result<bool> {
            Ok(!cancelled.load(Ordering::Acquire) && !self.0.stopped() && self.0.confirm(card) && !self.0.stopped())
        }
    }
    let outcome = std::thread::scope(|scope| {
        scope.spawn(|| {
            while !done.load(Ordering::Acquire) {
                if host.stopped() {
                    cancelled.store(true, Ordering::Release);
                    return;
                }
                std::thread::sleep(std::time::Duration::from_millis(25));
            }
        });
        let outcome = input.publisher.deploy(
            input.ctx,
            DeployInput {
                folder: input.folder,
                project: Some(input.link.0),
                scope: input.link.1,
                environment,
            },
            &Ask(host),
            &cancelled,
        );
        done.store(true, Ordering::Release);
        outcome
    });
    match outcome {
        Ok(mut result) => {
            let mut record = result.clone();
            record["project"] = json!(input.link.0);
            record["environment"] = json!(environment);
            host.record(&record);
            if let Some(object) = result.as_object_mut() {
                object.remove("log");
            }
            json!({"ok":true,"result":result})
        }
        Err(error) => failure(&error),
    }
}
