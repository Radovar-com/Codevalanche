//! FN-3's Gemini CLI route: the transport facts (`geminiCliExternalAgentProvider.ts`),
//! the native credential scope (`readGeminiCredentialScope`,
//! `codevalancheDesktopOfficialCliAuthEvidence.ts`) and the per-scope session
//! record Node shares on disk (`codevalancheDesktopGeminiSessionStore.ts`:
//! `<profile>/gemini-sessions/<bindingId>.json`, byte-exact with Node).
//! A missing CLI, a missing sign-in or an unreadable record refuses with a
//! stable code before any launch; nothing is inferred from a label.
use super::agents_owners_plans::ContinuityStore;
use codevalanche_agent_runtime::{
    actors::NativeIdentity,
    ports::ModelReservation,
    runtime::{native_plans::Continuity, plan_stores::claude_sessions::normalize_absolute_path, RunScope},
    AgentContext, AgentError, AgentResult,
};
use serde_json::{json, Value};
use sha2::Digest;
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};

pub const HARNESS_ID: &str = "gemini-cli";
pub const DRIVER_ID: &str = "gemini";
const MAX_AUTH_FILE_BYTES: u64 = 256 * 1024;
const RECORD_FORMAT: &str = "codevalanche.gemini_session.v1";

fn refuse(code: &str) -> AgentError {
    AgentError::new(409, code, code)
}

/// `normalizeCodevalancheGeminiCliModelId`: the bare id `--model` takes; an
/// empty id or one that could be read as a flag is refused.
pub fn wire_model(model_id: &str) -> AgentResult<String> {
    let model = model_id.trim();
    if model.is_empty() || model.starts_with('-') {
        return Err(AgentError::new(
            409,
            "gemini_cli_model_unqualified",
            "Gemini CLI executes only Codevalanche-qualified `gemini:` model ids, byte-for-byte.",
        ));
    }
    Ok(model.into())
}

/// The reservation's executable must be a file on disk: a missing CLI refuses
/// here, before any launch, instead of waiting on a process that never starts.
pub fn require_executable(model: &dyn ModelReservation) -> AgentResult<()> {
    let launch = model.planned_launch(&[])?;
    let present = launch.executable.is_absolute() && std::fs::metadata(&launch.executable).is_ok_and(|m| m.is_file());
    if present {
        Ok(())
    } else {
        Err(AgentError::new(
            409,
            "gemini_cli_unavailable",
            "Gemini CLI is not installed on this machine. Install @google/gemini-cli, or point CODEVALANCHE_GEMINI_CLI_PATH at the executable.",
        ))
    }
}

/// The values a run redacts besides the provider key rule: Gemini's own keys
/// from the run environment (the incumbent strips them from the child env).
pub fn known_secrets(model: &dyn ModelReservation) -> AgentResult<Vec<String>> {
    let environment = model.planned_launch(&[])?.environment;
    Ok(["GEMINI_API_KEY", "GOOGLE_API_KEY"]
        .iter()
        .filter_map(|name| environment.get(*name).filter(|v| !v.trim().is_empty()).cloned())
        .collect())
}

fn has_value(value: Option<&str>) -> bool {
    value.is_some_and(|v| !v.trim().is_empty())
}

/// `readText`: a regular, unlinked file up to 256 KiB, else none. On the
/// CLI's own sign-in file (`credential`) only "not there" is none; any other
/// failure is unreadable (`Err`).
fn read_text(path: &Path, credential: bool) -> Result<Option<String>, ()> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() && meta.len() <= MAX_AUTH_FILE_BYTES => match std::fs::read(path) {
            Ok(bytes) => Ok(Some(String::from_utf8_lossy(&bytes).into_owned())),
            Err(_) if credential => Err(()),
            Err(_) => Ok(None),
        },
        Ok(_) => Ok(None),
        Err(error) if credential && !matches!(error.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory) => Err(()),
        Err(_) => Ok(None),
    }
}
fn read_json(path: &Path, credential: bool) -> Result<Option<serde_json::Map<String, Value>>, ()> {
    let Some(text) = read_text(path, credential)? else {
        return Ok(None);
    };
    match serde_json::from_str::<Value>(&text) {
        Ok(Value::Object(map)) => Ok(Some(map)),
        Ok(_) => Ok(None),
        Err(_) if credential => Err(()),
        Err(_) => Ok(None),
    }
}
/// `dotenvValue(root, name)`.
fn dotenv_value(root: &Path, name: &str) -> Option<String> {
    let text = read_text(&root.join(".env"), false).ok()??;
    for line in text.split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        let line = line.trim_start();
        let line = line
            .strip_prefix("export")
            .filter(|rest| rest.starts_with(char::is_whitespace))
            .map(str::trim_start)
            .unwrap_or(line);
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        if key.trim_end() != name || !key.trim_end().bytes().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_') {
            continue;
        }
        let mut value = value.trim();
        if value.len() >= 2 {
            let first = value.as_bytes()[0];
            if matches!(first, b'"' | b'\'') && value.as_bytes()[value.len() - 1] == first {
                value = &value[1..value.len() - 1];
            }
        }
        if !value.trim().is_empty() {
            return Some(value.into());
        }
    }
    None
}
/// `/^\s*(?:export\s+)?(?:GEMINI_|GOOGLE_|_GEMINI_)/u`
fn auth_dotenv_line(line: &str) -> bool {
    let line = line.trim_start();
    let line = line
        .strip_prefix("export")
        .filter(|rest| rest.starts_with(char::is_whitespace))
        .map(str::trim_start)
        .filter(|rest| ["GEMINI_", "GOOGLE_", "_GEMINI_"].iter().any(|p| rest.starts_with(p)))
        .unwrap_or(line);
    ["GEMINI_", "GOOGLE_", "_GEMINI_"].iter().any(|p| line.starts_with(p))
}
fn env_text<'a>(env: &'a BTreeMap<String, String>, name: &str) -> &'a str {
    env.get(name).map(String::as_str).unwrap_or("")
}

/// Gemini CLI's selected auth type: `security.auth.selectedType` of the settings
/// in `root`, else the environment it reads.
fn selected_auth_type(env: &BTreeMap<String, String>, root: &Path) -> Result<Option<String>, ()> {
    let settings = read_json(&root.join("settings.json"), false)?;
    let selected = settings
        .as_ref()
        .and_then(|s| s.get("security"))
        .and_then(|s| s.get("auth"))
        .and_then(|s| s.get("selectedType"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    Ok(selected.map(str::to_owned).or_else(|| {
        if has_value(env.get("GEMINI_API_KEY").map(String::as_str)) {
            Some("gemini-api-key".into())
        } else if env_text(env, "GOOGLE_GENAI_USE_VERTEXAI") == "true" {
            Some("vertex-ai".into())
        } else if env_text(env, "GOOGLE_GENAI_USE_GCA") == "true" {
            Some("oauth-personal".into())
        } else {
            None
        }
    }))
}

/// Whether the CLI's settings name its sign-in. Over ACP the CLI (0.68) does not
/// read it from the environment: without a name there it continues no session,
/// and opens a new one with an API key only.
pub fn sign_in_is_in_settings(env: &BTreeMap<String, String>, home: &Path) -> bool {
    let base = env.get("GEMINI_CLI_HOME").map(|h| h.trim()).filter(|h| !h.is_empty()).map(PathBuf::from).unwrap_or_else(|| home.to_path_buf());
    // An empty environment leaves only what the settings say.
    selected_auth_type(&BTreeMap::new(), &base.join(".gemini")).ok().flatten().is_some()
}

/// `readGeminiCredentialScope(env, homeDir, workspaceRoot)`: the sha256 of the
/// native credential's inputs, so a task never resumes another credential's
/// history. `Ok(None)` is "no usable sign-in"; `Err` is "could not read it
/// just now" (the incumbent's `credential_unreadable`).
pub fn credential_scope(env: &BTreeMap<String, String>, home: &Path, workspace_root: Option<&Path>, now_ms: f64) -> Result<Option<String>, ()> {
    let base = env
        .get("GEMINI_CLI_HOME")
        .map(|h| h.trim())
        .filter(|h| !h.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.to_path_buf());
    let root = base.join(".gemini");
    let selected = selected_auth_type(env, &root)?;
    let mut local_sources: Vec<Value> = vec![];
    if let Some(workspace) = workspace_root.filter(|w| w.is_absolute()) {
        let settings = read_json(&workspace.join(".gemini").join("settings.json"), false)?;
        local_sources.push(match settings.as_ref().and_then(|s| s.get("security")) {
            Some(Value::Object(security)) => security.get("auth").cloned().unwrap_or(Value::Null),
            _ => Value::Null,
        });
        let resolved = normalize_absolute_path(&workspace.to_string_lossy()).ok_or(())?;
        let mut directory = PathBuf::from(resolved);
        loop {
            for file in [directory.join(".gemini").join(".env"), directory.join(".env")] {
                if let Some(text) = read_text(&file, false)?.filter(|t| !t.is_empty()) {
                    let lines = text
                        .split('\n')
                        .map(|l| l.strip_suffix('\r').unwrap_or(l))
                        .filter(|l| auth_dotenv_line(l))
                        .collect::<Vec<_>>();
                    local_sources.push(json!([file.to_string_lossy(), lines]));
                }
            }
            match directory.parent() {
                Some(parent) if parent != directory => directory = parent.to_path_buf(),
                _ => break,
            }
        }
    }
    let resolved_root = normalize_absolute_path(&root.to_string_lossy()).unwrap_or_else(|| root.to_string_lossy().into_owned());
    let scope = |credential: &str| {
        let material = json!([
            "codevalanche-gemini-native-credential/v1",
            resolved_root,
            selected,
            env_text(env, "GOOGLE_GEMINI_BASE_URL"),
            env_text(env, "GOOGLE_CLOUD_PROJECT"),
            env_text(env, "GOOGLE_CLOUD_LOCATION"),
            env_text(env, "GEMINI_API_KEY"),
            env_text(env, "GOOGLE_API_KEY"),
            env_text(env, "GOOGLE_APPLICATION_CREDENTIALS"),
            local_sources,
            credential,
        ]);
        hex(&sha2::Sha256::digest(material.to_string().as_bytes()))
    };
    match selected.as_deref() {
        Some("gemini-api-key" | "gateway") => {
            let key = env
                .get("GEMINI_API_KEY")
                .map(|k| k.trim().to_owned())
                .filter(|k| !k.is_empty())
                .or_else(|| dotenv_value(&root, "GEMINI_API_KEY"));
            Ok(key.map(|k| scope(&k)))
        }
        Some("vertex-ai") => {
            if let Some(key) = env.get("GOOGLE_API_KEY").filter(|k| has_value(Some(k))) {
                return Ok(Some(scope(key)));
            }
            let credentials = env_text(env, "GOOGLE_APPLICATION_CREDENTIALS");
            let direct = !credentials.trim().is_empty()
                && Path::new(credentials).is_absolute()
                && std::fs::symlink_metadata(credentials).is_ok_and(|m| m.is_file());
            if has_value(env.get("GOOGLE_CLOUD_PROJECT").map(String::as_str))
                && has_value(env.get("GOOGLE_CLOUD_LOCATION").map(String::as_str))
                && direct
            {
                return Ok(read_text(Path::new(credentials), false)?.filter(|t| !t.is_empty()).map(|t| scope(&t)));
            }
            Ok(None)
        }
        Some("oauth-personal") => {
            let Some(credential) = read_json(&root.join("oauth_creds.json"), true)? else {
                return Ok(None);
            };
            // Access-token renewal does not change the account; a changed
            // refresh credential does.
            if let Some(refresh) = credential.get("refresh_token").and_then(Value::as_str).filter(|r| has_value(Some(r))) {
                return Ok(Some(scope(refresh)));
            }
            let expires = credential.get("expiry_date").and_then(Value::as_f64).filter(|n| n.is_finite());
            let access = credential.get("access_token").and_then(Value::as_str).filter(|a| has_value(Some(a)));
            Ok(match (access, expires) {
                (Some(access), Some(expires)) if expires > now_ms => Some(scope(access)),
                _ => None,
            })
        }
        _ => Ok(None),
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// `isCodevalancheGeminiSessionId`: a canonical lowercase UUID, versions 1-8.
pub fn is_session_id(value: &str) -> bool {
    let b = value.as_bytes();
    if b.len() != 36 {
        return false;
    }
    let hexd = |c: u8| c.is_ascii_digit() || (b'a'..=b'f').contains(&c);
    b.iter().enumerate().all(|(i, &c)| match i {
        8 | 13 | 18 | 23 => c == b'-',
        14 => (b'1'..=b'8').contains(&c),
        19 => matches!(c, b'8' | b'9' | b'a' | b'b'),
        _ => hexd(c),
    })
}

/// `CodevalancheGeminiSessionBinding`.
pub struct Binding {
    pub workspace_id: String,
    pub conversation_id: String,
    pub workspace_root: String,
    pub connection_id: String,
    pub credential_scope: String,
}
/// `bindingId(binding)`.
pub fn binding_id(binding: &Binding) -> AgentResult<String> {
    let fields = [
        &binding.workspace_id,
        &binding.conversation_id,
        &binding.workspace_root,
        &binding.connection_id,
        &binding.credential_scope,
    ];
    let invalid = || refuse("gemini_cli_session_scope_invalid");
    if fields.iter().any(|v| v.trim().is_empty()) {
        return Err(invalid());
    }
    let root = normalize_absolute_path(&binding.workspace_root).ok_or_else(invalid)?;
    let material = json!([
        "codevalanche.gemini_session/v1",
        binding.workspace_id,
        binding.conversation_id,
        root,
        binding.connection_id,
        binding.credential_scope,
    ]);
    Ok(hex(&sha2::Sha256::digest(material.to_string().as_bytes())))
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Record {
    format: String,
    binding_id: String,
    session_id: String,
    model_id: String,
}

/// The Gemini session records Node shares on disk.
pub struct GeminiSessions {
    /// `<CODEVALANCHE_DESKTOP_USER_DATA_DIR>/gemini-sessions`; `None` refuses.
    pub root: Option<PathBuf>,
    /// The process home (`os.homedir()`), the Gemini CLI home's fallback.
    pub home: PathBuf,
}
impl GeminiSessions {
    pub fn from_values(values: &BTreeMap<String, String>) -> Self {
        let root = values
            .get("CODEVALANCHE_DESKTOP_USER_DATA_DIR")
            .map(|v| v.trim())
            .filter(|v| !v.is_empty() && Path::new(v).is_absolute())
            .map(|v| Path::new(v).join("gemini-sessions"));
        Self {
            root,
            home: std::env::home_dir().unwrap_or_default(),
        }
    }
    fn root(&self) -> AgentResult<&Path> {
        self.root.as_deref().ok_or_else(|| refuse("gemini_cli_session_authority_unavailable"))
    }
    /// The run's binding: its workspace, conversation, connection and the
    /// credential scope read from the run's own environment.
    fn binding(&self, scope: &RunScope, model: &dyn ModelReservation) -> AgentResult<Binding> {
        let facts = model.facts();
        let environment = model.planned_launch(&[])?.environment;
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as f64)
            .unwrap_or(0.0);
        let credential = credential_scope(&environment, &self.home, Some(&scope.workspace_root), now)
            .map_err(|_| refuse("gemini_cli_auth_unreadable"))?
            .ok_or_else(|| {
                AgentError::new(
                    409,
                    "gemini_cli_authentication_required",
                    "Gemini CLI has no usable local authentication. Run `gemini` once and sign in, then try again.",
                )
            })?;
        let connection = facts.choice.connection_id.trim();
        if scope.workspace_id.is_empty() || scope.conversation_id.is_empty() || connection.is_empty() {
            return Err(refuse("gemini_cli_session_scope_required"));
        }
        Ok(Binding {
            workspace_id: scope.workspace_id.clone(),
            conversation_id: scope.conversation_id.clone(),
            workspace_root: scope.workspace_root.to_string_lossy().into_owned(),
            connection_id: facts.choice.connection_id.clone(),
            credential_scope: credential,
        })
    }
    pub fn read_record(&self, binding: &Binding) -> AgentResult<Option<String>> {
        let id = binding_id(binding)?;
        let path = self.root()?.join(format!("{id}.json"));
        let invalid = || refuse("gemini_cli_session_record_invalid");
        let meta = match std::fs::metadata(&path) {
            Ok(meta) => meta,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err(refuse("gemini_cli_session_store_failed")),
        };
        if !meta.is_file() || meta.len() > 4096 {
            return Err(invalid());
        }
        let text = std::fs::read_to_string(&path).map_err(|_| invalid())?;
        let record: Record = serde_json::from_str(&text).map_err(|_| invalid())?;
        if record.format != RECORD_FORMAT || record.binding_id != id || !is_session_id(&record.session_id) {
            return Err(invalid());
        }
        Ok(Some(record.session_id))
    }
    /// `writeJsonFileAtomic(<root>/<id>.json, record)`: two-space JSON and a
    /// trailing newline, published by rename.
    pub fn write_record(&self, binding: &Binding, session_id: &str, model_id: &str) -> AgentResult<()> {
        let id = binding_id(binding)?;
        if !is_session_id(session_id) || model_id.trim().is_empty() {
            return Err(refuse("gemini_cli_session_record_invalid"));
        }
        let record = Record {
            format: RECORD_FORMAT.into(),
            binding_id: id.clone(),
            session_id: session_id.into(),
            model_id: model_id.into(),
        };
        let text = serde_json::to_string_pretty(&record).map_err(|_| refuse("gemini_cli_session_store_failed"))?;
        let root = self.root()?;
        let failed = |_| refuse("gemini_cli_session_store_failed");
        std::fs::create_dir_all(root).map_err(failed)?;
        let target = root.join(format!("{id}.json"));
        codevalanche_fs_journal::atomic::replace_file(&target, format!("{text}\n").as_bytes())
            .map_err(|_| refuse("gemini_cli_session_store_failed"))
    }
}
impl ContinuityStore for GeminiSessions {
    fn read(&self, _: &AgentContext, scope: &RunScope, model: &dyn ModelReservation) -> AgentResult<Continuity> {
        let binding = self.binding(scope, model)?;
        Ok(match self.read_record(&binding)? {
            Some(session_id) => Continuity::GeminiResume { session_id },
            None => Continuity::Fresh,
        })
    }
    fn record(&self, _: &AgentContext, scope: &RunScope, model: &dyn ModelReservation, identity: &NativeIdentity) -> AgentResult<()> {
        let NativeIdentity::Gemini { session_id } = identity else {
            return Err(refuse("native_plan_route_unported"));
        };
        let binding = self.binding(scope, model)?;
        self.write_record(&binding, session_id, &wire_model(&model.facts().choice.model_id)?)
    }
}

#[cfg(test)]
#[path = "agents_owners_gemini_tests.rs"]
mod tests;
