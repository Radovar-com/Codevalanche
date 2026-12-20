//! Session-scoped commands and queries for native setup.
use super::*;

fn session_owner(key: &str) -> Option<String> {
    (!key.is_empty() && key.chars().count() <= 4096).then(|| digest(key))
}

fn store_result(result: Result<Outcome, ()>) -> Outcome {
    result.unwrap_or_else(|_| fail("native_setup_store_unavailable"))
}

impl SetupService {
    fn query(&self, key: &str, read: impl FnOnce(&str) -> Result<Outcome, ()>) -> Outcome {
        match session_owner(key) {
            Some(owner) => store_result(read(&owner)),
            None => fail("native_setup_request_invalid"),
        }
    }

    // Replayed starts and recovery may settle orphan metadata, but never
    // probe, prepare or change the actual credential/source state.
    pub(super) fn replay(&self, record: Record) -> Result<Outcome, ()> {
        let settled = self.settle_orphan(record)?;
        match self.hydrate(settled)? {
            Some(entry) => self.result(&entry),
            None => Ok(fail("native_setup_lineage_changed")),
        }
    }

    pub fn execute(self: &Arc<Self>, action: &Action, session_key: &str) -> Outcome {
        let Some(owner_hash) = session_owner(session_key) else {
            return fail("native_setup_request_invalid");
        };
        let key = action.request_id().map(|id| format!("{owner_hash}{id}"));
        let fingerprint = digest(&action.fingerprint());
        let (pending, owned) = {
            let mut requests = lock(&self.requests);
            if let Some(key) = &key {
                if let Some((previous, gate)) = requests.get(key) {
                    if *previous != fingerprint {
                        return fail("native_setup_request_conflict");
                    }
                    // The owner needs this map to remove the request before publishing its reply.
                    let pending = gate.clone();
                    drop(requests);
                    return pending.wait();
                }
            }
            if requests.len() >= 128 {
                return fail("native_setup_busy");
            }
            let gate = Gate::new();
            if let Some(key) = &key {
                requests.insert(key.clone(), (fingerprint, gate.clone()));
            }
            (gate, key)
        };
        let outcome = store_result(self.operate(action, &owner_hash));
        if let Some(key) = owned {
            lock(&self.requests).remove(&key);
        }
        pending.finish(outcome.clone());
        outcome
    }

    fn operate(self: &Arc<Self>, action: &Action, owner_hash: &str) -> Result<Outcome, ()> {
        let flow_target = match action {
            Action::Start { .. } => return self.start(action, owner_hash),
            Action::Cancel {
                flow_id,
                connection_id,
            }
            | Action::Retry {
                flow_id,
                connection_id,
                ..
            } => Target {
                flow_id: flow_id.clone(),
                connection_id: connection_id.clone(),
            },
        };
        let Some(entry) = self.load(&flow_target, owner_hash, true)? else {
            return Ok(fail("native_setup_not_found"));
        };
        let Action::Retry { request_id, .. } = action else {
            self.stop(&entry)?;
            return self.result(&entry);
        };
        let (owner, phase, blocked, binding) = {
            let core = lock(&entry.core);
            (
                core.owner,
                core.record.phase,
                core.blocked,
                core.binding.clone(),
            )
        };
        if !owner && (phase == "writer" || phase == "closing") {
            return self.result(&entry);
        }
        if blocked {
            if !self.deps.check_previous(&binding) {
                return self.result(&entry);
            }
            {
                let mut core = lock(&entry.core);
                core.closed = true;
                core.record.phase = "settled";
                core.record.state = "cancelled";
            }
            self.persist(&entry)?;
        } else {
            let running = {
                let core = lock(&entry.core);
                core.control.is_some() && !core.closed
            };
            if running {
                self.stop(&entry)?;
            }
        }
        {
            let core = lock(&entry.core);
            if core.control.is_some() && !core.closed {
                drop(core);
                return self.result(&entry);
            }
        }
        let reconciling = lock(&entry.core).reconciling.clone();
        if let Some(gate) = reconciling {
            gate.wait();
        }
        if !self.current(&entry) {
            return Ok(fail("native_setup_lineage_changed"));
        }
        let (source, intent, connection_id) = {
            let mut core = lock(&entry.core);
            core.cancelled = true;
            entry.abort.store(true, Ordering::Release);
            core.record.phase = "settled";
            core.record.state = "cancelled";
            core.record.observation = "unknown";
            (
                core.record.source,
                core.record.intent,
                core.record.connection_id.clone(),
            )
        };
        self.persist(&entry)?;
        self.start(
            &Action::Start {
                request_id: request_id.clone(),
                source,
                intent,
                connection_id: Some(connection_id),
            },
            owner_hash,
        )
    }

    pub fn read(&self, target: &Target, session_key: &str) -> Outcome {
        self.query(session_key, |owner| {
            let Some(entry) = self.load(target, owner, true)? else {
                return Ok(fail("native_setup_not_found"));
            };
            let (phase, state, cancelled) = {
                let core = lock(&entry.core);
                (core.record.phase, core.record.state, core.cancelled)
            };
            if (phase == "idle" || (phase == "settled" && state == "pending")) && !cancelled {
                self.observe(&entry)?;
            }
            self.result(&entry)
        })
    }

    pub fn recover(&self, input: &Recovery, session_key: &str) -> Outcome {
        self.query(session_key, |owner| {
            let Some(record) = self.store.find_request(owner, &input.request_id)? else {
                return Ok(fail("native_setup_not_found"));
            };
            if record.source != input.source
                || input
                    .connection_id
                    .as_deref()
                    .is_some_and(|id| record.connection_id != id)
            {
                return Ok(fail("native_setup_not_found"));
            }
            self.replay(record)
        })
    }
}
