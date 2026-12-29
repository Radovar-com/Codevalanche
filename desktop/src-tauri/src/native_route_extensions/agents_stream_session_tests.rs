use super::{AdmittedRunStream, ExtensionStream, StreamCheck, StreamFrame, StreamSession};
use crate::proxy::bodies::{native_stream_body, ProxyBody};
use http_body_util::BodyExt;
use std::sync::{
    atomic::{AtomicBool, AtomicUsize, Ordering},
    Arc,
};
use std::time::Duration;

struct Frames(std::vec::IntoIter<StreamFrame>);
impl ExtensionStream for Frames {
    fn next_frame(&mut self, _: Duration) -> StreamFrame {
        self.0.next().unwrap_or(StreamFrame::End)
    }
}

fn admitted(frames: Vec<StreamFrame>, current: StreamSession) -> AdmittedRunStream {
    AdmittedRunStream::new(Box::new(Frames(frames.into_iter())), current, false)
}

fn revocation() -> Vec<u8> {
    codevalanche_agent_runtime::http::runs::execution::error_frame(
        "codevalanche_agent_run_identity_revoked",
    )
}

async fn piece(body: &mut ProxyBody) -> bytes::Bytes {
    tokio::time::timeout(Duration::from_secs(3), body.frame())
        .await
        .expect("delivery stalled")
        .expect("stream ended")
        .expect("delivery error")
        .into_data()
        .unwrap()
}

#[test]
fn pending_never_requests_authorization() {
    let calls = Arc::new(AtomicUsize::new(0));
    let observed = calls.clone();
    let mut stream = admitted(
        vec![StreamFrame::Pending, StreamFrame::Pending],
        Arc::new(move |check| {
            assert_eq!(check, StreamCheck::Continuity);
            observed.fetch_add(1, Ordering::SeqCst);
            true
        }),
    );
    for _ in 0..2 {
        assert!(matches!(stream.next_frame(Duration::ZERO), StreamFrame::Pending));
    }
    assert_eq!(calls.load(Ordering::SeqCst), 2);
}

#[test]
fn end_drops_the_producer_without_checking_anything() {
    let mut stream = admitted(vec![], Arc::new(|_| panic!("end checked the session")));
    assert!(matches!(stream.next_frame(Duration::ZERO), StreamFrame::End));
    assert!(stream.stream.is_none());
}

#[tokio::test]
async fn invalid_pending_emits_a_single_revocation_without_authorization() {
    let stream = admitted(
        vec![StreamFrame::Pending, StreamFrame::Data(vec![42])],
        Arc::new(|check| {
            assert_ne!(check, StreamCheck::Authorize);
            false
        }),
    );
    let mut body = native_stream_body(Box::new(stream));
    assert_eq!(piece(&mut body).await.as_ref(), revocation().as_slice());
    assert!(body.frame().await.is_none());
}

#[test]
fn first_refusal_holds_the_frame_without_reordering_or_reauthorizing_while_idle() {
    let fresh = Arc::new(AtomicBool::new(false));
    let calls = Arc::new(AtomicUsize::new(0));
    let (ready, observed) = (fresh.clone(), calls.clone());
    let mut stream = admitted(
        vec![StreamFrame::Data(vec![1]), StreamFrame::Data(vec![2])],
        Arc::new(move |check| match check {
            StreamCheck::Continuity => true,
            StreamCheck::Ready => ready.load(Ordering::SeqCst),
            StreamCheck::Authorize => {
                observed.fetch_add(1, Ordering::SeqCst);
                ready.load(Ordering::SeqCst)
            }
        }),
    );
    for _ in 0..3 {
        assert!(matches!(stream.next_frame(Duration::ZERO), StreamFrame::Pending));
    }
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    fresh.store(true, Ordering::SeqCst);
    for expected in [1, 2] {
        let StreamFrame::Data(bytes) = stream.next_frame(Duration::ZERO) else {
            panic!("lost held frame")
        };
        assert_eq!(bytes, [expected]);
    }
    assert_eq!(calls.load(Ordering::SeqCst), 3);
    assert!(matches!(stream.next_frame(Duration::ZERO), StreamFrame::End));
}

#[tokio::test]
async fn slow_consumer_drops_old_generation_between_chunks() {
    let current = Arc::new(AtomicBool::new(true));
    let observed = current.clone();
    let stream = admitted(
        vec![StreamFrame::Data(vec![42; 4 * 64 * 1024])],
        Arc::new(move |_| observed.load(Ordering::SeqCst)),
    );
    let mut body = native_stream_body(Box::new(stream));
    let first = piece(&mut body).await;
    assert_eq!(first.len(), 64 * 1024);
    current.store(false, Ordering::SeqCst);
    let next = piece(&mut body).await;
    assert!(next.strip_prefix(b"\n\n") == Some(revocation().as_slice()), "old chunk after revocation");
    assert!(body.frame().await.is_none());
}

#[tokio::test]
async fn stale_chunk_waits_for_the_watcher_after_one_refusal_off_the_executor() {
    let fresh = Arc::new(AtomicBool::new(true));
    let calls = Arc::new(AtomicUsize::new(0));
    let refused = Arc::new(tokio::sync::Notify::new());
    let (ready, observed, signal) = (fresh.clone(), calls.clone(), refused.clone());
    let executor = std::thread::current().id();
    let stream = admitted(
        vec![StreamFrame::Data(vec![42; 64 * 1024 + 3])],
        Arc::new(move |check| match check {
            StreamCheck::Continuity => true,
            StreamCheck::Ready => ready.load(Ordering::SeqCst),
            StreamCheck::Authorize => {
                assert_ne!(std::thread::current().id(), executor);
                let first = observed.fetch_add(1, Ordering::SeqCst) == 0;
                if !first {
                    signal.notify_one();
                }
                first
            }
        }),
    );
    let mut body = native_stream_body(Box::new(stream));
    assert_eq!(piece(&mut body).await.len(), 64 * 1024);
    fresh.store(false, Ordering::SeqCst);
    let second = tokio::spawn(async move {
        let part = piece(&mut body).await;
        (body, part)
    });
    tokio::time::timeout(Duration::from_secs(2), refused.notified()).await.unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!second.is_finished());
    fresh.store(true, Ordering::SeqCst);
    let (mut body, part) = second.await.unwrap();
    assert_eq!(part.as_ref(), &[42; 3]);
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    assert!(body.frame().await.is_none());
}

#[tokio::test]
async fn live_idle_pulse_is_a_fixed_comment_from_a_completed_wait_only() {
    struct Quiet {
        entered: tokio::sync::mpsc::Sender<()>,
        release: std::sync::mpsc::Receiver<()>,
    }
    impl ExtensionStream for Quiet {
        fn next_frame(&mut self, _: Duration) -> StreamFrame {
            if self.entered.try_send(()).is_ok() && self.release.recv().is_ok() {
                StreamFrame::Pending
            } else {
                StreamFrame::End
            }
        }
    }
    async fn waiting(waits: &mut tokio::sync::mpsc::Receiver<()>) {
        tokio::time::timeout(Duration::from_secs(3), waits.recv()).await
            .expect("producer stalled").expect("producer closed");
    }
    fn assert_pending(body: &mut ProxyBody) {
        let mut frame = std::pin::pin!(body.frame());
        let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
        assert!(std::future::Future::poll(frame.as_mut(), &mut cx).is_pending());
    }

    let (entered, mut waits) = tokio::sync::mpsc::channel(1);
    let (resume, release) = std::sync::mpsc::sync_channel(1);
    let current = Arc::new(AtomicBool::new(true));
    let observed = current.clone();
    let mut stream = AdmittedRunStream::new(
        Box::new(Quiet { entered, release }),
        Arc::new(move |check| {
            assert_ne!(check, StreamCheck::Authorize);
            observed.load(Ordering::SeqCst)
        }),
        true,
    );
    assert_eq!(AdmittedRunStream::KEEP_ALIVE, Duration::from_secs(10));
    stream.last_live_frame = Some(std::time::Instant::now() - AdmittedRunStream::KEEP_ALIVE);
    let mut body = native_stream_body(Box::new(stream));
    waiting(&mut waits).await;
    assert_pending(&mut body);
    resume.send(()).unwrap();
    assert_eq!(piece(&mut body).await.as_ref(), b":\n\n");
    waiting(&mut waits).await;
    resume.send(()).unwrap();
    waiting(&mut waits).await;
    assert_pending(&mut body);
    current.store(false, Ordering::SeqCst);
    resume.send(()).unwrap();
    assert_eq!(piece(&mut body).await.as_ref(), revocation().as_slice());
    assert!(body.frame().await.is_none());
}

#[test]
fn bytes_that_look_like_a_comment_are_still_protected_data() {
    let calls = Arc::new(AtomicUsize::new(0));
    let observed = calls.clone();
    let mut stream = AdmittedRunStream::new(
        Box::new(Frames(vec![StreamFrame::Data(b":\n\n".to_vec())].into_iter())),
        Arc::new(move |check| {
            if check == StreamCheck::Authorize {
                observed.fetch_add(1, Ordering::SeqCst);
            }
            false
        }),
        true,
    );
    let StreamFrame::Data(bytes) = stream.next_frame(Duration::ZERO) else {
        panic!("missing revocation")
    };
    assert_eq!(bytes, revocation());
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert!(matches!(stream.next_frame(Duration::ZERO), StreamFrame::End));
}

#[tokio::test]
async fn revocation_does_not_wait_for_a_busy_producer() {
    let current = Arc::new(AtomicBool::new(true));
    let blocked = Arc::new(tokio::sync::Notify::new());
    let (observed, signal) = (current.clone(), blocked.clone());
    let (release, gate) = std::sync::mpsc::channel::<()>();
    let gate = std::sync::Mutex::new(gate);
    let stream = admitted(
        vec![StreamFrame::Data(vec![42])],
        Arc::new(move |check| match check {
            StreamCheck::Authorize => {
                signal.notify_one();
                let _ = gate.lock().unwrap().recv_timeout(Duration::from_secs(8));
                true
            }
            _ => observed.load(Ordering::SeqCst),
        }),
    );
    let mut body = native_stream_body(Box::new(stream));
    tokio::time::timeout(Duration::from_secs(2), blocked.notified()).await.unwrap();
    current.store(false, Ordering::SeqCst);
    assert_eq!(piece(&mut body).await.as_ref(), revocation().as_slice());
    assert!(body.frame().await.is_none());
    release.send(()).unwrap();
}

#[tokio::test]
async fn account_change_while_refreshing_discards_even_a_successful_reply() {
    let current = Arc::new(AtomicBool::new(true));
    let observed = current.clone();
    let calls = AtomicUsize::new(0);
    let stream = admitted(
        vec![StreamFrame::Data(vec![42])],
        Arc::new(move |check| match check {
            StreamCheck::Continuity => observed.load(Ordering::SeqCst),
            StreamCheck::Ready => false,
            StreamCheck::Authorize => {
                if calls.fetch_add(1, Ordering::SeqCst) == 1 {
                    observed.store(false, Ordering::SeqCst);
                }
                true
            }
        }),
    );
    let mut body = native_stream_body(Box::new(stream));
    assert_eq!(piece(&mut body).await.as_ref(), revocation().as_slice());
    assert!(!current.load(Ordering::SeqCst));
    assert!(body.frame().await.is_none());
}

#[tokio::test]
async fn queued_pieces_obey_custody_age_and_do_not_follow_a_new_login() {
    use crate::fn7_auth::custody::{
        AccountService, ServiceConfig, ServiceRequest, ServiceResponse, SupabaseCustody,
    };
    use serde_json::json;
    use std::sync::atomic::AtomicU64;

    struct Accounts;
    impl AccountService for Accounts {
        fn send(&self, _: &ServiceRequest<'_>) -> Result<ServiceResponse, ()> {
            let user = json!({
                "sub": "s", "session_id": "test", "email": "s@example.invalid",
                "email_verified": true
            });
            Ok(ServiceResponse {
                status: 200,
                content_type: None,
                retry_after: None,
                body: user.to_string().into_bytes(),
            })
        }
    }

    let at = Arc::new(AtomicU64::new(0));
    let clock = at.clone();
    let config = ServiceConfig::from_values(&std::collections::HashMap::from([
        ("CODEVALANCHE_SUPABASE_URL".into(), "https://accounts.invalid/".into()),
        ("CODEVALANCHE_SUPABASE_PUBLISHABLE_KEY".into(), "sb_publishable_tests".into()),
    ]));
    let store = SupabaseCustody::new(
        config, Arc::new(Accounts), Arc::new(move || clock.load(Ordering::SeqCst) as f64),
        Arc::new(|job| job()),
    );
    store.remember_tokens(Some("id"), Some("access"), &json!(36000));
    let key = store.admit_identity("id", "s").unwrap().reference;
    let (accounts, reference) = (store.clone(), key.clone());
    let stream = admitted(
        vec![StreamFrame::Pending, StreamFrame::Data(vec![42; 4 * 64 * 1024])],
        Arc::new(move |check| match check {
            StreamCheck::Continuity => accounts.present(&reference, "s"),
            StreamCheck::Ready => accounts.ready_for_delivery(&reference, "s"),
            StreamCheck::Authorize => accounts.verify(Some(&reference), "s").is_ok(),
        }),
    );
    let mut body = native_stream_body(Box::new(stream));
    assert_eq!(piece(&mut body).await.len(), 64 * 1024);
    at.store(14_999, Ordering::SeqCst);
    assert_eq!(piece(&mut body).await.len(), 64 * 1024);
    assert_eq!(store.traffic.snapshot()["stream_data"]["started"], 0);
    at.store(15_000, Ordering::SeqCst);
    assert_eq!(piece(&mut body).await.len(), 64 * 1024);
    assert_eq!(store.traffic.snapshot()["stream_data"]["started"], 1);
    store.forget(&key);
    store.remember_tokens(Some("next"), Some("access2"), &json!(36000));
    let next = store.admit_identity("next", "s").unwrap().reference;
    assert_ne!(key, next);
    assert!(piece(&mut body).await.strip_prefix(b"\n\n") == Some(revocation().as_slice()));
    assert!(body.frame().await.is_none());
    assert_eq!(store.traffic.snapshot()["stream_data"]["started"], 1);
    assert_eq!(store.traffic.snapshot()["stream_wait"]["started"], 0);
}
