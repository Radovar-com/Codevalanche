//! `/api/codevalanche/workspaces/[workspaceId]/android-device` and the quit
//! door `/api/codevalanche-desktop/android-device/shutdown`: the Android
//! emulator pane of the workspace preview, answered in the shell.
//!
//! The pane itself (answers, runtime, service, wire client, installer) is
//! `codevalanche_device_preview::android`, replayed against Node's own
//! answers. This file is the shell's side: the paths, the workspace and the
//! session in front of the pane, the machine it runs on, and the one
//! service the process shares between the route, the quit path and the agent.
use crate::{
    native_composition::agents_owners::archive_deletions_at,
    native_route_extensions::agents::base_context,
    proxy::{
        http_ingress::extensions::{
            Admission, ExtensionHandler, ExtensionRequest, ExtensionResponse, ExtensionStream, PreSessionRequest, StreamFrame, BODY_CEILING,
        },
        policy::{ADMISSION_HEADER, LAUNCH_TOKEN_HEADER},
    },
};
use ::http::{HeaderMap, Method};
use codevalanche_device_preview::android::{
    install::{Https, SdkInstaller, Target},
    real::{child_environment, uuid_text, Hooks, RealDeps},
    route::{self, Answer, EventStream, Read, Request},
    service::{Host, Service, ServiceConfig},
    shutdown, wire,
};
use codevalanche_projects::ProjectsContext;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};

pub const FLAG: &str = "CODEVALANCHE_DESKTOP_NATIVE_ANDROID_DEVICE";
const PREFIX: &str = "/api/codevalanche/workspaces/";
const SUFFIX: &str = "/android-device";
pub const SHUTDOWN_PATH: &str = "/api/codevalanche-desktop/android-device/shutdown";

/// The workspace id of a request path, percent-decoded as a Next route
/// parameter is; none for any other path.
pub fn workspace_id(path: &str) -> Option<String> {
    let path = path.split(['?', '#']).next().unwrap_or("");
    let segment = path.strip_prefix(PREFIX)?.strip_suffix(SUFFIX)?;
    if segment.is_empty() || segment.contains('/') {
        return None;
    }
    percent_encoding::percent_decode_str(segment).decode_utf8().ok().map(|text| text.into_owned())
}

/// Where the pane keeps its SDK and devices: `androidProfileRoot()`.
fn profile_root(environment: &HashMap<&str, &str>) -> Option<PathBuf> {
    let named = |key: &str| environment.get(key).copied().filter(|value| !value.is_empty());
    let profile = PathBuf::from(named("CODEVALANCHE_DESKTOP_USER_DATA_DIR").or_else(|| named("CREATOR_DESKTOP_USER_DATA_DIR"))?);
    profile.is_absolute().then(|| profile.join("android"))
}

struct ShellHost {
    base: ProjectsContext,
}

impl Host for ShellHost {
    /// `getCodevalancheWorkspace(workspaceId).rootDir` for the session's tenant.
    fn workspace_root(&self, tenant_id: &str, user_id: &str, workspace_id: &str) -> Option<String> {
        let mut context = self.base.clone();
        context.tenant_id = tenant_id.to_owned();
        context.owner_id = user_id.to_owned();
        let manifest = codevalanche_projects::registry::get(&context, workspace_id).ok()?;
        manifest["rootDir"].as_str().map(str::to_owned)
    }
    fn now_ms(&self) -> u64 {
        crate::proxy::cookies::now_ms() as u64
    }
}

fn private_directory(directory: &Path) -> std::io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(directory)?;
    if std::fs::symlink_metadata(directory)?.file_type().is_symlink() {
        return Err(std::io::Error::other("private_directory_indirection"));
    }
    codevalanche_claude_permission_bridge::harden_private_directory(directory)
}

/// The process's one pane service, as Node's `globalThis` registry was one.
fn shared() -> &'static Mutex<Option<Arc<Service>>> {
    static SERVICE: Mutex<Option<Arc<Service>>> = Mutex::new(None);
    &SERVICE
}

fn service_for(environment: &HashMap<&str, &str>) -> Option<Arc<Service>> {
    let mut slot = shared().lock().ok()?;
    if let Some(service) = slot.as_ref() {
        return Some(service.clone());
    }
    let root = profile_root(environment)?;
    let base = base_context(environment)?;
    // `process.env` of the sidecar: this process's own, with the sidecar's overrides on top.
    let mut env: HashMap<String, String> = std::env::vars().collect();
    env.extend(environment.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())));
    let home = PathBuf::from(environment.get(codevalanche_platform::HOME_KEY)?);
    let hooks = Hooks { private_directory: Box::new(private_directory), connect: Box::new(wire::connect) };
    let deps = Arc::new(RealDeps { env: env.clone(), home: home.clone(), hooks });
    let target = Target {
        host: if cfg!(windows) { "windows" } else if cfg!(target_os = "macos") { "macosx" } else { "linux" },
        arm64: cfg!(target_arch = "aarch64"),
    };
    let installer = Arc::new(SdkInstaller::new(deps.clone(), Arc::new(Https::new().ok()?), target, Box::new(uuid_text)));
    let service = Service::new(
        deps,
        installer,
        Arc::new(ShellHost { base }),
        ServiceConfig { root, base_env: child_environment(&env), env, home, windows: cfg!(windows), arm64: target.arm64 },
    );
    *slot = Some(service.clone());
    Some(service)
}

/// The process's pane service, once the route was built (the agents' `android_device` tool
/// drives the same devices the pane shows); none while the owner is off (its row, built only
/// under [`FLAG`], is what fills the slot).
pub fn service() -> Option<Arc<Service>> {
    shared().lock().ok().and_then(|slot| slot.clone())
}

/// `stopAllAndroidDevices` for the quit path; nothing happens before the pane was ever used.
pub fn stop_all() {
    let service = shared().lock().ok().and_then(|slot| slot.clone());
    if let Some(service) = service {
        service.stop_all();
    }
}

fn json_answer(answer: Answer) -> ExtensionResponse {
    ExtensionResponse { status: answer.status, headers: vec![("content-type".into(), "application/json".into())], body: answer.body.into_bytes() }
}

/// `buildSessionErrorResponse` for a not-found: what `withSession` answers.
fn not_found() -> ExtensionResponse {
    ExtensionResponse {
        status: 404,
        headers: vec![
            ("content-type".into(), "application/json".into()),
            ("cache-control".into(), "no-store".into()),
            ("x-content-type-options".into(), "nosniff".into()),
        ],
        body: json!({"ok": false, "error": "Not found."}).to_string().into_bytes(),
    }
}

fn query_value(query: Option<&str>, name: &str) -> Option<String> {
    url::form_urlencoded::parse(query.unwrap_or("").as_bytes()).find(|(key, _)| key == name).map(|(_, value)| value.into_owned())
}

struct Device {
    service: Arc<Service>,
    base: ProjectsContext,
}

impl Device {
    /// What `withSession` settles before the handler: a workspace this tenant can see and a conversation
    /// that was not purged.
    fn admit(&self, request: &ExtensionRequest<'_>, id: &str) -> Result<(), ExtensionResponse> {
        if request.headers.contains_key("x-browser-workspace-policy") {
            // Node's browser boundary reads the app-private root policy; not owned here.
            return Err(not_found());
        }
        if !codevalanche_projects::context::valid_workspace_id(id) {
            return Err(not_found());
        }
        let mut context = self.base.clone();
        context.tenant_id = request.session.tenant_id.clone();
        context.owner_id = request.session.user_id.clone();
        let manifest = match codevalanche_projects::registry::get(&context, id) {
            Ok(manifest) => manifest,
            Err(error) if error.status == 404 => return Err(not_found()),
            Err(error) => return Err(json_answer(Answer { status: error.status, body: json!({"ok": false, "error": error.message}).to_string() })),
        };
        let mut conversation = query_value(request.uri.query(), "conversationId").filter(|value| !value.is_empty());
        if conversation.is_none() && *request.method != Method::GET {
            let json_body = request.headers.get("content-type").and_then(|v| v.to_str().ok()).is_some_and(|v| v.contains("application/json"));
            if json_body {
                conversation = serde_json::from_slice::<Value>(request.body).ok().and_then(|body| body["conversationId"].as_str().map(str::to_owned)).filter(|value| !value.is_empty());
            }
        }
        if let Some(conversation) = conversation {
            let purged = context.metadata_root(&manifest).ok().and_then(|root| archive_deletions_at(&root).ok());
            if purged.is_some_and(|rows| rows.iter().any(|row| row.conversation_id == conversation)) {
                return Err(not_found());
            }
        }
        Ok(())
    }
}

struct Frames(EventStream);

impl ExtensionStream for Frames {
    fn next_frame(&mut self, wait: Duration) -> StreamFrame {
        match self.0.read(wait) {
            Read::Data(bytes) => StreamFrame::Data(bytes),
            Read::Pending => StreamFrame::Pending,
            Read::End => StreamFrame::End,
        }
    }
}

impl ExtensionHandler for Device {
    fn methods(&self) -> &'static [(&'static str, &'static str)] {
        &[("GET", "workspace.preview"), ("POST", "workspace.edit")]
    }
    fn matches(&self, path: &str) -> bool {
        workspace_id(path).is_some()
    }
    fn max_body(&self, method: &Method, _: &'static str) -> usize {
        if *method == Method::POST { BODY_CEILING } else { 0 }
    }
    fn serve(&self, request: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        let id = workspace_id(request.uri.path()).ok_or("android_device_path")?;
        if let Err(answer) = self.admit(request, &id) {
            return Ok(answer);
        }
        let signal = codevalanche_device_preview::android::deps::Cancel::new();
        let call = Request {
            workspace_id: &id,
            query: request.uri.query(),
            tenant_id: &request.session.tenant_id,
            user_id: &request.session.user_id,
            body: request.body,
            signal: &signal,
        };
        Ok(json_answer(if *request.method == Method::GET { route::get(&self.service, &call) } else { route::post(&self.service, &call) }))
    }
    fn serve_stream(
        &self,
        request: &ExtensionRequest<'_>,
    ) -> Option<Result<(ExtensionResponse, Option<Box<dyn ExtensionStream>>), &'static str>> {
        if *request.method != Method::GET || !route::wants_stream(request.uri.query()) {
            return None;
        }
        let Some(id) = workspace_id(request.uri.path()) else { return Some(Err("android_device_path")) };
        if let Err(answer) = self.admit(request, &id) {
            return Some(Ok((answer, None)));
        }
        let signal = codevalanche_device_preview::android::deps::Cancel::new();
        let call = Request {
            workspace_id: &id,
            query: request.uri.query(),
            tenant_id: &request.session.tenant_id,
            user_id: &request.session.user_id,
            body: &[],
            signal: &signal,
        };
        Some(Ok(match EventStream::start(&self.service, &call) {
            Ok(stream) => (
                ExtensionResponse { status: 200, headers: route::STREAM_HEADERS.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect(), body: Vec::new() },
                Some(Box::new(Frames(stream)) as Box<dyn ExtensionStream>),
            ),
            Err(answer) => (json_answer(answer), None),
        }))
    }
}

pub fn build_device(environment: &HashMap<&str, &str>) -> Option<Arc<dyn ExtensionHandler>> {
    Some(Arc::new(Device { service: service_for(environment)?, base: base_context(environment)? }))
}

/// `createAndroidShutdownHandler`: the shell's private quit door; the two launch factors, no browser headers.
struct Shutdown {
    token: String,
    admission: String,
}

fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    !left.is_empty() && left.len() == right.len() && left.iter().zip(right).fold(0u8, |acc, (a, b)| acc | (a ^ b)) == 0
}
fn header(headers: &HeaderMap, name: &str) -> String {
    let values: Vec<String> = headers.get_all(name).iter().map(|v| String::from_utf8_lossy(v.as_bytes()).into_owned()).collect();
    js_trim(&values.join(", ")).to_owned()
}
pub(crate) fn js_trim(value: &str) -> &str {
    value.trim_matches(|c| matches!(c as u32, 0x0009..=0x000d | 0x0020 | 0x00a0 | 0x1680 | 0x2000..=0x200a | 0x2028 | 0x2029 | 0x202f | 0x205f | 0x3000 | 0xfeff))
}

impl Shutdown {
    fn answer(&self, headers: &HeaderMap) -> ExtensionResponse {
        let (token, admission) = (js_trim(&self.token), js_trim(&self.admission));
        let auth = if token.is_empty() || admission.is_empty() {
            Err(503)
        } else if !constant_time_eq(header(headers, LAUNCH_TOKEN_HEADER).as_bytes(), token.as_bytes()) | !constant_time_eq(header(headers, ADMISSION_HEADER).as_bytes(), admission.as_bytes()) {
            Err(403)
        } else {
            Ok(())
        };
        let browser = ["origin", "referer", "cookie"].iter().any(|name| headers.contains_key(*name));
        let service = shared().lock().ok().and_then(|slot| slot.clone());
        let answer = shutdown::answer(auth, browser, service.as_ref().is_some_and(|s| s.has_devices()), &|| {
            if let Some(service) = &service {
                service.stop_all();
            }
            Ok(())
        });
        ExtensionResponse {
            status: answer.status,
            headers: vec![("cache-control".into(), "no-store".into()), ("content-type".into(), "application/json".into())],
            body: answer.body.into_bytes(),
        }
    }
}

impl ExtensionHandler for Shutdown {
    fn methods(&self) -> &'static [(&'static str, &'static str)] {
        &[("POST", "desktop.android_shutdown")]
    }
    fn matches(&self, path: &str) -> bool {
        path == SHUTDOWN_PATH
    }
    fn max_body(&self, method: &Method, _: &'static str) -> usize {
        if *method == Method::POST { 1024 } else { 0 }
    }
    /// The proof is the two launch factors, never the jar's session.
    fn admission(&self, _: &Method, _: &'static str) -> Admission {
        Admission::PreSession
    }
    fn serve(&self, request: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        Ok(self.answer(request.headers))
    }
    fn serve_pre_session(&self, request: &PreSessionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        Ok(self.answer(request.headers))
    }
}

pub fn build_shutdown(environment: &HashMap<&str, &str>) -> Option<Arc<dyn ExtensionHandler>> {
    let named = |key: &str| environment.get(key).copied().unwrap_or("").to_owned();
    Some(Arc::new(Shutdown { token: named("CODEVALANCHE_DESKTOP_LAUNCH_TOKEN"), admission: named("CODEVALANCHE_DESKTOP_ADMISSION_SECRET") }))
}

#[cfg(test)]
#[path = "native_route_android_device_tests.rs"]
mod tests;
