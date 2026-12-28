use super::super::http_ingress::extensions::{ExtensionStream, StreamFrame};
use super::*;
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    mpsc, Arc,
};
use std::time::{Duration, Instant};

struct Burst {
    next: Arc<AtomicUsize>,
    ended: mpsc::SyncSender<()>,
}
impl Drop for Burst {
    fn drop(&mut self) {
        let _ = self.ended.try_send(());
    }
}
impl ExtensionStream for Burst {
    fn next_frame(&mut self, _: Duration) -> StreamFrame {
        match self.next.fetch_add(1, Ordering::AcqRel) {
            n @ 0..16 => StreamFrame::Data(vec![n as u8; 2 * 1024 * 1024]),
            16 => StreamFrame::Data(b"event: final_response\ndata: {}\n\n".to_vec()),
            _ => StreamFrame::End,
        }
    }
}

#[tokio::test]
async fn shell_pressure_on_slow_client_and_abandon() {
    for abandon in [false, true] {
        let next = Arc::new(AtomicUsize::new(0));
        let (ended, done) = mpsc::sync_channel(1);
        let mut body = native_stream_body(Box::new(Burst {
            next: next.clone(),
            ended,
        }));
        let started = Instant::now();
        while next.load(Ordering::Acquire) == 0 {
            assert!(started.elapsed() < Duration::from_secs(5));
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
        let pulled = next.load(Ordering::Acquire);
        let mut largest = 0;
        if !abandon {
            let mut cursor = 0;
            let mut terminal = Vec::new();
            while let Some(frame) = tokio::time::timeout(Duration::from_secs(5), body.frame())
                .await
                .unwrap()
            {
                let bytes = frame.unwrap().into_data().unwrap();
                largest = largest.max(bytes.len());
                if cursor < 32 * 1024 * 1024 {
                    assert!(bytes
                        .iter()
                        .all(|b| *b == (cursor / (2 * 1024 * 1024)) as u8));
                    cursor += bytes.len();
                } else {
                    terminal.extend_from_slice(&bytes);
                }
            }
            assert_eq!(cursor, 32 * 1024 * 1024);
            assert_eq!(terminal, b"event: final_response\ndata: {}\n\n");
        }
        let stop = Instant::now();
        drop(body);
        done.recv_timeout(Duration::from_secs(1)).unwrap();
        eprintln!(
            "pulled={pulled}, largest={largest}, abandon={abandon}, release={:?}",
            stop.elapsed()
        );
        assert!(pulled <= 1 && largest <= 64 * 1024);
    }
}

/// One event, then silence (a running-work stream after the run's last delta).
struct OneEventThenQuiet {
    sent: bool,
}
impl ExtensionStream for OneEventThenQuiet {
    fn next_frame(&mut self, wait: Duration) -> StreamFrame {
        if !self.sent {
            self.sent = true;
            return StreamFrame::Data(EVENT.to_vec());
        }
        std::thread::sleep(wait);
        StreamFrame::Pending
    }
}

/// One event, then a long stay inside its own read that ignores the wait (the
/// running-work stream re-reading its view: up to 2 s measured), then the end.
struct OneEventThenStuck {
    step: usize,
}
impl ExtensionStream for OneEventThenStuck {
    fn next_frame(&mut self, _: Duration) -> StreamFrame {
        self.step += 1;
        match self.step {
            1 => StreamFrame::Data(EVENT.to_vec()),
            2 => {
                std::thread::sleep(Duration::from_millis(1500));
                StreamFrame::Pending
            }
            _ => StreamFrame::End,
        }
    }
}

const EVENT: &[u8] = b"event: delta\ndata: {\"seq\":1}\n\n";
const COMMENT: &[u8] = b":\n\n";

fn nudged(source: Box<dyn ExtensionStream>) -> ProxyBody {
    nudge_event_stream(native_stream_body(source))
}

/// Every frame within `window`, with its arrival time after `started`.
async fn timed_frames(body: &mut ProxyBody, started: Instant, window: Duration) -> Vec<(Duration, Vec<u8>)> {
    let mut frames = Vec::new();
    let until = Instant::now() + window;
    while let Ok(Some(frame)) = tokio::time::timeout(until.saturating_duration_since(Instant::now()), body.frame()).await {
        frames.push((started.elapsed(), frame.unwrap().into_data().unwrap().to_vec()));
    }
    frames
}

async fn frames_within(body: &mut ProxyBody, window: Duration) -> Vec<Vec<u8>> {
    timed_frames(body, Instant::now(), window).await.into_iter().map(|(_, frame)| frame).collect()
}

// B (1.1.85.3, Linux): WebKitGTK hands the page a chunk's rest only when more
// bytes arrive later, and an arrival that lands before it has read the previous
// one counts as none. So a quiet event stream follows its last frame with a
// comment several times, further apart each time, then stops until the next frame.
#[tokio::test]
async fn a_quiet_event_stream_is_nudged_again_and_again_further_apart() {
    let started = Instant::now();
    let mut body = nudged(Box::new(OneEventThenQuiet { sent: false }));
    let frames = timed_frames(&mut body, started, Duration::from_millis(5200)).await;
    assert_eq!(frames[0].1, EVENT);
    let comments: Vec<Duration> = frames[1..].iter().map(|(at, frame)| {
        assert_eq!(frame, COMMENT);
        *at - frames[0].0
    }).collect();
    assert_eq!(comments.len(), EVENT_STREAM_NUDGE_PAUSES_MS.len(), "one per pause, then none: {comments:?}");
    let mut previous = Duration::ZERO;
    for (at, pause) in comments.iter().zip(EVENT_STREAM_NUDGE_PAUSES_MS) {
        assert!(*at - previous >= Duration::from_millis(pause - 2), "{pause} ms apart: {comments:?}");
        previous = *at;
    }
    assert!(comments[0] < Duration::from_millis(250), "the first comes soon: {comments:?}");
}

// 18 Dec 2026 (1.1.85.3-8): the running-work stream sat 2 s inside its own
// re-read after a delta; the nudge, sent by the thread that pulls the frames,
// waited with it, and the delta's rest stayed held. The timer is the response's.
#[tokio::test]
async fn the_nudges_do_not_wait_for_a_stream_stuck_in_its_own_read() {
    let started = Instant::now();
    let mut body = nudged(Box::new(OneEventThenStuck { step: 0 }));
    let frames = timed_frames(&mut body, started, Duration::from_millis(1200)).await;
    assert_eq!(frames[0].1, EVENT);
    let comments = frames[1..].iter().filter(|(_, frame)| frame == COMMENT).count();
    assert!(comments >= 4, "comments while the stream is stuck: {frames:?}");
    assert!(frames[1].0 - frames[0].0 < Duration::from_millis(250), "{frames:?}");
}

#[tokio::test]
async fn live_pulse_only_after_both_parts_of_a_split_event_delimiter() {
    let (sender, receiver) = tokio::sync::mpsc::channel(2);
    let progress = tokio::sync::watch::channel(StreamProgress::Quiet).0;
    let delivery = StreamDelivery {
        current: Arc::new(|_| true),
        revoked: || panic!("unexpected revocation"),
        progress: progress.clone(),
    };
    let mut body = ChannelBody::new(receiver, Some(delivery)).boxed();
    sender.send(Bytes::from_static(b"event: delta\ndata: {}\n")).await.unwrap();
    assert!(body.frame().await.unwrap().is_ok());
    progress.send_replace(StreamProgress::KeepAlive);
    assert!(tokio::time::timeout(Duration::from_millis(50), body.frame()).await.is_err());
    sender.send(Bytes::from_static(b"\n")).await.unwrap();
    assert_eq!(body.frame().await.unwrap().unwrap().into_data().unwrap(), b"\n"[..]);
    progress.send_replace(StreamProgress::KeepAlive);
    let pulse = tokio::time::timeout(Duration::from_secs(1), body.frame()).await.unwrap();
    assert_eq!(pulse.unwrap().unwrap().into_data().unwrap(), EVENT_STREAM_NUDGE);
    drop(sender);
    assert!(body.frame().await.is_none());
}

// A large event reaches the body in 64 KiB pieces. On a busy computer the next
// piece can be late; a comment between two pieces would cut the event in two.
#[tokio::test]
async fn an_event_that_is_still_arriving_is_never_split_by_a_comment() {
    let (sender, receiver) = tokio::sync::mpsc::channel(4);
    let mut body = nudge_event_stream(ChannelBody::new(receiver, None).boxed());
    let quiet = Duration::from_millis(400);
    sender.send(Bytes::from_static(b"event: delta\ndata: {\"text\":\"one")).await.unwrap();
    assert_eq!(frames_within(&mut body, quiet).await, vec![b"event: delta\ndata: {\"text\":\"one".to_vec()]);
    // The blank line that ends the event can itself be cut between two pieces.
    sender.send(Bytes::from_static(b" two\"}\n")).await.unwrap();
    assert_eq!(frames_within(&mut body, quiet).await, vec![b" two\"}\n".to_vec()]);
    sender.send(Bytes::from_static(b"\n")).await.unwrap();
    let frames = frames_within(&mut body, quiet).await;
    assert_eq!((&frames[0][..], &frames[1][..]), (&b"\n"[..], COMMENT), "a whole event is followed by comments");
}

#[tokio::test]
async fn an_ended_stream_gets_no_comment_and_ends() {
    struct OneEventThenEnd(bool);
    impl ExtensionStream for OneEventThenEnd {
        fn next_frame(&mut self, _: Duration) -> StreamFrame {
            if std::mem::replace(&mut self.0, true) { StreamFrame::End } else { StreamFrame::Data(EVENT.to_vec()) }
        }
    }
    let mut body = nudged(Box::new(OneEventThenEnd(false)));
    assert_eq!(body.frame().await.unwrap().unwrap().into_data().unwrap(), EVENT);
    let end = tokio::time::timeout(Duration::from_secs(2), body.frame()).await.expect("the end is not held");
    assert!(end.is_none(), "nothing after the end: {end:?}");
}

#[tokio::test]
async fn only_event_streams_are_wrapped_and_only_on_linux() {
    let mut stream = event_stream_for_webkit(
        &headers(&[("content-type", "text/event-stream; charset=utf-8")]),
        native_stream_body(Box::new(OneEventThenQuiet { sent: false })),
    );
    let frames = frames_within(&mut stream, Duration::from_millis(400)).await;
    let mut expected = vec![EVENT.to_vec()];
    if cfg!(target_os = "linux") {
        expected.extend([COMMENT.to_vec(), COMMENT.to_vec(), COMMENT.to_vec()]);
    }
    assert_eq!(frames, expected);

    let mut json = event_stream_for_webkit(
        &headers(&[("content-type", "application/json")]),
        native_stream_body(Box::new(OneEventThenQuiet { sent: false })),
    );
    let frames = frames_within(&mut json, Duration::from_millis(400)).await;
    assert_eq!(frames, vec![EVENT.to_vec()], "no comment in a body that is not an event stream");
}
fn headers(pairs: &[(&'static str, &'static str)]) -> http::HeaderMap {
    pairs.iter().map(|(name, value)| {
        (http::HeaderName::from_static(name), http::HeaderValue::from_static(value))
    }).collect()
}

#[test]
fn only_event_streams_on_linux_are_nudged() {
    assert_eq!(nudges_event_stream(Some("text/event-stream; charset=utf-8")), cfg!(target_os = "linux"));
    assert_eq!(nudges_event_stream(Some("Text/Event-Stream")), cfg!(target_os = "linux"));
    assert!(!nudges_event_stream(Some("application/json")));
    assert!(!nudges_event_stream(None));
    let linux = cfg!(target_os = "linux");
    assert_eq!(nudges_response(&headers(&[("content-type", "text/event-stream")])), linux);
    assert_eq!(nudges_response(&headers(&[("content-type", "text/event-stream"), ("content-encoding", "identity")])), linux);
    assert!(!nudges_response(&headers(&[("content-type", "text/event-stream"), ("content-encoding", "gzip")])), "a comment would corrupt a compressed body");
    assert!(!nudges_response(&headers(&[("content-type", "text/html")])));
}
