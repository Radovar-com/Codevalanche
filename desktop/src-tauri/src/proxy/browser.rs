//! Direct native browser ingress. Capability admission happens in proxy::handle;
//! this module retains native ingress checks and delegates Accounts session
//! admission to the existing canonical session bridge.
use super::{
    bodies,
    browser_auth::{
        authorize, session_identity_reply, session_reply, AuthenticatedBrowserSubject, BrowserAuth,
        BrowserAuthFailure,
    },
    cookies, http_ingress, ProxyContext,
};
use codevalanche_browser_runtime::{
    BrowserAnswer, BrowserAuthority, BrowserCancellation, BrowserRequest, BrowserSubject,
};
use http::{HeaderMap, HeaderValue, Request, Response, StatusCode};
use http_body_util::BodyExt;
use hyper::body::Incoming;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::OwnedSemaphorePermit;

pub struct BrowserIngress {
    authority: Arc<BrowserAuthority>,
    auth: Option<Arc<BrowserAuth>>,
    gate: Option<Arc<http_ingress::HttpIngress>>,
    session_epoch: Arc<Mutex<Option<Option<uuid::Uuid>>>>,
    /// Requests handed to the authority under their recorded session.
    #[cfg(test)]
    pub(super) handed_over: std::sync::atomic::AtomicUsize,
}
/// A browser producer's actor and the existing jar's verified identity lease.
/// Only native admission can construct this value; payload claims cannot.
pub struct AdmittedProducer {
    subject: BrowserSubject,
    mutation_id: uuid::Uuid,
    project_roles: HashMap<String, Vec<String>>,
    constraints_available: bool,
}
impl AdmittedProducer {
    pub fn subject(&self) -> &BrowserSubject {
        &self.subject
    }
}
impl BrowserIngress {
    pub fn new(
        authority: Arc<BrowserAuthority>,
        environment: &HashMap<String, String>,
    ) -> Arc<Self> {
        Arc::new(Self {
            authority,
            auth: BrowserAuth::from_values(environment).map(Arc::new),
            gate: http_ingress::HttpIngress::from_values(Some("1"), environment),
            session_epoch: Arc::new(Mutex::new(None)),
            #[cfg(test)]
            handed_over: Default::default(),
        })
    }
    pub fn handles(&self, path: &str) -> bool {
        self.authority.handles(&http_ingress::legacy_path(path))
    }
    pub fn authority(&self) -> Arc<BrowserAuthority> {
        self.authority.clone()
    }
    fn observe_session(&self, jar: &cookies::SessionCookieJar) -> Option<uuid::Uuid> {
        observe_cookie_epoch(&self.authority, &self.session_epoch, jar)
    }
    fn resolve_subject_projection(
        &self,
        jar: &cookies::SessionCookieJar,
        proxy_origin: &str,
        identity_only: bool,
    ) -> Result<AuthenticatedBrowserSubject, BrowserAuthFailure> {
        let auth = self.auth.as_ref().ok_or_else(|| BrowserAuthFailure {
            status: 503,
            error: "Browser session authority is unavailable.".into(),
            reason: "browser_session_authority_unavailable".into(),
        })?;
        if let Some(subject) = auth.local_native_subject(jar.has_native_local_owner()) {
            return Ok(subject);
        }
        // Existing browser-independent session projection: canonical signature,
        // expiry, revocation and Accounts checks remain at their current owner.
        let reply = crate::commands::authorities::sidecar_http::request_json(
            proxy_origin,
            "/api/codevalanche/auth/session",
            None,
            Some(Duration::from_secs(20)),
        )
        .map_err(|_| BrowserAuthFailure {
            status: 503,
            error: "Browser session authority is unavailable.".into(),
            reason: "browser_session_authority_unavailable".into(),
        })?;
        let body = reply.body.unwrap_or(serde_json::Value::Null);
        if identity_only {
            session_identity_reply(reply.status, &body)
        } else {
            session_reply(reply.status, &body)
        }
    }
    pub fn producer_subject(
        &self,
        jar: &cookies::SessionCookieJar,
        proxy_origin: &str,
    ) -> Result<BrowserSubject, BrowserAnswer> {
        self.admit_producer(jar, proxy_origin)
            .map(|admitted| admitted.subject)
    }
    pub fn admit_producer(
        &self,
        jar: &cookies::SessionCookieJar,
        proxy_origin: &str,
    ) -> Result<AdmittedProducer, BrowserAnswer> {
        self.observe_session(jar);
        let Some((_, epoch)) = jar.current_bound(cookies::now_ms()) else {
            return Err(BrowserAnswer::json(
                401,
                serde_json::json!({"ok":false,"error":"Codevalanche identity provider rejected the request.","reasons":["identity-session-missing"]}),
            ));
        };
        let subject = self
            .resolve_subject_projection(jar, proxy_origin, true)
            .map_err(browser_auth_answer)?;
        if jar
            .current_bound(cookies::now_ms())
            .is_none_or(|(_, current)| current.mutation_id() != epoch.mutation_id())
        {
            return Err(BrowserAnswer::json(
                401,
                serde_json::json!({"ok":false,"error":"browser_session_changed"}),
            ));
        }
        if self.observe_session(jar) != Some(epoch.mutation_id()) {
            return Err(BrowserAnswer::json(
                401,
                serde_json::json!({"ok":false,"error":"browser_session_changed"}),
            ));
        }
        Ok(AdmittedProducer {
            mutation_id: epoch.mutation_id(),
            project_roles: subject.project_roles,
            constraints_available: subject.constraints_available,
            subject: BrowserSubject {
                tenant_id: subject.tenant_id,
                user_id: subject.user_id,
                roles: subject.roles,
                disabled_actions: subject.disabled_actions,
            },
        })
    }
    /// A signed producer never supplies identity: replace its placeholder with
    /// the same shell-owned actor used by public native browser requests.
    pub fn producer_answer(
        &self,
        jar: Arc<cookies::SessionCookieJar>,
        proxy_origin: &str,
        request: BrowserRequest,
    ) -> BrowserAnswer {
        let admitted = match self.admit_producer(&jar, proxy_origin) {
            Ok(admitted) => admitted,
            Err(answer) => return answer,
        };
        self.producer_answer_admitted(jar, proxy_origin, admitted, request)
    }
    pub fn producer_answer_admitted(
        &self,
        jar: Arc<cookies::SessionCookieJar>,
        proxy_origin: &str,
        admitted: AdmittedProducer,
        mut request: BrowserRequest,
    ) -> BrowserAnswer {
        self.observe_session(&jar);
        let epoch = admitted.mutation_id;
        let project_roles = admitted.project_roles;
        let constraints_available = admitted.constraints_available;
        if jar
            .current_bound(cookies::now_ms())
            .is_none_or(|(_, current)| current.mutation_id() != epoch)
        {
            return BrowserAnswer::json(
                401,
                serde_json::json!({"ok":false,"error":"identity-session-missing"}),
            );
        }
        request.subject = admitted.subject;
        if self.handles(&request.path) {
            request.path = http_ingress::legacy_path(&request.path);
        }
        let subject = AuthenticatedBrowserSubject {
            tenant_id: request.subject.tenant_id.clone(),
            user_id: request.subject.user_id.clone(),
            roles: request.subject.roles.clone(),
            disabled_actions: request.subject.disabled_actions.clone(),
            project_roles: project_roles.clone(),
            constraints_available,
        };
        let scoped =
            request.method == "POST" && request.path == "/api/codevalanche-desktop/browser/preview";
        if !scoped {
            if !constraints_available {
                return BrowserAnswer::json(
                    503,
                    serde_json::json!({"ok":false,"error":"Browser session constraints are unavailable.","reasons":["browser_session_constraints_unavailable"]}),
                );
            }
            if let Err(error) = authorize(&subject, &request.method, &request.path) {
                return browser_auth_answer(error);
            }
        }
        request.app_origin = proxy_origin.into();
        let cancel = BrowserCancellation::default();
        let monitor_cancel = cancel.clone();
        let monitor_jar = jar.clone();
        let monitor_authority = self.authority.clone();
        let monitor_epoch = self.session_epoch.clone();
        let done = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let monitor_done = done.clone();
        let monitor = std::thread::spawn(move || {
            let started = Instant::now();
            while !monitor_done.load(std::sync::atomic::Ordering::Acquire) {
                if observe_cookie_epoch(&monitor_authority, &monitor_epoch, &monitor_jar)
                    != Some(epoch)
                    || started.elapsed() >= Duration::from_secs(55)
                {
                    monitor_cancel.cancel();
                    break;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
        });
        let answer = if jar
            .current_bound(cookies::now_ms())
            .is_none_or(|(_, current)| current.mutation_id() != epoch)
        {
            cancel.cancel();
            BrowserAnswer::json(
                401,
                serde_json::json!({"ok":false,"error":"browser_session_changed"}),
            )
        } else {
            if scoped {
                match self.authority.authorize_preview_workspace(
                    &request,
                    &project_roles,
                    constraints_available,
                    &cancel,
                ) {
                    Ok(grant) => {
                        if jar
                            .current_bound(cookies::now_ms())
                            .is_none_or(|(_, current)| current.mutation_id() != epoch)
                        {
                            cancel.cancel();
                            BrowserAnswer::json(
                                401,
                                serde_json::json!({"ok":false,"error":"browser_session_changed"}),
                            )
                        } else {
                            self.authority
                                .answer_with_workspace_access(request, cancel, grant)
                        }
                    }
                    Err(answer) => answer,
                }
            } else {
                self.authority.answer_with_cancel(request, cancel)
            }
        };
        done.store(true, std::sync::atomic::Ordering::Release);
        let _ = monitor.join();
        self.observe_session(&jar);
        if jar
            .current_bound(cookies::now_ms())
            .is_none_or(|(_, current)| current.mutation_id() != epoch)
        {
            return BrowserAnswer::json(
                401,
                serde_json::json!({"ok":false,"error":"browser_session_changed"}),
            );
        }
        answer
    }
    pub fn authorize_published_launch(
        &self,
        admitted: &AdmittedProducer,
        workspace_id: &str,
    ) -> Result<(), BrowserAnswer> {
        self.authority.authorize_published_launch(
            &admitted.subject,
            workspace_id,
            &admitted.project_roles,
            admitted.constraints_available,
        )
    }
}
fn observe_cookie_epoch(
    authority: &BrowserAuthority,
    tracker: &Mutex<Option<Option<uuid::Uuid>>>,
    jar: &cookies::SessionCookieJar,
) -> Option<uuid::Uuid> {
    let current = jar
        .current_bound(cookies::now_ms())
        .map(|(_, epoch)| epoch.mutation_id());
    let mut previous = tracker.lock().unwrap_or_else(|p| p.into_inner());
    if previous.is_some_and(|previous| previous != current) {
        authority.retire_sessions();
    }
    *previous = Some(current);
    current
}
fn browser_auth_answer(error: BrowserAuthFailure) -> BrowserAnswer {
    BrowserAnswer::json(
        error.status,
        serde_json::json!({"ok":false,"error":error.error,"reasons":if error.reason.is_empty(){vec![]}else{vec![error.reason]}}),
    )
}
struct CancelOnDrop(BrowserCancellation);
impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.cancel();
    }
}

/// Preserve the fallback's existing queued-write pin and extend it to native
/// browser writes, including a composition with no Node demand controller.
pub(super) fn admission_requires_mutation_pin(context: &ProxyContext, path: &str) -> bool {
    context.node_demand.is_some()
        || context
            .browser
            .as_ref()
            .is_some_and(|browser| browser.handles(path))
}

pub(super) async fn serve(
    request: Request<Incoming>,
    context: Arc<ProxyContext>,
    permit: OwnedSemaphorePermit,
    admitted_mutation: Option<Option<uuid::Uuid>>,
) -> Response<bodies::ProxyBody> {
    let browser = context
        .browser
        .as_ref()
        .expect("native dispatch selected browser")
        .clone();
    let Some(gate) = browser.gate.clone() else {
        return json_error(503, "browser_auth_unavailable", None);
    };
    // The ingress gate sees the same injected launch credential as the bridge, but hostile
    // original Origin/Host must not disappear in that hop's canonical rewrite.
    let mut effective =
        super::build_upstream_headers(request.headers(), &context, true, None, None);
    let expected_authority = context.proxy_origin.strip_prefix("http://").unwrap_or("");
    if http_ingress::fetch_header(request.headers(), "host").as_deref() != Some(expected_authority)
    {
        effective.insert("host", HeaderValue::from_static("invalid-browser-host"));
    }
    if http_ingress::fetch_header(request.headers(), "origin")
        .is_some_and(|origin| origin != context.proxy_origin)
    {
        effective.insert("origin", HeaderValue::from_static("null"));
    }
    if let Some(answer) = gate.check(
        request.method(),
        request.uri(),
        &effective,
        &context.launch_token,
    ) {
        return native_response(
            answer.status,
            answer.headers,
            answer.body,
            permit,
            &context,
            request.uri().path(),
        );
    }
    browser.observe_session(&context.jar);
    let Some((_, epoch)) = context.jar.current_bound(cookies::now_ms()) else {
        return auth_error(
            BrowserAuthFailure {
                status: 401,
                error: "Codevalanche identity provider rejected the request.".into(),
                reason: "identity-session-missing".into(),
            },
            request.headers(),
        );
    };
    if admitted_mutation.is_some_and(|admitted| admitted != Some(epoch.mutation_id())) {
        return json_error(401, "browser_session_changed", None);
    }
    let (parts, incoming) = request.into_parts();
    if bodies::declared_length_exceeds(
        parts
            .headers
            .get("content-length")
            .and_then(|v| v.to_str().ok()),
        context.max_request_bytes,
    ) {
        return super::refusal(StatusCode::PAYLOAD_TOO_LARGE, "request_body_too_large");
    }
    let body = match tokio::time::timeout(
        Duration::from_secs(5),
        http_body_util::Limited::new(incoming, context.max_request_bytes as usize).collect(),
    )
    .await
    {
        Ok(Ok(body)) => body.to_bytes().to_vec(),
        Ok(Err(_)) => {
            return super::refusal(StatusCode::PAYLOAD_TOO_LARGE, "request_body_too_large")
        }
        Err(_) => return json_error(408, "browser_request_body_timeout", None),
    };
    if context
        .jar
        .current_bound(cookies::now_ms())
        .is_none_or(|(_, current)| current.mutation_id() != epoch.mutation_id())
    {
        return json_error(401, "browser_session_changed", None);
    }
    let cancel = BrowserCancellation::default();
    let _cancel_on_drop = CancelOnDrop(cancel.clone());
    let worker_cancel = cancel.clone();
    let jar = context.jar.clone();
    let headers = parts.headers.clone();
    let original_path = parts.uri.path().to_owned();
    let path = http_ingress::legacy_path(&original_path);
    let legacy = path != original_path;
    let response_path = path.clone();
    let origin = context.proxy_origin.clone();
    let query = parts
        .uri
        .query()
        .map(|q| {
            url::form_urlencoded::parse(q.as_bytes())
                .map(|(k, v)| (k.into_owned(), v.into_owned()))
                .collect()
        })
        .unwrap_or_default();
    let method = parts.method.to_string();
    let lifecycle = browser.clone();
    let mut worker = tokio::task::spawn_blocking(move || {
        // The permit travels with the worker even if its HTTP future is dropped.
        let scoped = method == "POST" && path == "/api/codevalanche-desktop/browser/preview";
        let subject = match browser
            .resolve_subject_projection(&jar, &origin, scoped)
            .and_then(|subject| {
                if !scoped {
                    authorize(&subject, &method, &path)?;
                }
                Ok(subject)
            }) {
            Ok(subject) => subject,
            Err(error) => return (Err(error), permit),
        };
        if jar
            .current_bound(cookies::now_ms())
            .is_none_or(|(_, current)| current.mutation_id() != epoch.mutation_id())
        {
            return (
                Err(BrowserAuthFailure {
                    status: 401,
                    error: "Codevalanche identity provider rejected the request.".into(),
                    reason: "identity-session-invalid".into(),
                }),
                permit,
            );
        }
        let project_roles = subject.project_roles.clone();
        let constraints_available = subject.constraints_available;
        let domain_request = BrowserRequest {
            method,
            path,
            query,
            headers: headers
                .iter()
                .filter(|(name, _)| {
                    !name.as_str().eq_ignore_ascii_case(
                        codevalanche_browser_runtime::PRODUCER_GENERATION_HEADER,
                    )
                })
                .filter_map(|(k, v)| v.to_str().ok().map(|v| (k.to_string(), v.to_owned())))
                .collect(),
            body,
            subject: BrowserSubject {
                tenant_id: subject.tenant_id,
                user_id: subject.user_id,
                roles: subject.roles,
                disabled_actions: subject.disabled_actions,
            },
            app_origin: origin,
        };
        let answer = if scoped {
            match browser.authority.authorize_public_preview_workspace(
                &domain_request,
                &project_roles,
                constraints_available,
                &worker_cancel,
            ) {
                Ok(grant) => {
                    if jar
                        .current_bound(cookies::now_ms())
                        .is_none_or(|(_, current)| current.mutation_id() != epoch.mutation_id())
                    {
                        worker_cancel.cancel();
                        BrowserAnswer::json(
                            401,
                            serde_json::json!({"ok":false,"error":"browser_session_changed"}),
                        )
                    } else {
                        browser.authority.answer_with_workspace_access(
                            domain_request,
                            worker_cancel,
                            grant,
                        )
                    }
                }
                Err(answer) => answer,
            }
        } else {
            #[cfg(test)]
            browser.handed_over.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            browser
                .authority
                .answer_with_cancel(domain_request, worker_cancel)
        };
        (Ok(answer), permit)
    });
    let result = loop {
        tokio::select! {
            result=&mut worker=>break result,
            _=tokio::time::sleep(Duration::from_millis(20))=>{
                if lifecycle.observe_session(&context.jar)!=Some(epoch.mutation_id()){cancel.cancel();}
            }
        }
    };
    let Ok((answer, permit)) = result else {
        return json_error(503, "browser_worker_unavailable", None);
    };
    lifecycle.observe_session(&context.jar);
    if context
        .jar
        .current_bound(cookies::now_ms())
        .is_none_or(|(_, current)| current.mutation_id() != epoch.mutation_id())
    {
        return json_error(401, "browser_session_changed", None);
    }
    let mut response = match answer {
        Ok(BrowserAnswer {
            status,
            headers,
            body,
        }) => {
            let mut native_headers = HeaderMap::new();
            for (name, value) in headers {
                if let (Ok(name), Ok(value)) = (
                    http::header::HeaderName::from_bytes(name.as_bytes()),
                    HeaderValue::from_str(&value),
                ) {
                    native_headers.append(name, value);
                }
            }
            if super::browser_auth::action_for(parts.method.as_str(), &response_path).is_some() {
                native_headers
                    .entry("x-request-id")
                    .or_insert(request_id(&parts.headers));
            }
            native_response(
                status,
                native_headers,
                body,
                permit,
                &context,
                &response_path,
            )
        }
        Err(error) => auth_error(error, &parts.headers),
    };
    if legacy {
        response.headers_mut().insert(
            "x-codevalanche-legacy-route",
            HeaderValue::from_static("/api/creator-desktop"),
        );
    }
    response
}
fn native_response(
    status: u16,
    headers: HeaderMap,
    body: Vec<u8>,
    permit: OwnedSemaphorePermit,
    context: &ProxyContext,
    path: &str,
) -> Response<bodies::ProxyBody> {
    let mut response = Response::new(bodies::hold_permit(bodies::full_body(body), permit));
    *response.status_mut() =
        StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    super::apply_downstream_response_policy(
        response.headers_mut(),
        &headers,
        path,
        context,
        false,
        true,
    );
    response
}
fn json_error(status: u16, error: &str, reason: Option<&str>) -> Response<bodies::ProxyBody> {
    let mut body = serde_json::json!({"ok":false,"error":error});
    if let Some(reason) = reason {
        body["reasons"] = serde_json::json!([reason]);
    }
    let mut response = Response::builder()
        .status(status)
        .header("content-type", "application/json")
        .header("cache-control", "no-store")
        .header("x-content-type-options", "nosniff")
        .body(bodies::full_body(body.to_string()))
        .expect("native JSON refusal");
    if status == 401 {
        response.headers_mut().insert(
            "www-authenticate",
            HeaderValue::from_static("Bearer realm=\"creator\", error=\"invalid_token\""),
        );
    }
    response
}
fn auth_error(error: BrowserAuthFailure, incoming: &HeaderMap) -> Response<bodies::ProxyBody> {
    let mut response = json_error(
        error.status,
        &error.error,
        if error.reason.is_empty() {
            None
        } else {
            Some(&error.reason)
        },
    );
    response
        .headers_mut()
        .insert("x-request-id", request_id(incoming));
    response
}
fn request_id(incoming: &HeaderMap) -> HeaderValue {
    let incoming = http_ingress::fetch_header(incoming, "x-request-id");
    let valid = incoming.as_deref().map(str::trim).filter(|value| {
        !value.is_empty()
            && value.len() <= 128
            && value
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
    });
    let generated;
    let value = match valid {
        Some(value) => value,
        None => {
            generated = format!("req_{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
            &generated
        }
    };
    HeaderValue::from_str(value).expect("normalized request id")
}

#[cfg(test)]
#[path = "browser_queue_tests.rs"]
mod queue_tests;
#[cfg(test)]
#[path = "browser_transport_tests.rs"]
mod transport_tests;
