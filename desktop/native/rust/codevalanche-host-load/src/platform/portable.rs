//! Outside Windows: processor and memory from `/proc` where it exists (Linux),
//! and the runs' processes through `codevalanche-own-processes` (Linux reads
//! `/proc`; elsewhere it lists none). Drives and disk activity are not read
//! here yet: the snapshot says so by listing none.
use std::path::PathBuf;

use codevalanche_own_processes::CpuSampler;

use crate::attribution::{self, RunRoot};
use crate::model::RawSample;
use crate::sampler::Probe;
use crate::snapshot::Memory;

pub struct PortableProbe {
    app_pid: u32,
    processes: CpuSampler,
}

impl PortableProbe {
    pub fn new() -> Self {
        Self { app_pid: std::process::id(), processes: CpuSampler::new() }
    }
}

impl Default for PortableProbe {
    fn default() -> Self {
        Self::new()
    }
}

fn cpu() -> (u64, u64) {
    let Ok(text) = std::fs::read_to_string("/proc/stat") else { return (0, 0) };
    let Some(line) = text.lines().find(|l| l.starts_with("cpu ")) else { return (0, 0) };
    let fields: Vec<u64> = line.split_whitespace().skip(1).filter_map(|f| f.parse().ok()).collect();
    let total: u64 = fields.iter().sum();
    let idle = fields.get(3).copied().unwrap_or(0) + fields.get(4).copied().unwrap_or(0);
    (idle, total)
}

fn memory() -> Memory {
    let Ok(text) = std::fs::read_to_string("/proc/meminfo") else { return Memory::default() };
    let field = |name: &str| {
        text.lines()
            .find(|l| l.starts_with(name))
            .and_then(|l| l.split_whitespace().nth(1))
            .and_then(|v| v.parse::<u64>().ok())
            .map(|kb| kb * 1024)
    };
    let commit = match (field("Committed_AS:"), field("CommitLimit:")) {
        (Some(used), Some(limit)) if limit > 0 => Some(((used as f64 * 1000.0) / limit as f64).round() / 10.0),
        _ => None,
    };
    Memory { available_bytes: field("MemAvailable:").unwrap_or(0), total_bytes: field("MemTotal:").unwrap_or(0), commit_percent: commit }
}

impl Probe for PortableProbe {
    fn sample(&mut self, roots: &[RunRoot], _used_paths: &[PathBuf]) -> RawSample {
        let (cpu_idle, cpu_total) = cpu();
        let processes = attribution::read(&mut self.processes, roots, self.app_pid);
        RawSample {
            cpu_idle,
            cpu_total,
            memory: memory(),
            processes,
            ..RawSample::default()
        }
    }
}
