//! codevalanche-engine-host — Codevalanche's native EngineHost in Rust, the fourth
//! implementation of the EngineHost contract (`lib/ai/engineHostContract.ts`)
//! alongside the managed engine, openai-compatible, and llama-server TS hosts.
//!
//! Grow-beside: this binary touches no product runtime. It earns its place by
//! having its ACTUAL wire output accepted by the real TypeScript contract
//! readers in `tests/codevalanche-rust-engine-host-conformance.test.mts`.
//!
//! Surface (dialect selected by `--dialect`, default openai-compatible):
//!   GET  /identity            -> EngineHostIdentity (also printed once on startup,
//!                                AFTER the socket is bound, so readiness is observable;
//!                                the startup line additionally carries the auth token
//!                                and, in self-managed mode, the backing engine pid/port)
//!   GET  /health              -> EngineHostHealthDocument (auth required)
//!   POST /v1/chat/completions -> chat proxy (openai-compatible dialect, auth required)
//!   POST /api/chat            -> chat proxy (codevalanche-native dialect, auth required)
//!   GET  /backing             -> current backing engine {pid,port} (self-managed only)
//!   POST /shutdown            -> kill+reap the spawned backing engine, then exit
//!
//! Self-managed lifecycle (`--spawn-engine-exe` + repeated `--spawn-engine-arg`,
//! `{port}` placeholder substituted): the host SPAWNS its backing engine, waits
//! until it is OBSERVABLY ready (its /health answers over the real socket —
//! never a fixed sleep), serves traffic, and kills+reaps it on shutdown. When
//! the backing engine dies — mid-stream or between requests — the host detects
//! it, respawns it once, and reports the affected slot's Rust-owned deterministic
//! backoff in the failure envelope. Repeated readiness failure opens that slot's
//! breaker on the fifth failure; it never replays the failed generation.
//!
//! Multi-engine scheduling (`--slots M`, self-managed only): the host owns M
//! backing-engine SLOTS, each a separately spawned engine process. Concurrent
//! chat requests are admitted to free slots and run truly in parallel; when
//! every slot is busy a request QUEUES in a BOUNDED FIFO (`--queue-depth D`).
//! Admission is fail-closed: a request arriving to a full queue is REFUSED with
//! a typed retryable envelope (never blocked forever, never silently dropped),
//! and queued work is served strictly in arrival order so a burst from one
//! session cannot starve an earlier waiter. A slot whose engine dies is
//! respawned INDEPENDENTLY — the other slots keep serving while the affected
//! request's envelope carries that slot's MEASURED respawn duration. With the
//! default `--slots 1` the host schedules exactly one engine, preserving the
//! original single-slot behaviour.
//!
//! Fixed llama-server command (`--llama-server-exe`, `--llama-server-model`,
//! optional `--llama-server-context`, `--llama-server-gpu-layers`, chat
//! template binding): the host builds ONE command line from those facts and a
//! per-launch credential it mints itself (environment only, never argv). It
//! plans nothing; what llama-server fitted is read back from the running
//! server and published in the startup receipt.
//!
//! Socket auth, fail-closed: a random token is generated at startup, published
//! only on the startup line, and REQUIRED (`Authorization: Bearer <token>`) on
//! every chat and health request. A missing/wrong token is refused typed,
//! BEFORE the request body is read and before any proxying or spawning.
//! Bind is 127.0.0.1 only. Self-contained — no product auth module imported.
//!
//! Fail-closed, per the contract:
//!   - an unknown chat role is refused, never remapped;
//!   - a request without a concrete model is refused BEFORE any transport;
//!   - a failure envelope pairs retryable:true with a positive integer
//!     retryAfterMs, and retryable:false with retryAfterMs null — never mixed.

use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use context_indexer::{ContextIndexError, ContextIndexRequest, EmbeddingProvider};

mod cancellable_stream;
mod context_indexer;
mod request_budget;
#[path = "platform/backing_process.rs"]
mod backing_process;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if let Some(code) = backing_process::dispatch(&args) { std::process::exit(code); }
    // Fail-closed: a malformed invocation refuses to start; nothing binds,
    // nothing is spawned.
    let loaded = match load_config(&args) {
        Ok(loaded) => loaded,
        Err(error) => {
            eprintln!("codevalanche-engine-host refused to start: {error}");
            std::process::exit(2);
        }
    };
    // The auth token is drawn BEFORE any engine is spawned: if the OS CSPRNG
    // is unavailable the host refuses to start while there is still nothing
    // to clean up — fail-closed, and no child to orphan on the way out.
    let auth_token = match random_token() {
        Ok(token) => token,
        Err(error) => {
            eprintln!("codevalanche-engine-host refused to start: {error}");
            std::process::exit(2);
        }
    };
    // Self-managed lifecycle: spawn every backing engine slot and wait until
    // each is OBSERVABLY ready BEFORE binding the host socket — a host that
    // answers traffic is a host whose engines already answered health. A
    // failed spawn kills+reaps the slots already started: all-or-nothing.
    let mut startup_backing: Vec<(u32, u16)> = Vec::new();
    let backing = if let Some(plan) = &loaded.spawn_plan {
        let startup_resident_limit = loaded.slots;
        let mut slots: Vec<Mutex<ResidentSlot<ManagedBacking>>> = Vec::with_capacity(loaded.slots);
        for slot_index in 0..loaded.slots {
            if slot_index >= startup_resident_limit {
                slots.push(Mutex::new(ResidentSlot::cold(Instant::now())));
                continue;
            }
            match spawn_backing_engine(plan, &loaded.dialect) {
                Ok((managed, _spawn_ms)) => {
                    startup_backing.push((managed.pid, managed.port));
                    slots.push(Mutex::new(ResidentSlot::new(managed, Instant::now())));
                }
                Err(error) => {
                    for slot in &mut slots {
                        let resident = slot.get_mut().expect("slot mutex poisoned");
                        if let Some(mut managed) = resident.evict() {
                            let _ = kill_backing_tree(&mut managed.child);
                        }
                    }
                    eprintln!("codevalanche-engine-host refused to start: {error}");
                    std::process::exit(2);
                }
            }
        }
        Backing::Managed(ManagedPool {
            slots,
            scheduler: Scheduler::new(loaded.slots, loaded.queue_depth),
            idle_evict: loaded.idle_evict,
        })
    } else {
        Backing::Proxy {
            chat_url: loaded
                .proxy_chat_url
                .clone()
                .expect("load_config guarantees a proxy URL when no spawn plan exists"),
        }
    };
    // The instance id is drawn from the same CSPRNG as the auth token, so two
    // hosts started in the same millisecond still have different names — a
    // clock-derived id would collide exactly when a ledger most needs to tell
    // two runs apart. It is NOT a secret and is published on /identity.
    let engine_instance_id = match random_token() {
        Ok(token) => token,
        Err(error) => {
            eprintln!("codevalanche-engine-host refused to start: {error}");
            if let Backing::Managed(pool) = &backing {
                let _ = reap_all_slots(pool);
            }
            std::process::exit(2);
        }
    };
    let config = HostConfig {
        engine_name: loaded.engine_name,
        engine_version: loaded.engine_version,
        dialect: loaded.dialect,
        port: loaded.port,
        auth_token,
        backing,
        spawn_plan: Mutex::new(loaded.spawn_plan),
        cancellations: CancelRegistry::new(),
        engine_instance_id,
        engine_generation: AtomicU64::new(0),
    };
    let server = match tiny_http::Server::http(("127.0.0.1", config.port)) {
        Ok(server) => server,
        Err(error) => {
            eprintln!(
                "codevalanche-engine-host bind failed on port {}: {error}",
                config.port
            );
            if let Backing::Managed(pool) = &config.backing {
                let _ = reap_all_slots(pool);
            }
            std::process::exit(2);
        }
    };
    // Identity is printed AFTER the socket is bound (and, in self-managed
    // mode, after the backing engine answered health): readiness is
    // observable, not declared. The startup line is the identity plus the
    // secrets/facts only the parent process may learn: the auth token and the
    // backing engine's pid/port.
    let mut startup_line = identity_document(&config);
    startup_line["executionReceipt"] = json!(host_execution_receipt(&config));
    startup_line["authToken"] = json!(config.auth_token);
    if let Some((pid, port)) = startup_backing.first() {
        // First slot under the original single-engine keys, every slot under
        // `backingEngines`, plus the scheduling shape.
        startup_line["backingEnginePid"] = json!(pid);
        startup_line["backingEnginePort"] = json!(port);
        startup_line["backingEngines"] = json!(startup_backing
            .iter()
            .map(|(pid, port)| json!({ "pid": pid, "port": port }))
            .collect::<Vec<Value>>());
        startup_line["slots"] = json!(loaded.slots);
        startup_line["queueDepth"] = json!(loaded.queue_depth);
    }
    println!("{startup_line}");
    let _ = std::io::stdout().flush();

    let server = Arc::new(server);
    let config = Arc::new(config);
    start_idle_evictor(&config);
    let mut workers = Vec::new();
    // Enough request threads that M busy slots plus a FULL queue of waiting
    // requests can never starve health/identity/backing traffic (each queued
    // request occupies a thread while it waits). Capped so an absurd
    // --queue-depth cannot spawn an absurd thread count; past the cap, excess
    // connections wait in the TCP accept backlog instead.
    let worker_count = (loaded.slots + loaded.queue_depth + 4).min(64);
    for _ in 0..worker_count {
        let server = Arc::clone(&server);
        let config = Arc::clone(&config);
        workers.push(std::thread::spawn(move || {
            while let Ok(request) = server.recv() {
                handle_request(request, &config);
            }
        }));
    }
    for worker in workers {
        let _ = worker.join();
    }
}

#[cfg(test)]
#[path = "main_tests.rs"]
mod tests;

#[cfg(test)]
mod backing_port_tests;

#[cfg(test)]
#[path = "main/idle_transport_tests.rs"]
mod idle_transport_tests;

mod template_controls;

#[path = "main/policy.rs"]
mod policy;
use policy::*;
#[path = "main/llama_launch.rs"]
mod llama_launch;
use llama_launch::*;
#[path = "main/cancellation.rs"]
mod cancellation;
use cancellation::*;
#[path = "main/residency.rs"]
mod residency;
use residency::*;
#[path = "main/scheduler.rs"]
mod scheduler;
use scheduler::*;
#[path = "main/diagnostics.rs"]
mod diagnostics;
use diagnostics::*;
#[path = "main/backing.rs"]
mod backing;
use backing::*;
#[path = "main/config.rs"]
mod config;
use config::*;
#[path = "main/protocol.rs"]
mod protocol;
use protocol::*;
#[path = "main/http.rs"]
mod http;
use http::*;
#[path = "main/chat.rs"]
mod chat;
use chat::*;
#[path = "main/residency_http.rs"]
mod residency_http;
use residency_http::*;
#[path = "main/context_http.rs"]
mod context_http;
use context_http::*;

#[cfg(test)]
#[path = "main/checks.rs"]
mod checks;
