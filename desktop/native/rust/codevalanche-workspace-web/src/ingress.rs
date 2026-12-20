//! Trusted native host bindings for the shell's admitted HTTP extension.
//! Session facts come from the native verifier; providers supply live account,
//! workspace and custody ports. No request body can install a provider.
use crate::{route_for, WebServices};
use codevalanche_workspace_web_core::{Context, NativeWebHost, Request, Response};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex, OnceLock,
    },
};

pub const ROUTES_FLAG: &str = "CODEVALANCHE_DESKTOP_RUST_WORKSPACE_WEB_ROUTES";

#[derive(Clone)]
pub struct AdmittedIdentity {
    pub tenant_id: String,
    pub user_id: String,
    pub provider: String,
    pub source: String,
    pub jti: String,
    pub issued_at_ms: i64,
    pub expires_at_ms: i64,
}

pub struct ResolvedContext {
    pub context: Context,
    pub host: Arc<dyn NativeWebHost>,
}

/// The embedding native authority resolves current context and permissions
/// for the verifier's identity, including account transitions and revocation.
/// This port must never resolve credentials from an unrelated ambient profile.
pub trait ContextProvider: Send + Sync {
    fn resolve(&self, identity: &AdmittedIdentity) -> Result<ResolvedContext, &'static str>;
}

struct Binding {
    generation: u64,
    services: Arc<WebServices>,
    provider: Arc<dyn ContextProvider>,
}
fn bindings() -> &'static Mutex<HashMap<PathBuf, Arc<Binding>>> {
    static BINDINGS: OnceLock<Mutex<HashMap<PathBuf, Arc<Binding>>>> = OnceLock::new();
    BINDINGS.get_or_init(|| Mutex::new(HashMap::new()))
}
fn profile_key(profile: &Path) -> Result<PathBuf, &'static str> {
    if !profile.is_absolute() {
        return Err("fn6_profile_invalid");
    }
    codevalanche_projects::fs::assert_physical_directory(profile)
        .map_err(|_| "fn6_profile_invalid")?;
    profile.canonicalize().map_err(|_| "fn6_profile_invalid")
}

/// Keep this lease for the lifetime of the native owner. Dropping an older
/// lease cannot remove a replacement installed during an account transition.
pub struct Mount {
    profile: PathBuf,
    generation: u64,
}
impl Mount {
    pub fn is_current(&self) -> bool {
        bindings()
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(&self.profile)
            .is_some_and(|b| b.generation == self.generation)
    }
}
impl Drop for Mount {
    fn drop(&mut self) {
        let mut bindings = bindings().lock().unwrap_or_else(|p| p.into_inner());
        if bindings
            .get(&self.profile)
            .is_some_and(|b| b.generation == self.generation)
        {
            bindings.remove(&self.profile);
        }
    }
}
pub fn mount(
    profile: &Path,
    services: Arc<WebServices>,
    provider: Arc<dyn ContextProvider>,
) -> Result<Mount, &'static str> {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    let profile = profile_key(profile)?;
    let generation = NEXT.fetch_add(1, Ordering::Relaxed);
    bindings().lock().unwrap_or_else(|p| p.into_inner()).insert(
        profile.clone(),
        Arc::new(Binding {
            generation,
            services,
            provider,
        }),
    );
    Ok(Mount {
        profile,
        generation,
    })
}
pub fn is_mounted(profile: &Path) -> bool {
    profile_key(profile).ok().is_some_and(|key| {
        bindings()
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .contains_key(&key)
    })
}

/// Errors occur only before domain dispatch and may relay. Once dispatch
/// begins, its success, refusal or failure is the native response; the caller
/// must not replay a write through another owner.
pub fn serve(
    profile: &Path,
    identity: &AdmittedIdentity,
    request: &Request,
) -> Result<Response, &'static str> {
    if route_for(&request.path).is_none() {
        return Err("fn6_route_unowned");
    }
    let (services, resolved) = resolve_mounted(profile, identity)?;
    // The immutable route lookup above establishes ownership before dispatch.
    Ok(services
        .dispatch(&resolved.context, request, &*resolved.host)
        .expect("owned native web route"))
}

/// The mounted owner and the current context for the verifier's identity,
/// with the same binding checks as `serve`. FN1's in-process Projects host
/// uses it for the operations FN6 owns (preview session, pull request read,
/// commit message suggestion); it is never reachable from HTTP input.
pub fn resolve_mounted(
    profile: &Path,
    identity: &AdmittedIdentity,
) -> Result<(Arc<WebServices>, ResolvedContext), &'static str> {
    let key = profile_key(profile)?;
    let binding = bindings()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .get(&key)
        .cloned()
        .ok_or("fn6_context_unavailable")?;
    let resolved = binding.provider.resolve(identity)?;
    let context = &resolved.context;
    if context
        .environment
        .get("CODEVALANCHE_DESKTOP_API_BACKEND")
        .is_some_and(|v| v == "node")
    {
        return Err("fn6_backend_node");
    }
    if context.projects.tenant_id != identity.tenant_id
        || context.projects.owner_id != identity.user_id
        || profile_key(&context.projects.profile_dir).ok().as_ref() != Some(&key)
    {
        return Err("fn6_context_binding");
    }
    if !bindings()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .get(&key)
        .is_some_and(|current| current.generation == binding.generation)
    {
        return Err("fn6_context_changed");
    }
    Ok((binding.services.clone(), resolved))
}
