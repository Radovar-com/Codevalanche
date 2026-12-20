//! `HostLoadSnapshot` v1, the shared contract (BRIEF-RESURSE.md): JSON with
//! camelCase keys, read by the Studio (Tauri event), phones and other PCs
//! (the bridge's signed read).
use serde::{Deserialize, Serialize};

/// The contract's version (`v`).
pub const HOST_LOAD_SNAPSHOT_VERSION: u32 = 1;
/// At most this many runs in `heaviest`.
pub const HEAVIEST_MAX: usize = 3;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Level {
    #[default]
    None,
    Elevated,
    Severe,
}

/// A level and since when (ms epoch) it holds; `since` is `None` for `none`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Signal {
    pub level: Level,
    pub since: Option<i64>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Pressure {
    /// The worst of the four.
    pub overall: Level,
    pub memory: Signal,
    pub cpu: Signal,
    pub disk: Signal,
    pub io: Signal,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Cpu {
    /// 0-100, the whole machine.
    pub used_percent: f64,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Memory {
    pub available_bytes: u64,
    pub total_bytes: u64,
    pub commit_percent: Option<f64>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Drive {
    /// The volume's root as Windows names it (`C:\`).
    pub mount: String,
    pub free_bytes: u64,
    pub total_bytes: u64,
    pub used_by_codevalanche: bool,
    pub level: Level,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RunKind {
    #[default]
    Agent,
    Cli,
    LocalModel,
    Other,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeavyRun {
    pub conversation_id: Option<String>,
    /// The run that started the process: the one the existing Stop takes.
    pub run_id: Option<String>,
    pub kind: RunKind,
    /// A name to show (the conversation's title or the agent's name), never an id.
    pub label: String,
    /// Share of the WHOLE machine, 0-100 (the scale of `cpu.usedPercent`).
    pub cpu_percent: f64,
    /// Private bytes of the run's process tree.
    pub memory_bytes: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostLoadSnapshot {
    pub v: u32,
    pub sampled_at: i64,
    pub host_name: String,
    pub pressure: Pressure,
    pub cpu: Cpu,
    pub memory: Memory,
    pub drives: Vec<Drive>,
    pub heaviest: Vec<HeavyRun>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_snapshot_serializes_with_the_contract_keys() {
        let snapshot = HostLoadSnapshot {
            v: HOST_LOAD_SNAPSHOT_VERSION,
            sampled_at: 5,
            host_name: "pc".into(),
            pressure: Pressure { overall: Level::Elevated, cpu: Signal { level: Level::Elevated, since: Some(4) }, ..Pressure::default() },
            cpu: Cpu { used_percent: 93.5 },
            memory: Memory { available_bytes: 1, total_bytes: 2, commit_percent: None },
            drives: vec![Drive { mount: "C:\\".into(), free_bytes: 1, total_bytes: 2, used_by_codevalanche: true, level: Level::Severe }],
            heaviest: vec![HeavyRun { conversation_id: Some("c".into()), run_id: None, kind: RunKind::LocalModel, label: "Fix".into(), cpu_percent: 1.0, memory_bytes: 3 }],
        };
        let value = serde_json::to_value(&snapshot).unwrap();
        assert_eq!(
            value,
            serde_json::json!({
                "v": 1, "sampledAt": 5, "hostName": "pc",
                "pressure": {
                    "overall": "elevated",
                    "memory": {"level": "none", "since": null},
                    "cpu": {"level": "elevated", "since": 4},
                    "disk": {"level": "none", "since": null},
                    "io": {"level": "none", "since": null}
                },
                "cpu": {"usedPercent": 93.5},
                "memory": {"availableBytes": 1, "totalBytes": 2, "commitPercent": null},
                "drives": [{"mount": "C:\\", "freeBytes": 1, "totalBytes": 2, "usedByCodevalanche": true, "level": "severe"}],
                "heaviest": [{"conversationId": "c", "runId": null, "kind": "localModel", "label": "Fix", "cpuPercent": 1.0, "memoryBytes": 3}]
            })
        );
    }
}
