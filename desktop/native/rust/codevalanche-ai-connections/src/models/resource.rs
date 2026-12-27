//! Per-provider catalog observations. A reader's budget never cancels a probe.
use super::picker_display::{PickerCatalogReading, PickerCatalogHealth};
use super::evidence;
use crate::Context;
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Condvar, Mutex,
    },
    time::Instant,
};

#[derive(Clone)]
pub(super) struct Answer {
    pub models: Vec<Value>,
    pub metadata: Value,
    pub settled: bool,
}
#[derive(Default)]
struct Cell {
    generation: String,
    token: u64,
    known: Option<Vec<Value>>,
    observed: Option<i64>,
    error: Option<String>,
    flight: bool,
    duration: u64,
    outcome: &'static str,
}
/// Whether a new local catalog read starts. 1.1.70 Astra #15: an explicit
/// refresh (`fresh=1`) reads again even inside the 60 s a known list is kept.
/// A read already running is never doubled, and requests of the same moment
/// (within 2 s, e.g. the page's own parallel reads) share one read.
fn due(cell: &Cell, now_ms: i64, fresh: bool) -> bool {
    if cell.flight {
        return false;
    }
    let older_than = |ms: i64| cell.observed.is_none_or(|at| at + ms <= now_ms);
    cell.known.is_none() || cell.error.is_some() || older_than(60_000) || fresh && older_than(2_000)
}
#[derive(Default)]
pub(super) struct Resource {
    cells: Mutex<BTreeMap<(PathBuf, String), Cell>>,
    changed: Condvar,
}
impl Resource {
    pub fn begin(
        self: &Arc<Self>,
        ctx: &Context,
        definition: &Value,
        config: &Value,
        generation: &str,
        epoch: u64,
        owner: Arc<AtomicU64>,
        fresh: bool,
    ) {
        let Some(id) = definition["id"].as_str() else {
            return;
        };
        let key = (ctx.user_data.clone(), id.to_string());
        let scoped = format!("{generation}:{epoch}");
        let mut cells = self.cells.lock().unwrap_or_else(|e| e.into_inner());
        let cell = cells.entry(key.clone()).or_default();
        if cell.generation != scoped {
            let token = cell.token.wrapping_add(1);
            *cell = Cell {
                generation: scoped.clone(),
                token,
                ..Default::default()
            };
        }
        if !due(cell, ctx.now_ms, fresh) {
            return;
        }
        cell.flight = true;
        let token = cell.token;
        drop(cells);
        let ctx = ctx.clone();
        let definition = definition.clone();
        let config = config.clone();
        let generation = generation.to_string();
        let resource = Arc::clone(self);
        std::thread::spawn(move || {
            let start = Instant::now();
            let answer = evidence::discover_local(&ctx, &definition, &config);
            let current = ctx.secret_authority_current()
                && owner.load(Ordering::Acquire) == epoch
                && evidence::generation(&ctx) == generation;
            let mut cells = resource.cells.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(cell) = cells
                .get_mut(&key)
                .filter(|cell| cell.token == token && cell.generation == scoped)
            {
                cell.flight = false;
                cell.duration = start.elapsed().as_millis().min(u128::from(u64::MAX)) as u64;
                if !current {
                    cell.known = None;
                    cell.observed = None;
                    cell.error = Some("provider_observation_changed".into());
                    cell.outcome = "failed";
                } else {
                    match answer {
                        Ok(models) => {
                            cell.outcome = if models.is_empty() {
                                "empty"
                            } else {
                                "success"
                            };
                            cell.known = Some(models);
                            cell.observed = Some(ctx.now_ms);
                            cell.error = None;
                        }
                        Err(_) => {
                            cell.error = Some(format!("{}_discovery_degraded", key.1));
                            cell.outcome = "failed";
                        }
                    }
                }
            }
            resource.changed.notify_all();
        });
    }
    pub fn read(
        &self,
        ctx: &Context,
        id: &str,
        generation: &str,
        epoch: u64,
        deadline: Instant,
    ) -> Option<Answer> {
        let key = (ctx.user_data.clone(), id.to_string());
        let scoped = format!("{generation}:{epoch}");
        let mut cells = self.cells.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            let cell = cells.get(&key).filter(|cell| cell.generation == scoped)?;
            if !cell.flight || Instant::now() >= deadline {
                break;
            }
            let waited = self
                .changed
                .wait_timeout(cells, deadline.saturating_duration_since(Instant::now()))
                .unwrap_or_else(|e| e.into_inner());
            cells = waited.0;
        }
        let cell = cells.get(&key).filter(|cell| cell.generation == scoped)?;
        let state = if cell.known.is_none() {
            if cell.error.is_some() {
                PickerCatalogHealth::Error
            } else {
                PickerCatalogHealth::Loading
            }
        } else if cell.error.is_some() || cell.observed.is_some_and(|at| at + 60_000 <= ctx.now_ms)
        {
            PickerCatalogHealth::Stale
        } else {
            PickerCatalogHealth::Fresh
        };
        let models = cell.known.clone().unwrap_or_default();
        Some(Answer {
            settled: !cell.flight && cell.observed.is_some_and(|at| at <= ctx.now_ms),
            metadata: json!(PickerCatalogReading {
                provider_id: id,
                state,
                error: cell.error.as_deref(),
                model_count: models.len(),
                probe_outcome: Some(if state == PickerCatalogHealth::Loading { "pending" } else { cell.outcome }),
                probe_duration_ms: Some(cell.duration),
            }),
            models,
        })
    }
}

#[cfg(test)]
mod n10_r9_15 {
    use super::*;
    #[test]
    fn n10_r9_15_an_explicit_refresh_reads_the_local_catalog_again() {
        let kept = Cell { known: Some(vec![]), observed: Some(1_000), ..Default::default() };
        assert!(!due(&kept, 2_000, false), "a list read a second ago is kept on a plain read");
        assert!(due(&kept, 3_000, true), "Refresh reads again");
        assert!(!due(&kept, 1_500, true), "requests of the same moment share one read");
        assert!(due(&kept, 61_000, false), "older than 60 s is read again");
        let running = Cell { flight: true, ..Default::default() };
        assert!(!due(&running, 2_000, true), "a read already running is not doubled");
    }
}
