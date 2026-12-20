//! The app's own process tree and resource measurements for the pressure sampler.
//!
//! * Membership: every process reachable from a root pid (the app itself)
//!   through parent pids, where a child is admitted only when it was created at
//!   or after its parent. Windows and Linux reuse pids, and a parent pid that
//!   now names a newer process is not the parent; the start-time order keeps
//!   such a process out. A grandchild whose parent already exited has no path
//!   to the root and is not listed (the OS no longer says whose it is).
//! * Identity: `(pid, birth)`, where `birth` is the OS start stamp (Windows
//!   FILETIME ticks, Linux clock ticks since boot). A pid alone is never acted
//!   on: [`end_member`] refuses when the start stamp it was given is not the
//!   start stamp of the process that holds that pid now.
//! * Cost: nothing runs on its own. A caller reads [`own_tree`] (or
//!   [`own_forest`]) when someone is looking, and [`CpuSampler`] turns two
//!   reads into CPU percentages.
//! * One owner: this crate is the only place that lists the app's processes
//!   and measures them. The pressure sampler uses these measurements
//!   to rank the heaviest runs in `codevalanche-host-load`.
use std::{
    collections::{HashMap, HashSet, VecDeque},
    io,
    time::{Duration, Instant},
};

#[cfg(target_os = "linux")]
#[path = "linux.rs"]
mod platform;
#[cfg(not(any(windows, target_os = "linux")))]
#[path = "unsupported.rs"]
mod platform;
#[cfg(windows)]
#[path = "windows.rs"]
mod platform;

/// One process, as long as it lives: its pid and its OS start stamp.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Identity {
    pub pid: u32,
    pub birth: u64,
}

/// One row of the OS process list: who it is, who started it, its program.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Entry {
    pub pid: u32,
    pub parent_pid: u32,
    /// The program's file name without `.exe` (`codex`, `llama-server`).
    pub name: String,
}

/// One member of the tree, measured.
#[derive(Clone, Debug, PartialEq)]
pub struct OwnProcess {
    pub identity: Identity,
    /// `None` for the root.
    pub parent_pid: Option<u32>,
    /// 0 for the root, 1 for its children, ...
    pub depth: u32,
    pub name: String,
    /// When it started, in milliseconds since the Unix epoch.
    pub started_at_ms: u64,
    /// Processor time used since it started (user + kernel), in nanoseconds.
    pub cpu_time_ns: u64,
    /// Resident memory (Windows working set, Linux RSS), in bytes.
    pub memory_bytes: u64,
}

/// What [`platform::measure`] reads from one live process.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Measure {
    pub started_at_ms: u64,
    pub cpu_time_ns: u64,
    pub memory_bytes: u64,
}

/// The tree under `root`, measured, root first and every parent before its
/// children. An empty list when the root itself is gone.
pub fn own_tree(root: u32) -> io::Result<Vec<OwnProcess>> {
    own_forest(&[root])
}

/// The trees under several roots, measured, each process once: the first
/// root's tree, then each later root's that is not already in it (a run's
/// helper the app started is in the app's tree; one started by another
/// process is its own tree). A root that is gone adds nothing.
pub fn own_forest(roots: &[u32]) -> io::Result<Vec<OwnProcess>> {
    let entries = platform::entries()?;
    Ok(measure_members(forest(&entries, roots, platform::birth)))
}

/// The OS process list.
pub fn entries() -> io::Result<Vec<Entry>> {
    platform::entries()
}

/// Measures each member; one that exited or whose pid now names another
/// process (its start stamp differs) is left out.
pub fn measure_members(members: Vec<Member>) -> Vec<OwnProcess> {
    members
        .into_iter()
        .filter_map(|member| {
            let measure = platform::measure(member.identity)?;
            Some(OwnProcess {
                identity: member.identity,
                parent_pid: member.parent_pid,
                depth: member.depth,
                name: member.name,
                started_at_ms: measure.started_at_ms,
                cpu_time_ns: measure.cpu_time_ns,
                memory_bytes: measure.memory_bytes,
            })
        })
        .collect()
}

/// A member before it is measured.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Member {
    pub identity: Identity,
    pub parent_pid: Option<u32>,
    pub depth: u32,
    pub name: String,
}

/// The members under `root` in breadth-first order. `birth` reads a live
/// process's start stamp (`None`: gone, or not readable); only the processes
/// whose parent pid names a member are asked. A child created before the
/// member its parent pid names is that pid's earlier owner's child, not this
/// member's, and is left out with everything under it.
pub fn tree(entries: &[Entry], root: u32, birth: impl FnMut(u32) -> Option<u64>) -> Vec<Member> {
    forest(entries, &[root], birth)
}

/// [`tree`] for several roots: each root's members once, in root order. A
/// root already listed under an earlier root stays where it was found (with
/// its parent); a root that is not listed or not readable adds nothing.
pub fn forest(entries: &[Entry], roots: &[u32], mut birth: impl FnMut(u32) -> Option<u64>) -> Vec<Member> {
    let mut children: HashMap<u32, Vec<&Entry>> = HashMap::new();
    let mut by_pid: HashMap<u32, &Entry> = HashMap::new();
    for entry in entries {
        by_pid.insert(entry.pid, entry);
        if entry.pid != entry.parent_pid {
            children.entry(entry.parent_pid).or_default().push(entry);
        }
    }
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for &root in roots {
        if seen.contains(&root) {
            continue;
        }
        let Some(root_entry) = by_pid.get(&root) else { continue };
        let Some(root_birth) = birth(root) else { continue };
        seen.insert(root);
        out.push(Member {
            identity: Identity { pid: root, birth: root_birth },
            parent_pid: None,
            depth: 0,
            name: root_entry.name.clone(),
        });
        grow(&children, &mut seen, &mut out, root, root_birth, &mut birth);
    }
    out
}

fn grow(
    children: &HashMap<u32, Vec<&Entry>>,
    seen: &mut HashSet<u32>,
    out: &mut Vec<Member>,
    root: u32,
    root_birth: u64,
    birth: &mut impl FnMut(u32) -> Option<u64>,
) {
    let mut queue = VecDeque::from([(root, root_birth, 0u32)]);
    while let Some((pid, parent_birth, depth)) = queue.pop_front() {
        for child in children.get(&pid).map(Vec::as_slice).unwrap_or(&[]) {
            if !seen.insert(child.pid) {
                continue;
            }
            let Some(child_birth) = birth(child.pid) else { continue };
            if child_birth < parent_birth {
                continue;
            }
            out.push(Member {
                identity: Identity { pid: child.pid, birth: child_birth },
                parent_pid: Some(pid),
                depth: depth + 1,
                name: child.name.clone(),
            });
            queue.push_back((child.pid, child_birth, depth + 1));
        }
    }
}

/// Model servers the app starts for local models, by program name (with or
/// without `.exe`, any case): `llama-server`, `ollama`, `koboldcpp`...
pub fn is_local_model_server(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    let name = name.strip_suffix(".exe").unwrap_or(&name);
    name.starts_with("llama-")
        || matches!(name, "llama" | "ollama" | "ollama_llama_server" | "koboldcpp" | "whisper-server" | "lms" | "mlx_lm.server")
}

/// Turns successive reads of the same processes into CPU percentages of the
/// whole machine (0 to 100, all cores together, as Task Manager shows them).
/// A process seen for the first time has no percentage yet (`None`).
pub struct CpuSampler {
    cores: f64,
    last: HashMap<Identity, (u64, Instant, Option<f64>)>,
}

/// Two reads closer than this keep the previous percentage: the processor
/// time counters move in steps of about 15 ms on Windows.
const MIN_WINDOW: Duration = Duration::from_millis(250);

impl Default for CpuSampler {
    fn default() -> Self {
        Self::new()
    }
}

impl CpuSampler {
    pub fn new() -> Self {
        Self::with_cores(std::thread::available_parallelism().map_or(1, |n| n.get()))
    }
    pub fn with_cores(cores: usize) -> Self {
        Self { cores: cores.max(1) as f64, last: HashMap::new() }
    }
    /// One percentage per process of `tree`, in its order. Processes that are
    /// no longer in `tree` are forgotten.
    pub fn sample(&mut self, tree: &[OwnProcess], now: Instant) -> Vec<Option<f64>> {
        let mut next = HashMap::with_capacity(tree.len());
        let out = tree
            .iter()
            .map(|process| {
                let entry = match self.last.get(&process.identity) {
                    None => (process.cpu_time_ns, now, None),
                    Some(&(cpu, at, previous)) => {
                        let window = now.saturating_duration_since(at);
                        if window < MIN_WINDOW {
                            (cpu, at, previous)
                        } else {
                            let used = process.cpu_time_ns.saturating_sub(cpu) as f64;
                            let percent = used / (window.as_nanos() as f64 * self.cores) * 100.0;
                            (process.cpu_time_ns, now, Some(percent.clamp(0.0, 100.0)))
                        }
                    }
                };
                next.insert(process.identity, entry);
                entry.2
            })
            .collect();
        self.last = next;
        out
    }
}

/// Why [`end_member`] did not end a process.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EndRefusal {
    /// No process holds that pid any more.
    Gone,
    /// The pid now belongs to a process with another start stamp (pid reuse).
    StartMismatch,
    /// The root itself (the app).
    Root,
    /// The caller's rule keeps it (the bridge, the engine host, the window...).
    Protected,
    /// It runs, but not under the root.
    OutsideTree,
    /// The OS refused.
    Failed,
}

impl EndRefusal {
    /// The code a route answers with.
    pub fn code(self) -> &'static str {
        match self {
            Self::Gone => "process_gone",
            Self::StartMismatch => "process_start_mismatch",
            Self::Root => "process_is_app",
            Self::Protected => "process_protected",
            Self::OutsideTree => "process_outside_tree",
            Self::Failed => "process_end_failed",
        }
    }
}

/// Ends the one process `target` names, when it is a member of the tree under
/// `root`, is not the root, and `protected` does not keep it. Its children
/// are left as they are. The start stamp is checked against the live process
/// first and once more on the handle that ends it, so a pid reused at any
/// moment is refused rather than ended.
pub fn end_member(
    root: u32,
    target: Identity,
    protected: impl Fn(&OwnProcess, &[OwnProcess]) -> bool,
) -> Result<(), EndRefusal> {
    match platform::birth(target.pid) {
        None => return Err(EndRefusal::Gone),
        Some(birth) if birth != target.birth => return Err(EndRefusal::StartMismatch),
        Some(_) => {}
    }
    let tree = own_tree(root).map_err(|_| EndRefusal::Failed)?;
    let Some(member) = tree.iter().find(|p| p.identity == target) else {
        return Err(EndRefusal::OutsideTree);
    };
    if target.pid == root || member.parent_pid.is_none() {
        return Err(EndRefusal::Root);
    }
    if protected(member, &tree) {
        return Err(EndRefusal::Protected);
    }
    platform::terminate(target)
}

/// The start stamp of a live process (`None`: gone, or not readable).
pub fn birth(pid: u32) -> Option<u64> {
    platform::birth(pid)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(pid: u32, parent_pid: u32, name: &str) -> Entry {
        Entry { pid, parent_pid, name: name.into() }
    }

    #[test]
    fn the_tree_follows_parents_and_refuses_a_child_older_than_its_parent() {
        let entries = [
            entry(1, 0, "system"),
            entry(10, 1, "app"),
            entry(11, 10, "helper"),
            entry(12, 11, "codex"),
            // pid 10 was reused: this process is older than the app, so its
            // parent was the pid's earlier owner.
            entry(13, 10, "stale"),
            entry(14, 13, "under-stale"),
            entry(20, 1, "elsewhere"),
        ];
        let births = HashMap::from([(1, 1), (10, 100), (11, 110), (12, 120), (13, 50), (14, 130), (20, 5)]);
        let members = tree(&entries, 10, |pid| births.get(&pid).copied());
        let pids: Vec<(u32, Option<u32>, u32)> = members.iter().map(|m| (m.identity.pid, m.parent_pid, m.depth)).collect();
        assert_eq!(pids, vec![(10, None, 0), (11, Some(10), 1), (12, Some(11), 2)]);
        assert_eq!(members[2].identity.birth, 120);
    }

    #[test]
    fn a_forest_lists_each_process_once_and_checks_every_root() {
        let entries = [
            entry(10, 1, "app"),
            entry(11, 10, "agent-host"),
            entry(12, 11, "codex"),
            // A run helper started outside the app's tree.
            entry(30, 2, "agent-host"),
            entry(31, 30, "claude"),
            entry(32, 30, "stale"),
            // A root that is gone.
            entry(40, 2, "gone"),
        ];
        let births = HashMap::from([(10, 100), (11, 110), (12, 120), (30, 300), (31, 310), (32, 50)]);
        let members = forest(&entries, &[10, 11, 30, 40, 99], |pid| births.get(&pid).copied());
        let pids: Vec<(u32, Option<u32>)> = members.iter().map(|m| (m.identity.pid, m.parent_pid)).collect();
        // 11 stays under the app; 30 is a root of its own; 32 is older than 30.
        assert_eq!(pids, vec![(10, None), (11, Some(10)), (12, Some(11)), (30, None), (31, Some(30))]);
    }

    #[test]
    fn local_model_servers_are_named_once_for_every_reader() {
        for name in ["llama-server", "llama-server.exe", "Ollama.exe", "ollama_llama_server", "koboldcpp", "whisper-server", "lms", "mlx_lm.server"] {
            assert!(is_local_model_server(name), "{name}");
        }
        for name in ["codex", "node", "llamas", "codevalanche-engine-host"] {
            assert!(!is_local_model_server(name), "{name}");
        }
    }

    #[test]
    fn a_gone_root_has_no_tree() {
        assert!(tree(&[entry(10, 1, "app")], 10, |_| None).is_empty());
        assert!(tree(&[entry(11, 10, "child")], 10, |_| Some(1)).is_empty());
    }

    fn process(pid: u32, cpu_time_ns: u64) -> OwnProcess {
        OwnProcess {
            identity: Identity { pid, birth: 7 },
            parent_pid: None,
            depth: 0,
            name: "x".into(),
            started_at_ms: 0,
            cpu_time_ns,
            memory_bytes: 0,
        }
    }

    #[test]
    fn cpu_percent_is_of_the_whole_machine_and_needs_two_reads() {
        let mut sampler = CpuSampler::with_cores(4);
        let start = Instant::now();
        assert_eq!(sampler.sample(&[process(1, 0)], start), vec![None]);
        // One full core for one second on a 4-core machine: 25 %.
        let second = start + Duration::from_secs(1);
        let out = sampler.sample(&[process(1, 1_000_000_000)], second);
        assert!((out[0].unwrap() - 25.0).abs() < 1e-9);
        // Too close to the last read: the last percentage stays.
        let out = sampler.sample(&[process(1, 1_000_000_001)], second + Duration::from_millis(10));
        assert!((out[0].unwrap() - 25.0).abs() < 1e-9);
        // A process that left is forgotten; when it comes back it starts over.
        assert_eq!(sampler.sample(&[], second + Duration::from_secs(2)), Vec::<Option<f64>>::new());
        assert_eq!(sampler.sample(&[process(1, 5)], second + Duration::from_secs(3)), vec![None]);
    }

    #[test]
    fn a_reused_pid_is_a_new_process_for_the_sampler() {
        let mut sampler = CpuSampler::with_cores(1);
        let start = Instant::now();
        sampler.sample(&[process(1, 0)], start);
        let mut reborn = process(1, 900_000_000);
        reborn.identity.birth = 8;
        assert_eq!(sampler.sample(&[reborn], start + Duration::from_secs(1)), vec![None]);
    }
}
