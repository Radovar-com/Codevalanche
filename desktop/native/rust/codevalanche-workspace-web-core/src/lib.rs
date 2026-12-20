//! Shared native contracts for workspace web domains and authenticated ingress.
pub mod process;
pub mod runtime;
pub use codevalanche_projects::http::{
    NativeResponse as Response, RouteDefinition, TrustedRequestFacts,
};
pub use codevalanche_projects::{ProjectsContext, ProjectsError};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{atomic::AtomicBool, Arc},
};
pub type WebResult<T> = codevalanche_projects::ProjectsResult<T>;
pub use process::{
    CommandOutput, CommandSpec, NativeProcessService, ProcessService, RunningProcess,
};
pub use runtime::{
    HumanNodeProvider, NodePurpose, NodeRuntime, NodeRuntimeProvider,
};

#[derive(Clone)]
pub struct Request {
    pub method: String,
    pub url: String,
    pub path: String,
    pub query: BTreeMap<String, String>,
    pub headers: BTreeMap<String, String>,
    pub raw_body: Vec<u8>,
    pub cancelled: Arc<AtomicBool>,
}
impl Request {
    pub fn new(
        method: &str,
        target: &str,
        headers: BTreeMap<String, String>,
        raw_body: Vec<u8>,
    ) -> WebResult<Self> {
        let url = url::Url::parse(target)
            .or_else(|_| {
                url::Url::parse("http://creator.invalid/").and_then(|base| base.join(target))
            })
            .map_err(|_| ProjectsError::new(400, "request_invalid", "Invalid request URL."))?;
        if decode_component(url.path()).is_none() {
            return Err(ProjectsError::new(
                400,
                "request_invalid",
                "Invalid request path encoding.",
            ));
        }
        let mut query = BTreeMap::new();
        for (k, v) in url.query_pairs() {
            query.entry(k.into_owned()).or_insert(v.into_owned());
        }
        Ok(Self {
            method: method.into(),
            url: url.to_string(),
            path: url.path().into(),
            query,
            headers: headers
                .into_iter()
                .map(|(k, v)| (k.to_ascii_lowercase(), v))
                .collect(),
            raw_body,
            cancelled: Arc::new(AtomicBool::new(false)),
        })
    }
    pub fn json(&self) -> WebResult<Value> {
        let decoded = String::from_utf8_lossy(&self.raw_body);
        serde_json::from_str(decoded.strip_prefix('\u{feff}').unwrap_or(&decoded))
            .map_err(|_| ProjectsError::new(400, "request_invalid", "Invalid JSON request."))
    }
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .get(&name.to_ascii_lowercase())
            .map(String::as_str)
    }
    pub fn query(&self, name: &str) -> Option<&str> {
        self.query.get(name).map(String::as_str)
    }
    pub fn origin(&self) -> String {
        url::Url::parse(&self.url)
            .map(|u| u.origin().ascii_serialization())
            .unwrap_or_default()
    }
    pub fn json_request(method: &str, target: &str, body: &Value) -> WebResult<Self> {
        Self::new(
            method,
            target,
            BTreeMap::new(),
            serde_json::to_vec(body)
                .map_err(|e| ProjectsError::new(400, "request_invalid", e.to_string()))?,
        )
    }
}
#[derive(Clone, Debug, Default)]
pub struct Params {
    pub workspace_id: Option<String>,
    pub number: Option<String>,
}
pub struct RouteMatch {
    pub definition: &'static RouteDefinition,
    pub params: Params,
}
pub fn match_route(path: &str, routes: &'static [RouteDefinition]) -> Option<RouteMatch> {
    let actual: Vec<_> = path.split('/').collect();
    for definition in routes {
        let pattern: Vec<_> = definition.path.split('/').collect();
        if pattern.len() != actual.len() {
            continue;
        }
        let mut params = Params::default();
        let mut matches = true;
        for (p, a) in pattern.iter().zip(&actual) {
            match *p {
                "[workspaceId]" if !a.is_empty() => params.workspace_id = decode_component(a),
                "[number]" if !a.is_empty() => params.number = decode_component(a),
                p if p == *a => (),
                _ => {
                    matches = false;
                    break;
                }
            }
        }
        if matches {
            return Some(RouteMatch { definition, params });
        }
    }
    None
}
pub trait Clock: Send + Sync {
    fn now(&self) -> String;
}
pub struct SystemClock;
impl Clock for SystemClock {
    fn now(&self) -> String {
        chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
    }
}
pub trait RootGuard: Send + Sync {
    fn check(
        &self,
        ctx: &ProjectsContext,
        root: &Path,
        workspace_id: Option<&str>,
    ) -> WebResult<()>;
}
pub trait SecretProtector: Send + Sync {
    fn seal(&self, plain: &[u8]) -> WebResult<Vec<u8>>;
    fn open(&self, sealed: &[u8]) -> WebResult<Vec<u8>>;
}
#[derive(Clone, Copy, Debug)]
pub enum GenerationKind {
    CommitMessage,
    PullRequestDescription,
}
pub struct GeneratedText {
    pub text: String,
    pub model_id: String,
}
pub trait TextGeneration: Send + Sync {
    fn generate(
        &self,
        ctx: &ProjectsContext,
        kind: GenerationKind,
        model_id: &str,
        system: &str,
        prompt: &str,
        cancelled: &AtomicBool,
    ) -> WebResult<GeneratedText>;
}
#[derive(Clone)]
pub struct GithubAccess {
    pub executable: PathBuf,
    pub token: String,
}
/// Constructed only by the trusted native host. No ambient account/profile lookup.
#[derive(Clone)]
pub struct Context {
    pub projects: ProjectsContext,
    pub processes: Arc<dyn ProcessService>,
    pub nodes: Arc<dyn NodeRuntimeProvider>,
    pub github: Option<GithubAccess>,
    pub git_executable: PathBuf,
    pub secrets: Option<Arc<dyn SecretProtector>>,
    pub environment: BTreeMap<String, String>,
    pub locale: String,
    pub desktop_launch_token: String,
    pub github_import_root: Option<PathBuf>,
    pub root_guard: Arc<dyn RootGuard>,
    pub clock: Arc<dyn Clock>,
    pub generation: Arc<dyn TextGeneration>,
    pub default_model_id: Option<String>,
}
impl Context {
    pub fn now(&self) -> String {
        self.clock.now()
    }
    pub fn workspace(&self, id: &str, action: &str) -> WebResult<Value> {
        let m = codevalanche_projects::registry::get(&self.projects, id)?;
        self.projects.authorize_workspace(&m, action)?;
        let root = Path::new(m["rootDir"].as_str().unwrap_or(""));
        self.root_guard.check(&self.projects, root, Some(id))?;
        Ok(m)
    }
    pub fn metadata(&self, manifest: &Value) -> WebResult<PathBuf> {
        codevalanche_projects::registry::metadata_root(&self.projects, manifest)
    }
    pub fn private_dir(&self, service: &str) -> WebResult<PathBuf> {
        if service.is_empty()
            || !service
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
        {
            return Err(ProjectsError::new(
                400,
                "private_scope_invalid",
                "Private service scope is invalid.",
            ));
        }
        use sha2::{Digest, Sha256};
        let owner = format!(
            "{:x}",
            Sha256::digest(
                serde_json::to_vec(&[&self.projects.tenant_id, &self.projects.owner_id]).unwrap()
            )
        );
        let root = &self.projects.profile_dir;
        codevalanche_projects::fs::assert_physical_directory(root)?;
        let mut path = root.clone();
        for part in ["harness-private", service, &owner] {
            path.push(part);
            if !path.exists() {
                std::fs::create_dir(&path)?;
            }
            codevalanche_projects::fs::assert_physical_directory(&path)?;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700))?;
        }
        #[cfg(windows)]
        {
            codevalanche_account_credential_authority::profile_acl::harden_directory(
                path.parent().ok_or_else(|| {
                    ProjectsError::new(409, "private_scope_invalid", "Private scope has no parent.")
                })?,
                &owner,
            )
            .map_err(|_| {
                ProjectsError::new(
                    409,
                    "private_directory_acl_failed",
                    "Private directory permissions could not be secured.",
                )
            })?;
        }
        Ok(path)
    }
    pub fn command_env(&self) -> BTreeMap<String, String> {
        const ALLOWED: &[&str] = &[
            "APPDATA",
            "COMSPEC",
            "HOME",
            "HOMEDRIVE",
            "HOMEPATH",
            "LANG",
            "LC_ALL",
            "LOCALAPPDATA",
            "NODE",
            "NUMBER_OF_PROCESSORS",
            "OS",
            "PATH",
            "PATHEXT",
            "PROCESSOR_ARCHITECTURE",
            "PROGRAMFILES",
            "PROGRAMFILES(X86)",
            "PROGRAMW6432",
            "SHELL",
            "SYSTEMROOT",
            "TEMP",
            "TMP",
            "TMPDIR",
            "USER",
            "USERNAME",
            "USERPROFILE",
            "WINDIR",
        ];
        let mut env: BTreeMap<String, String> = self
            .environment
            .iter()
            .filter(|(key, _)| ALLOWED.contains(&key.to_ascii_uppercase().as_str()))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        env.insert("NODE_ENV".into(), "production".into());
        env
    }
    pub fn github_env(&self) -> WebResult<BTreeMap<String, String>> {
        let access = self.github.as_ref().ok_or_else(|| {
            ProjectsError::new(
                409,
                "github_auth_required",
                "Sign in to GitHub before continuing.",
            )
        })?;
        if access.token.trim().is_empty() {
            return Err(ProjectsError::new(
                409,
                "github_auth_required",
                "Sign in to GitHub before continuing.",
            ));
        }
        let mut env = self.command_env();
        env.insert(
            "GH_CONFIG_DIR".into(),
            self.private_dir("github")?.to_string_lossy().into_owned(),
        );
        for (k, v) in [
            ("GH_TOKEN", access.token.as_str()),
            ("GH_HOST", "github.com"),
            ("GH_PROMPT_DISABLED", "1"),
            ("GH_NO_UPDATE_NOTIFIER", "1"),
            ("GH_PAGER", "cat"),
            ("NO_COLOR", "1"),
            ("CLICOLOR", "0"),
        ] {
            env.insert(k.into(), v.into());
        }
        Ok(env)
    }
}
/// Ingress131 owns live authentication, authorization, audit and root admission.
/// Implementations must reject stale/revoked facts; there is no permissive default.
pub trait NativeWebHost: Send + Sync {
    fn workspace_authorization(&self) -> Arc<dyn codevalanche_projects::WorkspaceAuthorization>;
    fn admit(
        &self,
        ctx: &Context,
        request: &Request,
        route: &RouteDefinition,
        params: &Params,
    ) -> WebResult<TrustedRequestFacts>;
    fn admit_background(
        &self,
        ctx: &Context,
        task: &str,
        action: &str,
    ) -> WebResult<TrustedRequestFacts>;
}
pub fn error_response(error: ProjectsError) -> Response {
    let mut body = json!({"ok":false,"error":error.message});
    if !error.code.is_empty() {
        body["code"] = json!(error.code)
    }
    if let Some(Value::Object(details)) = error.details {
        for (k, v) in details {
            if !["ok", "error", "code"].contains(&k.as_str()) {
                body[k] = v
            }
        }
    }
    Response::json(error.status, body)
}
pub fn workspace_root(manifest: &Value) -> WebResult<PathBuf> {
    // SOL-24n 0010: a manifest scoped to an agent's own copy works there.
    manifest[codevalanche_projects::git::AGENT_COPY_ROOT]
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| manifest["rootDir"].as_str())
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .ok_or_else(|| ProjectsError::new(404, "workspace_not_found", "Workspace not found."))
}

fn decode_component(input: &str) -> Option<String> {
    let mut out = Vec::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let high = (bytes[i + 1] as char).to_digit(16)?;
            let low = (bytes[i + 2] as char).to_digit(16)?;
            out.push((high * 16 + low) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}
