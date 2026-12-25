#![cfg(target_os = "linux")]
use crate::{
    commands::authorities::node_residency::automation_clock::NativeAutomationClock,
    sidecar_supervisor::{
        automation_clock::{ClockDocument, ClockStore},
        demand::{DemandConfig, IdleObservation, NodeDemand},
    },
};
use serde_json::{json, Value};
use std::{
    io::{BufRead, BufReader},
    process::{Child, Command, Stdio},
    sync::{Arc, Mutex},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64
}
fn resources(pid: u32) -> Value {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).unwrap();
    let fields: Vec<_> = stat[stat.rfind(')').unwrap() + 2..]
        .split_whitespace()
        .collect();
    let rollup = std::fs::read_to_string(format!("/proc/{pid}/smaps_rollup")).unwrap();
    let kib = |key: &str| {
        rollup
            .lines()
            .find_map(|line| {
                line.strip_prefix(key)
                    .and_then(|v| v.split_whitespace().next())
                    .and_then(|v| v.parse::<u64>().ok())
            })
            .unwrap()
    };
    json!({"cpuTicks":fields[11].parse::<u64>().unwrap()+fields[12].parse::<u64>().unwrap(),"rssKiB":kib("Rss:"),"pssKiB":kib("Pss:")})
}
fn run_mode(native: bool, node: Arc<dyn Fn() -> Command + Send + Sync>) -> Value {
    let root = tempfile::tempdir().unwrap();
    let child: Arc<Mutex<Option<Child>>> = Arc::new(Mutex::new(None));
    let demand = NodeDemand::new(
        DemandConfig {
            enabled: true,
            idle_timeout: Duration::from_millis(50),
            wait_timeout: Duration::from_secs(3),
        },
        false,
        {
            let child = child.clone();
            Arc::new(move || {
                let mut command = node();
                command
                    .args(["-e", "console.log('READY');setInterval(()=>{},60000)"])
                    .stdout(Stdio::piped());
                let mut process = codevalanche_platform::spawn_background(&mut command).unwrap();
                let mut line = String::new();
                BufReader::new(process.stdout.take().unwrap())
                    .read_line(&mut line)
                    .unwrap();
                assert_eq!(line.trim(), "READY");
                *child.lock().unwrap() = Some(process);
                Ok(())
            })
        },
        {
            let child = child.clone();
            Arc::new(move || {
                if let Some(mut p) = child.lock().unwrap().take() {
                    p.kill().unwrap();
                    p.wait().unwrap();
                }
                Ok(())
            })
        },
    );
    let _closed = super::NodeChildGuard {
        demand: demand.clone(),
        child: child.clone(),
    };
    let lease = demand.acquire().unwrap();
    drop(lease);
    thread::sleep(Duration::from_millis(60));

    let deadline = now() + 60000;
    let doc=ClockDocument::parse(json!({"schema":"codevalanche.automation-clock@1","capturedAtMs":now(),"timeZone":"UTC","scheduledAutomations":1,"pendingWakes":0,"deadlines":[{"id":"future","kind":"schedule","dueAtMs":deadline}]})).unwrap();
    let clock = NativeAutomationClock::new(ClockStore::new(root.path().join("clock.json")), {
        let doc = doc.clone();
        Arc::new(move || Ok(doc.clone()))
    });
    if native {
        clock.refresh().unwrap();
        clock
            .start(
                Arc::downgrade(&demand),
                Duration::from_secs(1),
                Duration::ZERO,
            )
            .unwrap();
        demand.set_observer(Arc::new(|| IdleObservation::Idle));
    } else {
        demand.set_observer(Arc::new(|| IdleObservation::Busy));
    }
    thread::sleep(Duration::from_millis(1100));
    let node_before = resources(child.lock().unwrap().as_ref().unwrap().id());
    let host_before = resources(std::process::id());
    assert_eq!(demand.try_sleep(Instant::now()).unwrap(), native);
    let start = Instant::now();
    let mut samples = Vec::new();
    for _ in 0..10 {
        thread::sleep(Duration::from_secs(1));
        let node = child.lock().unwrap().as_ref().map(|p| resources(p.id()));
        samples.push(json!({"elapsedMs":start.elapsed().as_millis(),"node":node,"native":resources(std::process::id())}));
    }
    let host_after = resources(std::process::id());
    let node_after = child.lock().unwrap().as_ref().map(|p| resources(p.id()));
    demand.stop();
    if let Some(mut p) = child.lock().unwrap().take() {
        p.kill().unwrap();
        p.wait().unwrap();
    }
    json!({"mode":if native{"rust"}else{"node"},"windowMs":start.elapsed().as_millis(),"nodeBefore":node_before,"nodeAfter":node_after,"nativeBefore":host_before,"nativeAfter":host_after,"samples":samples})
}
#[test]
#[ignore = "explicit ten-second-per-mode resource measurement; npm run measure:astra133"]
fn measure_isolated_clock_residency() {
    let node: Arc<dyn Fn() -> Command + Send + Sync> =
        Arc::new(|| Command::new(std::env::var("ASTRA133_NODE").unwrap_or_else(|_| "node".into())));
    let before = run_mode(false, node.clone());
    let after = run_mode(true, node);
    assert!(before["samples"]
        .as_array()
        .unwrap()
        .iter()
        .all(|row| row["node"].is_object()));
    assert!(after["samples"]
        .as_array()
        .unwrap()
        .iter()
        .all(|row| row["node"].is_null()));
    let receipt = json!({"method":"real Node child, production demand/clock, 1.1s warmup then 10s per mode, future term 60s, native poll 1s, idle threshold 50ms; isolated clock collaborators, not full application", "cpuTickHz":100,"before":before,"after":after});
    println!("ASTRA133_RESOURCE={receipt}");
    if let Ok(output) = std::env::var("ASTRA133_MEASUREMENT_OUTPUT") {
        std::fs::write(output, serde_json::to_vec_pretty(&receipt).unwrap()).unwrap();
    }
}
