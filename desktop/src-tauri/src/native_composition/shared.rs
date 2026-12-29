//! Host pieces every native lot composition shares: the live session that
//! decides which account is current, the workspace grant that session carries,
//! the trusted request facts written into receipts, and the PATH lookup that
//! mirrors Node's sterile executable resolution. Nothing here reads a request
//! body or an ambient profile; every answer comes from the shell's own jar,
//! verifier and launch environment.
use crate::proxy::{
    cookies::{now_ms, SessionCookieContext, SessionCookieJar},
    http_ingress::session::{self, Admission, AdmittedSession, SessionConfig, SessionSource},
};
use codevalanche_projects::{
    http::TrustedRequestFacts, ProjectsContext, ProjectsError, ProjectsResult,
    WorkspaceAuthorization,
};
use serde_json::Value;
use std::{
    collections::{BTreeMap, HashMap},
    path::{Path, PathBuf},
    sync::Arc,
};

/// LocalDev's entitlement provider name, as Node records it in receipts.
pub const ENTITLEMENT_SOURCE: &str = "local-dev";

/// The account the shell currently serves: the jar's cookie, re-verified with
/// the same verifier the ingress uses (signature, expiry, tenant, revocation
/// mirror), and refused while a sign-out has fenced it.
#[derive(Clone)]
pub struct LiveSession {
    jar: Arc<SessionCookieJar>,
    config: Arc<SessionConfig>,
}
impl LiveSession {
    pub fn new(jar: Arc<SessionCookieJar>, values: &BTreeMap<String, String>) -> Self {
        let refs: HashMap<&str, &str> = values
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_str()))
            .collect();
        Self {
            jar,
            config: Arc::new(SessionConfig::from_values(&refs)),
        }
    }
    pub(crate) fn local_owner(&self) -> Option<(String, String)> {
        self.observation().map(|(seen, _)| seen.owner())
    }

    pub(crate) fn observation(&self) -> Option<(session::Continuity, SessionCookieContext)> {
        let now = now_ms();
        let (cookie, epoch, false) = self.jar.native_snapshot(now)? else { return None };
        let observed = session::observe(&self.config, &cookie, now, None, false)?;
        self.same(epoch).then_some((observed, epoch))
    }

    fn same(&self, expected: SessionCookieContext) -> bool {
        matches!(self.jar.native_snapshot(now_ms()), Some((_, epoch, false)) if epoch == expected)
    }

    /// The admitted identity of the jar's current value. An empty jar
    /// (Accounts mode before sign-in), a fenced value or a refused cookie is
    /// no current account.
    pub fn current(&self) -> Result<AdmittedSession, &'static str> {
        self.current_bound().map(|(session, _)| session)
    }
    pub(crate) fn current_bound(&self) -> Result<(AdmittedSession, SessionCookieContext), &'static str> {
        let now = now_ms();
        let (cookie, epoch, fenced) = self
            .jar
            .native_snapshot(now)
            .ok_or("native_session_absent")?;
        if fenced {
            return Err("native_session_fenced");
        }
        match session::admit(&self.config, &cookie, now) {
            Admission::Admit(session) if self.same(epoch) && session.expires_at_ms > now_ms() as i64 => Ok((session, epoch)),
            _ => Err("native_session_invalid"),
        }
    }
    /// Admits `tenant`/`user` only while they are still the current account.
    /// A sign-out, revocation or account switch since the identity was
    /// admitted is refused here, before any owner acts.
    pub fn verify(&self, tenant: &str, user: &str) -> Result<AdmittedSession, &'static str> {
        let current = self.current()?;
        if current.tenant_id != tenant || current.user_id != user {
            return Err("native_account_changed");
        }
        Ok(current)
    }
}

pub fn source_name(source: SessionSource) -> &'static str {
    source.name()
}

/// The workspace grant a desktop cookie carries. Node grants cookie sessions
/// `owner` + `tenant_admin` (`workspaceTenantContext.ts`), so every workspace
/// of the session's own tenant is admitted and nothing else is: the context
/// must still be the admitted account, and the manifest must be its tenant's.
pub struct TenantAdminAuthorization {
    pub tenant: String,
    pub user: String,
}
impl WorkspaceAuthorization for TenantAdminAuthorization {
    fn authorize(&self, ctx: &ProjectsContext, manifest: &Value, _: &str) -> ProjectsResult<()> {
        if ctx.tenant_id != self.tenant || manifest["tenantId"] != self.tenant.as_str() {
            return Err(ProjectsError::new(404, "", "Workspace not found."));
        }
        if ctx.owner_id != self.user {
            return Err(ProjectsError::new(
                403,
                "",
                "Workspace access denied for current user.",
            ));
        }
        Ok(())
    }
}

/// `x-request-id` when it is a bounded token (as Node keeps it), otherwise a
/// fresh identifier; provider falls back to the claims' source like Node's
/// `resolveWorkspaceSessionActorMetadata`.
pub fn request_facts(
    request_id: Option<&str>,
    provider: &str,
    source: &str,
) -> TrustedRequestFacts {
    let request_id = request_id
        .map(str::trim)
        .filter(|id| {
            !id.is_empty()
                && id.len() <= 128
                && id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
        })
        .map(str::to_owned)
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    TrustedRequestFacts {
        request_id,
        auth_provider: if provider.is_empty() { source } else { provider }.into(),
        entitlement_source: ENTITLEMENT_SOURCE.into(),
    }
}

/// Background work admitted for the current account (no HTTP request).
pub fn background_facts(task: &str, session: &AdmittedSession) -> TrustedRequestFacts {
    let mut facts = request_facts(
        None,
        &session.provider,
        source_name(session.source),
    );
    facts.request_id = format!("background:{task}:{}", facts.request_id);
    facts
}

/// The first `name` executable on the launch PATH's absolute directories,
/// link-resolved; the same rule as Node's `resolveCodevalancheSterileExecutable`
/// (never the current directory, never a relative PATH entry).
pub fn path_executable(values: &BTreeMap<String, String>, name: &str) -> Option<PathBuf> {
    let path = values
        .iter()
        .find(|(key, value)| key.eq_ignore_ascii_case("PATH") && !value.is_empty())?
        .1;
    let file = if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.to_owned()
    };
    std::env::split_paths(path)
        .map(|entry| PathBuf::from(entry.to_string_lossy().trim().trim_matches('"')))
        .filter(|entry| entry.is_absolute())
        .find_map(|directory| {
            let real = dunce::canonicalize(directory.join(&file)).ok()?;
            executable_file(&real).then_some(real)
        })
}
fn executable_file(path: &Path) -> bool {
    let Ok(metadata) = std::fs::metadata(path) else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        metadata.is_file() && metadata.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        metadata.is_file()
    }
}

/// An absolute path from the launch environment, as the sidecar received it.
pub fn absolute(values: &BTreeMap<String, String>, key: &str) -> Option<PathBuf> {
    let value = values.get(key)?.trim();
    let path = PathBuf::from(value);
    (!value.is_empty() && path.is_absolute()).then_some(path)
}

pub fn home(values: &BTreeMap<String, String>) -> Option<PathBuf> {
    absolute(values, codevalanche_platform::HOME_KEY)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn ctx(tenant: &str, owner: &str) -> ProjectsContext {
        ProjectsContext {
            storage_root: PathBuf::from("/s"),
            profile_dir: PathBuf::from("/p"),
            home_dir: PathBuf::from("/h"),
            tenant_id: tenant.into(),
            owner_id: owner.into(),
            now: String::new(),
            authorization: None,
        }
    }

    #[test]
    fn tenant_admin_grant_admits_only_the_admitted_account_and_its_tenant() {
        let grant = TenantAdminAuthorization {
            tenant: "local".into(),
            user: "u1".into(),
        };
        let manifest = json!({"tenantId":"local","ownerId":"someone-else"});
        assert!(grant.authorize(&ctx("local", "u1"), &manifest, "workspace.edit").is_ok());
        assert_eq!(
            grant
                .authorize(&ctx("local", "u2"), &manifest, "workspace.read")
                .unwrap_err()
                .status,
            403
        );
        assert_eq!(
            grant
                .authorize(&ctx("other", "u1"), &manifest, "workspace.read")
                .unwrap_err()
                .status,
            404
        );
        assert_eq!(
            grant
                .authorize(&ctx("local", "u1"), &json!({"tenantId":"other"}), "x")
                .unwrap_err()
                .status,
            404
        );
    }

    #[test]
    fn request_facts_keep_a_bounded_request_id_and_mint_otherwise() {
        let kept = request_facts(Some("req-1:a.b"), "", "local-dev");
        assert_eq!(kept.request_id, "req-1:a.b");
        assert_eq!(kept.auth_provider, "local-dev");
        assert_eq!(kept.entitlement_source, ENTITLEMENT_SOURCE);
        let minted = request_facts(Some("bad id\n"), "codevalanche-desktop", "local-dev");
        assert_ne!(minted.request_id, "bad id\n");
        assert_eq!(minted.auth_provider, "codevalanche-desktop");
    }

    #[test]
    fn path_lookup_uses_only_absolute_entries() {
        let dir = tempfile::tempdir().unwrap();
        let name = if cfg!(windows) { "tool.exe" } else { "tool" };
        let file = dir.path().join(name);
        std::fs::write(&file, b"").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let values = BTreeMap::from([(
            "PATH".to_owned(),
            std::env::join_paths(["relative".into(), dir.path().to_path_buf()])
                .unwrap()
                .to_string_lossy()
                .into_owned(),
        )]);
        assert_eq!(
            path_executable(&values, "tool"),
            Some(dunce::canonicalize(&file).unwrap())
        );
        assert_eq!(path_executable(&values, "missing"), None);
        assert_eq!(path_executable(&BTreeMap::new(), "tool"), None);
    }
}
