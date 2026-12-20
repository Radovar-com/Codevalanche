//! From raw readings to a `HostLoadSnapshot`: deltas between samples, the
//! four signals' hysteresis, the drives Codevalanche uses, the heaviest runs.
use std::collections::HashMap;
use std::path::Path;

use crate::attribution::{self, Measured, RunRoot};
use crate::pressure::{self, Hysteresis};
use crate::snapshot::{Cpu, Drive, HostLoadSnapshot, Level, Memory, Pressure, HOST_LOAD_SNAPSHOT_VERSION};

/// One volume as the probe read it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VolumeReading {
    /// `C:\` (or a mounted folder's path, ending in `\`).
    pub mount: String,
    pub free_bytes: u64,
    pub total_bytes: u64,
}

/// One physical disk's activity since the previous reading.
#[derive(Clone, Debug, PartialEq)]
pub struct DiskActivity {
    /// The drive letters on it (`['C', 'D']`).
    pub letters: Vec<char>,
    pub active_percent: f64,
}

/// Everything the probe read in one sample.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct RawSample {
    /// Cumulative idle and total (kernel + user) processor time, 100 ns.
    pub cpu_idle: u64,
    pub cpu_total: u64,
    pub memory: Memory,
    pub volumes: Vec<VolumeReading>,
    /// The mounts of the paths Codevalanche uses (resolved by the probe).
    pub used_mounts: Vec<String>,
    /// `None` until the disk counters have two readings.
    pub disks: Option<Vec<DiskActivity>>,
    /// The app's and the runs' processes, measured by the one reader.
    pub processes: Vec<Measured>,
}

/// The state kept between samples while someone watches.
pub struct Model {
    host_name: String,
    app_pid: u32,
    previous: Option<(u64, u64)>,
    cpu: Hysteresis,
    memory: Hysteresis,
    disk: Hysteresis,
    io: Hysteresis,
    drives: HashMap<String, Hysteresis>,
}

fn same_mount(a: &str, b: &str) -> bool {
    let trim = |s: &str| s.trim_end_matches(['\\', '/']).to_ascii_lowercase();
    trim(a) == trim(b)
}

fn letter(mount: &str) -> Option<char> {
    let mut chars = mount.chars();
    let first = chars.next()?.to_ascii_uppercase();
    (first.is_ascii_alphabetic() && chars.next() == Some(':')).then_some(first)
}

impl Model {
    pub fn new(host_name: String, app_pid: u32) -> Self {
        Self {
            host_name,
            app_pid,
            previous: None,
            cpu: Hysteresis::new(pressure::CPU_HOLD_UP_MS, pressure::CPU_HOLD_DOWN_MS),
            memory: Hysteresis::new(pressure::MEMORY_HOLD_UP_MS, pressure::MEMORY_HOLD_DOWN_MS),
            disk: Hysteresis::new(pressure::DISK_HOLD_UP_MS, pressure::DISK_HOLD_DOWN_MS),
            io: Hysteresis::new(pressure::IO_HOLD_UP_MS, pressure::IO_HOLD_DOWN_MS),
            drives: HashMap::new(),
        }
    }

    /// The first sample only sets the baseline (`None`): a share needs two.
    pub fn ingest(&mut self, now_ms: i64, raw: RawSample, roots: &[RunRoot]) -> Option<HostLoadSnapshot> {
        let previous = self.previous.replace((raw.cpu_idle, raw.cpu_total));
        let (then_idle, then_total) = previous?;
        let total = raw.cpu_total.saturating_sub(then_total);
        let idle = raw.cpu_idle.saturating_sub(then_idle).min(total);
        let used_percent = if total == 0 { 0.0 } else { ((total - idle) as f64 * 1000.0 / total as f64).round() / 10.0 };
        let (enter, stay) = pressure::cpu_levels(used_percent);
        let cpu = self.cpu.update(now_ms, enter, stay);

        let (enter, stay) = pressure::memory_levels(raw.memory.available_bytes, raw.memory.total_bytes, raw.memory.commit_percent);
        let memory = self.memory.update(now_ms, enter, stay);

        let mut drives = Vec::new();
        let mut worst_enter = Level::None;
        let mut worst_stay = Level::None;
        for volume in &raw.volumes {
            let used = raw.used_mounts.iter().any(|m| same_mount(m, &volume.mount));
            let (enter, stay) = pressure::disk_levels(volume.free_bytes, volume.total_bytes);
            let level = self
                .drives
                .entry(volume.mount.to_ascii_lowercase())
                .or_insert_with(|| Hysteresis::new(pressure::DISK_HOLD_UP_MS, pressure::DISK_HOLD_DOWN_MS))
                .update(now_ms, enter, stay)
                .level;
            if used {
                worst_enter = worst_enter.max(enter);
                worst_stay = worst_stay.max(stay);
            }
            drives.push(Drive {
                mount: volume.mount.clone(),
                free_bytes: volume.free_bytes,
                total_bytes: volume.total_bytes,
                used_by_codevalanche: used,
                level,
            });
        }
        let disk = self.disk.update(now_ms, worst_enter, worst_stay);

        let io = match &raw.disks {
            Some(disks) => {
                let used_letters: Vec<char> = raw.used_mounts.iter().filter_map(|m| letter(m)).collect();
                let ours: Vec<&DiskActivity> = disks.iter().filter(|d| d.letters.iter().any(|l| used_letters.contains(l))).collect();
                let pool: Vec<&DiskActivity> = if ours.is_empty() { disks.iter().collect() } else { ours };
                let busiest = pool.iter().map(|d| d.active_percent).fold(0.0f64, f64::max);
                let (enter, stay) = pressure::io_levels(busiest);
                self.io.update(now_ms, enter, stay)
            }
            None => self.io.signal(),
        };

        let groups = attribution::group(&raw.processes, roots, self.app_pid);
        let heaviest = attribution::heaviest(groups, &raw.processes);

        let overall = [memory.level, cpu.level, disk.level, io.level].into_iter().max().unwrap_or_default();
        Some(HostLoadSnapshot {
            v: HOST_LOAD_SNAPSHOT_VERSION,
            sampled_at: now_ms,
            host_name: self.host_name.clone(),
            pressure: Pressure { overall, memory, cpu, disk, io },
            cpu: Cpu { used_percent },
            memory: raw.memory,
            drives,
            heaviest,
        })
    }
}

/// The volume (`C:\`) a path lives on, as text: the probe's resolver when
/// it has one, else the path's drive prefix.
pub fn mount_of_prefix(path: &Path) -> Option<String> {
    let text = path.to_string_lossy();
    letter(&text).map(|l| format!("{l}:\\"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::snapshot::RunKind;
    use codevalanche_own_processes::{Identity, OwnProcess};

    const GB: u64 = 1024 * 1024 * 1024;

    fn raw(idle: u64, total: u64) -> RawSample {
        RawSample {
            cpu_idle: idle,
            cpu_total: total,
            memory: Memory { available_bytes: 8 * GB, total_bytes: 16 * GB, commit_percent: Some(40.0) },
            volumes: vec![
                VolumeReading { mount: "C:\\".into(), free_bytes: 200 * GB, total_bytes: 500 * GB },
                VolumeReading { mount: "E:\\".into(), free_bytes: 3 * GB, total_bytes: 2000 * GB },
            ],
            used_mounts: vec!["c:\\".into()],
            disks: Some(vec![
                DiskActivity { letters: vec!['C'], active_percent: 10.0 },
                DiskActivity { letters: vec!['E'], active_percent: 100.0 },
            ]),
            ..RawSample::default()
        }
    }

    #[test]
    fn the_first_sample_is_only_a_baseline() {
        let mut model = Model::new("pc".into(), 1);
        assert!(model.ingest(0, raw(0, 0), &[]).is_none());
        let snapshot = model.ingest(2_000, raw(500, 1_000), &[]).unwrap();
        assert_eq!(snapshot.cpu.used_percent, 50.0);
        assert_eq!(snapshot.host_name, "pc");
        assert_eq!(snapshot.v, 1);
    }

    #[test]
    fn only_the_drives_codevalanche_uses_count_for_disk_and_io() {
        let mut model = Model::new("pc".into(), 1);
        model.ingest(0, raw(0, 0), &[]);
        let mut last = None;
        for t in 1..=20 {
            last = model.ingest(t * 2_000, raw(t as u64 * 500, t as u64 * 1_000), &[]);
        }
        let snapshot = last.unwrap();
        // E: is nearly full and 100% busy, but Codevalanche uses only C:.
        assert_eq!(snapshot.pressure.disk.level, Level::None);
        assert_eq!(snapshot.pressure.io.level, Level::None);
        assert_eq!(snapshot.drives[1].level, Level::Severe);
        assert!(!snapshot.drives[1].used_by_codevalanche);
        assert!(snapshot.drives[0].used_by_codevalanche);
        assert_eq!(snapshot.pressure.overall, Level::None);
    }

    #[test]
    fn a_full_used_drive_and_a_busy_processor_raise_overall() {
        let mut model = Model::new("pc".into(), 1);
        let busy = |t: u64| {
            let mut r = raw(t * 10, t * 1_000);
            r.used_mounts = vec!["E:\\".into()];
            r
        };
        model.ingest(0, busy(0), &[]);
        let mut last = None;
        for t in 1..=10u64 {
            last = model.ingest(t as i64 * 2_000, busy(t), &[]);
        }
        let snapshot = last.unwrap();
        assert_eq!(snapshot.cpu.used_percent, 99.0);
        assert_eq!(snapshot.pressure.cpu.level, Level::Severe);
        assert_eq!(snapshot.pressure.disk.level, Level::Severe);
        assert_eq!(snapshot.pressure.io.level, Level::Severe);
        assert_eq!(snapshot.pressure.overall, Level::Severe);
        assert!(snapshot.pressure.cpu.since.is_some());
    }

    #[test]
    fn the_heaviest_run_carries_its_ids_for_the_existing_stop() {
        let mut model = Model::new("pc".into(), 1);
        let process = |pid: u32, parent_pid: Option<u32>, name: &str, cpu_percent: Option<f64>| Measured {
            process: OwnProcess {
                identity: Identity { pid, birth: 5 },
                parent_pid,
                depth: u32::from(parent_pid.is_some()),
                name: name.into(),
                started_at_ms: 0,
                cpu_time_ns: 0,
                memory_bytes: 7,
            },
            cpu_percent,
        };
        let with_run = |cpu: u64, share: Option<f64>| RawSample {
            processes: vec![process(1, None, "app", Some(1.0)), process(9, Some(1), "helper", share)],
            ..raw(cpu, cpu * 2)
        };
        let roots = [RunRoot {
            pid: 9,
            birth: Some(5),
            run_id: Some("run_1".into()),
            conversation_id: Some("conv_1".into()),
            kind: RunKind::Agent,
            title: Some("Refactor".into()),
        }];
        model.ingest(0, with_run(0, None), &roots);
        let snapshot = model.ingest(1_000, with_run(10_000_000, Some(12.5)), &roots).unwrap();
        // The run's tree used 12.5% of the machine; the app itself is no run.
        assert_eq!(snapshot.heaviest.len(), 1);
        assert_eq!(snapshot.heaviest[0].cpu_percent, 12.5);
        assert_eq!(snapshot.heaviest[0].run_id.as_deref(), Some("run_1"));
        assert_eq!(snapshot.heaviest[0].label, "Refactor");
    }

    #[test]
    fn a_mount_is_found_from_a_path() {
        assert_eq!(mount_of_prefix(Path::new("e:\\work\\x")).as_deref(), Some("E:\\"));
        assert_eq!(mount_of_prefix(Path::new("relative")), None);
    }
}
