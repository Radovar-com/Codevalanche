//! Test-only complete native sink probe. It has no Node callback protocol.
use codevalanche_conversations::{
    imports::{ImportService, SourceRoots},
    Context, ProjectsContext,
};
use serde::Deserialize;
use std::{
    io::Read,
    path::PathBuf,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
    time::Instant,
};
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Input {
    file: PathBuf,
    profile: PathBuf,
    #[serde(default)]
    initialized_uuid_count: usize,
}
#[cfg(windows)]
fn max_rss_kib() -> usize {
    #[repr(C)]
    struct Counters {
        cb: u32,
        page_fault_count: u32,
        peak_working_set_size: usize,
        working_set_size: usize,
        quota_peak_paged_pool_usage: usize,
        quota_paged_pool_usage: usize,
        quota_peak_non_paged_pool_usage: usize,
        quota_non_paged_pool_usage: usize,
        pagefile_usage: usize,
        peak_pagefile_usage: usize,
    }
    #[link(name = "psapi")]
    unsafe extern "system" {
        fn GetProcessMemoryInfo(
            process: *mut std::ffi::c_void,
            counters: *mut Counters,
            size: u32,
        ) -> i32;
    }
    let mut c: Counters = unsafe { std::mem::zeroed() };
    c.cb = std::mem::size_of::<Counters>() as u32;
    let ok = unsafe {
        GetProcessMemoryInfo(
            -1isize as *mut _,
            &mut c,
            std::mem::size_of::<Counters>() as u32,
        )
    };
    assert_ne!(ok, 0, "Native RSS measurement failed");
    c.peak_working_set_size / 1024
}
#[cfg(target_os = "linux")]
fn max_rss_kib() -> usize {
    let status = std::fs::read_to_string("/proc/self/status").expect("process memory stats");
    status
        .lines()
        .find_map(|line| {
            line.strip_prefix("VmHWM:")
                .and_then(|s| s.split_whitespace().next())
                .and_then(|s| s.parse().ok())
        })
        .expect("VmHWM")
}
#[cfg(not(any(windows, target_os = "linux")))]
fn max_rss_kib() -> usize {
    0
}
fn main() {
    let mut bytes = String::new();
    std::io::stdin().read_to_string(&mut bytes).unwrap();
    let input: Input = serde_json::from_str(&bytes).unwrap();
    let allowed = PathBuf::from(std::env::var_os("FN4_TEST_ROOT").expect("FN4_TEST_ROOT required"))
        .canonicalize()
        .unwrap();
    let parent = input.profile.parent().unwrap().canonicalize().unwrap();
    assert!(
        parent.starts_with(&allowed),
        "Probe profile must remain inside FN4_TEST_ROOT"
    );
    assert!(
        input.file.canonicalize().unwrap().starts_with(&allowed),
        "Probe input must remain inside FN4_TEST_ROOT"
    );
    // Match the oracle's observed setup boundary. Its AgentRunLease module
    // allocates a process nonce before ingestion; no product call is emulated.
    let counter = Arc::new(AtomicUsize::new(input.initialized_uuid_count));
    let ids = counter.clone();
    let projects = ProjectsContext {
        storage_root: input.profile.join("workspaces"),
        profile_dir: input.profile.join("user"),
        home_dir: input.profile.join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: "2026-10-27T12:00:00.000Z".into(),
        authorization: None,
    };
    let ctx = Context::with_ids(
        projects,
        Arc::new(move || {
            format!(
                "00000000-0000-4000-8000-{:012}",
                ids.fetch_add(1, Ordering::SeqCst) + 1
            )
        }),
    );
    let roots = SourceRoots {
        claude: input.profile.join("sources/claude"),
        codex: input.profile.join("sources/codex"),
        cursor_user: input.profile.join("sources/cursor"),
        temporary: input.profile.join("tmp"),
        working_directory: None,
        max_session_file_bytes: 64 * 1024 * 1024,
    };
    let started = Instant::now();
    let run = ImportService::new(ctx, roots)
        .import_file(&input.file)
        .unwrap();
    assert!(run.error.is_none(), "{:?}", run.error);
    println!(
        "{}",
        serde_json::json!({"sourceBytes":std::fs::metadata(&input.file).unwrap().len(),"conversations":run.conversations_imported,"messages":run.messages_imported,"totalMs":started.elapsed().as_secs_f64()*1000.,"rustMaxRssKiB":max_rss_kib(),"uuidCount":counter.load(Ordering::SeqCst),"run":run})
    );
}
