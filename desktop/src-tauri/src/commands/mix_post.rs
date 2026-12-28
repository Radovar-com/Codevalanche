//! Local by default. An explicit, confirmed API selection uses Studio's text
//! router. Neither path opens a conversation or receives project context.
use super::ShellState;
use crate::host_bridge::authorize_studio_caller;
use crate::native_composition::{agents_owners_ai, agents_owners_prediction};
use codevalanche_ai_connections::{
    connections_runtime::RuntimeAuthority,
    json_compat::from_host,
    text_models, Cancellation,
};
use serde_json::Value;
use std::{path::Path, sync::Arc, time::Instant};
use tauri::{State, WebviewWindow};
use tokio::sync::{Notify, Semaphore};

mod jobs;
mod route;
mod text;
pub use jobs::MixError;
use MixError::*;

pub struct MixJobs {
    registry: jobs::PostJobs,
    engine: Arc<Semaphore>,
    api: Arc<Semaphore>,
}

impl Default for MixJobs {
    fn default() -> Self {
        let threads = std::thread::available_parallelism().map_or(2, |n| n.get());
        Self {
            registry: jobs::PostJobs::new(threads),
            // The managed engine's prediction_lease requires an idle model.
            // Wait asynchronously, without occupying a blocking worker.
            engine: Arc::new(Semaphore::new(1)),
            api: Arc::new(Semaphore::new(threads.clamp(2, 4))),
        }
    }
}

fn local_text(
    profile: &Path,
    kind: text::PostKind,
    prompt: &str,
    job: &jobs::Job,
) -> Result<String, MixError> {
    job.check()?;
    let owner = agents_owners_ai::composed_connections().ok_or(MixPostUnavailable)?;
    let (_, context) = owner.agent_parts();
    if context.user_data != profile {
        return Err(MixPostUnavailable);
    }
    let engine = agents_owners_prediction::ready_engine(
        &profile.join("codevalanche-engine"),
        agents_owners_prediction::engine_port(&context.env),
    )
    .ok_or(MixPostUnavailable)?;
    let installed = codevalanche_ai_connections::local_ai::installed_tags(&context);
    job.check()?;
    let status = engine
        .status(&job.cancelled, job.deadline)
        .map_err(|_| MixPostUnavailable)?;
    job.check()?;
    if status["runtime"]["activeRequests"]
        .as_u64()
        .is_some_and(|n| n > 0)
    {
        return Err(MixPostBusy);
    }
    let mut error = MixPostUnavailable;
    let output = text::generate(kind, prompt, &installed, &status, |body| {
        job.check().ok()?;
        let reply = engine
            .infer_ready(body, &job.cancelled, job.deadline)
            .ok()?;
        error = MixPostInvalidReply;
        Some(reply)
    });
    job.check()?;
    output.ok_or(error)
}

fn studio_text(
    profile: &Path,
    selection: route::PostRoute,
    kind: text::PostKind,
    prompt: &str,
    job: &jobs::Job,
    cancel: &Cancellation,
) -> Result<String, MixError> {
    job.check()?;
    let options = from_host(&selection.options(prompt));
    if text_models::validate(&options).ok() != Some(selection.driver.as_str()) {
        return Err(MixPostInvalid);
    }
    let owner = agents_owners_ai::composed_connections().ok_or(MixPostUnavailable)?;
    let (_, context) = owner.agent_parts();
    if context.user_data != profile {
        return Err(MixPostUnavailable);
    }
    // Check membership in the API-only inventory even for direct IPC callers.
    // TextModels still captures and checks the live binding at dispatch.
    let authority = RuntimeAuthority::shared();
    let (state, inventory) = authority.public_inventory();
    if !inventory
        .as_ref()
        .is_some_and(|snapshot| selection.allows_api(&state, snapshot))
    {
        return Err(MixPostUnavailable);
    }
    let router = text_models::TextModels::new(context, authority);
    job.check()?;
    let answer = router
        .invoke(&options, None, cancel)
        .map_err(|_| MixPostUnavailable)?;
    job.check()?;
    text::checked_reply(kind, &answer.text).ok_or(MixPostInvalidReply)
}

#[tauri::command]
pub async fn mix_post(
    window: WebviewWindow,
    shell: State<'_, ShellState>,
    jobs: State<'_, MixJobs>,
    request: Value,
) -> Result<String, MixError> {
    authorize_studio_caller(&window, &shell).map_err(|_| MixPostUnauthorized)?;
    let mut request = request;
    let selection = if request.as_object().is_some_and(|o| o.len() > 3) {
        Some(route::take(&mut request).ok_or(MixPostInvalid)?)
    } else {
        None
    };
    let (id, kind, prompt) = text::parse(&request).ok_or(MixPostInvalid)?;
    let id = id
        .map(str::to_owned)
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let prompt = prompt.to_owned();
    let profile = shell.user_data_path.clone();
    let deadline = Instant::now() + jobs::TIMEOUT;
    let wake = Arc::new(Notify::new());
    let notify = wake.clone();
    let cancel = Cancellation::new();
    let halt = cancel.clone();
    let ticket = jobs.registry.register(id, deadline, move || {
        halt.cancel();
        notify.notify_one();
    })?;
    let job = ticket.job.clone();
    let engine = if selection.is_some() {
        jobs.api.clone()
    } else {
        jobs.engine.clone()
    };
    let run = async move {
        let permit = engine
            .acquire_owned()
            .await
            .map_err(|_| MixPostUnavailable)?;
        job.check()?;
        tauri::async_runtime::spawn_blocking(move || {
            // A cancelled IPC may finish before an outstanding HTTP read does.
            // Keep the permit until the worker has really left the engine.
            let _permit = permit;
            match selection {
                Some(selected) => studio_text(&profile, selected, kind, &prompt, &job, &cancel),
                None => local_text(&profile, kind, &prompt, &job),
            }
        })
        .await
        .map_err(|_| MixPostUnavailable)?
    };
    let result = tokio::select! {
        biased;
        _ = wake.notified() => Err(MixPostCancelled),
        _ = tokio::time::sleep_until(deadline.into()) => Err(MixPostTimeout),
        result = run => result,
    };
    ticket.job.check()?;
    result
}

#[tauri::command]
pub fn mix_post_cancel(
    window: WebviewWindow,
    shell: State<'_, ShellState>,
    jobs: State<'_, MixJobs>,
    request: Value,
) -> Result<bool, MixError> {
    authorize_studio_caller(&window, &shell).map_err(|_| MixPostUnauthorized)?;
    let id = text::id(&request)
        .filter(|_| request.as_object().is_some_and(|o| o.len() == 1))
        .ok_or(MixPostInvalid)?;
    jobs.registry.cancel(id)
}
