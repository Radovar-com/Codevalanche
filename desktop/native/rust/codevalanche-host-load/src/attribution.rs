//! Which processes belong to which run, and the heaviest runs.
//!
//! A run is registered with the pid of the process the app started for it
//! (the contained agent helper) and that process's start stamp. Its load is
//! the sum over its process tree. The tree and every measurement come from
//! `codevalanche-own-processes`, which already leaves out a "child"
//! created before its parent (its parent pid was reused). Here a root whose
//! start stamp is not the registered one is not the run (its pid was reused).
//! Local models the app started (its own descendants with a model-server
//! name) count as their own entry. Pure: the probe hands in measured
//! processes, this hands back the ranked runs.
use std::collections::{HashMap, HashSet};

pub use codevalanche_own_processes::OwnProcess;
use codevalanche_own_processes::{is_local_model_server, CpuSampler};

use crate::snapshot::{HeavyRun, RunKind, HEAVIEST_MAX};

/// One process of the app's or a run's tree, measured, with its CPU share
/// of the whole machine since the previous read (`None` when first seen).
#[derive(Clone, Debug, PartialEq)]
pub struct Measured {
    pub process: OwnProcess,
    pub cpu_percent: Option<f64>,
}

/// What the registry knows of one run.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RunRoot {
    pub pid: u32,
    /// The start stamp read at registration; `None` when it could not be read.
    pub birth: Option<u64>,
    pub run_id: Option<String>,
    pub conversation_id: Option<String>,
    pub kind: RunKind,
    /// The conversation's title, when it has one.
    pub title: Option<String>,
}

/// Console hosts Windows attaches to a console child: never the agent's name.
const NOT_A_NAME: &[&str] = &["conhost", "openconsole"];

pub fn stem(name: &str) -> String {
    let lower = name.to_ascii_lowercase();
    lower.strip_suffix(".exe").map(str::to_owned).unwrap_or(lower)
}

/// The roots to read: the app first, then every registered run's helper.
pub fn forest_roots(roots: &[RunRoot], app_pid: u32) -> Vec<u32> {
    std::iter::once(app_pid).chain(roots.iter().map(|r| r.pid)).collect()
}

/// One read of the app's and the runs' trees through the one reader, with
/// CPU shares from `sampler` (kept between reads while someone watches).
pub fn read(sampler: &mut CpuSampler, roots: &[RunRoot], app_pid: u32) -> Vec<Measured> {
    let Ok(processes) = codevalanche_own_processes::own_forest(&forest_roots(roots, app_pid)) else { return Vec::new() };
    let cpu = sampler.sample(&processes, std::time::Instant::now());
    processes.into_iter().zip(cpu).map(|(process, cpu_percent)| Measured { process, cpu_percent }).collect()
}

fn children(processes: &[Measured]) -> HashMap<u32, Vec<u32>> {
    let mut map: HashMap<u32, Vec<u32>> = HashMap::new();
    for m in processes {
        if let Some(parent) = m.process.parent_pid {
            map.entry(parent).or_default().push(m.process.identity.pid);
        }
    }
    map
}

fn subtree(map: &HashMap<u32, Vec<u32>>, root: u32, stop: &HashSet<u32>, out: &mut Vec<u32>) {
    let mut stack = vec![root];
    let mut seen = HashSet::new();
    while let Some(pid) = stack.pop() {
        if !seen.insert(pid) {
            continue;
        }
        out.push(pid);
        for child in map.get(&pid).into_iter().flatten() {
            if !stop.contains(child) {
                stack.push(*child);
            }
        }
    }
}

/// The runs and local models, each with the pids of its tree.
#[derive(Clone, Debug, PartialEq)]
pub struct Group {
    pub run: HeavyRun,
    pub pids: Vec<u32>,
}

/// The groups: the registered runs whose root is the same process as at
/// registration, then the app's local-model servers outside any run.
pub fn group(processes: &[Measured], roots: &[RunRoot], app_pid: u32) -> Vec<Group> {
    let by_pid: HashMap<u32, &OwnProcess> = processes.iter().map(|m| (m.process.identity.pid, &m.process)).collect();
    let map = children(processes);
    let live_roots: Vec<&RunRoot> = roots
        .iter()
        .filter(|root| match (by_pid.get(&root.pid), root.birth) {
            (Some(now), Some(then)) => now.identity.birth == then,
            (Some(_), None) => true,
            (None, _) => false,
        })
        .collect();
    let stops: HashSet<u32> = live_roots.iter().map(|r| r.pid).collect();
    let mut groups = Vec::new();
    for root in &live_roots {
        let mut pids = Vec::new();
        let others: HashSet<u32> = stops.iter().copied().filter(|p| *p != root.pid).collect();
        subtree(&map, root.pid, &others, &mut pids);
        let label = root.title.clone().filter(|t| !t.trim().is_empty()).unwrap_or_else(|| agent_name(&map, &by_pid, root.pid));
        groups.push(Group {
            run: HeavyRun {
                conversation_id: root.conversation_id.clone(),
                run_id: root.run_id.clone(),
                kind: root.kind,
                label,
                cpu_percent: 0.0,
                memory_bytes: 0,
            },
            pids,
        });
    }
    // The app's own descendants outside any run: local-model servers.
    let mut descendants = Vec::new();
    subtree(&map, app_pid, &stops, &mut descendants);
    let mut taken: HashSet<u32> = HashSet::new();
    for pid in descendants {
        if pid == app_pid || taken.contains(&pid) {
            continue;
        }
        let Some(process) = by_pid.get(&pid) else { continue };
        if !is_local_model_server(&process.name) {
            continue;
        }
        let mut pids = Vec::new();
        subtree(&map, pid, &stops, &mut pids);
        taken.extend(pids.iter().copied());
        groups.push(Group {
            run: HeavyRun {
                conversation_id: None,
                run_id: None,
                kind: RunKind::LocalModel,
                label: stem(&process.name),
                cpu_percent: 0.0,
                memory_bytes: 0,
            },
            pids,
        });
    }
    groups
}

/// The agent's name when the conversation has no title yet: the program the
/// helper started (`codex`, `claude`), else the helper's own.
fn agent_name(map: &HashMap<u32, Vec<u32>>, by_pid: &HashMap<u32, &OwnProcess>, root: u32) -> String {
    let child = map
        .get(&root)
        .into_iter()
        .flatten()
        .filter_map(|pid| by_pid.get(pid).map(|p| stem(&p.name)))
        .find(|n| !NOT_A_NAME.contains(&n.as_str()));
    child.or_else(|| by_pid.get(&root).map(|p| stem(&p.name))).unwrap_or_default()
}

/// Rank the groups: CPU share of the whole machine since the previous read,
/// then memory; at most three. A process first seen now adds no CPU (its
/// share is not known yet) but adds its memory.
pub fn heaviest(groups: Vec<Group>, processes: &[Measured]) -> Vec<HeavyRun> {
    let by_pid: HashMap<u32, &Measured> = processes.iter().map(|m| (m.process.identity.pid, m)).collect();
    let mut runs: Vec<HeavyRun> = groups
        .into_iter()
        .map(|mut group| {
            let mut cpu = 0.0f64;
            let mut memory = 0u64;
            for pid in &group.pids {
                let Some(m) = by_pid.get(pid) else { continue };
                memory = memory.saturating_add(m.process.memory_bytes);
                cpu += m.cpu_percent.unwrap_or(0.0);
            }
            group.run.cpu_percent = (cpu.clamp(0.0, 100.0) * 10.0).round() / 10.0;
            group.run.memory_bytes = memory;
            group.run
        })
        .collect();
    runs.sort_by(|a, b| b.cpu_percent.total_cmp(&a.cpu_percent).then(b.memory_bytes.cmp(&a.memory_bytes)));
    runs.truncate(HEAVIEST_MAX);
    runs
}

#[cfg(test)]
mod tests {
    use super::*;
    use codevalanche_own_processes::{Entry, Identity};

    fn entry(pid: u32, parent_pid: u32, name: &str) -> Entry {
        Entry { pid, parent_pid, name: name.into() }
    }
    fn root(pid: u32, birth: u64, run: &str, title: Option<&str>) -> RunRoot {
        RunRoot {
            pid,
            birth: Some(birth),
            run_id: Some(run.into()),
            conversation_id: Some(format!("c-{run}")),
            kind: RunKind::Agent,
            title: title.map(str::to_owned),
        }
    }

    /// app 1 -> helper 10 -> codex 11 -> node 12; app 1 -> helper 20 -> claude 21;
    /// app 1 -> engine 30 -> llama-server 31; 40 is unrelated.
    fn table() -> Vec<Entry> {
        vec![
            entry(1, 0, "codevalanche"),
            entry(10, 1, "codevalanche-agent-process-host"),
            entry(11, 10, "codex"),
            entry(12, 11, "node"),
            entry(13, 10, "conhost"),
            entry(20, 1, "codevalanche-agent-process-host"),
            entry(21, 20, "claude"),
            entry(30, 1, "codevalanche-engine-host"),
            entry(31, 30, "llama-server"),
            entry(40, 7, "chrome"),
        ]
    }

    /// The forest the one reader builds from `table`, measured with the given
    /// (birth, cpu %, memory) per pid.
    fn measured(table: &[Entry], roots: &[RunRoot], values: &[(u32, u64, Option<f64>, u64)]) -> Vec<Measured> {
        let births: HashMap<u32, u64> = values.iter().map(|v| (v.0, v.1)).collect();
        let members = codevalanche_own_processes::forest(table, &forest_roots(roots, 1), |pid| births.get(&pid).copied());
        members
            .into_iter()
            .filter_map(|m| {
                let v = values.iter().find(|v| v.0 == m.identity.pid)?;
                Some(Measured {
                    process: OwnProcess {
                        identity: Identity { pid: m.identity.pid, birth: m.identity.birth },
                        parent_pid: m.parent_pid,
                        depth: m.depth,
                        name: m.name,
                        started_at_ms: 0,
                        cpu_time_ns: 0,
                        memory_bytes: v.3,
                    },
                    cpu_percent: v.2,
                })
            })
            .collect()
    }

    #[test]
    fn the_app_is_read_first_then_every_run() {
        assert_eq!(forest_roots(&[root(10, 100, "r1", None), root(77, 1, "r2", None)], 1), [1, 10, 77]);
    }

    #[test]
    fn a_runs_tree_is_summed_and_ranked_with_its_title() {
        let values = [
            (1, 50, Some(0.0), 0),
            (10, 100, Some(0.0), 10),
            (11, 101, Some(0.1), 100),
            (12, 102, Some(0.1), 1_000),
            (13, 101, None, 5),
            (20, 100, None, 50),
            (21, 101, Some(0.05), 70),
            (30, 100, None, 1),
            (31, 101, Some(1.0), 9_000),
        ];
        let roots = [root(10, 100, "r1", Some("Fix the login")), root(20, 100, "r2", None)];
        let processes = measured(&table(), &roots, &values);
        let runs = heaviest(group(&processes, &roots, 1), &processes);
        assert_eq!(runs.len(), 3);
        assert_eq!((runs[0].kind, runs[0].label.as_str()), (RunKind::LocalModel, "llama-server"));
        assert_eq!(runs[0].cpu_percent, 1.0);
        assert_eq!(runs[1].label, "Fix the login");
        assert_eq!(runs[1].run_id.as_deref(), Some("r1"));
        assert_eq!(runs[1].conversation_id.as_deref(), Some("c-r1"));
        assert_eq!(runs[1].memory_bytes, 10 + 100 + 1_000 + 5);
        assert_eq!(runs[1].cpu_percent, 0.2);
        // No title yet: the agent's program names it, never an id.
        assert_eq!(runs[2].label, "claude");
    }

    #[test]
    fn a_reused_pid_is_not_the_run() {
        let values = [(1, 50, None, 0), (10, 999, None, 10), (11, 1_000, None, 10)];
        let roots = [root(10, 100, "r1", None)];
        let processes = measured(&table(), &roots, &values);
        assert!(group(&processes, &roots, 1).iter().all(|g| g.run.run_id.is_none()));
    }

    #[test]
    fn a_child_older_than_its_parent_is_not_its_child() {
        // 12's parent pid 11 was reused by a newer process.
        let values = [(1, 50, None, 0), (10, 100, None, 1), (11, 500, None, 1), (12, 200, None, 1_000)];
        let roots = [root(10, 100, "r1", None)];
        let processes = measured(&table(), &roots, &values);
        let groups = group(&processes, &roots, 1);
        let run = groups.iter().find(|g| g.run.run_id.as_deref() == Some("r1")).unwrap();
        assert!(!run.pids.contains(&12));
    }

    #[test]
    fn a_run_started_outside_the_apps_tree_is_still_its_run() {
        let mut table = table();
        table.push(entry(50, 7, "codevalanche-agent-process-host"));
        table.push(entry(51, 50, "codex"));
        let values = [(1, 50, None, 0), (50, 60, Some(3.0), 5), (51, 61, Some(4.0), 6)];
        let roots = [root(50, 60, "r9", None)];
        let processes = measured(&table, &roots, &values);
        let runs = heaviest(group(&processes, &roots, 1), &processes);
        assert_eq!((runs[0].label.as_str(), runs[0].cpu_percent, runs[0].memory_bytes), ("codex", 7.0, 11));
    }

    #[test]
    fn a_new_process_adds_memory_but_no_unknown_cpu_and_at_most_three_are_kept() {
        let mut table = table();
        let mut roots = Vec::new();
        let mut values = vec![(1, 0, None, 0)];
        for i in 0..5u32 {
            table.push(entry(100 + i, 1, "codevalanche-agent-process-host"));
            roots.push(root(100 + i, 1, &format!("r{i}"), Some("t")));
            values.push((100 + i, 1, None, u64::from(i)));
        }
        let processes = measured(&table, &roots, &values);
        let runs = heaviest(group(&processes, &roots, 1), &processes);
        assert_eq!(runs.len(), 3);
        assert!(runs.iter().all(|r| r.cpu_percent == 0.0));
        assert_eq!(runs.iter().map(|r| r.memory_bytes).collect::<Vec<_>>(), [4, 3, 2]);
    }
}
