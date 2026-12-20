//! Native conversation ingress. The transport admits the cookie; this adapter
//! supplies identity and roots, and the domain authorizes the actual action.
use crate::proxy::http_ingress::extensions::{
    ExtensionHandler, ExtensionRequest, ExtensionResponse,
};
use codevalanche_conversations::{
    self as domain,
    http::{Request, Response},
    Context, ProjectsContext,
};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    path::{Component, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock, Weak,
    },
};
#[path = "native_fn4_standalone.rs"]
mod standalone;
#[path = "native_fn4_owner_relay.rs"]
pub(crate) mod owner_relay;
#[cfg(test)]
pub(crate) use standalone::missing_with;
pub use standalone::{bind_foreign_owners, ForeignOwners};

struct Handler {
    profile: PathBuf,
    storage: PathBuf,
    home: PathBuf,
    factory: standalone::Factory,
    boot_actors: Mutex<BTreeSet<(String, String)>>,
    boot_owned: bool,
}
static HANDLERS: OnceLock<Mutex<Vec<Weak<Handler>>>> = OnceLock::new();
static INTERACTIVE: OnceLock<Arc<AtomicBool>> = OnceLock::new();
pub fn interactive_signal() -> Arc<AtomicBool> {
    INTERACTIVE
        .get_or_init(|| Arc::new(AtomicBool::new(false)))
        .clone()
}
pub fn mark_interactive() {
    interactive_signal().store(true, Ordering::Release);
}
pub fn sweep_idle(profile: &std::path::Path, idle_ms: i64) -> Result<Vec<&'static str>, String> {
    let Some(registry) = HANDLERS.get() else {
        return Ok(vec![]);
    };
    let handlers = registry
        .lock()
        .map_err(|_| "native_profile_services_unavailable".to_owned())?
        .iter()
        .filter_map(Weak::upgrade)
        .filter(|handler| handler.profile == profile)
        .collect::<Vec<_>>();
    let mut result = Vec::new();
    for handler in handlers {
        match domain::services::installed() {
            Ok(services) => result.push(
                services
                    .voice_idle_sweep(profile, idle_ms)
                    .map_err(|e| e.code)?,
            ),
            Err(error) if error.code == "native_services_unbound" => {
                result.extend(handler.factory.sweep_idle(idle_ms).map_err(|e| e.code)?)
            }
            Err(error) => return Err(error.code),
        }
    }
    Ok(result)
}
pub fn schedule_boot(
    values: &BTreeMap<String, String>,
    cookie: Option<&str>,
) -> Result<bool, String> {
    if values
        .get("CODEVALANCHE_NATIVE_ROUTES_FN4")
        .map(String::as_str)
        != Some("1")
    {
        return Ok(false);
    }
    let Some(cookie) = cookie else {
        return Ok(false);
    };
    let env = values
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    let config = crate::proxy::http_ingress::session::SessionConfig::from_values(&env);
    let admitted = crate::proxy::http_ingress::session::admit(
        &config,
        cookie,
        crate::proxy::cookies::now_ms(),
    );
    let crate::proxy::http_ingress::session::Admission::Admit(session) = admitted else {
        return Ok(false);
    };
    let Some(profile) = values.get("CODEVALANCHE_DESKTOP_USER_DATA_DIR") else {
        return Ok(false);
    };
    let Some(registry) = HANDLERS.get() else {
        return Ok(false);
    };
    let handlers = {
        let mut list = registry
            .lock()
            .map_err(|_| "native_profile_services_unavailable".to_string())?;
        list.retain(|h| h.strong_count() > 0);
        list.iter()
            .filter_map(Weak::upgrade)
            .filter(|h| h.profile == PathBuf::from(profile.trim()))
            .collect::<Vec<_>>()
    };
    let mut scheduled = false;
    for handler in handlers {
        let mut ctx = handler.context(&session).map_err(|e| e.code)?;
        let services = handler.services(&ctx).map_err(|e| e.code)?;
        ctx.projects.authorization = Some(services.workspace_authorization());
        scheduled |= handler
            .schedule(&ctx, services.as_ref())
            .map_err(|e| e.code)?;
    }
    Ok(scheduled)
}
fn absolute(value: Option<&&str>) -> Option<PathBuf> {
    let path = PathBuf::from(domain::imports::SourceRoots::trim_setting(value?));
    (path.is_absolute()
        && path
            .components()
            .all(|c| !matches!(c, Component::CurDir | Component::ParentDir)))
    .then_some(path)
}
pub fn build(values: &HashMap<&str, &str>) -> Option<Arc<dyn ExtensionHandler>> {
    let profile = absolute(values.get("CODEVALANCHE_DESKTOP_USER_DATA_DIR"))?;
    let storage = match values.get("CODEVALANCHE_WORKSPACE_ROOT") {
        None => profile.join(".creator-workspaces"),
        Some(value) => {
            let raw = PathBuf::from(domain::imports::SourceRoots::trim_setting(value));
            if !raw.is_absolute() {
                return None;
            }
            let mut normalized = PathBuf::new();
            for component in raw.components() {
                match component {
                    Component::CurDir => {}
                    Component::ParentDir => {
                        normalized.pop();
                    }
                    other => normalized.push(other.as_os_str()),
                }
            }
            normalized
        }
    };
    let home = absolute(values.get("CODEVALANCHE_NATIVE_FN4_HOME_DIR"))
        .or_else(|| absolute(values.get(codevalanche_platform::HOME_KEY)))?;
    let handler = Arc::new(Handler {
        factory: standalone::Factory::new(profile.clone(), home.clone(), values),
        boot_actors: Mutex::new(BTreeSet::new()),
        boot_owned: values
            .get("CODEVALANCHE_NATIVE_IMPORT_SYNC_OWNER")
            .is_none_or(|value| *value == "rust"),
        profile,
        storage,
        home,
    });
    HANDLERS
        .get_or_init(Default::default)
        .lock()
        .ok()?
        .push(Arc::downgrade(&handler));
    Some(handler)
}
impl Handler {
    fn services(&self, ctx: &Context) -> domain::Result<Arc<dyn domain::services::NativeServices>> {
        match domain::services::installed() {
            Ok(services) => Ok(services),
            Err(error) if error.code == "native_services_unbound" => self.factory.for_actor(ctx),
            Err(error) => Err(error),
        }
    }
    /// The owners this profile lacks: none once full native services are
    /// installed, otherwise what the standalone factory cannot bind.
    fn missing(&self) -> owner_relay::Missing {
        match domain::services::installed() {
            Ok(_) => owner_relay::Missing::default(),
            Err(_) => self.factory.missing(),
        }
    }
    fn schedule(
        &self,
        ctx: &Context,
        services: &dyn domain::services::NativeServices,
    ) -> domain::Result<bool> {
        if !self.boot_owned {
            return Ok(false);
        }
        let key = (
            ctx.projects.tenant_id.clone(),
            ctx.projects.owner_id.clone(),
        );
        let mut scheduled = self.boot_actors.lock().map_err(|_| {
            domain::Error::new(
                503,
                "native_profile_services_unavailable",
                "Native profile services are unavailable.",
            )
        })?;
        if scheduled.contains(&key) {
            return Ok(false);
        }
        services.authorize(ctx, "desktop.settings_read")?;
        let changed = services
            .import_service(ctx)?
            .schedule_at_boot(interactive_signal());
        scheduled.insert(key);
        Ok(changed)
    }
    fn context(
        &self,
        session: &crate::proxy::http_ingress::session::AdmittedSession,
    ) -> domain::Result<Context> {
        let now = canonical_now()
            .map_err(|_| {
                domain::Error::new(500, "timestamp_invalid", "Invalid conversation timestamp.")
            })?;
        Ok(Context::new(ProjectsContext {
            storage_root: self.storage.clone(),
            profile_dir: self.profile.clone(),
            home_dir: self.home.clone(),
            tenant_id: session.tenant_id.clone(),
            owner_id: session.user_id.clone(),
            now,
            authorization: None,
        }))
    }
}
fn answer(response: Response) -> ExtensionResponse {
    ExtensionResponse {
        status: response.status,
        headers: response.headers.into_iter().collect(),
        body: response.body,
    }
}
impl ExtensionHandler for Handler {
    fn methods(&self) -> &'static [(&'static str, &'static str)] {
        &[
            ("GET", "workspace.read"),
            ("HEAD", "workspace.read"),
            ("OPTIONS", "workspace.read"),
            ("POST", "workspace.edit"),
            ("PATCH", "workspace.edit"),
            ("DELETE", "workspace.edit"),
        ]
    }
    fn matches(&self, path: &str) -> bool {
        domain::routes::resolve(path).is_some()
    }
    fn max_body(&self, method: &http::Method, _: &'static str) -> usize {
        match method.as_str() {
            "POST" => domain::routes::PRODUCED_UPLOAD_BYTES,
            "PATCH" | "DELETE" => domain::routes::OTHER_JSON_BYTES,
            _ => 0,
        }
    }
    fn serve(&self, request: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        let path = if let Some(rest) = request.uri.path().strip_prefix("/api/creator-desktop/") {
            format!("/api/codevalanche-desktop/{rest}")
        } else if let Some(rest) = request.uri.path().strip_prefix("/api/creator/") {
            format!("/api/codevalanche/{rest}")
        } else {
            request.uri.path().to_owned()
        };
        let route = domain::routes::resolve(&path).ok_or("fn4_route")?;
        if !self.boot_owned && path.starts_with("/api/codevalanche-desktop/import/") {
            return Err("fn4_import_boot_profile");
        }
        if route.definition.id == domain::routes::RouteId::VoiceTranscribe
            && request.method == http::Method::POST
            && request
                .headers
                .get(http::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .is_some_and(|v| {
                    v.split(';')
                        .next()
                        .is_some_and(|v| v.trim().eq_ignore_ascii_case("multipart/form-data"))
                })
        {
            return Err("fn4_voice_multipart");
        }
        let method = request.method.as_str();
        let query = domain::routes::query(request.uri.query());
        if route.allows(method)
            && request.method != http::Method::OPTIONS
            && request.body.len() <= route.body_limit(method)
        {
            if let Some(reason) = owner_relay::before_dispatch(
                &self.missing(),
                route.definition.id,
                method,
                &query,
                request.body,
            ) {
                return Err(reason);
            }
        }
        let result = (|| -> domain::Result<Response> {
            if request.method == http::Method::OPTIONS {
                let mut response = Response::empty(204);
                response
                    .headers
                    .insert("allow".into(), route.allowed_methods().join(", "));
                return Ok(response);
            }
            if !route.allows(request.method.as_str()) {
                return Ok(Response::empty(405));
            }
            if request.body.len() > route.body_limit(request.method.as_str()) {
                return Response::json(
                    413,
                    &serde_json::json!({"ok":false,"error":"Request body is too large."}),
                );
            }
            let now = canonical_now()
                .map_err(|_| {
                    domain::Error::new(500, "timestamp_invalid", "Invalid conversation timestamp.")
                })?;
            let mut ctx = Context::new(ProjectsContext {
                storage_root: self.storage.clone(),
                profile_dir: self.profile.clone(),
                home_dir: self.home.clone(),
                tenant_id: request.session.tenant_id.clone(),
                owner_id: request.session.user_id.clone(),
                now,
                authorization: None,
            });
            let services = self.services(&ctx)?;
            ctx.projects.authorization = Some(services.workspace_authorization());
            let _ = self.schedule(&ctx, services.as_ref());
            let headers: BTreeMap<String, String> = request
                .headers
                .iter()
                .filter_map(|(k, v)| v.to_str().ok().map(|v| (k.to_string(), v.to_owned())))
                .collect();
            let native = Request {
                method,
                path: &path,
                query: &query,
                headers: &headers,
                body: request.body,
            };
            // Raised by the ingress when the page stops waiting (an aborted
            // transcription or synthesis), so the domain stops computing.
            let cancelled = crate::proxy::http_ingress::client_gone::current();
            domain::dispatch::handle(&ctx, &native, services.as_ref(), &cancelled)
        })();
        if let Some(code) = result.as_ref().err().map(|error| error.code.as_str()) {
            if owner_relay::after_dispatch(method, code) {
                return Err("fn4_owner_missing");
            }
        }
        let mut response = result.unwrap_or_else(Response::from_error);
        if request.method == http::Method::HEAD {
            response.body.clear();
        }
        Ok(answer(response))
    }
}

/// `new Date().toISOString()`: UTC with exactly three fractional digits. The
/// RFC 3339 formatter writes Windows' 100 ns clock as seven digits, and the run
/// journal refuses an operation stamped that way (a Continue after reopening
/// the app failed with `invalid_tool_operation_envelope`, 22 Nov 2026).
pub(crate) fn canonical_now() -> Result<String, time::error::Format> {
    canonical_at(time::OffsetDateTime::now_utc())
}
pub(crate) fn canonical_at(at: time::OffsetDateTime) -> Result<String, time::error::Format> {
    let at = at.to_offset(time::UtcOffset::UTC);
    Ok(format!("{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z", at.year(), u8::from(at.month()), at.day(), at.hour(), at.minute(), at.second(), at.millisecond()))
}
#[cfg(test)]
mod canonical_now_tests {
    #[test]
    fn the_request_clock_has_exactly_three_fractional_digits() {
        let at = time::OffsetDateTime::from_unix_timestamp_nanos(1_795_345_981_257_206_800).unwrap();
        assert_eq!(super::canonical_at(at).unwrap(), "2026-11-22T11:13:01.257Z");
        let now = super::canonical_now().unwrap();
        assert_eq!(now.len(), 24, "{now}");
        assert!(now.ends_with('Z') && now.as_bytes()[19] == b'.', "{now}");
    }
}
