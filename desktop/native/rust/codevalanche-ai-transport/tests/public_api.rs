use codevalanche_ai_transport::{json_compat, routes, Cancellation, Request};
use serde_json::json;

#[test]
fn cloned_requests_keep_the_admitted_headers_and_independent_json() {
    let path = "/api/codevalanche-desktop/local-ai";
    let mut request = Request::new("POST", path, json!({"model": {"name": "fixture"}}));
    request.headers.insert("x-test".into(), "fixture".into());
    let mut copy = request.clone();
    copy.body["model"]["name"] = json!("changed");
    assert_eq!(copy.headers, request.headers);
    assert_eq!(json_compat::stringify(&request.body), r#"{"model":{"name":"fixture"}}"#);
    assert_eq!(routes::lookup(&copy.path).map(|r| r.owner), Some("local_ai"));
}

#[test]
fn cancellation_reaches_existing_handles_but_not_another_request() {
    let first = Cancellation::new();
    let handle = first.clone();
    let other = Cancellation::new();
    assert!(!handle.is_cancelled());
    first.cancel();
    assert!(handle.is_cancelled());
    assert!(!other.is_cancelled());
}

#[test]
fn the_profile_uses_the_public_transport_and_honours_cancellation() -> Result<(), String> {
    use codevalanche_ai_transport::{
        Context, HttpRequest, HttpResponse, HttpStreamResponse, HttpTransport, SecretCustody,
        TransportError,
    };
    use std::io::Read;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    struct Offline(AtomicUsize);

    impl HttpTransport for Offline {
        fn execute(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
            self.0.fetch_add(1, Ordering::SeqCst);
            assert_eq!(request.purpose, "remote_api");
            assert_eq!(request.timeout_ms, 250);
            if request.body.len() > request.max_bytes {
                return Err(TransportError::TooLarge);
            }
            Ok(HttpResponse {
                status: 201,
                headers: request.headers,
                body: request.body,
            })
        }
    }

    impl SecretCustody for Offline {
        fn available(&self) -> bool {
            false
        }
        fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
            Err("storage unavailable".into())
        }
        fn decrypt(&self, _: &[u8]) -> Result<String, String> {
            Err("storage unavailable".into())
        }
    }

    let offline = Arc::new(Offline(AtomicUsize::new(0)));
    let root = if cfg!(windows) { r"C:\fixture" } else { "/fixture" };
    let ctx = Context::new(
        root.into(),
        Default::default(),
        17,
        offline.clone(),
        offline.clone(),
    )?;
    #[cfg(feature = "local-ai")]
    {
        let callback: Option<fn(&codevalanche_ai_transport::CodexTrialFailure)> =
            ctx.on_codex_trial_failed;
        assert!(callback.is_none());
    }
    let request = |max_bytes| HttpRequest {
        method: "POST".into(),
        url: "https://fixture.invalid/echo".into(),
        headers: [("x-test".into(), "fixture".into())].into(),
        body: vec![0, 255, 17],
        timeout_ms: 250,
        max_bytes,
        purpose: "remote_api",
    };
    let cancel = Cancellation::new();
    cancel.cancel();
    assert!(matches!(
        ctx.transport.stream_cancellable(request(3), cancel),
        Err(TransportError::Cancelled)
    ));
    assert_eq!(offline.0.load(Ordering::SeqCst), 0);
    assert!(matches!(
        ctx.transport.stream(request(2)),
        Err(TransportError::TooLarge)
    ));
    let mut reply: HttpStreamResponse = ctx
        .transport
        .stream(request(3))
        .map_err(|error| format!("{error:?}"))?;
    let mut bytes = Vec::new();
    reply
        .reader
        .read_to_end(&mut bytes)
        .map_err(|error| error.to_string())?;
    assert_eq!(reply.status, 201);
    assert_eq!(reply.headers.get("x-test").map(String::as_str), Some("fixture"));
    assert_eq!(bytes, [0, 255, 17]);
    assert_eq!(offline.0.load(Ordering::SeqCst), 2);
    Ok(())
}

#[test]
fn upstream_bytes_and_route_responses_have_distinct_roles() {
    use codevalanche_ai_transport::{HttpResponse, Response};
    use std::any::TypeId;

    assert_ne!(TypeId::of::<HttpResponse>(), TypeId::of::<Response>());
    let route = Response::error(409, "fixture");
    assert_eq!(route.status, 409);
    assert_eq!(
        route.headers.get("cache-control").map(String::as_str),
        Some("no-store")
    );
    assert_eq!(
        route.headers.get("content-type").map(String::as_str),
        Some("application/json")
    );
    assert_eq!(
        json_compat::from_slice(&route.body).ok(),
        Some(json!({"ok":false,"error":"fixture"}))
    );
}
