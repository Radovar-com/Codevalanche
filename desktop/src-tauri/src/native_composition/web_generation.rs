//! Commit-message and pull-request-description generation over the text-model
//! route (`resolveCodevalancheGitTextInvoke` -> `invokeTextModelWithUsage`).
//!
//! The call is what Node's git runtime makes: the model the settings name, the
//! system instruction and the prompt, `temperature: 0.2`, and no connection.
//! A cloud model is therefore refused the way Node refuses it
//! (`connection_instance_unknown`); a model of a provider that has no native
//! route yet keeps answering `text_generation_unavailable`.
use codevalanche_ai_connections::{
    cancellation::Cancellation, connections_runtime::RuntimeAuthority, text_models::{zai_plan_server::Process, CallIdentity, DiagnosticRedaction, RouteError, TextModels}, transport::NativeTransport, Context, SecretCustody,
};
use super::text_telemetry::{profile_store, SidecarLog, StoreUsage};
use codevalanche_workspace_web_core::{GeneratedText, GenerationKind, ProjectsContext, ProjectsError, TextGeneration, WebResult};
use serde_json::json;
use std::{
    collections::BTreeMap,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::Duration,
};

/// The route reads no stored secret: a cloud call takes its key from the run's lease.
struct NoStoredSecrets;
impl SecretCustody for NoStoredSecrets {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        Err("text generation stores no secret".into())
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        Err("text generation stores no secret".into())
    }
}

/// The product's diagnostic text pipeline, for the provider error text a person can read.
struct Diagnostics;
impl DiagnosticRedaction for Diagnostics {
    fn strict(&self, text: &str) -> String {
        use codevalanche_native_host::desktop_diagnostic_redaction::{strict, units};
        String::from_utf16_lossy(&strict(&units(text)))
    }
}

pub(super) struct NativeGeneration {
    profile: PathBuf,
    env: BTreeMap<String, String>,
    /// The app's one published connections runtime; a test passes its own so no other
    /// test's published default reaches its route.
    authority: Arc<RuntimeAuthority>,
    models: OnceLock<Option<Mutex<TextModels>>>,
}
impl NativeGeneration {
    pub(super) fn new(profile: PathBuf, env: BTreeMap<String, String>) -> Self {
        Self::with_authority(profile, env, RuntimeAuthority::shared())
    }
    pub(super) fn with_authority(profile: PathBuf, env: BTreeMap<String, String>, authority: Arc<RuntimeAuthority>) -> Self {
        Self { profile, env, authority, models: OnceLock::new() }
    }
    fn models(&self) -> Option<&Mutex<TextModels>> {
        self.models
            .get_or_init(|| {
                let transport = NativeTransport::from_environment(&self.env).ok()?;
                let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |elapsed| elapsed.as_millis() as i64);
                let context = Context::new(self.profile.clone(), self.env.clone(), now, Arc::new(transport), Arc::new(NoStoredSecrets)).ok()?;
                // A `zai-plan` call starts the person's own ZCode app-server with the environment every harness gets
                // (`buildCodevalancheZCodeSubscriptionSafeEnv`): theirs, without what Codevalanche holds.
                let zcode = Process::new(codevalanche_agent_runtime::provider_routes::env::final_environment(false, &self.env, &[]));
                let mut models = TextModels::new(context, self.authority.clone())
                    .with_events(Arc::new(SidecarLog::new(&self.profile)))
                    .with_zcode_launcher(Arc::new(zcode))
                    .with_diagnostic_redaction(Arc::new(Diagnostics));
                // The usage views read the local database; a profile that cannot open it still generates.
                if let Some(store) = profile_store(&self.profile) {
                    models = models.with_usage(Arc::new(StoreUsage(store)));
                }
                Some(Mutex::new(models))
            })
            .as_ref()
    }
}
fn unavailable() -> ProjectsError {
    ProjectsError::new(503, "text_generation_unavailable", "Text generation is unavailable.")
}
impl TextGeneration for NativeGeneration {
    fn generate(&self, projects: &ProjectsContext, kind: GenerationKind, model_id: &str, system: &str, prompt: &str, cancelled: &AtomicBool) -> WebResult<GeneratedText> {
        let Some(models) = self.models() else { return Err(unavailable()) };
        // `gitMessageGeneration`: 600 output tokens for a commit message, 1200 for a description.
        let max_output_tokens = match kind {
            GenerationKind::CommitMessage => 600,
            GenerationKind::PullRequestDescription => 1_200,
        };
        let options = codevalanche_ai_connections::json_compat::from_host(&json!({"modelId": model_id, "prompt": prompt, "systemInstruction": system, "maxOutputTokens": max_output_tokens, "temperature": 0.2}));
        let cancel = Cancellation::new();
        let identity = CallIdentity { tenant_id: Some(projects.tenant_id.clone()), user_id: Some(projects.owner_id.clone()), request_id: None };
        let finished = AtomicBool::new(false);
        let result = std::thread::scope(|scope| {
            scope.spawn(|| {
                while !finished.load(Ordering::SeqCst) {
                    if cancelled.load(Ordering::SeqCst) {
                        cancel.cancel();
                        return;
                    }
                    std::thread::sleep(Duration::from_millis(25));
                }
            });
            let result = models.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).invoke_as(&options, None, &cancel, &identity);
            finished.store(true, Ordering::SeqCst);
            result
        });
        match result {
            Ok(answer) => Ok(GeneratedText { text: answer.text, model_id: model_id.to_owned() }),
            Err(RouteError::Unavailable(_)) => Err(unavailable()),
            // Node answers `{ok:false, error:<message>}` with 500; the code is added here and never carries more than the message does.
            Err(error) => Err(ProjectsError::new(500, "text_generation_failed", error.message())),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn generation() -> (NativeGeneration, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        // Its own connections runtime: another test that publishes an OpenAI default in this
        // process must not hand this route a key (W69: a real call went out with a fixture key).
        (NativeGeneration::with_authority(dir.path().join("profile"), BTreeMap::new(), Arc::new(RuntimeAuthority::new())), dir)
    }
    fn ask(generation: &NativeGeneration, model: &str) -> Result<String, (u16, String, String)> {
        let projects = ProjectsContext { storage_root: PathBuf::new(), profile_dir: PathBuf::new(), home_dir: PathBuf::new(), tenant_id: "t".into(), owner_id: "o".into(), now: String::new(), authorization: None };
        generation.generate(&projects, GenerationKind::CommitMessage, model, "system", "prompt", &AtomicBool::new(false)).map(|answer| answer.text).map_err(|e| (e.status, e.code, e.message))
    }

    #[test]
    fn a_cloud_model_is_refused_as_the_git_runtime_refuses_it() {
        let (generation, _dir) = generation();
        // No connection travels with a git generation: the lease cannot be captured.
        assert_eq!(ask(&generation, "openai-compatible-cloud:some-model").unwrap_err(), (500, "text_generation_failed".into(), "connection_instance_unknown".into()));
    }

    #[test]
    fn an_unusable_model_id_is_refused_by_validation() {
        let (generation, _dir) = generation();
        assert_eq!(ask(&generation, "nonsense:m").unwrap_err().2, "Text model provider \"nonsense\" is not supported by the generic text runtime.");
        assert_eq!(ask(&generation, "bare").unwrap_err().2, "Text model id \"bare\" does not identify a supported provider.");
    }

    #[test]
    fn openai_has_a_native_route() {
        let (generation, _dir) = generation();
        // Since L5b and L5j no text provider falls back to "unavailable": the route is reached and refuses for the key.
        assert_eq!(ask(&generation, "gpt-5").unwrap_err(), (500, "text_generation_failed".into(), "OPENAI_API_KEY is missing.".into()));
    }

    #[test]
    fn gemini_and_the_chat_family_have_a_native_route() {
        let (generation, _dir) = generation();
        // No connection travels with a generation and the profile holds no legacy key: the route is reached and refuses for the key.
        assert_eq!(ask(&generation, "gemini:g").unwrap_err(), (500, "text_generation_failed".into(), "GEMINI_API_KEY is missing.".into()));
        for (model, variable) in [("deepseek:deepseek-flash", "DeepSeek"), ("moonshot:kimi-k3", "Moonshot"), ("meta:muse-spark-1.3", "Meta")] {
            let error = ask(&generation, model).unwrap_err();
            assert_eq!((error.0, error.1.as_str()), (500, "text_generation_failed"), "{model}");
            assert!(error.2.ends_with(&format!("Add a {variable} API key in Desktop settings.")), "{model}: {}", error.2);
        }
    }
}
