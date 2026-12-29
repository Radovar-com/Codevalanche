use super::*;
use super::extensions::ExtensionResponse;

struct HeldBody {
    entered: Arc<std::sync::Barrier>,
    released: Arc<std::sync::Barrier>,
}
impl extensions::ExtensionHandler for HeldBody {
    fn methods(&self) -> &'static [(&'static str, &'static str)] { &[("POST", "write")] }
    fn matches(&self, _: &str) -> bool { true }
    fn max_body(&self, _: &Method, _: &'static str) -> usize { 4 }
    fn admission(&self, _: &Method, _: &'static str) -> extensions::Admission { extensions::Admission::PreSession }
    fn serve(&self, _: &ExtensionRequest<'_>) -> Result<ExtensionResponse, &'static str> { unreachable!() }
    fn serve_pre_session(&self, request: &PreSessionRequest<'_>) -> Result<ExtensionResponse, &'static str> {
        assert_eq!(request.body, b"test");
        self.entered.wait();
        self.released.wait();
        Ok(ExtensionResponse { status: 200, headers: vec![], body: Vec::new() })
    }
}
struct ReleaseBody(Option<Arc<std::sync::Barrier>>);
impl ReleaseBody {
    fn release(&mut self) { if let Some(barrier) = self.0.take() { barrier.wait(); } }
}
impl Drop for ReleaseBody { fn drop(&mut self) { self.release(); } }

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cancelling_a_caller_keeps_body_budget_owned_by_its_running_worker() {
    let entered = Arc::new(std::sync::Barrier::new(2));
    let released = Arc::new(std::sync::Barrier::new(2));
    let route = extensions::ExtensionRoute { name: "held-body", handler: Arc::new(HeldBody { entered: entered.clone(), released: released.clone() }) };
    let mut native = NativeRoutesConfig::from_values(Some("1"), &BTreeMap::new(), None).unwrap();
    // Registered like a later lot's route: the request goes through `answer`.
    native.extensions.routes = vec![route];
    let budget = Arc::new(tokio::sync::Semaphore::new(4));
    native.bodies.ordinary = budget.clone();
    let values = BTreeMap::from([("CODEVALANCHE_IDENTITY_ADAPTER".into(), "desktop-cookie".into())]);
    let ingress = HttpIngress::from_values(Some("1"), &values).unwrap().with_native_routes(Some(native));
    let mut context = crate::proxy::tests::context();
    context.http_ingress = Some(ingress);
    let context = Arc::new(context);
    let mut request = Request::builder().method(Method::POST).uri("/api/held-body")
        .header("host", "127.0.0.1:4300").header("origin", &context.proxy_origin).header(CONTENT_LENGTH, "4")
        .body(http_body_util::Full::new(bytes::Bytes::from_static(b"test"))).unwrap();
    let headers = crate::proxy::forwarding::build_native_headers(request.headers(), &context, request.method(), "/api/held-body", true);
    let caller = tokio::spawn(async move {
        let ingress = context.http_ingress.as_deref().unwrap();
        answer(ingress, &context, &mut request, &headers).await
    });
    tokio::task::spawn_blocking(move || entered.wait()).await.unwrap();
    let mut release = ReleaseBody(Some(released));
    caller.abort();
    match caller.await {
        Err(error) => assert!(error.is_cancelled()),
        Ok(_) => panic!("caller completed while its worker was held"),
    }
    assert_eq!(budget.available_permits(), 0, "blocking worker still owns all four body bytes");
    let other_budget = budget.clone();
    let mut next = tokio::spawn(async move { other_budget.acquire_many_owned(4).await.unwrap() });
    assert!(tokio::time::timeout(Duration::from_millis(40), &mut next).await.is_err());
    release.release();
    let permit = tokio::time::timeout(Duration::from_secs(2), next).await.unwrap().unwrap();
    drop(permit);
    assert_eq!(budget.available_permits(), 4);
}

#[test]
fn idle_deferral_is_temporary_and_never_credentialed() {
    let response = refusal(&Method::GET, &HeaderMap::new(), "background_deferred");
    assert_eq!(response.status, 503);
    assert_eq!(response.headers.get("x-codevalanche-demand").unwrap(), "background");
    assert!(!response.credentialed);
    assert_eq!(response.headers.get("cache-control").unwrap(), "no-store");

    let pending = refusal(&Method::GET, &HeaderMap::new(), "online_session_pending");
    assert_eq!(pending.status, 503);
    assert!(!pending.headers.contains_key("x-codevalanche-demand"));
    assert!(!pending.headers.contains_key("www-authenticate"));
    assert!(!pending.credentialed);
}

#[test]
fn a_native_refusal_is_answered_never_relayed() {
    let headers = HeaderMap::new();
    let answer = refusal(&Method::PUT, &headers, "extension_method");
    assert_eq!((answer.status, answer.body.len(), answer.headers.len()), (405, 0, 0));

    let answer = refusal(&Method::GET, &headers, "session_invalid");
    assert_eq!(answer.status, 401);
    assert!(answer.headers.contains_key("www-authenticate"));

    let answer = refusal(&Method::POST, &headers, "extension_body_large");
    assert_eq!(answer.status, 413);

    let answer = refusal(&Method::GET, &headers, "missions_path");
    assert_eq!(answer.status, 503);
    let body: serde_json::Value = serde_json::from_slice(&answer.body).unwrap();
    assert_eq!(body, serde_json::json!({"ok": false, "error": "native_route_unavailable", "reason": "missions_path"}));
    assert!(!answer.credentialed);
}

// Owner, 8 Nov 2026 (1.1.35): a safe read that raced an agent's live state or a
// session renewal answered 503 `state_changed` (once "relay to Node"); it is now
// read again in place, and only a safe read.
#[test]
fn a_safe_read_whose_state_moved_is_read_again_in_place() {
    let mut calls = 0;
    let answer = retry_moved_read(true, || {
        calls += 1;
        if calls < 3 { Err("state_changed") } else { Ok(calls) }
    });
    assert_eq!(answer, Ok(3));
    assert_eq!(calls, 3);
}

#[test]
fn a_read_that_keeps_moving_gives_up_after_its_attempts() {
    let mut calls = 0;
    let answer: Result<(), _> = retry_moved_read(true, || {
        calls += 1;
        Err("state_changed")
    });
    assert_eq!(answer, Err("state_changed"));
    assert_eq!(calls, MOVED_READ_ATTEMPTS);
}

#[test]
fn a_write_or_another_refusal_is_never_repeated() {
    let mut calls = 0;
    let _: Result<(), _> = retry_moved_read(false, || {
        calls += 1;
        Err("state_changed")
    });
    assert_eq!(calls, 1, "a method that may have acted is answered once");
    let mut calls = 0;
    let _: Result<(), _> = retry_moved_read(true, || {
        calls += 1;
        Err("session_absent")
    });
    assert_eq!(calls, 1, "only a moved state is read again");
}

#[test]
fn a_slow_read_that_keeps_moving_is_not_repeated_past_the_budget() {
    let mut calls = 0;
    let answer: Result<(), _> = retry_moved_read_within(true, Duration::from_millis(30), || {
        calls += 1;
        std::thread::sleep(Duration::from_millis(40));
        Err("state_changed")
    });
    assert_eq!(answer, Err("state_changed"));
    assert_eq!(calls, 2, "one re-read, then the budget stops a read that keeps losing");
    assert_eq!(MOVED_READ_BUDGET, Duration::from_millis(1_500));
}

// Owner, 9 Nov 2026: the session restored at boot moved under every slow first
// read once; past the budget they answered 503 and Your AIs flipped.
#[test]
fn a_slow_read_that_lost_one_race_is_read_again_and_answers() {
    let mut calls = 0;
    let answer = retry_moved_read_within(true, Duration::from_millis(30), || {
        calls += 1;
        std::thread::sleep(Duration::from_millis(40));
        if calls == 1 { Err("state_changed") } else { Ok(calls) }
    });
    assert_eq!(answer, Ok(2));
}
