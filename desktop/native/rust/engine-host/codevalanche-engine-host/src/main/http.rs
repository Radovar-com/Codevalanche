use super::*;

pub(super) fn respond_json(request: tiny_http::Request, status: u16, body: &Value) {
    let header = tiny_http::Header::from_bytes(&b"Content-Type"[..], &b"application/json"[..])
        .expect("static header");
    let response = tiny_http::Response::from_string(body.to_string())
        .with_status_code(status)
        .with_header(header);
    let _ = request.respond(response);
}

/// Current backing engine facts, third-party checkable (each pid either
/// answers `process.kill(pid, 0)` or it does not). `pid`/`port` stay the
/// FIRST slot's facts for single-slot compatibility; `slots` lists every slot.
pub(super) fn host_execution_receipt(config: &HostConfig) -> Option<Value> {
    if let Backing::Managed(pool) = &config.backing {
        pool.slots
            .first()?
            .lock()
            .ok()?
            .backing
            .as_ref()?
            .execution_receipt
            .clone()
    } else {
        None
    }
}
pub(super) fn handle_backing(request: tiny_http::Request, config: &HostConfig) {
    match &config.backing {
        Backing::Proxy { .. } => {
            respond_json(request, 404, &refusal_envelope("backing_not_managed"))
        }
        Backing::Managed(pool) => {
            let facts: Option<Vec<(u32, u16)>> = pool
                .slots
                .iter()
                .map(|slot| {
                    let resident = slot.lock().expect("slot mutex poisoned");
                    resident
                        .backing
                        .as_ref()
                        .map(|managed| (managed.pid, managed.port))
                })
                .collect();
            match facts {
                None => respond_json(request, 409, &refusal_envelope("backing_not_resident")),
                Some(facts) => {
                    let slots: Vec<Value> = facts
                        .iter()
                        .map(|(pid, port)| json!({ "pid": pid, "port": port }))
                        .collect();
                    let (pid, port) = facts[0];
                    let body = json!({ "pid": pid, "port": port, "slots": slots });
                    respond_json(request, 200, &body);
                }
            }
        }
    }
}

pub(super) fn handle_request(request: tiny_http::Request, config: &Arc<HostConfig>) {
    let method = request.method().clone();
    let url = request.url().to_string();
    // /identity stays open: it publishes no secret and is how a caller learns
    // what this host is. It is credential-free, not transport-identity-free:
    // every route passes the shared Host/Origin gate. Everything else also
    // requires the bearer, before body reads, proxying, or spawning.
    let identity_route = method == tiny_http::Method::Get && url == "/identity";
    let gate_result = codevalanche_loopback_http::authorize_iter(
        request
            .headers()
            .iter()
            .map(|header| codevalanche_loopback_http::Header {
                name: header.field.as_str().as_str(),
                value: header.value.as_str(),
            }),
        codevalanche_loopback_http::GatePolicy {
            expected_token: (!identity_route).then_some(config.auth_token.as_str()),
            native_token_header: None,
            extra_native_token_header: None,
            allow_bearer: true,
        },
    );
    if let Err(refusal) = gate_result {
        let (status, code) = match refusal {
            codevalanche_loopback_http::Refusal::HostForbidden => (403, "loopback_host_forbidden"),
            codevalanche_loopback_http::Refusal::OriginForbidden => {
                (403, "loopback_origin_forbidden")
            }
            codevalanche_loopback_http::Refusal::CredentialMissing => (401, "auth_token_missing"),
            codevalanche_loopback_http::Refusal::CredentialMismatch => (401, "auth_token_mismatch"),
        };
        respond_json(request, status, &refusal_envelope(code));
        return;
    }
    match (&method, url.as_str()) {
        (tiny_http::Method::Get, "/health") => respond_json(request, 200, &health_document(config)),
        (tiny_http::Method::Get, "/identity") => {
            respond_json(request, 200, &identity_document(config))
        }
        (tiny_http::Method::Get, "/backing") => handle_backing(request, config),
        (tiny_http::Method::Get, "/residency") => handle_residency(request, config),
        (tiny_http::Method::Post, "/cancel") => handle_cancel(request, config),
        (tiny_http::Method::Post, "/prewarm") => handle_prewarm(request, config),
        (tiny_http::Method::Post, "/evict") => handle_evict(request, config),
        (tiny_http::Method::Post, "/context/index") => handle_context_index(request, config),
        (tiny_http::Method::Post, "/tokenize") => handle_tokenize(request, config),
        (tiny_http::Method::Post, "/shutdown") => handle_shutdown(request, config),
        (tiny_http::Method::Post, path) if path == served_chat_path(&config.dialect) => {
            handle_chat(request, config)
        }
        _ => respond_json(request, 404, &refusal_envelope("route_unknown")),
    }
}

pub(super) fn handle_tokenize(mut request: tiny_http::Request, config: &Arc<HostConfig>) {
    let mut raw = String::new();
    if request.as_reader().read_to_string(&mut raw).is_err() {
        respond_json(request, 400, &refusal_envelope("tokenize_request_body_unreadable"));
        return;
    }
    let parsed: Value = match serde_json::from_str(&raw) {
        Ok(value) => value,
        Err(_) => {
            respond_json(request, 400, &refusal_envelope("tokenize_request_unparseable"));
            return;
        }
    };
    let (origin, upstream_auth) = match &config.backing {
        Backing::Proxy { chat_url } => match chat_url.strip_suffix("/v1/chat/completions") {
            Some(origin) => (origin.to_string(), None),
            None => {
                respond_json(request, 404, &refusal_envelope("tokenize_unsupported_dialect"));
                return;
            }
        },
        Backing::Managed(pool) => {
            let Some(slot) = pool.slots.first() else {
                respond_json(request, 409, &refusal_envelope("backing_not_resident"));
                return;
            };
            let resident = slot.lock().expect("slot mutex poisoned");
            let Some(managed) = resident.backing.as_ref() else {
                respond_json(request, 409, &refusal_envelope("backing_not_resident"));
                return;
            };
            (
                format!("http://127.0.0.1:{}", managed.port),
                managed.upstream_auth.clone(),
            )
        }
    };
    match request_budget::count_tokens_on_origin(&origin, upstream_auth.as_deref(), &parsed) {
        Ok(input_tokens) => respond_json(request, 200, &json!({ "input_tokens": input_tokens })),
        Err(code) => respond_json(request, 502, &refusal_envelope(code)),
    }
}
