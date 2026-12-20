//! Bounded concurrent dispatch for the native kernel host.
//!
//! This crate owns threads and queueing, not protocol policy. The session must
//! parse and authorize a request before [`HostRuntime::submit`] can accept it.
//! Keeping that order outside the workers prevents concurrency from creating a
//! second, weaker authorization path.

use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::{mpsc, Arc, Mutex};
use std::thread::{self, JoinHandle};

use codevalanche_host_api::{HostRequest, RequestId, ResponseEnvelope, WireError};

/// One independently usable copy of the kernel dispatcher.
pub trait Dispatch: Clone + Send + 'static {
    fn dispatch(&mut self, id: RequestId, request: HostRequest) -> ResponseEnvelope;
}

struct Job {
    id: RequestId,
    request: HostRequest,
}

/// A fixed-size worker set behind a bounded queue.
///
/// The bound is backpressure: a client can make the reader wait for capacity,
/// but cannot turn newline-delimited requests into an unbounded heap.
pub struct HostRuntime<D: Dispatch> {
    jobs: Option<mpsc::SyncSender<Job>>,
    workers: Vec<JoinHandle<()>>,
    _dispatch: std::marker::PhantomData<D>,
}

impl<D: Dispatch> HostRuntime<D> {
    pub fn start(
        dispatch: D,
        worker_count: usize,
        queue_capacity: usize,
        responses: mpsc::SyncSender<ResponseEnvelope>,
    ) -> Self {
        let worker_count = worker_count.max(1);
        let (jobs, receiver) = mpsc::sync_channel::<Job>(queue_capacity.max(worker_count));
        let receiver = Arc::new(Mutex::new(receiver));
        let mut workers = Vec::with_capacity(worker_count);
        for index in 0..worker_count {
            let receiver = Arc::clone(&receiver);
            let responses = responses.clone();
            let mut worker_dispatch = dispatch.clone();
            let worker = thread::Builder::new()
                .name(format!("codevalanche-host-worker-{index}"))
                .spawn(move || loop {
                    let job = {
                        let guard = match receiver.lock() {
                            Ok(guard) => guard,
                            Err(poisoned) => poisoned.into_inner(),
                        };
                        guard.recv()
                    };
                    let Ok(job) = job else { break };
                    let id = job.id;
                    let response = catch_unwind(AssertUnwindSafe(|| {
                        worker_dispatch.dispatch(job.id, job.request)
                    }))
                    .unwrap_or_else(|_| {
                        ResponseEnvelope::err(
                            id,
                            WireError::new(
                                "host",
                                "handler_panicked",
                                "the kernel handler panicked; the process stayed isolated",
                                false,
                            ),
                        )
                    });
                    if responses.send(response).is_err() {
                        break;
                    }
                })
                .expect("codevalanche host worker thread");
            workers.push(worker);
        }
        Self {
            jobs: Some(jobs),
            workers,
            _dispatch: std::marker::PhantomData,
        }
    }

    /// Accepts a request that the session has already parsed and authorized.
    pub fn submit(&self, id: RequestId, request: HostRequest) -> Result<(), &'static str> {
        self.jobs
            .as_ref()
            .ok_or("runtime_stopped")?
            .send(Job { id, request })
            .map_err(|_| "runtime_stopped")
    }

    /// Stops admission and waits for every already-admitted request.
    pub fn finish(mut self) -> bool {
        self.jobs.take();
        self.workers.drain(..).all(|worker| worker.join().is_ok())
    }
}

impl<D: Dispatch> Drop for HostRuntime<D> {
    fn drop(&mut self) {
        self.jobs.take();
        for worker in self.workers.drain(..) {
            let _ = worker.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use codevalanche_host_api::HostResponse;
    use std::time::Duration;

    #[derive(Clone)]
    struct TimedDispatch;

    impl Dispatch for TimedDispatch {
        fn dispatch(&mut self, id: RequestId, _request: HostRequest) -> ResponseEnvelope {
            if id.0 == 1 {
                thread::sleep(Duration::from_millis(100));
            }
            ResponseEnvelope::ok(
                id,
                HostResponse::Patch {
                    diff: String::new(),
                    hunks: 0,
                },
            )
        }
    }

    fn request() -> HostRequest {
        HostRequest::TextDiff {
            old: "a".to_owned(),
            new: "b".to_owned(),
            options: Default::default(),
        }
    }

    #[test]
    fn a_fast_second_job_is_not_queued_behind_a_slow_first_job() {
        let (tx, rx) = mpsc::sync_channel(4);
        let runtime = HostRuntime::start(TimedDispatch, 2, 4, tx);
        runtime.submit(RequestId(1), request()).expect("slow");
        runtime.submit(RequestId(2), request()).expect("fast");
        let first = rx
            .recv_timeout(Duration::from_secs(2))
            .expect("first answer");
        assert_eq!(first.id.0, 2, "the worker pool dispatched serially");
        let second = rx
            .recv_timeout(Duration::from_secs(2))
            .expect("second answer");
        assert_eq!(second.id.0, 1);
        assert!(runtime.finish());
    }

    #[derive(Clone)]
    struct PanickingDispatch;

    impl Dispatch for PanickingDispatch {
        fn dispatch(&mut self, _id: RequestId, _request: HostRequest) -> ResponseEnvelope {
            panic!("boom")
        }
    }

    #[test]
    fn a_handler_panic_becomes_one_typed_refusal_not_a_dead_host() {
        let (tx, rx) = mpsc::sync_channel(2);
        let runtime = HostRuntime::start(PanickingDispatch, 1, 2, tx);
        runtime.submit(RequestId(9), request()).expect("submit");
        let response = rx.recv_timeout(Duration::from_secs(2)).expect("answer");
        let json = serde_json::to_value(response).expect("json");
        assert_eq!(json["id"], 9);
        assert_eq!(json["error"]["code"], "handler_panicked");
        assert!(runtime.finish());
    }
}
