//! Native Vercel publishing over the REST API (no CLI, no Node): the encrypted per-owner
//! connection, the frozen upload snapshot, file upload, deployment creation and its wait.
use crate::vercel_api::{Api, Call};
mod reconnect;
pub use crate::vercel_api::{Timing, API_BASE};
use crate::{err, files, NativeVerification, Result, Verification};
use base64::Engine;
use codevalanche_workspace_web_core::{Context, Request, Response};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
fn matches(pattern: &str, value: &str) -> bool {
    regex::Regex::new(pattern).unwrap().is_match(value)
}
pub fn valid_name(value: &str) -> bool {
    matches(r"^[a-z0-9][a-z0-9._-]{0,99}$", value)
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Target {
    pub project_id: String,
    pub org_id: String,
}
fn target(v: &Value) -> Result<Target> {
    let p = v["projectId"].as_str().unwrap_or("");
    let o = v["orgId"].as_str().unwrap_or("");
    if !matches(r"^prj_[A-Za-z0-9]+$", p) || !matches(r"^[A-Za-z0-9_]+$", o) {
        return Err(err("vercel_link_required"));
    }
    Ok(Target {
        project_id: p.into(),
        org_id: o.into(),
    })
}
/// The public link metadata of a folder (`readCodevalancheVercelLink`): project and scope names.
/// The remote ownership is checked at deploy time, not here.
pub fn read_link(root: &Path) -> Option<(String, String)> {
    linked_target(root).ok()?;
    let raw = files::read(root, ".vercel/project.json", 16384).ok()?;
    let value: Value = serde_json::from_slice(&raw).ok()?;
    let project = value["projectName"].as_str()?;
    let scope = value["codevalancheScope"].as_str()?;
    (valid_name(project) && valid_name(scope)).then(|| (project.to_owned(), scope.to_owned()))
}
pub fn linked_target(root: &Path) -> Result<Target> {
    let raw = files::read(root, ".vercel/project.json", 16384)
        .map_err(|_| err("vercel_link_required"))?;
    target(&serde_json::from_slice(&raw).map_err(|_| err("vercel_link_required"))?)
}
fn local(root: &Path) -> Result<PathBuf> {
    if !root.is_absolute() {
        return Err(err("vercel_folder_invalid"));
    }
    codevalanche_projects::fs::assert_physical_directory(root)
        .map_err(|_| err("vercel_folder_invalid"))?;
    root.canonicalize()
        .map_err(|_| err("vercel_folder_invalid"))
}
fn mode(m: &fs::Metadata) -> u32 {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        m.permissions().mode() & 0o777
    }
    #[cfg(not(unix))]
    {
        if m.permissions().readonly() {
            0o444
        } else {
            0o666
        }
    }
}
pub fn source_digest(root: &Path) -> Result<String> {
    codevalanche_projects::fs::assert_physical_directory(root)
        .map_err(|_| err("vercel_source_invalid"))?;
    let mut hash = Sha256::new();
    let mut seen = 0;
    let mut bytes = 0u64;
    fn visit(
        root: &Path,
        directory: &Path,
        hash: &mut Sha256,
        seen: &mut usize,
        bytes: &mut u64,
    ) -> Result<()> {
        for entry in files::entries(directory).map_err(|_| err("vercel_source_invalid"))? {
            let leaf = entry.file_name().to_string_lossy().into_owned();
            if matches(
                r"(?i)^(?:vercel\.(?:ts|mts|cts|js|mjs|cjs)|now\.(?:ts|js|mjs|cjs))$",
                &leaf,
            ) {
                return Err(err("vercel_executable_config_unsupported"));
            }
            if [".git", "node_modules", ".vercel"].contains(&leaf.as_str()) {
                continue;
            }
            *seen += 1;
            if *seen > 20_000 {
                return Err(err("vercel_source_limit"));
            }
            let path = entry.path();
            let relative = path
                .strip_prefix(root)
                .map_err(|_| err("vercel_source_invalid"))?;
            hash.update(relative.to_string_lossy().as_bytes());
            hash.update([0]);
            let meta = fs::symlink_metadata(&path).map_err(|_| err("vercel_source_invalid"))?;
            if files::indirection(&meta) {
                return Err(err("vercel_source_symlink"));
            }
            if meta.is_dir() {
                visit(root, &path, hash, seen, bytes)?
            } else if meta.is_file() {
                *bytes += meta.len();
                if *bytes > 128 * 1024 * 1024 || meta.len() > 16 * 1024 * 1024 {
                    return Err(err("vercel_source_limit"));
                }
                hash.update(mode(&meta).to_string().as_bytes());
                hash.update([0]);
                hash.update(
                    files::read(
                        root,
                        &relative.to_string_lossy().replace('\\', "/"),
                        16 * 1024 * 1024,
                    )
                    .map_err(|_| err("vercel_source_invalid"))?,
                )
            } else {
                return Err(err("vercel_source_invalid"));
            }
        }
        Ok(())
    }
    visit(root, root, &mut hash, &mut seen, &mut bytes)?;
    Ok(format!("{:x}", hash.finalize()))
}
pub struct Snapshot {
    directory: tempfile::TempDir,
    pub digest: String,
    pub files: Vec<String>,
}
impl Snapshot {
    pub fn folder(&self) -> &Path {
        self.directory.path()
    }
    pub fn prepare(root: &Path, private: &Path) -> Result<Self> {
        let digest = source_digest(root)?;
        codevalanche_projects::fs::assert_physical_directory(private)
            .map_err(|_| err("vercel_profile_invalid"))?;
        let directory = tempfile::Builder::new()
            .prefix("vercel-upload-")
            .tempdir_in(private)
            .map_err(|_| err("vercel_source_invalid"))?;
        let mut files_out = vec![];
        fn copy(
            root: &Path,
            source: &Path,
            destination: &Path,
            files_out: &mut Vec<String>,
        ) -> Result<()> {
            for entry in files::entries(source)? {
                let leaf = entry.file_name();
                if [".git", "node_modules", ".vercel"].contains(&leaf.to_string_lossy().as_ref()) {
                    continue;
                }
                let path = entry.path();
                let output = destination.join(&leaf);
                let meta = fs::symlink_metadata(&path).map_err(|_| err("vercel_source_invalid"))?;
                if files::indirection(&meta) {
                    return Err(err("vercel_source_symlink"));
                }
                if meta.is_dir() {
                    fs::create_dir(&output).map_err(|_| err("vercel_source_invalid"))?;
                    copy(root, &path, &output, files_out)?
                } else {
                    let relative = path
                        .strip_prefix(root)
                        .map_err(|_| err("vercel_source_invalid"))?
                        .to_string_lossy()
                        .replace('\\', "/");
                    let bytes = files::read(root, &relative, 16 * 1024 * 1024)
                        .map_err(|_| err("vercel_source_invalid"))?;
                    use std::io::Write;
                    let mut f = codevalanche_fs_journal::atomic::create_new_handle(&output)
                        .map_err(|_| err("vercel_source_invalid"))?;
                    f.write_all(&bytes)
                        .map_err(|_| err("vercel_source_invalid"))?;
                    fs::set_permissions(output, meta.permissions())
                        .map_err(|_| err("vercel_source_invalid"))?;
                    files_out.push(relative)
                }
            }
            Ok(())
        }
        copy(root, root, directory.path(), &mut files_out)?;
        if source_digest(directory.path())? != digest || source_digest(root)? != digest {
            return Err(err("vercel_source_changed"));
        }
        files_out.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
        Ok(Self {
            directory,
            digest,
            files: files_out,
        })
    }
}
fn single_file(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Ok(m) => {
            if !m.is_file() || files::indirection(&m) {
                return Err(err("vercel_link_invalid"));
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                if m.nlink() != 1 {
                    return Err(err("vercel_link_invalid"));
                }
            }
            #[cfg(windows)]
            {
                if !files::single_link(path) {
                    return Err(err("vercel_link_invalid"));
                }
            }
            Ok(())
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err(err("vercel_link_invalid")),
    }
}
fn validate_link(root: &Path) -> Result<()> {
    let directory = root.join(".vercel");
    match fs::symlink_metadata(&directory) {
        Ok(m) if !m.is_dir() || files::indirection(&m) => return Err(err("vercel_link_invalid")),
        Ok(_) => codevalanche_projects::fs::assert_physical_directory(&directory)
            .map_err(|_| err("vercel_link_invalid"))?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
        Err(_) => return Err(err("vercel_link_invalid")),
    }
    single_file(&directory.join("project.json"))?;
    single_file(&root.join(".gitignore"))
}
fn write_link(root: &Path, value: &Value) -> Result<()> {
    validate_link(root)?;
    let mut ignore = match files::read(root, ".gitignore", 1024 * 1024) {
        Ok(b) => String::from_utf8(b).map_err(|_| err("vercel_link_invalid"))?,
        Err(e) if e.code == "missing" => String::new(),
        Err(_) => return Err(err("vercel_link_invalid")),
    };
    if !ignore
        .lines()
        .any(|l| [".vercel", ".vercel/", "/.vercel", "/.vercel/"].contains(&l.trim()))
    {
        if !ignore.is_empty() && !ignore.ends_with('\n') {
            ignore.push('\n')
        }
        ignore.push_str(".vercel/\n");
        files::write(root, ".gitignore", ignore.as_bytes())
            .map_err(|_| err("vercel_link_invalid"))?
    }
    files::write(root, ".vercel/project.json", value.to_string().as_bytes())
        .map_err(|_| err("vercel_link_invalid"))
}
fn profile(ctx: &Context) -> Result<PathBuf> {
    ctx.private_dir("vercel-users")
        .map_err(|_| err("vercel_profile_invalid"))
}
fn credential_dir(ctx: &Context) -> Result<PathBuf> {
    let base = profile(ctx)?;
    let path = base.join("harness-private");
    if !path.exists() {
        fs::create_dir(&path).map_err(|_| err("vercel_profile_invalid"))?
    }
    codevalanche_projects::fs::assert_physical_directory(&path)
        .map_err(|_| err("vercel_profile_invalid"))?;
    #[cfg(windows)]
    codevalanche_account_credential_authority::profile_acl::harden_directory(
        &base,
        "harness-private",
    )
    .map_err(|_| err("vercel_profile_invalid"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o700))
            .map_err(|_| err("vercel_profile_invalid"))?
    }
    Ok(path)
}
fn read_token(ctx: &Context) -> Result<Option<String>> {
    let directory = credential_dir(ctx)?;
    let raw = match files::read(&directory, "vercel-token.json", 32768) {
        Ok(b) => b,
        Err(e) if e.code == "missing" => return Ok(None),
        Err(_) => return Err(err("vercel_credential_unreadable")),
    };
    let value: Value =
        serde_json::from_slice(&raw).map_err(|_| err("vercel_credential_unreadable"))?;
    if !value.as_object().is_some_and(|o| o.len() == 1) {
        return Err(err("vercel_credential_unreadable"));
    }
    let cipher = value["encryptedBase64"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| err("vercel_credential_unreadable"))?;
    let cipher = base64::engine::general_purpose::STANDARD
        .decode(cipher)
        .map_err(|_| err("vercel_credential_unreadable"))?;
    let bytes = ctx
        .secrets
        .as_ref()
        .ok_or_else(|| err("vercel_credential_unreadable"))?
        .open(&cipher)
        .map_err(|_| err("vercel_credential_unreadable"))?;
    String::from_utf8(bytes)
        .ok()
        .filter(|s| !s.is_empty())
        .map(Some)
        .ok_or_else(|| err("vercel_credential_unreadable"))
}
fn write_token(
    ctx: &Context,
    token: &str,
    cancelled: &AtomicBool,
    before_write: impl FnOnce() -> Result<()>,
) -> Result<()> {
    if cancelled.load(Ordering::Acquire) {
        return Err(err("vercel_cancelled"));
    }
    let protector = ctx
        .secrets
        .as_ref()
        .ok_or_else(|| err("vercel_encryption_unavailable"))?;
    let sealed = protector
        .seal(token.as_bytes())
        .map_err(|_| err("vercel_encryption_unavailable"))?;
    if sealed.is_empty()
        || sealed == token.as_bytes()
        || protector
            .open(&sealed)
            .map_err(|_| err("vercel_encryption_unavailable"))?
            != token.as_bytes()
    {
        return Err(err("vercel_encryption_unavailable"));
    }
    if cancelled.load(Ordering::Acquire) {
        return Err(err("vercel_cancelled"));
    }
    let directory = credential_dir(ctx)?;
    single_file(&directory.join("vercel-token.json"))
        .map_err(|_| err("vercel_credential_unreadable"))?;
    let envelope = json!({"encryptedBase64":base64::engine::general_purpose::STANDARD.encode(sealed)});
    let bytes = envelope.to_string();
    before_write()?;
    if cancelled.load(Ordering::Acquire) {
        return Err(err("vercel_cancelled"));
    }
    files::write(&directory, "vercel-token.json", bytes.as_bytes())
        .map_err(|_| err("vercel_credential_unreadable"))
}
fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or("")
}
fn stopped(code: &str) -> bool {
    matches!(code, "vercel_cancelled" | "vercel_timeout")
}
/// A scope's place in the REST API: the personal account takes no `teamId`.
struct Scope {
    team: Option<String>,
}
impl Scope {
    fn query(&self, first: bool) -> String {
        match &self.team {
            Some(id) => format!("{}teamId={id}", if first { '?' } else { '&' }),
            None => String::new(),
        }
    }
}
/// One file of the frozen snapshot as the deployments API names it.
struct Entry {
    file: String,
    sha: String,
    size: usize,
}
/// A definitive refusal from the API (the run's `build_failed` log) or a stop.
type Step<T> = Result<std::result::Result<T, String>>;
pub struct VercelPublisher {
    active: Mutex<HashSet<PathBuf>>,
    verification: Arc<dyn Verification>,
    api: Api,
    timing: Timing,
}
impl Default for VercelPublisher {
    fn default() -> Self {
        Self::with_verification(Arc::new(NativeVerification))
    }
}
fn sha1_hex(bytes: &[u8]) -> String {
    format!("{:x}", sha1::Sha1::digest(bytes))
}
fn refusal(reply: &crate::vercel_api::Reply) -> String {
    let body = reply.json();
    let message = body["error"]["message"]
        .as_str()
        .or_else(|| body["message"].as_str())
        .unwrap_or("");
    format!("Vercel refused the request ({}). {message}", reply.status)
}
impl VercelPublisher {
    pub fn with_verification(verification: Arc<dyn Verification>) -> Self {
        Self::with_api(verification, API_BASE, Timing::default())
    }
    /// The REST base and the clocks are fixed by the host (tests point them at a local server).
    pub fn with_api(
        verification: Arc<dyn Verification>,
        api_base: &str,
        timing: Timing,
    ) -> Self {
        Self {
            active: Mutex::new(HashSet::new()),
            verification,
            api: Api::new(api_base),
            timing,
        }
    }
    fn get(
        &self,
        ctx: &Context,
        token: &str,
        target: &str,
        cancelled: &AtomicBool,
    ) -> Result<crate::vercel_api::Reply> {
        self.api.call(
            ctx,
            token,
            Call {
                method: "GET",
                target,
                headers: &[],
                body: None,
                timeout: self.timing.request,
            },
            cancelled,
        )
    }
    /// The signed-in identity (`/v2/user`); anything but a 200 is not authenticated.
    fn identity(&self, ctx: &Context, token: &str, cancelled: &AtomicBool) -> Result<Value> {
        match self.get(ctx, token, "/v2/user", cancelled) {
            Ok(reply) if reply.status == 200 => Ok(reply.json()),
            Ok(_) => Err(err("vercel_not_authenticated")),
            Err(e) if stopped(&e.code) => Err(e),
            Err(_) => Err(err("vercel_not_authenticated")),
        }
    }
    /// The stored token and the identity it proves.
    fn authenticated(&self, ctx: &Context, cancelled: &AtomicBool) -> Result<(String, Value)> {
        let token = read_token(ctx)?.ok_or_else(|| err("vercel_not_authenticated"))?;
        let identity = self.identity(ctx, &token, cancelled)?;
        Ok((token, identity))
    }
    /// One paginated listing, exactly as the incumbent walked it.
    fn pages(
        &self,
        ctx: &Context,
        endpoint: &str,
        key: &str,
        scope: Option<&Scope>,
        token: &str,
        cancelled: &AtomicBool,
    ) -> Result<Vec<Value>> {
        let mut out = vec![];
        let mut seen = HashSet::new();
        let mut cursor = None;
        for _ in 0..50 {
            let target = format!(
                "{endpoint}?limit=100{}{}",
                cursor.map(|n| format!("&until={n}")).unwrap_or_default(),
                scope.map(|s| s.query(false)).unwrap_or_default()
            );
            let r = self.get(ctx, token, &target, cancelled)?;
            if r.status != 200 {
                return Err(err("vercel_resources_unavailable"));
            }
            let value = r.json();
            out.extend(
                value[key]
                    .as_array()
                    .ok_or_else(|| err("vercel_resources_unavailable"))?
                    .clone(),
            );
            let next = &value["pagination"]["next"];
            if next.is_null() {
                return Ok(out);
            }
            let next = next
                .as_i64()
                .filter(|n| n.unsigned_abs() <= 9_007_199_254_740_991)
                .ok_or_else(|| err("vercel_resources_unavailable"))?;
            if !seen.insert(next) {
                return Err(err("vercel_resources_unavailable"));
            }
            cursor = Some(next)
        }
        Err(err("vercel_resources_unavailable"))
    }
    /// The account's scopes (`username`, then team slugs) with each team's id.
    fn scopes(
        &self,
        ctx: &Context,
        token: &str,
        user: &Value,
        cancelled: &AtomicBool,
    ) -> Result<Vec<(String, Option<String>)>> {
        let teams = self.pages(ctx, "/v2/teams", "teams", None, token, cancelled)?;
        Ok(std::iter::once((user["user"]["username"].clone(), None))
            .chain(
                teams
                    .iter()
                    .map(|team| (team["slug"].clone(), team["id"].as_str().map(str::to_owned))),
            )
            .filter_map(|(name, id)| {
                name.as_str()
                    .filter(|s| valid_name(s))
                    .map(|s| (s.to_owned(), id))
            })
            .collect())
    }
    fn scope(
        &self,
        ctx: &Context,
        scope: &str,
        token: &str,
        user: &Value,
        cancelled: &AtomicBool,
    ) -> Result<Scope> {
        // The personal account needs no team lookup.
        if user["user"]["username"] == scope {
            return Ok(Scope { team: None });
        }
        let found = self
            .scopes(ctx, token, user, cancelled)?
            .into_iter()
            .find(|(name, _)| name == scope)
            .ok_or_else(|| err("vercel_scope_unavailable"))?;
        match found.1 {
            Some(id) if matches(r"^[A-Za-z0-9_]+$", &id) => Ok(Scope { team: Some(id) }),
            Some(_) => Err(err("vercel_scope_unavailable")),
            None => Ok(Scope { team: None }),
        }
    }
    fn project(
        &self,
        ctx: &Context,
        scope: &Scope,
        name: &str,
        token: &str,
        cancelled: &AtomicBool,
    ) -> Result<Value> {
        let response = self.get(
            ctx,
            token,
            &format!("/v9/projects/{name}{}", scope.query(true)),
            cancelled,
        )?;
        if response.status != 200 {
            return Err(err(if response.status == 404 {
                "vercel_project_missing"
            } else {
                "vercel_project_unavailable"
            }));
        }
        let value = response.json();
        if !matches(r"^prj_[A-Za-z0-9]+$", text(&value, "id"))
            || value["name"] != name
            || !matches(r"^[A-Za-z0-9_]+$", text(&value, "accountId"))
        {
            return Err(err("vercel_project_unavailable"));
        }
        Ok(value)
    }
    fn candidate(&self, ctx: &Context, token: &str, cancelled: &AtomicBool) -> Result<Value> {
        if !(8..=4096).contains(&token.len()) || !token.bytes().all(|b| (0x21..=0x7e).contains(&b))
        {
            return Err(err("vercel_token_invalid"));
        }
        if ctx.secrets.is_none() {
            return Err(err("vercel_encryption_unavailable"));
        }
        self.identity(ctx, token, cancelled)
    }
    pub fn connect(&self, ctx: &Context, token: &str, cancelled: &AtomicBool) -> Result<()> {
        self.candidate(ctx, token, cancelled)?;
        write_token(ctx, token, cancelled, || Ok(()))
    }
    /// Whether a readable connection is stored (no network).
    pub fn is_connected(&self, ctx: &Context) -> bool {
        matches!(read_token(ctx), Ok(Some(_)))
    }
    pub fn disconnect(&self, ctx: &Context) -> Result<()> {
        let directory = credential_dir(ctx)?;
        let path = directory.join("vercel-token.json");
        if path.exists() {
            single_file(&path).map_err(|_| err("vercel_credential_unreadable"))?;
            fs::remove_file(path).map_err(|_| err("vercel_credential_unreadable"))?
        }
        Ok(())
    }
    pub fn status(&self, ctx: &Context, cancelled: &AtomicBool) -> Result<Value> {
        // Publishing is native: nothing has to be installed.
        let Some(token) = read_token(ctx)? else {
            return Ok(json!({"installed":true,"authenticated":false}));
        };
        match self.identity(ctx, &token, cancelled) {
            Ok(_) => Ok(json!({"installed":true,"authenticated":true})),
            Err(e) if stopped(&e.code) => Err(e),
            Err(_) => Ok(json!({"installed":true,"authenticated":false})),
        }
    }
    pub fn resources(
        &self,
        ctx: &Context,
        scope: Option<&str>,
        cancelled: &AtomicBool,
    ) -> Result<Value> {
        let (token, user) = self.authenticated(ctx, cancelled)?;
        let known = self.scopes(ctx, &token, &user, cancelled)?;
        let scopes = known.iter().map(|(name, _)| name.clone()).collect::<Vec<_>>();
        let Some(scope) = scope else {
            return Ok(json!({"scopes":scopes,"projects":[]}));
        };
        if !scopes.iter().any(|s| s == scope) {
            return Err(err("vercel_scope_unavailable"));
        }
        let place = self.scope(ctx, scope, &token, &user, cancelled)?;
        let projects = self
            .pages(ctx, "/v9/projects", "projects", Some(&place), &token, cancelled)?
            .iter()
            .filter_map(|v| {
                v["name"]
                    .as_str()
                    .filter(|s| valid_name(s))
                    .map(str::to_owned)
            })
            .collect::<Vec<_>>();
        Ok(json!({"scopes":scopes,"projects":projects}))
    }
    pub fn link(
        &self,
        ctx: &Context,
        folder: &Path,
        name: &str,
        scope: &str,
        create: bool,
        cancelled: &AtomicBool,
    ) -> Result<()> {
        if !valid_name(name) || !valid_name(scope) {
            return Err(err("vercel_project_invalid"));
        }
        let folder = local(folder)?;
        let (token, user) = self.authenticated(ctx, cancelled)?;
        source_digest(&folder)?;
        validate_link(&folder)?;
        let place = self.scope(ctx, scope, &token, &user, cancelled)?;
        if create {
            let created = self.api.call(
                ctx,
                &token,
                Call {
                    method: "POST",
                    target: &format!("/v11/projects{}", place.query(true)),
                    headers: &[("content-type", "application/json".into())],
                    body: Some(json!({"name":name}).to_string().into_bytes()),
                    timeout: self.timing.request,
                },
                cancelled,
            );
            match created {
                Ok(reply) if reply.ok() => (),
                Ok(_) => return Err(err("vercel_project_create_failed")),
                Err(e) if stopped(&e.code) => return Err(e),
                Err(_) => return Err(err("vercel_project_create_failed")),
            }
        }
        let project = self.project(ctx, &place, name, &token, cancelled)?;
        source_digest(&folder)?;
        write_link(
            &folder,
            &json!({"projectId":project["id"],"orgId":project["accountId"],"projectName":project["name"],"codevalancheScope":scope}),
        )
    }
    /// `POST /v2/files`: one body per content digest; the API stores it by its SHA-1.
    fn upload(
        &self,
        ctx: &Context,
        token: &str,
        scope: &Scope,
        snapshot: &Snapshot,
        entry: &Entry,
        deadline: Instant,
        cancelled: &AtomicBool,
    ) -> Step<()> {
        let bytes = files::read(snapshot.folder(), &entry.file, 16 * 1024 * 1024)
            .map_err(|_| err("vercel_source_invalid"))?;
        if sha1_hex(&bytes) != entry.sha || bytes.len() != entry.size {
            return Err(err("vercel_source_changed"));
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(err("vercel_timeout"));
        }
        let reply = self.api.call(
            ctx,
            token,
            Call {
                method: "POST",
                target: &format!("/v2/files{}", scope.query(true)),
                headers: &[
                    ("content-type", "application/octet-stream".into()),
                    ("x-vercel-digest", entry.sha.clone()),
                ],
                body: Some(bytes),
                timeout: self.timing.upload.min(remaining),
            },
            cancelled,
        )?;
        Ok(if reply.ok() { Ok(()) } else { Err(refusal(&reply)) })
    }
    pub fn deploy(
        &self,
        ctx: &Context,
        input: DeployInput<'_>,
        confirm: &dyn Confirmation,
        cancelled: &AtomicBool,
    ) -> Result<Value> {
        if !valid_name(input.scope) || !["preview", "production"].contains(&input.environment) {
            return Err(err("vercel_request_invalid"));
        }
        let folder = local(input.folder)?;
        if !self.active.lock().unwrap().insert(folder.clone()) {
            return Err(err("vercel_deploy_busy"));
        }
        struct Active<'a> {
            publisher: &'a VercelPublisher,
            folder: PathBuf,
        }
        impl Drop for Active<'_> {
            fn drop(&mut self) {
                self.publisher.active.lock().unwrap().remove(&self.folder);
            }
        }
        let _active = Active {
            publisher: self,
            folder: folder.clone(),
        };
        let mut started = false;
        let result = (|| -> Result<Value> {
            let (token, user) = self.authenticated(ctx, cancelled)?;
            let before = linked_target(&folder)?;
            let raw = files::read(&folder, ".vercel/project.json", 16384)
                .map_err(|_| err("vercel_link_required"))?;
            let link: Value =
                serde_json::from_slice(&raw).map_err(|_| err("vercel_link_required"))?;
            let name = input
                .project
                .or_else(|| link["projectName"].as_str())
                .filter(|s| valid_name(s))
                .ok_or_else(|| err("vercel_project_name_required"))?;
            let place = self.scope(ctx, input.scope, &token, &user, cancelled)?;
            let project = self.project(ctx, &place, name, &token, cancelled)?;
            if before.project_id != project["id"] || before.org_id != project["accountId"] {
                return Err(err("vercel_target_changed"));
            }
            let snapshot = Snapshot::prepare(&folder, &credential_dir(ctx)?)?;
            // n10 V6 (native rule): one publish is one card, production
            // included (it names the environment), as `vercel --prod` is one
            // action in the CLI.
            let card = json!({"step":"publish","project":project["name"],"scope":input.scope,"environment":input.environment,"source":folder.file_name().unwrap_or_default().to_string_lossy(),"files":snapshot.files});
            if cancelled.load(Ordering::Acquire)
                || !confirm.confirm(&card, cancelled)?
                || cancelled.load(Ordering::Acquire)
            {
                return Ok(json!({"status":"cancelled"}));
            }
            if linked_target(&folder)? != before {
                return Err(err("vercel_target_changed"));
            }
            if source_digest(&folder)? != snapshot.digest {
                return Err(err("vercel_source_changed"));
            }
            if read_token(ctx)?.as_deref() != Some(&token) {
                return Err(err("vercel_connection_changed"));
            }
            let deadline = Instant::now() + self.timing.deploy;
            let failed = |message: String| {
                let folder_text = folder.to_string_lossy();
                json!({"status":"build_failed","log":safe_log(&hide_folder(&message,snapshot.folder().to_string_lossy().as_ref()),Some(&token),folder_text.as_ref())})
            };
            // Hash the frozen copy; equal contents are uploaded once.
            let mut entries = vec![];
            for file in &snapshot.files {
                let bytes = files::read(snapshot.folder(), file, 16 * 1024 * 1024)
                    .map_err(|_| err("vercel_source_invalid"))?;
                entries.push(Entry {
                    file: file.clone(),
                    sha: sha1_hex(&bytes),
                    size: bytes.len(),
                });
            }
            let mut uploaded = HashSet::new();
            for entry in &entries {
                if uploaded.insert(entry.sha.clone()) {
                    if let Err(message) =
                        self.upload(ctx, &token, &place, &snapshot, entry, deadline, cancelled)?
                    {
                        return Ok(failed(message));
                    }
                }
            }
            let mut body = json!({
                "name": project["name"],
                "project": project["id"],
                "files": entries.iter().map(|e| json!({"file":e.file,"sha":e.sha,"size":e.size})).collect::<Vec<_>>(),
            });
            if input.environment == "production" {
                body["target"] = json!("production");
            }
            let created = loop {
                if cancelled.load(Ordering::Acquire) {
                    return Err(err("vercel_cancelled"));
                }
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    return Err(err("vercel_timeout"));
                }
                // From here on a deployment may exist, whatever the answer.
                started = true;
                let reply = self.api.call(
                    ctx,
                    &token,
                    Call {
                        method: "POST",
                        target: &format!(
                            "/v13/deployments?skipAutoDetectionConfirmation=1{}",
                            place.query(false)
                        ),
                        headers: &[("content-type", "application/json".into())],
                        body: Some(body.to_string().into_bytes()),
                        timeout: self.timing.request.min(remaining),
                    },
                    cancelled,
                )?;
                if reply.ok() {
                    break reply.json();
                }
                let answer = reply.json();
                if reply.status == 400 && answer["error"]["code"] == "missing_files" {
                    // Nothing was created: send what the API lacks, then ask again.
                    let missing = answer["error"]["missing"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(Value::as_str)
                        .collect::<HashSet<_>>();
                    let mut sent = false;
                    for entry in entries.iter().filter(|e| missing.contains(e.sha.as_str())) {
                        if let Err(message) = self
                            .upload(ctx, &token, &place, &snapshot, entry, deadline, cancelled)?
                        {
                            return Ok(failed(message));
                        }
                        sent = true;
                    }
                    if sent {
                        continue;
                    }
                }
                if reply.status >= 500 {
                    return Ok(json!({"status":"unverified","verified":false,"mayHavePublished":true}));
                }
                return Ok(failed(refusal(&reply)));
            };
            let id = text(&created, "id").to_owned();
            if !matches(r"^dpl_[A-Za-z0-9]+$", &id) {
                return Ok(json!({"status":"unverified","verified":false,"mayHavePublished":true}));
            }
            let mut unreadable = 0;
            let deployment = loop {
                if cancelled.load(Ordering::Acquire) {
                    return Err(err("vercel_cancelled"));
                }
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    return Err(err("vercel_timeout"));
                }
                let state = {
                    let reply = self.api.call(
                        ctx,
                        &token,
                        Call {
                            method: "GET",
                            target: &format!("/v13/deployments/{id}{}", place.query(true)),
                            headers: &[],
                            body: None,
                            timeout: self.timing.request.min(remaining),
                        },
                        cancelled,
                    );
                    match reply {
                        Ok(r) if r.status == 200 => {
                            unreadable = 0;
                            Some(r.json())
                        }
                        Err(e) if stopped(&e.code) => return Err(e),
                        _ => {
                            unreadable += 1;
                            None
                        }
                    }
                };
                if unreadable >= 5 {
                    return Ok(json!({"status":"unverified","verified":false,"mayHavePublished":true}));
                }
                if let Some(state) = state {
                    let phase = state["readyState"]
                        .as_str()
                        .or_else(|| state["status"].as_str())
                        .unwrap_or("");
                    match phase {
                        "READY" => break state,
                        "ERROR" | "CANCELED" | "DELETED" => {
                            let events = self.get(
                                ctx,
                                &token,
                                &format!(
                                    "/v3/deployments/{id}/events?builds=1&direction=forward&limit=-1{}",
                                    place.query(false)
                                ),
                                cancelled,
                            );
                            let mut lines = vec![];
                            if let Ok(events) = events.as_ref().map(|r| r.json()) {
                                for event in events.as_array().into_iter().flatten() {
                                    if let Some(line) = event["text"]
                                        .as_str()
                                        .or_else(|| event["payload"]["text"].as_str())
                                    {
                                        lines.push(line.to_owned())
                                    }
                                }
                            }
                            if let Some(message) = state["errorMessage"].as_str() {
                                lines.push(message.to_owned())
                            }
                            if lines.is_empty() {
                                lines.push(format!("The deployment ended as {phase}."))
                            }
                            return Ok(failed(lines.join("\n")));
                        }
                        _ => (),
                    }
                }
                let mut pause = self.timing.poll.min(deadline.saturating_duration_since(Instant::now()));
                while !pause.is_zero() {
                    if cancelled.load(Ordering::Acquire) {
                        return Err(err("vercel_cancelled"));
                    }
                    let slice = pause.min(Duration::from_millis(25));
                    std::thread::sleep(slice);
                    pause -= slice;
                }
            };
            let address = text(&deployment, "url");
            let candidate = json!({"status":"ok","deployment":{"readyState":"READY","url":if address.starts_with("https://"){address.to_owned()}else{format!("https://{address}")},"target":deployment["target"]}}).to_string();
            let Some(url) = deployment_url(&candidate, input.environment) else {
                return Ok(json!({"status":"unverified","verified":false}));
            };
            let verified = self.verification.deployment(&url, cancelled);
            Ok(
                json!({"status":if verified{"ready"}else{"unverified"},"url":url,"verified":verified}),
            )
        })();
        match result {
            Err(e)
                if started
                    && [
                        "vercel_timeout",
                        "vercel_output_limit",
                        "vercel_cleanup_unconfirmed",
                        "vercel_request_failed",
                    ]
                    .contains(&e.code.as_str()) =>
            {
                Ok(json!({"status":"unverified","verified":false,"mayHavePublished":true}))
            }
            Err(e) if e.code == "vercel_cancelled" => Ok(if started {
                json!({"status":"cancelled","mayHavePublished":true})
            } else {
                json!({"status":"cancelled"})
            }),
            other => other,
        }
    }
}
pub struct DeployInput<'a> {
    pub folder: &'a Path,
    pub project: Option<&'a str>,
    pub scope: &'a str,
    pub environment: &'a str,
}
/// Implemented by the native host approval UI; untrusted JSON cannot provide approvals.
/// Implementations must resolve an unanswered card when `cancelled` becomes true.
pub trait Confirmation: Send + Sync {
    fn confirm(&self, card: &Value, cancelled: &AtomicBool) -> Result<bool>;
}
pub fn deployment_url(stdout: &str, environment: &str) -> Option<String> {
    let mut candidate = stdout.trim().to_owned();
    if candidate.starts_with('{') {
        let v: Value = serde_json::from_str(&candidate).ok()?;
        let deployment = &v["deployment"];
        if v["status"] != "ok"
            || deployment["readyState"] != "READY"
            || if environment == "production" {
                deployment["target"] != "production"
            } else {
                !deployment["target"].is_null() && deployment["target"] != "preview"
            }
        {
            return None;
        }
        candidate = deployment["url"].as_str()?.into();
    }
    matches(
        r"^https://[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.vercel\.app/?$",
        &candidate,
    )
    .then(|| candidate.trim_end_matches('/').to_owned())
}
pub fn safe_log(text: &str, token: Option<&str>, folder: &str) -> String {
    let ansi = regex::Regex::new(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\))").unwrap();
    let mut value = ansi.replace_all(text, "").into_owned();
    if let Some(token) = token {
        for secret in [
            token.to_owned(),
            percent_encode(token),
            base64::engine::general_purpose::STANDARD.encode(token),
        ] {
            if !secret.is_empty() {
                value = value.replace(&secret, "[redacted]")
            }
        }
    }
    value = hide_folder(&value, folder);
    let units = crate::diagnostic_redaction::strict(&value.encode_utf16().collect::<Vec<_>>());
    value = String::from_utf16_lossy(&units);
    value = regex::Regex::new(
        r"(?i)(?:bearer\s+|(?:token|password|secret|api[_-]?key)\s*[=:]\s*)[^\s]+",
    )
    .unwrap()
    .replace_all(&value, "[redacted]")
    .into_owned();
    let units = value.encode_utf16().collect::<Vec<_>>();
    String::from_utf16_lossy(&units[units.len().saturating_sub(16_000)..])
}
/// n10 W76: hides a folder in a log in every form it can be printed in. On
/// Windows the publish works on the canonical `\\?\C:\...` (or
/// `\\?\UNC\server\...`), while tools print `C:\...`, `C:/...`, another
/// letter case, JSON-escaped separators or a `file:///` URL with `%XX`
/// characters; all of them match. A POSIX folder matches case-sensitively.
/// A match ends at a separator, a character that cannot continue a name, or
/// the end, so a sibling such as `app` / `application` is left alone.
pub fn hide_folder(text: &str, folder: &str) -> String {
    if folder.is_empty() {
        return text.to_owned();
    }
    let (base, unc) = if let Some(rest) = folder.strip_prefix(r"\\?\UNC\") {
        (rest, true)
    } else if let Some(rest) = folder.strip_prefix(r"\\?\") {
        (rest, false)
    } else if let Some(rest) = folder.strip_prefix(r"\\") {
        (rest, true)
    } else {
        (folder, false)
    };
    let drive = base.len() >= 2 && base.as_bytes()[0].is_ascii_alphabetic() && base.as_bytes()[1] == b':';
    let windows = unc || drive;
    let sep = if windows { r"(?:[\\/]|%5[cC]|%2[fF])+" } else { r"(?:/|%2[fF])+" };
    // One character of a name: itself, or its percent-encoded UTF-8 bytes.
    let char_pattern = |c: char| -> String {
        if c.is_ascii_alphanumeric() || "-_.~".contains(c) {
            return regex::escape(&c.to_string());
        }
        let mut bytes = [0u8; 4];
        let encoded = c.encode_utf8(&mut bytes).bytes().map(|b| format!("%{b:02X}")).collect::<String>();
        format!("(?:{}|{})", regex::escape(&c.to_string()), regex::escape(&encoded))
    };
    let parts = base
        .split(if windows { &['\\', '/'][..] } else { &['/'][..] })
        .filter(|p| !p.is_empty())
        .map(|p| p.chars().map(char_pattern).collect::<String>())
        .collect::<Vec<_>>();
    if parts.is_empty() {
        return text.to_owned();
    }
    let lead = if unc || (!windows && base.starts_with('/')) { sep } else { "" };
    let verbatim = if unc {
        format!(r"(?:{sep}\?{sep}UNC)?")
    } else if drive {
        format!(r"(?:{sep}\?{sep})?")
    } else {
        String::new()
    };
    // The end of the folder's own name (no lookahead in `regex`): kept as is.
    let end = r"(?P<end>\z|[\\/]|%5[cC]|%2[fF]|[^A-Za-z0-9_.~%-])";
    let pattern = format!("{}{verbatim}{lead}{}{end}", if windows { "(?i)" } else { "" }, parts.join(sep));
    match regex::Regex::new(&pattern) {
        Ok(pattern) => pattern.replace_all(text, "[folder]$end").into_owned(),
        Err(_) => text.replace(folder, "[folder]"),
    }
}
fn percent_encode(s: &str) -> String {
    s.bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
                (b as char).to_string()
            } else {
                format!("%{b:02X}")
            }
        })
        .collect()
}
pub(crate) fn route(ctx: &Context, req: &Request, publisher: &VercelPublisher) -> Response {
    if req.method == "POST"
        && (req.raw_body.len() > 8192
            || req
                .header("content-length")
                .and_then(|s| s.trim().parse::<f64>().ok())
                .is_some_and(|n| n > 8192.0))
    {
        return Response::json(413, json!({"ok":false}));
    }
    let failure = |error: crate::PublishError| {
        Response::json(
            409,
            json!({"ok":false,"error":if matches(r"^vercel_[a-z_]+$",&error.code){error.code}else{"vercel_request_failed".into()}}),
        )
    };
    let result = (|| -> Result<Value> {
        if req.method == "GET" {
            let workspace = req
                .query("workspaceId")
                .filter(|id| !id.is_empty())
                .map(|id| reconnect::workspace(ctx, id))
                .transpose()?;
            // Publishing is native: there is nothing to install.
            let installed = true;
            let encryption = ctx.secrets.is_some();
            let authenticated = encryption
                && publisher.status(ctx, &req.cancelled)?["authenticated"] == true;
            let resources = if authenticated {
                publisher.resources(ctx, req.query("scope"), &req.cancelled)?
            } else {
                json!({"scopes":[],"projects":[]})
            };
            let link = reconnect::review(workspace.as_ref())?;
            return Ok(
                json!({"ok":true,"installed":installed,"encryptionAvailable":encryption,"authenticated":authenticated,"scopes":resources["scopes"],"projects":resources["projects"],"link":link}),
            );
        }
        let body = req.json().map_err(|_| err("vercel_request_failed"))?;
        if !valid_body(&body) {
            return Err(err("vercel_request_invalid"));
        }
        let workspace = if body["action"] == "link" {
            Some(
                ctx.workspace(body["workspaceId"].as_str().unwrap(), "workspace.read")
                    .map_err(|_| err("vercel_request_failed"))?,
            )
        } else {
            None
        };
        if ctx.secrets.is_none() {
            return Err(err("vercel_unavailable"));
        }
        match body["action"].as_str().unwrap() {
            "connect" => publisher.connect(ctx, body["token"].as_str().unwrap(), &req.cancelled)?,
            "reconnect" => publisher.reconnect(ctx, &body, &req.cancelled)?,
            "disconnect" => publisher.disconnect(ctx)?,
            _ => publisher.link(
                ctx,
                Path::new(
                    workspace.as_ref().unwrap()["rootDir"]
                        .as_str()
                        .unwrap_or(""),
                ),
                body["project"].as_str().unwrap(),
                body["scope"].as_str().unwrap(),
                body["create"].as_bool().unwrap(),
                &req.cancelled,
            )?,
        }
        Ok(json!({"ok":true}))
    })();
    match result {
        Ok(v) => Response::json(200, v),
        Err(e) if e.code == "vercel_request_invalid" => {
            Response::json(400, json!({"ok":false,"error":e.code}))
        }
        Err(e) => failure(e),
    }
}
pub(crate) fn valid_body(v: &Value) -> bool {
    let Some(o) = v.as_object() else { return false };
    match v["action"].as_str() {
        Some("connect" | "reconnect") => reconnect::valid_connection(v, o.len()),
        Some("disconnect") => o.len() == 1,
        Some("link") => {
            o.len() == 5
                && v["workspaceId"]
                    .as_str()
                    .is_some_and(|s| (1..=256).contains(&s.chars().count()))
                && v["scope"].as_str().is_some_and(valid_name)
                && v["project"].as_str().is_some_and(valid_name)
                && v["create"].is_boolean()
        }
        _ => false,
    }
}
/// Explicit clean-profile opt-in only: this scoped DPAPI format is not a
/// replacement for existing OSCrypt v10 or unscoped legacy DPAPI ciphertext.
/// The host must inject its existing compatible native custody for those files.
/// This helper is never selected automatically and opens no application auth
/// files, profile databases or global credential store.
#[cfg(windows)]
pub struct WindowsVercelProtector {
    entropy: Vec<u8>,
}
#[cfg(windows)]
impl WindowsVercelProtector {
    pub fn for_scope(tenant: &str, owner: &str) -> Self {
        Self {
            entropy: Sha256::digest(
                serde_json::to_vec(&["codevalanche.vercel.private.v1", tenant, owner]).unwrap(),
            )
            .to_vec(),
        }
    }
    fn crypt(
        &self,
        bytes: &[u8],
        seal: bool,
    ) -> codevalanche_workspace_web_core::WebResult<Vec<u8>> {
        use windows_sys::Win32::{
            Foundation::LocalFree,
            Security::Cryptography::{
                CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
            },
        };
        let error = || {
            codevalanche_workspace_web_core::ProjectsError::new(
                409,
                "vercel_encryption_unavailable",
                "Vercel credential encryption is unavailable.",
            )
        };
        if bytes.is_empty() || bytes.len() > 32768 {
            return Err(error());
        }
        let input = CRYPT_INTEGER_BLOB {
            cbData: bytes.len() as u32,
            pbData: bytes.as_ptr() as *mut u8,
        };
        let entropy = CRYPT_INTEGER_BLOB {
            cbData: self.entropy.len() as u32,
            pbData: self.entropy.as_ptr() as *mut u8,
        };
        let mut output = CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: std::ptr::null_mut(),
        };
        let success = unsafe {
            if seal {
                CryptProtectData(
                    &input,
                    std::ptr::null(),
                    &entropy,
                    std::ptr::null(),
                    std::ptr::null(),
                    CRYPTPROTECT_UI_FORBIDDEN,
                    &mut output,
                )
            } else {
                CryptUnprotectData(
                    &input,
                    std::ptr::null_mut(),
                    &entropy,
                    std::ptr::null(),
                    std::ptr::null(),
                    CRYPTPROTECT_UI_FORBIDDEN,
                    &mut output,
                )
            }
        };
        if success == 0 {
            return Err(error());
        }
        let value =
            unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec() };
        unsafe {
            LocalFree(output.pbData.cast());
        }
        Ok(value)
    }
}
#[cfg(windows)]
impl codevalanche_workspace_web_core::SecretProtector for WindowsVercelProtector {
    fn seal(&self, plain: &[u8]) -> codevalanche_workspace_web_core::WebResult<Vec<u8>> {
        self.crypt(plain, true)
    }
    fn open(&self, sealed: &[u8]) -> codevalanche_workspace_web_core::WebResult<Vec<u8>> {
        self.crypt(sealed, false)
    }
}
