//! L5d: `GET|POST|PATCH /api/codevalanche-desktop/providers/acp/connections` in
//! the shell (`app/api/codevalanche-desktop/providers/acp/connections/route.ts`).
//!
//! GET answers the shipped setup offers (no install, probe, credential read
//! or registry request). POST connects an agent (manual, registry, dedicated);
//! PATCH configures, detaches, re-probes or signs in a stored connection. The
//! lifecycle is `codevalanche_agent_runtime::acp_setup`, which replays Node's
//! flows; this file is the HTTP shape and the production doors.
//!
//! The desktop ships no Node: an npx registry package installs with the
//! person's own `npm` (on their `node`), a uvx package with their `uv`;
//! without them setup answers Node's `acp_package_manager_missing`.
//!
//! The sign-in stream (`Accept: application/x-ndjson`) is live: `serve_stream`
//! sends each `authentication_url` line while the CLI shows it, then the result.
//!
//! The dedicated publisher binaries (OpenCode, Grok Build, Kimi Code) are
//! downloaded over HTTPS, checked against the vendor pin and unpacked here
//! (`acp_setup::artifact_install`); the OpenCode, Pi and Muse protocol probes
//! run from `acp_setup::dedicated_probe`. Pi is never installed by the app (it
//! would need Node): the person's own install is probed, and without one Pi is
//! not offered. Not in this slice (stated, not hidden): registry binary
//! archives (`Distribution::Binary`), which still answer `acp_setup_unavailable`.
use super::acp_registry::{arch, platform, stringify, Reader, J};
use crate::proxy::http_ingress::extensions::{
    ExtensionHandler, ExtensionRequest, ExtensionResponse, ExtensionStream, StreamFrame,
};
use codevalanche_agent_runtime::{
    acp_connections::policy::PINS,
    acp_setup::{
        artifact_install::{self, Artifact},
        auto_antigravity,
        distribution::{self, Distribution},
        flow::{self, Dedicated, Dependencies, Installed, Registry},
        live_models,
        package_install::{self, ProcessRunner},
        probe, user_antigravity, user_pi,
    },
};
use http::Method;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap},
    path::{Path, PathBuf},
    sync::{atomic::AtomicBool, Arc},
};

pub const FLAG: &str = crate::native_route_extensions::agents::FLAG;
pub const PATH: &str = "/api/codevalanche-desktop/providers/acp/connections";
const LEGACY_PATH: &str = "/api/creator-desktop/providers/acp/connections";
const MAX_BODY: usize = 1024 * 1024;

type RegistryReader = dyn Fn() -> Option<Arc<Reader>> + Send + Sync;

/// `listCodevalancheDedicatedAcpAgents(platform, arch)`: the pins a person can
/// run here. Every pin is Windows x64; Muse Code is never offered on Windows.
fn offered(
    platform: &str,
    arch: &str,
) -> Vec<(&'static str, &'static str, &'static str, &'static str)> {
    if platform != "win32" || arch != "x64" {
        return vec![];
    }
    let artifact = |id: &str| {
        PINS.iter()
            .find(|p| p.agent_id == id)
            .map(|p| p.version)
            .unwrap_or_default()
    };
    vec![
        ("grok-build", "Grok Build", artifact("grok-build"), "acp"),
        (
            "opencode",
            "OpenCode",
            artifact("opencode"),
            "opencode_http",
        ),
        // Pi is the person's own install: its version is read from the install when offered.
        ("pi", "Pi", "", "pi_rpc"),
        ("kimi-code", "Kimi Code", artifact("kimi-code"), "acp"),
        ("antigravity", "Antigravity", artifact("antigravity"), "acp"),
    ]
}

/// The `artifact_download` fetch of a pinned publisher binary, over the shell's transport.
struct Download(Arc<dyn codevalanche_ai_connections::HttpTransport>);
impl artifact_install::Fetch for Download {
    fn get(&self, url: &str) -> Result<artifact_install::Response, String> {
        let response = self
            .0
            .stream(codevalanche_ai_connections::HttpRequest {
                method: "GET".into(),
                url: url.to_owned(),
                headers: BTreeMap::new(),
                body: Vec::new(),
                // Google's Antigravity build is ~236 MB: a slow line gets an hour, and
                // the transport ends a download that says nothing for a minute.
                timeout_ms: 3_600_000,
                max_bytes: artifact_install::MAX_BYTES as usize + 1,
                purpose: "artifact_download",
            })
            .map_err(|_| "dedicated_agent_download_failed".to_owned())?;
        let length = response.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case("content-length")).map(|(_, v)| v.clone());
        Ok(artifact_install::Response { ok: (200..300).contains(&response.status), content_length: length, body: Some(response.reader) })
    }
}

struct Doors {
    root: PathBuf,
    transport: Option<Arc<dyn codevalanche_ai_connections::HttpTransport>>,
    #[cfg(test)]
    fixture_archive_digest: Option<String>,
    registry: Option<Arc<Reader>>,
    environment: BTreeMap<String, String>,
    cancelled: Arc<AtomicBool>,
    /// Where the sign-in stream's `authentication_url` lines go, as the CLI shows them.
    challenges: Option<std::sync::Mutex<std::sync::mpsc::SyncSender<Value>>>,
}
fn to_value(j: &J) -> Value {
    serde_json::from_str(&stringify(j, None)).unwrap_or(Value::Null)
}
impl Dependencies for Doors {
    fn platform(&self) -> (&str, &str) {
        (platform(), arch())
    }
    fn dedicated(&self, agent_id: &str) -> Option<Dedicated> {
        offered(platform(), arch())
            .into_iter()
            .find(|(id, ..)| *id == agent_id)
            .map(|(id, label, _, protocol)| Dedicated {
                id: id.into(),
                label: label.into(),
                protocol: protocol.into(),
            })
    }
    fn install_dedicated(&self, agent: &Dedicated, _: &Path) -> Result<Installed, String> {
        if agent.id == "pi" {
            // Pi is the person's own install, run on their own node; the app installs nothing.
            let found = user_pi::locate(&self.environment).ok_or("acp_package_manager_missing")?;
            let installation = user_pi::installation(&found)?;
            let args = installation["args"].as_array().into_iter().flatten().filter_map(|a| a.as_str().map(str::to_owned)).collect();
            return Ok(Installed { command: found.node.to_string_lossy().into_owned(), args, environment: BTreeMap::new(), installation });
        }
        if agent.id == user_antigravity::AGENT_ID {
            // The person's own `agy` from Google's installer, nothing downloaded.
            if let Some(found) = user_antigravity::locate(&self.environment) {
                return Ok(Installed {
                    command: found.command.to_string_lossy().into_owned(),
                    args: user_antigravity::ARGS.iter().map(|a| (*a).to_owned()).collect(),
                    environment: BTreeMap::new(),
                    installation: user_antigravity::installation(&found),
                });
            }
        }
        let pin = PINS.iter().find(|p| p.agent_id == agent.id).ok_or("acp_setup_unavailable")?;
        let transport = self.transport.clone().ok_or("acp_setup_unavailable")?;
        let artifact = Artifact::from_pin(pin);
        #[cfg(test)]
        let artifact = match &self.fixture_archive_digest {
            Some(hex) => Artifact { hex: hex.clone(), ..artifact },
            None => artifact,
        };
        let installed = artifact_install::install(&self.root.join("acp-installs"), &artifact, &Download(transport))?;
        #[cfg(test)]
        let installed = {
            let mut installed = installed;
            if self.fixture_archive_digest.is_some() {
                // The real installer checked the fixture digest. Substitute only the
                // publisher pin in its test receipt so setup can exercise the shipped policy.
                installed.record["checksum"]["hex"] = Value::from(pin.hex);
            }
            installed
        };
        Ok(Installed {
            command: installed.command.to_string_lossy().into_owned(),
            args: installed.args,
            environment: BTreeMap::new(),
            installation: installed.record,
        })
    }
    fn registry(&self) -> Option<Registry> {
        let snapshot = to_value(&self.registry.as_ref()?.read(false));
        Some(Registry {
            entries: snapshot["entries"].as_array()?.clone(),
            revision: snapshot["revision"].as_str()?.to_owned(),
        })
    }
    fn install(&self, entry: &Value, _: &Path) -> Result<Installed, String> {
        let selected = distribution::select(entry, platform(), arch());
        let env = match &selected {
            Distribution::Npx { env, .. } | Distribution::Uvx { env, .. } => env.clone(),
            Distribution::Unavailable(reason) => return Err((*reason).into()),
            // Downloading and unpacking a publisher archive is not ported yet.
            Distribution::Binary { .. } => return Err("acp_setup_unavailable".into()),
        };
        let installed = package_install::install(
            &self.root.join("acp-installs"),
            &package_install::Package {
                id: entry["id"].as_str().unwrap_or_default(),
                version: entry["version"].as_str().unwrap_or_default(),
                distribution: &selected,
            },
            &self.environment,
            &ProcessRunner,
        )?;
        Ok(Installed {
            command: installed.command.to_string_lossy().into_owned(),
            args: installed.args,
            environment: env,
            installation: installed.installation,
        })
    }
    fn probe(
        &self,
        launch: &Value,
        home: &Path,
        authentication: Option<(&str, &str)>,
        installation: Option<&Value>,
    ) -> Result<Value, String> {
        // A saved descriptor does not attest today's bytes: the executable is hashed again.
        if launch["dedicatedAgent"].is_string() {
            let args: Vec<String> = launch["args"].as_array().into_iter().flatten().filter_map(|a| a.as_str().map(str::to_owned)).collect();
            codevalanche_agent_runtime::acp_connections::verify::assert_executable(&self.root, launch["command"].as_str().unwrap_or_default(), &args, installation).map_err(str::to_owned)?;
        }
        let show = |url: &str, instructions: Option<&str>, opened: bool| -> Result<(), String> {
            // The producer already limits instructions to 8192 UTF-16 units.
            // Bound the other variable field before parsing or queuing it.
            if url.len() > 64 * 1024 {
                return Err("acp_auth_method_forbidden".to_owned());
            }
            let event = codevalanche_agent_runtime::acp_setup::kimi_login::authentication_event(url, instructions, opened).map_err(str::to_owned)?;
            if let Some(challenges) = &self.challenges {
                challenges.lock().map_err(|_| "acp_initialize_failed".to_owned())?.send(event).map_err(|_| "acp_authentication_cancelled".to_owned())?;
            }
            Ok(())
        };
        probe::probe(
            launch,
            &probe::Input {
                home,
                source: &self.environment,
                check_session: true,
                authentication,
                cancelled: &self.cancelled,
                open_authentication_url: Some(&show),
            },
        )
    }
}

pub struct AcpConnectionsRoute {
    profile: Option<String>,
    registry: Box<RegistryReader>,
    environment: BTreeMap<String, String>,
    /// For the pinned publisher downloads; without it they answer `acp_setup_unavailable`.
    transport: Option<Arc<dyn codevalanche_ai_connections::HttpTransport>>,
    #[cfg(test)]
    fixture_archive_digest: Option<String>,
}

#[path = "acp_mutation_reply.rs"]
mod mutation_reply;

#[path = "acp_offer_reply.rs"]
mod offer_reply;

fn json_answer(status: u16, body: &Value) -> ExtensionResponse {
    ExtensionResponse {
        status,
        headers: vec![
            ("content-type".into(), "application/json".into()),
            ("cache-control".into(), "no-store".into()),
        ],
        body: body.to_string().into_bytes(),
    }
}
/// `/^(?:acp_[a-z0-9_]{1,80}|platform_unsupported|distribution_unsupported)$/u`.
fn is_acp_code(error: &str) -> bool {
    error.strip_prefix("acp_").is_some_and(|rest| {
        !rest.is_empty()
            && rest.len() <= 80
            && rest
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
    }) || matches!(error, "platform_unsupported" | "distribution_unsupported")
}

fn ndjson_headers() -> Vec<(String, String)> {
    vec![
        ("content-type".into(), "application/x-ndjson".into()),
        ("cache-control".into(), "no-store".into()),
        ("x-content-type-options".into(), "nosniff".into()),
    ]
}
/// `createCodevalancheAcpAuthenticationResponse`: the sign-in's lines, live. The
/// challenge lines come as the CLI shows them and the result line closes the stream.
fn sign_in_channel() -> (std::sync::mpsc::SyncSender<Value>, std::sync::mpsc::Receiver<Value>) {
    std::sync::mpsc::sync_channel(8)
}

struct SignIn {
    lines: std::sync::mpsc::Receiver<Value>,
    cancelled: Arc<AtomicBool>,
}
/// The client reading the stream; dropping it (the response closed) cancels the
/// sign-in as the request's abort signal does in Node.
struct SignInStream {
    sign_in: SignIn,
}
impl Drop for SignInStream {
    fn drop(&mut self) {
        self.sign_in.cancelled.store(true, std::sync::atomic::Ordering::Release);
    }
}
impl ExtensionStream for SignInStream {
    fn next_frame(&mut self, wait: std::time::Duration) -> StreamFrame {
        match self.sign_in.lines.recv_timeout(wait) {
            Ok(line) => StreamFrame::Data(format!("{line}\n").into_bytes()),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => StreamFrame::Pending,
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => StreamFrame::End,
        }
    }
}

fn buffered_sign_in(sign_in: SignIn) -> String {
    let mut body = String::new();
    while let Ok(line) = sign_in.lines.recv() {
        const MAX_BUFFERED: usize = 1024 * 1024;
        const FAILURE: &str = "{\"type\":\"result\",\"ok\":false,\"error\":\"acp_initialize_failed\"}\n";
        let encoded = format!("{line}\n");
        let reserve = if line["type"] == "result" { 0 } else { FAILURE.len() };
        if body.len() + encoded.len() + reserve > MAX_BUFFERED {
            sign_in.cancelled.store(true, std::sync::atomic::Ordering::Release);
            body.push_str(FAILURE);
            break;
        }
        body.push_str(&encoded);
    }
    body
}

impl AcpConnectionsRoute {
    pub fn new(
        profile: Option<String>,
        registry: Box<RegistryReader>,
        environment: BTreeMap<String, String>,
    ) -> Self {
        Self {
            profile,
            registry,
            environment,
            transport: None,
            #[cfg(test)]
            fixture_archive_digest: None,
        }
    }
    pub fn with_transport(mut self, transport: Arc<dyn codevalanche_ai_connections::HttpTransport>) -> Self {
        self.transport = Some(transport);
        self
    }
    fn doors(&self, root: PathBuf, challenges: Option<std::sync::mpsc::SyncSender<Value>>, cancelled: Arc<AtomicBool>) -> Doors {
        Doors {
            root,
            transport: self.transport.clone(),
            #[cfg(test)]
            fixture_archive_digest: self.fixture_archive_digest.clone(),
            registry: (self.registry)(),
            environment: self.environment.clone(),
            cancelled,
            challenges: challenges.map(std::sync::Mutex::new),
        }
    }
    /// The person's own signed-in `agy` becomes a connection by
    /// itself, once, in the background (nothing downloaded, nothing shown).
    pub fn adopt_own_antigravity(&self) -> Option<std::thread::JoinHandle<()>> {
        let root = PathBuf::from(self.profile.as_deref().filter(|p| !p.is_empty() && codevalanche_agent_runtime::acp_connections::node_is_absolute(p))?);
        // Once per profile and process, however often the routes are composed.
        static STARTED: std::sync::Mutex<std::collections::BTreeSet<PathBuf>> =
            std::sync::Mutex::new(std::collections::BTreeSet::new());
        if !STARTED.lock().ok()?.insert(root.clone()) {
            return None;
        }
        let doors = self.doors(root.clone(), None, Arc::new(AtomicBool::new(false)));
        Some(std::thread::spawn(move || {
            let Some(found) = user_antigravity::locate(&doors.environment) else { return };
            let own = Installed {
                command: found.command.to_string_lossy().into_owned(),
                args: user_antigravity::ARGS.iter().map(|a| (*a).to_owned()).collect(),
                environment: BTreeMap::new(),
                installation: user_antigravity::installation(&found),
            };
            match auto_antigravity::adopt(&root, own, &doors) {
                Ok(Ok(_)) => crate::logging::info("acp.antigravity.auto_connected", None),
                Ok(Err(skipped)) => crate::logging::info("acp.antigravity.auto_skipped", Some(json!({"reason":format!("{skipped:?}")}))),
                Err(error) => crate::logging::warn("acp.antigravity.auto_failed", Some(json!({"error":error}))),
            }
        }))
    }
    /// Runs the sign-in on its own thread; its lines arrive as they happen.
    fn start_sign_in(&self, root: PathBuf, request: Value) -> SignIn {
        let (sender, lines) = sign_in_channel();
        let cancelled = Arc::new(AtomicBool::new(false));
        let doors = self.doors(root.clone(), Some(sender.clone()), cancelled.clone());
        std::thread::spawn(move || {
            let outcome = flow::manage(&root, &request, &doors);
            let line = match &outcome {
                Ok(done) => {
                    json!({"type":"result","ok":true,"connectionId":done["connectionId"],"state":done["state"]})
                }
                Err(error) => {
                    json!({"type":"result","ok":false,"error":if is_acp_code(error) && !error.starts_with("platform") && !error.starts_with("distribution") { error.clone() } else { "acp_initialize_failed".into() }})
                }
            };
            let _ = sender.send(line);
        });
        SignIn { lines, cancelled }
    }
    fn offers(&self) -> ExtensionResponse {
        // Pi is offered only where the person's own install is: no install control without it.
        let agents: Vec<offer_reply::AgentOffer> = offered(platform(), arch())
            .into_iter()
            .filter_map(|(id, label, version, _)| {
                if id == user_antigravity::AGENT_ID {
                    // The person's own `agy` is used as it is: connecting it downloads nothing.
                    return Some(match user_antigravity::locate(&self.environment) {
                        Some(found) => offer_reply::present(id, label, found.version),
                        None => offer_reply::available(id, label, version),
                    });
                }
                if id != "pi" {
                    return Some(offer_reply::available(id, label, version));
                }
                user_pi::locate(&self.environment).map(|found| offer_reply::available(id, label, found.version))
            })
            .collect();
        offer_reply::listing(agents)
    }
    pub fn handle(&self, method: &Method, accept: Option<&str>, body: &[u8]) -> ExtensionResponse {
        if *method == Method::GET {
            return self.offers();
        }
        let Ok(parsed) = serde_json::from_slice::<Value>(body) else {
            return json_answer(400, &json!({"ok":false,"error":"acp_request_invalid"}));
        };
        let root = self.profile.as_deref().filter(|p| {
            !p.is_empty() && codevalanche_agent_runtime::acp_connections::node_is_absolute(p)
        });
        let Some(root) = root else {
            return json_answer(
                503,
                &json!({"ok":false,"error":"acp_managed_profile_required"}),
            );
        };
        let root = PathBuf::from(root);
        let streamed = *method == Method::PATCH
            && parsed["action"] == "authenticate"
            && accept == Some("application/x-ndjson");
        if streamed {
            // Buffered: every line, in order, once the sign-in has ended.
            let sign_in = self.start_sign_in(root, parsed);
            let body = buffered_sign_in(sign_in);
            return ExtensionResponse { status: 200, headers: ndjson_headers(), body: body.into_bytes() };
        }
        let doors = self.doors(root.clone(), None, Arc::new(AtomicBool::new(false)));
        let outcome = if *method == Method::PATCH {
            flow::manage(&root, &parsed, &doors)
        } else {
            flow::connect(&root, &parsed, &doors)
        };
        match outcome {
            Ok(done) => json_answer(
                200,
                &mutation_reply::completed(&done),
            ),
            Err(error) => {
                let code = if is_acp_code(&error) {
                    error
                } else {
                    "acp_request_invalid".to_owned()
                };
                json_answer(
                    if code == "acp_request_invalid" {
                        400
                    } else {
                        409
                    },
                    &mutation_reply::refused(code),
                )
            }
        }
    }
}

impl ExtensionHandler for AcpConnectionsRoute {
    fn methods(&self) -> &'static [(&'static str, &'static str)] {
        &[
            ("GET", "desktop.settings_read"),
            ("POST", "desktop.settings_write"),
            ("PATCH", "desktop.settings_write"),
        ]
    }
    fn matches(&self, path: &str) -> bool {
        path == PATH || path == LEGACY_PATH
    }
    fn max_body(&self, method: &Method, _action: &'static str) -> usize {
        if *method == Method::GET {
            0
        } else {
            MAX_BODY
        }
    }
    fn serve(&self, request: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        let accept = request.headers.get("accept").and_then(|v| v.to_str().ok());
        Ok(self.handle(request.method, accept, request.body))
    }
    /// `PATCH` `authenticate` with `Accept: application/x-ndjson`: the sign-in's
    /// `authentication_url` lines are sent while the CLI shows them, then the result.
    fn serve_stream(
        &self,
        request: &ExtensionRequest<'_>,
    ) -> Option<Result<(ExtensionResponse, Option<Box<dyn ExtensionStream>>), &'static str>> {
        if *request.method != Method::PATCH
            || request.headers.get("accept").and_then(|v| v.to_str().ok()) != Some("application/x-ndjson")
        {
            return None;
        }
        let parsed = serde_json::from_slice::<Value>(request.body).ok().filter(|p| p["action"] == "authenticate")?;
        let root = self.profile.as_deref().filter(|p| {
            !p.is_empty() && codevalanche_agent_runtime::acp_connections::node_is_absolute(p)
        })?;
        let sign_in = self.start_sign_in(PathBuf::from(root), parsed);
        let head = ExtensionResponse { status: 200, headers: ndjson_headers(), body: Vec::new() };
        Some(Ok((head, Some(Box::new(SignInStream { sign_in })))))
    }
}

/// The connected agents of the profile, with their model lists kept current
/// (`acp_setup::live_models`): checked with the same doors as Settings' own check.
pub fn live_source() -> live_models::LiveAcpSource {
    let mut environment: BTreeMap<String, String> = crate::bootstrap::inherited_environment();
    crate::playlist_mode::project_agent_user_profile(&mut environment);
    live_models::LiveAcpSource::new(
        move |root| {
            Box::new(Doors {
                root: root.to_owned(),
                transport: None,
                #[cfg(test)]
                fixture_archive_digest: None,
                registry: None,
                environment: environment.clone(),
                cancelled: Arc::new(AtomicBool::new(false)),
                challenges: None,
            })
        },
        |agent, outcome| match outcome {
            Ok(()) => crate::logging::info("acp.models.refreshed", Some(json!({"agent":agent}))),
            Err(error) => crate::logging::info("acp.models.kept", Some(json!({"agent":agent,"reason":error}))),
        },
    )
    .resting(std::time::Duration::from_secs(20))
}

pub fn build(environment: &HashMap<&str, &str>) -> Option<Arc<dyn ExtensionHandler>> {
    if environment.get(FLAG).copied() != Some("1") {
        return None;
    }
    let mut owned: BTreeMap<String, String> = crate::bootstrap::inherited_environment();
    crate::playlist_mode::project_agent_user_profile(&mut owned);
    let profile = environment
        .get("CODEVALANCHE_DESKTOP_USER_DATA_DIR")
        .map(|s| s.to_string());
    let transport: Arc<dyn codevalanche_ai_connections::HttpTransport> = {
        let configured: BTreeMap<String, String> = environment
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        Arc::new(
            codevalanche_ai_connections::transport::NativeTransport::from_environment(&configured)
                .ok()?,
        )
    };
    let reader = super::acp_registry::profile_reader(profile.clone(), transport.clone());
    let route = AcpConnectionsRoute::new(profile, reader, owned).with_transport(transport);
    let _ = route.adopt_own_antigravity();
    Some(Arc::new(route))
}

#[cfg(test)]
#[path = "acp_connections_tests.rs"]
mod tests;
