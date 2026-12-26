//! Whether the page that asked is still waiting (11 Nov 2026). A route the
//! shell answers runs on a blocking thread; when the page aborts its fetch
//! (voice: a transcription or a synthesis it no longer needs), the connection
//! drops the request's future, and with it the [`Watch`] below, which raises
//! the flag the route's domain polls. Before this, every native conversation
//! route got a fresh `AtomicBool::new(false)` nothing could set, so an abandoned
//! transcription kept computing and held up the next one.
//!
//! The request also carries its deadline: the moment by which the page should
//! have an answer, counted from when the ingress admitted it. A wait further
//! down (a kernel host slot) uses what is left of it instead of a fresh wait
//! of its own, so the waits never add up.
use std::{
    cell::{Cell, RefCell},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Instant,
};

thread_local! {
    static CURRENT: RefCell<Option<Arc<AtomicBool>>> = const { RefCell::new(None) };
    static DEADLINE: Cell<Option<Instant>> = const { Cell::new(None) };
}

/// Raises its flag when dropped before [`Watch::answered`]: the request's
/// future went away with the page.
pub struct Watch {
    flag: Arc<AtomicBool>,
    armed: bool,
}

impl Watch {
    pub fn new() -> Self {
        Self { flag: Arc::new(AtomicBool::new(false)), armed: true }
    }
    pub fn flag(&self) -> Arc<AtomicBool> {
        self.flag.clone()
    }
    /// The answer is ready; nothing to cancel any more.
    pub fn answered(mut self) {
        self.armed = false;
    }
}

impl Default for Watch {
    fn default() -> Self {
        Self::new()
    }
}

impl Drop for Watch {
    fn drop(&mut self) {
        if self.armed {
            self.flag.store(true, Ordering::Release);
        }
    }
}

/// Runs `serve` with `flag` as this thread's [`current`] flag.
pub fn serving<T>(flag: Arc<AtomicBool>, serve: impl FnOnce() -> T) -> T {
    struct Restore(Option<Arc<AtomicBool>>);
    impl Drop for Restore {
        fn drop(&mut self) {
            let previous = self.0.take();
            CURRENT.with(|current| *current.borrow_mut() = previous);
        }
    }
    let _restore = Restore(CURRENT.with(|current| current.borrow_mut().replace(flag)));
    serve()
}

/// [`serving`], with `deadline` as this thread's [`deadline`].
pub fn serving_until<T>(flag: Arc<AtomicBool>, deadline: Instant, serve: impl FnOnce() -> T) -> T {
    struct Restore(Option<Instant>);
    impl Drop for Restore {
        fn drop(&mut self) {
            DEADLINE.with(|current| current.set(self.0));
        }
    }
    let _restore = Restore(DEADLINE.with(|current| current.replace(Some(deadline))));
    serving(flag, serve)
}

/// When the request this thread is serving should be answered by, if the
/// ingress set it (none outside a request).
pub fn deadline() -> Option<Instant> {
    DEADLINE.with(Cell::get)
}

/// The flag of the request this thread is serving, or one nothing raises
/// (a call outside the ingress, such as a test).
pub fn current() -> Arc<AtomicBool> {
    CURRENT
        .with(|current| current.borrow().clone())
        .unwrap_or_else(|| Arc::new(AtomicBool::new(false)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_request_dropped_before_its_answer_raises_the_flag_the_route_sees() {
        let watch = Watch::new();
        let seen = serving(watch.flag(), current);
        assert!(!seen.load(Ordering::Acquire));
        drop(watch);
        assert!(seen.load(Ordering::Acquire), "the page went away: the route must stop");
    }

    #[test]
    fn an_answered_request_never_raises_it() {
        let watch = Watch::new();
        let flag = watch.flag();
        watch.answered();
        assert!(!flag.load(Ordering::Acquire));
    }

    #[test]
    fn outside_a_request_the_flag_is_fresh_and_the_previous_one_comes_back() {
        assert!(!current().load(Ordering::Acquire));
        let outer = Arc::new(AtomicBool::new(true));
        serving(outer.clone(), || {
            let inner = Arc::new(AtomicBool::new(false));
            serving(inner.clone(), || assert!(Arc::ptr_eq(&current(), &inner)));
            assert!(Arc::ptr_eq(&current(), &outer));
        });
        assert!(!Arc::ptr_eq(&current(), &outer));
    }

    #[tokio::test]
    async fn a_future_dropped_mid_answer_cancels_the_blocking_work() {
        // What hyper does when the page aborts: the service future is dropped
        // while the blocking task still runs.
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let serve = async move {
            let watch = Watch::new();
            let flag = watch.flag();
            let task = tokio::task::spawn_blocking(move || {
                serving(flag, || {
                    let cancelled = current();
                    started_tx.send(()).unwrap();
                    for _ in 0..500 {
                        if cancelled.load(Ordering::Acquire) {
                            done_tx.send("stopped").unwrap();
                            return;
                        }
                        std::thread::sleep(std::time::Duration::from_millis(10));
                    }
                    done_tx.send("ran to the end").unwrap();
                })
            });
            let _ = task.await;
            watch.answered();
        };
        let handle = tokio::spawn(serve);
        tokio::task::spawn_blocking(move || started_rx.recv().unwrap()).await.unwrap();
        handle.abort();
        let outcome = tokio::task::spawn_blocking(move || done_rx.recv().unwrap()).await.unwrap();
        assert_eq!(outcome, "stopped");
    }
}
