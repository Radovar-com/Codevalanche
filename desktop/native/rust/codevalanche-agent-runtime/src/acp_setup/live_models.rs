//! The model lists of the connected agents stay current by themselves.
//!
//! An agent's list used to be written once, when the person connected it, so a
//! model launched later stayed invisible until they connected it again. Reading
//! the models answer now also looks at how old each list is. An old one is
//! asked again from the person's own signed-in program, in the background, with
//! the setup check (`initialize` and `session/new`, never a prompt). What the
//! subscription offers today is what the picker shows.
//!
//! The list already saved stays until a newer one arrives: offline, signed out
//! or a program that does not start changes nothing, and neither does an answer
//! without models or without the sign-in the person has.
use super::flow::{self, Dependencies, Fail};
use crate::acp_connections::{inventory::{self, ConfiguredAcpSource}, levels, policy, store, writer};
use codevalanche_ai_connections::feed::{AcpAgents, AcpSource};
use serde_json::Value;
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

/// How long a list is taken as it is.
pub const MAX_AGE: Duration = Duration::from_secs(60 * 60);
/// How long an agent that did not answer is left alone.
pub const RETRY: Duration = Duration::from_secs(15 * 60);

fn ms(time: SystemTime) -> u64 {
    time.duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

/// A ready connection whose list is old, or older than the program itself (the
/// person's `agy` updates on its own), or was saved before the reasoning levels
/// of its models were read. A command the person typed is not started
/// unasked, and a key-bound connection has no check without its key.
pub fn due(row: &Value, now: SystemTime) -> bool {
    let agent_id = row["agentId"].as_str().unwrap_or_default();
    if row["state"] != "initialized"
        || row["enabledForNewRuns"] != true
        || row["probe"]["sessionCreated"] != true
        || row["launch"]["credentialConnectionId"].is_string()
        || !(agent_id.starts_with("dedicated:") || agent_id.starts_with("registry:"))
    {
        return false;
    }
    let (now, observed) = (ms(now), row["probe"]["observedAt"].as_u64().unwrap_or(0));
    let changed = row["launch"]["command"]
        .as_str()
        .and_then(|command| std::fs::metadata(command).ok()?.modified().ok())
        .map_or(0, ms);
    let unread = match policy::external_agent_route(agent_id).protocol {
        "acp" => levels::unread(&row["probe"], agent_id.starts_with("dedicated:")),
        "opencode_http" => row["probe"].get(levels::KEY).is_none(),
        _ => false,
    };
    unread || now.abs_diff(observed) >= MAX_AGE.as_millis() as u64 || (observed < changed && changed <= now)
}

/// Asks one agent again and saves what it answered.
pub fn refresh(root: &Path, row: &Value, deps: &dyn Dependencies) -> Result<(), Fail> {
    let agent_id = row["agentId"].as_str().unwrap_or_default();
    let connection_id = row["connectionId"].as_str().unwrap_or_default();
    let installation = &row["installation"];
    if !policy::installed_artifact_allowed(agent_id, installation.as_object().map(|_| installation))
    {
        return Err("acp_publisher_checksum_required".into());
    }
    let home = root.join("acp-homes").join(connection_id);
    let pinned = row["launch"]["dedicatedAgent"]
        .is_string()
        .then_some(installation);
    let answer = deps.probe(&row["launch"], &home, None, pinned);
    // Removed while it was asked: its program may have written its sign-in again, or
    // held it open when the folder was removed.
    if matches!(store::get(root, connection_id), Ok(None)) {
        let _ = std::fs::remove_dir_all(&home);
        return Err("acp_configuration_changed".into());
    }
    let mut probe = answer?;
    if probe["sessionCreated"] != true
        || (row["probe"]["nativeAuthenticated"] == true && probe["nativeAuthenticated"] != true)
    {
        return Err("acp_authentication_required".into());
    }
    flow::keep_sign_in_method(agent_id, &row["probe"], &mut probe);
    let mut next = row.clone();
    next["probe"] = probe.clone();
    let ((ready, models), (still_ready, still_models)) = (inventory::offered(row), inventory::offered(&next));
    if (ready && !still_ready) || (models > 0 && still_models == 0) {
        return Err("acp_models_not_listed".into());
    }
    writer::observe(
        root,
        connection_id,
        row["revision"].as_u64().unwrap_or(0),
        &probe,
    )
}

type Doors = dyn Fn(&Path) -> Box<dyn Dependencies> + Send + Sync;
type Report = dyn Fn(&str, Result<(), &str>) + Send + Sync;

#[derive(Default)]
struct Asked {
    /// Profiles with a round under way: one at a time.
    running: Vec<PathBuf>,
    /// When each connection was last asked, in this process.
    last: HashMap<String, SystemTime>,
}

/// [`ConfiguredAcpSource`], with the lists kept current behind it.
pub struct LiveAcpSource {
    doors: Arc<Doors>,
    /// Told the agent id and how its round ended (the shell's log).
    report: Arc<Report>,
    asked: Arc<Mutex<Asked>>,
    not_before: Instant,
}

/// Ends the round also when a check panics.
struct Round(Arc<Mutex<Asked>>, PathBuf);
impl Drop for Round {
    fn drop(&mut self) {
        let mut asked = self
            .0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        asked.running.retain(|root| *root != self.1);
    }
}

impl LiveAcpSource {
    pub fn new(
        doors: impl Fn(&Path) -> Box<dyn Dependencies> + Send + Sync + 'static,
        report: impl Fn(&str, Result<(), &str>) + Send + Sync + 'static,
    ) -> Self {
        Self {
            doors: Arc::new(doors),
            report: Arc::new(report),
            asked: Arc::default(),
            not_before: Instant::now(),
        }
    }

    /// No program is started before this long from now: the app's own start and
    /// the first message come first.
    pub fn resting(mut self, rest: Duration) -> Self {
        self.not_before = Instant::now() + rest;
        self
    }

    /// Starts a round when a list is old. True while a round is under way.
    fn keep_current(&self, root: &Path) -> bool {
        let now = SystemTime::now();
        let rows = store::list(root).unwrap_or_default();
        let mut asked = self
            .asked
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if asked.running.iter().any(|running| running == root) {
            return true;
        }
        let due: Vec<Value> = rows
            .into_iter()
            .filter(|row| {
                let rested = row["connectionId"]
                    .as_str()
                    .and_then(|id| asked.last.get(id))
                    .is_none_or(|last| now.duration_since(*last).is_ok_and(|since| since >= RETRY));
                rested && due(row, now)
            })
            .collect();
        if due.is_empty() {
            return false;
        }
        for row in &due {
            asked.last.insert(
                row["connectionId"].as_str().unwrap_or_default().to_owned(),
                now,
            );
        }
        asked.running.push(root.to_owned());
        drop(asked);
        let round = Round(self.asked.clone(), root.to_owned());
        let (doors, report) = (self.doors.clone(), self.report.clone());
        let not_before = self.not_before;
        std::thread::Builder::new()
            .name("acp-live-models".into())
            .spawn(move || {
                std::thread::sleep(not_before.saturating_duration_since(Instant::now()));
                let doors = doors(&round.1);
                for row in due {
                    // Its turn came later: the person may have changed or removed it.
                    let id = row["connectionId"].as_str().unwrap_or_default();
                    let same = matches!(store::get(&round.1, id), Ok(Some(now)) if now["revision"] == row["revision"]);
                    let outcome = if same {
                        refresh(&round.1, &row, doors.as_ref())
                    } else {
                        Err("acp_configuration_changed".into())
                    };
                    report(
                        row["agentId"].as_str().unwrap_or_default(),
                        outcome.as_ref().map(|_| ()).map_err(String::as_str),
                    );
                }
            })
            .is_ok()
    }
}

impl AcpSource for LiveAcpSource {
    fn read(&self, root: &Path) -> AcpAgents {
        let refreshing = self.keep_current(root);
        AcpAgents {
            refreshing,
            ..ConfiguredAcpSource.read(root)
        }
    }
}
