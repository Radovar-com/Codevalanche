//! On this computer, with the real probe (run on purpose:
//! `cargo test -p codevalanche-host-load --test real_overhead -- --ignored --nocapture`).
//! Prints the sampler's own processor cost while watched and while not, and
//! checks a busy child registered as a run comes first in `heaviest`.
#![cfg(windows)]
#![allow(clippy::unwrap_used, clippy::expect_used)]
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};

use codevalanche_host_load::{HostLoad, RunKind, RunRegistry, RunTag, SystemProbe, Timing};

fn own_cpu_100ns() -> u64 {
    use windows_sys::Win32::Foundation::FILETIME;
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, GetProcessTimes};
    let (mut a, mut b, mut k, mut u) = (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
    // SAFETY: the pseudo-handle of this process and four out-pointers.
    unsafe { GetProcessTimes(GetCurrentProcess(), &mut a, &mut b, &mut k, &mut u) };
    let t = |f: FILETIME| (u64::from(f.dwHighDateTime) << 32) | u64::from(f.dwLowDateTime);
    t(k) + t(u)
}

fn processors() -> f64 {
    std::thread::available_parallelism().map(|n| n.get() as f64).unwrap_or(1.0)
}

/// Share of the whole machine this process used over `span`.
fn cost_over(span: Duration) -> f64 {
    let before = own_cpu_100ns();
    let at = Instant::now();
    std::thread::sleep(span);
    let used = own_cpu_100ns() - before;
    used as f64 * 100.0 / (at.elapsed().as_nanos() as f64 / 100.0 * processors())
}

#[test]
#[ignore = "measures the real computer; run on purpose"]
fn real_overhead_and_attribution_on_this_pc() {
    let registry = Arc::new(RunRegistry::default());
    let load = HostLoad::new(
        "this-pc".into(),
        Arc::new(|| Box::new(SystemProbe::new()) as Box<dyn codevalanche_host_load::Probe>),
        Arc::new(|| vec![std::env::temp_dir()]),
        registry.clone(),
        Timing::default(),
    );

    let idle = cost_over(Duration::from_secs(20));
    println!("UNWATCHED 20 s: sampler process cost {idle:.4}% of the machine, samples taken {}", load.samples_taken());
    assert_eq!(load.samples_taken(), 0);

    // A busy child of this process, registered as a run.
    let mut child = Command::new("powershell.exe")
        .args(["-NoProfile", "-Command", "$x=0; while($true){ $x++ }"])
        .stdout(Stdio::null())
        .spawn()
        .expect("spawn powershell");
    let _run = registry.register(
        child.id(),
        RunTag {
            run_id: Some("run_probe".into()),
            conversation_id: Some("conv_probe".into()),
            kind: RunKind::Agent,
            title: Some(Arc::new(|| Some("Busy probe".into()))),
            folder: None,
        },
    );
    load.watch("probe", Duration::from_secs(120));
    let first = load.latest_within(Duration::from_secs(5)).expect("first snapshot");
    let start = Instant::now();
    let samples_before = load.samples_taken();
    let watched = cost_over(Duration::from_secs(60));
    let samples = load.samples_taken() - samples_before;
    let last = load.latest().expect("snapshot");
    println!(
        "WATCHED 60 s: sampler process cost {watched:.4}% of the machine over {samples} samples ({:.1} s), per sample {:.2} ms of CPU",
        start.elapsed().as_secs_f64(),
        watched / 100.0 * processors() * 60_000.0 / samples.max(1) as f64
    );
    println!("first snapshot: {}", serde_json::to_string(&first).unwrap());
    println!("last snapshot: {}", serde_json::to_string_pretty(&last).unwrap());
    let _ = child.kill();
    let _ = child.wait();
    load.unwatch("probe");

    let top = last.heaviest.first().expect("a heaviest run");
    assert_eq!(top.run_id.as_deref(), Some("run_probe"));
    assert_eq!(top.label, "Busy probe");
    assert!(top.cpu_percent > 100.0 / processors() * 0.5, "the busy child uses about one processor: {}", top.cpu_percent);
    assert!(last.drives.iter().any(|d| d.used_by_codevalanche));
    assert!(watched < 1.0, "the sampler stays under 1% of the machine: {watched}");
}
