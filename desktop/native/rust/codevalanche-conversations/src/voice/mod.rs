//! Native voice host. Models, profiles and native libraries are explicit host facts.
pub mod catalog;
mod contract;
mod dialogue;
pub mod engine;
mod fs;
#[cfg(windows)]
pub mod media_focus;
mod natural;
mod neural;
mod outbound;
mod transcription;
mod transport;
use crate::{
    http::{Request, Response},
    Context, Error, Result,
};
use codevalanche_voice::transcription::Target;
pub use contract::{parse_activity, parse_synthesis};
pub use dialogue::{ControlRequest, DialogueOwner};
pub use outbound::classify_outbound_address;
use serde_json::Value;
use std::{
    path::PathBuf,
    sync::{atomic::AtomicBool, Arc},
};
pub type Clock = Arc<dyn Fn() -> i64 + Send + Sync>;
#[derive(Clone)]
pub struct WhisperPackage {
    pub executable: PathBuf,
    pub manifest: PathBuf,
}
#[derive(Clone)]
pub struct VoiceConfig {
    pub profile_root: PathBuf,
    pub natural_root: PathBuf,
    pub model_root: PathBuf,
    pub ort_library: PathBuf,
    pub whisper_package: Option<WhisperPackage>,
    pub operator_target: Option<Target>,
    pub cpu_threads: usize,
    pub natural_assets: Vec<catalog::Asset>,
    pub variants: Vec<catalog::Variant>,
    pub clock: Clock,
    pub engine_options: engine::EngineOptions,
}
impl VoiceConfig {
    /// The natural voice that came with the installer, when it is there: read
    /// where it stands (nothing is copied or downloaded), so the voice works
    /// offline from the first start. A copy the person downloaded earlier
    /// stays in the profile untouched; it is simply no longer the one read.
    /// Without a bundle (a development run, an older package) nothing changes:
    /// the voice is looked for in the profile and offered as a download.
    pub fn with_bundled_natural_voice(mut self, resources: &std::path::Path) -> Self {
        let root = catalog::bundled_root(resources);
        if root.join("receipt.json").is_file() {
            self.natural_root = root;
            self.natural_assets = catalog::bundled_assets();
        }
        self
    }
    pub fn for_profile(profile_root: PathBuf, ort_library: PathBuf) -> Self {
        Self {
            natural_root: profile_root
                .join("codevalanche-natural-voices")
                .join(catalog::REVISION),
            model_root: profile_root.join("codevalanche-speech-models"),
            profile_root,
            ort_library,
            whisper_package: None,
            operator_target: None,
            cpu_threads: 4,
            natural_assets: catalog::assets(),
            variants: catalog::models(),
            clock: Arc::new(|| chrono::Utc::now().timestamp_millis()),
            engine_options: engine::EngineOptions::default(),
        }
    }
}
pub trait VoiceAuthorization: Send + Sync {
    fn authorize(&self, ctx: &Context, action: &str) -> Result<()>;
}
#[derive(Clone, Copy, Default)]
pub struct CloudKeys {
    pub groq: bool,
    pub openai: bool,
}
pub enum CloudResolution {
    Available { target: Target, provider_id: String },
    Unavailable { code: String, message: String },
}
pub enum TargetResolution {
    Available {
        target: Target,
        engine: String,
        provider_id: Option<String>,
    },
    Unavailable {
        code: Option<String>,
        message: String,
        starts_on_demand: Option<(String, String)>,
        selected: bool,
    },
}
/// The provider authority classifies services and resolves user credentials.
pub trait CloudTargetOwner: Send + Sync {
    fn keys(&self, ctx: &Context) -> Result<CloudKeys>;
    fn resolve(&self, ctx: &Context, route: &str, chat_model: &str) -> Result<CloudResolution>;
}
pub struct VoiceOwners<'a> {
    pub authorization: &'a dyn VoiceAuthorization,
    pub cloud: Option<&'a dyn CloudTargetOwner>,
    pub dialogue: Option<&'a dyn DialogueOwner>,
}
pub struct VoiceHost {
    config: Arc<VoiceConfig>,
    natural: natural::NaturalHost,
    neural: neural::NeuralHost,
    engine: engine::EngineHost,
}
impl VoiceHost {
    pub fn new(config: VoiceConfig) -> Result<Self> {
        if ![
            &config.profile_root,
            &config.natural_root,
            &config.model_root,
            &config.ort_library,
        ]
        .iter()
        .all(|p| p.is_absolute())
            || !(1..=4).contains(&config.cpu_threads)
        {
            return Err(Error::new(
                500,
                "voice_config_invalid",
                "Voice host paths must be absolute and CPU threads between 1 and 4.",
            ));
        }
        let config = Arc::new(config);
        Ok(Self {
            natural: natural::NaturalHost::new(config.clone())?,
            neural: neural::NeuralHost::new(config.clone()),
            engine: engine::EngineHost::new(config.clone()),
            config,
        })
    }
    pub fn handle(
        &self,
        ctx: &Context,
        request: &Request<'_>,
        cancelled: &AtomicBool,
        owners: &VoiceOwners<'_>,
    ) -> Result<Response> {
        let route = request.path.rsplit('/').next().unwrap_or("");
        let action = match (route, request.method) {
            ("engine", "GET") | ("synthesis", "GET") => "desktop.settings_read",
            ("engine", "POST") => "desktop.settings_write",
            _ => "agent.run",
        };
        owners.authorization.authorize(ctx, action)?;
        match route {
            "engine" => self.engine.handle(ctx, request, cancelled, owners),
            "synthesis" => self.natural.handle(ctx, request, cancelled, owners),
            "activity" => self.neural.handle(ctx, request),
            "transcribe" => transcription::handle(&self.engine, ctx, request, cancelled, owners),
            "dialogue" => dialogue::handle(&self.config, ctx, request, cancelled, owners),
            _ => Err(Error::new(404, "", "Voice route not found.")),
        }
    }
    pub fn resident_sessions(&self) -> usize {
        self.natural.resident_sessions() + self.neural.resident_sessions()
    }
    pub fn sweep_idle(&self) {
        self.neural.sweep();
        self.natural.sweep();
    }
    pub fn stop_engine_if_idle(&self, idle_ms: i64, now_ms: i64) -> Result<&'static str> {
        self.engine.stop_if_idle(idle_ms, now_ms)
    }
    pub fn dispose(&self) -> Result<()> {
        let engine = self.engine.dispose();
        self.neural.dispose();
        let natural = self.natural.dispose();
        engine.and(natural)
    }
}
pub(crate) fn text<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or("")
}
pub(crate) fn response(value: &Value, status: u16, cache: &str) -> Result<Response> {
    let mut r = Response::json(status, value)?;
    r.headers.insert("cache-control".into(), cache.into());
    Ok(r)
}
pub(crate) fn failure(message: &str, status: u16, cache: &str) -> Result<Response> {
    response(
        &serde_json::json!({"ok":false,"error":message}),
        status,
        cache,
    )
}
