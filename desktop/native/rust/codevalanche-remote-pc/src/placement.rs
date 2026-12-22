//! "Run on: automatic": where a NEW conversation runs.
//!
//! At Send time this PC reads a fresh HostLoadSnapshot from every connected
//! PC in parallel, within [`PLACEMENT_BUDGET`], and [`choose`] picks one by
//! the note's rule. It never blocks a run: with no other PC left, the run
//! stays on this PC. The choice is made once; nothing here moves a run.
//!
//! Ages are measured on THIS PC's clock (receive time), never by comparing
//! the other PC's `sampledAt`.
use std::future::Future;
use std::pin::Pin;
use std::task::Poll;
use std::time::Duration;

use serde::Serialize;
use serde_json::Value;

use crate::client::{PcReadFailure, RemotePcs};
use crate::liveness::PcPresence;

/// The catalog read that carries projects only.
pub const PLACEMENT_VIEW_PATH: &str = "/companion/options?view=placement";
/// Every other PC must answer within this, or it is skipped.
pub const PLACEMENT_BUDGET: Duration = Duration::from_secs(2);
/// A snapshot received longer ago than this is stale.
pub const FRESH_FOR_MS: u64 = 15_000;
/// A PC at or above this CPU use is skipped.
pub const BUSY_CPU_PERCENT: f64 = 90.0;
/// Below this share of free memory a PC is skipped...
pub const LOW_MEMORY_SHARE: f64 = 0.10;
/// ...and below this many free bytes too.
pub const LOW_MEMORY_BYTES: u64 = 2 * 1024 * 1024 * 1024;
/// This PC keeps the run unless another PC scores more than this much better.
pub const THIS_PC_TIE_MARGIN: f64 = 0.10;

/// What the run needs from the PC that takes it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Need {
    /// The `repoKey` of the project on this PC (`None`: it has no shareable
    /// origin, so only this PC can run it).
    pub repo_key: Option<String>,
    /// The chosen model; the other PC must list it in `companion-models`.
    pub model_id: String,
}

/// Why a PC was left out. The UI turns these into localized words.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum PassedOver {
    NotConnected,
    /// No snapshot within the budget, or it is older than 15 s.
    NoFreshLoad,
    /// `pressure.overall == "severe"`.
    Overloaded,
    CpuBusy,
    LowMemory,
    /// No workspace with the same `repoKey`.
    NoProject,
    /// The chosen model is not in its `companion-models`.
    NoModel,
}

/// Why the run goes where it goes. The UI turns these into localized words.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum PlacementCause {
    /// Another PC is the least busy, by more than the tie margin.
    LeastBusy,
    /// This PC is the least busy.
    ThisPcLeastBusy,
    /// Another PC is a little less busy, but within the tie margin.
    ThisPcWithinTie,
    /// Other PCs are paired, but all are busy, offline or cannot run it.
    OthersBusyOrOffline,
    /// No other PC is paired.
    NoOtherPc,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum PlacementTarget {
    ThisPc,
    /// Send the run to this PC, in its copy of the project.
    OtherPc { id: String, name: String, workspace_root: String, workspace_id: Option<String> },
}

/// One PC as the chooser saw it.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Considered {
    /// `None` for this PC.
    pub id: Option<String>,
    pub name: String,
    pub score: Option<f64>,
    pub skipped: Option<PassedOver>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlacementChoice {
    pub target: PlacementTarget,
    pub reason: PlacementCause,
    /// This PC first, then the others in the order given.
    pub considered: Vec<Considered>,
}

/// A PC the chooser looks at. For this PC, `connected` is true and the
/// project and model are its own (they are not checked).
#[derive(Debug, Clone, Default)]
pub struct PlacementCandidate {
    pub id: Option<String>,
    pub name: String,
    pub connected: bool,
    /// The snapshot and this PC's clock when it arrived.
    pub load: Option<(Value, u64)>,
    /// `companion-options` (workspaces with `repoKey`) and `companion-models`.
    pub options: Value,
    pub models: Value,
}

fn number(value: &Value) -> Option<f64> {
    value.as_f64().filter(|number| number.is_finite())
}

/// The load verdict: a score, or why the PC is left out.
fn load_score(load: Option<&(Value, u64)>, now: u64) -> Result<f64, PassedOver> {
    let Some((snapshot, received_at)) = load else { return Err(PassedOver::NoFreshLoad) };
    if now.saturating_sub(*received_at) > FRESH_FOR_MS {
        return Err(PassedOver::NoFreshLoad);
    }
    let overall = snapshot["pressure"]["overall"].as_str().unwrap_or("");
    if overall == "severe" {
        return Err(PassedOver::Overloaded);
    }
    let cpu = number(&snapshot["cpu"]["usedPercent"]).ok_or(PassedOver::NoFreshLoad)?.clamp(0.0, 100.0);
    if cpu >= BUSY_CPU_PERCENT {
        return Err(PassedOver::CpuBusy);
    }
    let available = number(&snapshot["memory"]["availableBytes"]).ok_or(PassedOver::NoFreshLoad)?;
    let total = number(&snapshot["memory"]["totalBytes"]).filter(|total| *total > 0.0).ok_or(PassedOver::NoFreshLoad)?;
    let free_share = (available / total).clamp(0.0, 1.0);
    if free_share < LOW_MEMORY_SHARE || available < LOW_MEMORY_BYTES as f64 {
        return Err(PassedOver::LowMemory);
    }
    let score = (100.0 - cpu) / 100.0 * free_share;
    Ok(if overall == "elevated" { score * 0.5 } else { score })
}

/// The workspace on the other PC with the same `repoKey`.
fn same_project(options: &Value, repo_key: &str) -> Option<(String, Option<String>)> {
    options["workspaces"].as_array()?.iter().find_map(|workspace| {
        if workspace["repoKey"].as_str() != Some(repo_key) {
            return None;
        }
        let root = workspace["rootDir"].as_str().filter(|root| !root.trim().is_empty())?;
        Some((root.to_owned(), workspace["id"].as_str().map(str::to_owned)))
    })
}

fn has_model(models: &Value, model_id: &str) -> bool {
    let list = models["models"].as_array().or_else(|| models.as_array());
    list.is_some_and(|models| models.iter().any(|model| model["id"].as_str() == Some(model_id)))
}

/// The pure rule (§8). `now` is this PC's clock.
pub fn choose(this_pc: &PlacementCandidate, others: &[PlacementCandidate], need: &Need, now: u64) -> PlacementChoice {
    let mine = load_score(this_pc.load.as_ref(), now);
    let mut considered = vec![Considered { id: None, name: this_pc.name.clone(), score: mine.ok(), skipped: mine.err() }];
    let mut best: Option<(f64, PlacementTarget)> = None;
    for other in others {
        let verdict = (|| {
            if !other.connected {
                return Err(PassedOver::NotConnected);
            }
            let score = load_score(other.load.as_ref(), now)?;
            let repo_key = need.repo_key.as_deref().ok_or(PassedOver::NoProject)?;
            let (workspace_root, workspace_id) = same_project(&other.options, repo_key).ok_or(PassedOver::NoProject)?;
            if !has_model(&other.models, &need.model_id) {
                return Err(PassedOver::NoModel);
            }
            Ok((score, workspace_root, workspace_id))
        })();
        considered.push(Considered {
            id: other.id.clone(),
            name: other.name.clone(),
            score: verdict.as_ref().ok().map(|(score, _, _)| *score),
            skipped: verdict.as_ref().err().copied(),
        });
        if let (Ok((score, workspace_root, workspace_id)), Some(id)) = (verdict, other.id.clone()) {
            if best.as_ref().map_or(true, |(top, _)| score > *top) {
                best = Some((score, PlacementTarget::OtherPc { id, name: other.name.clone(), workspace_root, workspace_id }));
            }
        }
    }
    let (target, reason) = match (best, mine) {
        (None, _) if others.is_empty() => (PlacementTarget::ThisPc, PlacementCause::NoOtherPc),
        (None, _) => (PlacementTarget::ThisPc, PlacementCause::OthersBusyOrOffline),
        (Some((_, target)), Err(_)) => (target, PlacementCause::LeastBusy),
        (Some((top, _)), Ok(mine)) if mine >= top => (PlacementTarget::ThisPc, PlacementCause::ThisPcLeastBusy),
        (Some((top, _)), Ok(mine)) if mine >= top * (1.0 - THIS_PC_TIE_MARGIN) => (PlacementTarget::ThisPc, PlacementCause::ThisPcWithinTie),
        (Some((_, target)), Ok(_)) => (target, PlacementCause::LeastBusy),
    };
    PlacementChoice { target, reason, considered }
}

/// Run every future to its end, together (no extra task, no extra crate).
async fn all<T>(mut futures: Vec<Pin<Box<dyn Future<Output = T> + Send + '_>>>) -> Vec<T> {
    let mut done: Vec<Option<T>> = futures.iter().map(|_| None).collect();
    std::future::poll_fn(|cx| {
        let mut pending = false;
        for (slot, future) in done.iter_mut().zip(futures.iter_mut()) {
            if slot.is_none() {
                match future.as_mut().poll(cx) {
                    Poll::Ready(value) => *slot = Some(value),
                    Poll::Pending => pending = true,
                }
            }
        }
        if pending { Poll::Pending } else { Poll::Ready(()) }
    })
    .await;
    // Every slot is filled: the poll above ends only then.
    done.into_iter().flatten().collect()
}

impl RemotePcs {
    /// The other PC's projects (`{workspaces}` with `repoKey`) and models,
    /// without any conversation: the catalog's `view=placement`. A host
    /// without that view (400) is read through the catalog already held, or
    /// the full catalog.
    pub async fn read_projects(&self, id: &str) -> Result<(Value, Value), PcReadFailure> {
        let (reply, _) = self.signed_get(id, PLACEMENT_VIEW_PATH).await?;
        let connected = matches!(self.get(id).map(|view| view.state), Some(PcPresence::Connected { .. }));
        let reply = reply.filter(|_| connected).ok_or(PcReadFailure::NotConnected)?;
        let options = match reply.status {
            200 => reply.json(),
            400 => match self.catalog(id) {
                Some(catalog) => return Ok((catalog.conversations, catalog.models)),
                None => {
                    let catalog = self.read_catalog(id).await?;
                    return Ok((catalog.conversations, catalog.models));
                }
            },
            _ => return Err(PcReadFailure::HostError),
        };
        let (reply, _) = self.signed_get(id, "/companion/models").await?;
        let reply = reply.ok_or(PcReadFailure::NotConnected)?;
        if reply.status != 200 {
            return Err(PcReadFailure::HostError);
        }
        Ok((options, reply.json()))
    }

    /// "Run on: automatic" at Send time. `this_pc_load` is this PC's own
    /// snapshot, sampled now. Every connected PC is asked for a fresh load
    /// in parallel within [`PLACEMENT_BUDGET`], with its projects and models
    /// ([`Self::read_projects`]), never its conversations.
    pub async fn place_run(&self, this_pc_name: &str, this_pc_load: Option<Value>, need: &Need) -> PlacementChoice {
        let now = (self.clock)();
        let this_pc = PlacementCandidate {
            id: None,
            name: this_pc_name.to_owned(),
            connected: true,
            load: this_pc_load.map(|load| (load, now)),
            ..PlacementCandidate::default()
        };
        let views = self.list();
        let reads = views
            .iter()
            .map(|view| {
                let id = view.id.clone();
                let connected = matches!(view.state, PcPresence::Connected { .. });
                Box::pin(async move {
                    if !connected {
                        return (None, None);
                    }
                    let read = async {
                        let load = self.read_load(&id).await.ok().flatten();
                        let projects = self.read_projects(&id).await.ok();
                        (load, projects)
                    };
                    tokio::time::timeout(PLACEMENT_BUDGET, read).await.unwrap_or((None, None))
                }) as Pin<Box<dyn Future<Output = (Option<Value>, Option<(Value, Value)>)> + Send + '_>>
            })
            .collect();
        let answers = all(reads).await;
        let others: Vec<PlacementCandidate> = views
            .into_iter()
            .zip(answers)
            .map(|(view, (load, projects))| {
                let received_at = self.last_load(&view.id).map(|(_, at)| at).unwrap_or(now);
                let (options, models) = projects.unwrap_or((Value::Null, Value::Null));
                // PcContact may have changed during the reads: use the state now.
                let connected = matches!(self.get(&view.id).map(|view| view.state), Some(PcPresence::Connected { .. }));
                PlacementCandidate {
                    id: Some(view.id),
                    name: view.name,
                    connected,
                    load: load.map(|load| (load, received_at)),
                    options,
                    models,
                }
            })
            .collect();
        choose(&this_pc, &others, need, (self.clock)())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const GIB: u64 = 1024 * 1024 * 1024;
    const NOW: u64 = 1_000_000;
    const KEY: &str = "1111111111111111111111111111111111111111111111111111111111111111";

    fn snapshot(cpu: f64, available: u64, total: u64, overall: &str) -> Value {
        json!({
            "v": 1, "sampledAt": 1, "hostName": "x",
            "pressure": { "overall": overall },
            "cpu": { "usedPercent": cpu },
            "memory": { "availableBytes": available, "totalBytes": total, "commitPercent": null },
            "drives": [], "heaviest": []
        })
    }

    fn this_pc(cpu: f64, available: u64) -> PlacementCandidate {
        PlacementCandidate { name: "This PC".into(), connected: true, load: Some((snapshot(cpu, available, 16 * GIB, "normal"), NOW)), ..PlacementCandidate::default() }
    }

    fn other(id: &str, cpu: f64, available: u64) -> PlacementCandidate {
        PlacementCandidate {
            id: Some(id.into()),
            name: id.to_uppercase(),
            connected: true,
            load: Some((snapshot(cpu, available, 16 * GIB, "normal"), NOW)),
            options: json!({ "workspaces": [{ "id": "ws_other", "rootDir": "D:\\work\\project", "repoKey": KEY }] }),
            models: json!({ "ok": true, "models": [{ "id": "model-a" }] }),
        }
    }

    fn need() -> Need {
        Need { repo_key: Some(KEY.into()), model_id: "model-a".into() }
    }

    fn skipped(choice: &PlacementChoice, id: &str) -> Option<PassedOver> {
        choice.considered.iter().find(|row| row.id.as_deref() == Some(id)).and_then(|row| row.skipped)
    }

    #[test]
    fn a_much_less_busy_pc_takes_the_run_in_its_own_copy_of_the_project() {
        let choice = choose(&this_pc(80.0, 4 * GIB), &[other("b", 10.0, 12 * GIB)], &need(), NOW);
        assert_eq!(choice.reason, PlacementCause::LeastBusy);
        assert_eq!(
            choice.target,
            PlacementTarget::OtherPc { id: "b".into(), name: "B".into(), workspace_root: "D:\\work\\project".into(), workspace_id: Some("ws_other".into()) }
        );
    }

    #[test]
    fn a_stale_snapshot_is_skipped_at_15_1_seconds_and_kept_at_15() {
        let mut stale = other("b", 10.0, 12 * GIB);
        stale.load.as_mut().unwrap().1 = NOW - 15_100;
        let choice = choose(&this_pc(80.0, 4 * GIB), &[stale.clone()], &need(), NOW);
        assert_eq!((choice.target.clone(), choice.reason), (PlacementTarget::ThisPc, PlacementCause::OthersBusyOrOffline));
        assert_eq!(skipped(&choice, "b"), Some(PassedOver::NoFreshLoad));
        stale.load.as_mut().unwrap().1 = NOW - 15_000;
        assert_eq!(choose(&this_pc(80.0, 4 * GIB), &[stale], &need(), NOW).reason, PlacementCause::LeastBusy);
        let mut silent = other("b", 10.0, 12 * GIB);
        silent.load = None;
        assert_eq!(skipped(&choose(&this_pc(80.0, 4 * GIB), &[silent], &need(), NOW), "b"), Some(PassedOver::NoFreshLoad), "no answer in 2 s");
    }

    #[test]
    fn severe_pressure_is_skipped_and_elevated_halves_the_score() {
        let mut severe = other("b", 10.0, 12 * GIB);
        severe.load.as_mut().unwrap().0["pressure"]["overall"] = json!("severe");
        assert_eq!(skipped(&choose(&this_pc(80.0, 4 * GIB), &[severe], &need(), NOW), "b"), Some(PassedOver::Overloaded));

        let mut elevated = other("b", 10.0, 12 * GIB);
        elevated.load.as_mut().unwrap().0["pressure"]["overall"] = json!("elevated");
        let choice = choose(&this_pc(80.0, 4 * GIB), &[elevated, other("c", 30.0, 10 * GIB)], &need(), NOW);
        let score = |id: &str| choice.considered.iter().find(|row| row.id.as_deref() == Some(id)).unwrap().score.unwrap();
        assert!((score("b") - 0.9 * 0.75 * 0.5).abs() < 1e-9, "{}", score("b"));
        assert!(matches!(choice.target, PlacementTarget::OtherPc { ref id, .. } if id == "c"), "{choice:?}");
    }

    #[test]
    fn cpu_at_90_percent_is_skipped_and_89_9_is_not() {
        assert_eq!(skipped(&choose(&this_pc(95.0, 4 * GIB), &[other("b", 90.0, 12 * GIB)], &need(), NOW), "b"), Some(PassedOver::CpuBusy));
        assert_eq!(skipped(&choose(&this_pc(95.0, 4 * GIB), &[other("b", 89.9, 12 * GIB)], &need(), NOW), "b"), None);
    }

    #[test]
    fn low_memory_is_skipped_below_2_gib_or_below_a_tenth() {
        let tight = (1.9 * GIB as f64) as u64;
        assert_eq!(skipped(&choose(&this_pc(95.0, 4 * GIB), &[other("b", 5.0, tight)], &need(), NOW), "b"), Some(PassedOver::LowMemory));
        let mut huge = other("b", 5.0, 3 * GIB);
        huge.load.as_mut().unwrap().0["memory"]["totalBytes"] = json!(64 * GIB);
        assert_eq!(skipped(&choose(&this_pc(95.0, 4 * GIB), &[huge], &need(), NOW), "b"), Some(PassedOver::LowMemory), "3 GiB of 64 is under a tenth");
        assert_eq!(skipped(&choose(&this_pc(95.0, 4 * GIB), &[other("b", 5.0, 2 * GIB)], &need(), NOW), "b"), None);
    }

    #[test]
    fn a_pc_without_the_project_or_the_model_or_not_connected_is_skipped() {
        let mut no_project = other("b", 5.0, 12 * GIB);
        no_project.options["workspaces"][0]["repoKey"] = json!("2".repeat(64));
        let mut no_model = other("c", 5.0, 12 * GIB);
        no_model.models = json!({ "ok": true, "models": [{ "id": "model-b" }] });
        let mut offline = other("d", 5.0, 12 * GIB);
        offline.connected = false;
        let choice = choose(&this_pc(80.0, 4 * GIB), &[no_project, no_model, offline], &need(), NOW);
        assert_eq!((skipped(&choice, "b"), skipped(&choice, "c"), skipped(&choice, "d")), (Some(PassedOver::NoProject), Some(PassedOver::NoModel), Some(PassedOver::NotConnected)));
        assert_eq!((choice.target, choice.reason), (PlacementTarget::ThisPc, PlacementCause::OthersBusyOrOffline));

        let local_only = Need { repo_key: None, model_id: "model-a".into() };
        assert_eq!(skipped(&choose(&this_pc(80.0, 4 * GIB), &[other("b", 5.0, 12 * GIB)], &local_only, NOW), "b"), Some(PassedOver::NoProject));
    }

    #[test]
    fn this_pc_wins_a_tie_within_ten_percent_and_loses_beyond_it() {
        // This PC: 0.5 × 0.5 = 0.25. B at 0.27 is within 10 %; B at 0.29 is not.
        let mine = this_pc(50.0, 8 * GIB);
        let close = other("b", 46.0, 8 * GIB);
        let choice = choose(&mine, &[close], &need(), NOW);
        assert_eq!((choice.target, choice.reason), (PlacementTarget::ThisPc, PlacementCause::ThisPcWithinTie));
        let clear = other("b", 42.0, 8 * GIB);
        assert_eq!(choose(&mine, &[clear], &need(), NOW).reason, PlacementCause::LeastBusy);
        let equal = other("b", 50.0, 8 * GIB);
        assert_eq!(choose(&mine, &[equal], &need(), NOW).reason, PlacementCause::ThisPcLeastBusy);
    }

    #[test]
    fn with_no_pc_left_the_run_stays_here_and_a_busy_this_pc_hands_over() {
        assert_eq!(choose(&this_pc(99.0, GIB), &[], &need(), NOW).reason, PlacementCause::NoOtherPc);
        let choice = choose(&this_pc(99.0, GIB), &[other("b", 95.0, 12 * GIB)], &need(), NOW);
        assert_eq!((choice.target, choice.reason), (PlacementTarget::ThisPc, PlacementCause::OthersBusyOrOffline));
        let choice = choose(&this_pc(99.0, GIB), &[other("b", 70.0, 4 * GIB)], &need(), NOW);
        assert_eq!(choice.reason, PlacementCause::LeastBusy, "this PC is over the limits, so any usable PC takes it");
        assert_eq!(choice.considered[0].skipped, Some(PassedOver::CpuBusy));
    }

    #[test]
    fn the_choice_serializes_to_plain_codes_without_paths_of_this_pc() {
        let choice = choose(&this_pc(50.0, 8 * GIB), &[], &need(), NOW);
        assert_eq!(serde_json::to_value(&choice).unwrap()["reason"], "noOtherPc");
        assert_eq!(serde_json::to_value(&choice).unwrap()["target"], json!({ "kind": "thisPc" }));
    }
}
