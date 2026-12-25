//! The deliveries set aside while they wait outside the machine: an approval the
//! owner has not given yet, or a usage limit's reset. Each one is observed and
//! settled like the working one, and none holds back another automation.
use super::*;
use super::receipts::Receipt;

impl AutomationDomain {
    /// The project that defines the lease's automation; a folder alone is
    /// never the key (several projects may share it).
    pub(super) fn workspace_of<'a>(&self, workspaces: &'a [Workspace], lease: &DeliveryLeaseV1) -> Result<Option<&'a Workspace>> {
        let mut parts = lease.authority_id.as_str().split(':').skip(1);
        let digest = parts.next().unwrap_or_default();
        let owner = self.owners()?.by_automation.get(parts.next().unwrap_or_default()).cloned();
        let on_folder = || workspaces.iter().filter(|w| workspace_digest(&w.root) == digest);
        Ok(match owner {
            Some(id) => on_folder().find(|w| w.id == id).or_else(|| on_folder().next()),
            None => on_folder().next(),
        })
    }

    /// Settles `lease` from its durable receipt, when one was written.
    pub(super) fn settle_receipt(&self, g: &WorkspaceGuard, durable: &[Value], lease: &DeliveryLeaseV1, now: i64) -> Result<bool> {
        let Some(Receipt { row, proof, outcome, finished }) = receipt(durable, lease, now)? else {
            return Ok(false);
        };
        // Stop can be accepted between the receipt and terminal history.
        // It wins even when the receipt itself predates the request.
        let suppress_retry = retries::suppress_automatic_retry(row)
            || (outcome == CompletionOutcomeV1::Failed && g.runs()?.iter().any(|r| {
                r["runId"] == lease.run_id && r.get("cancelRequestedAt").is_some()
            }));
        apply_model_stop(g, row, now)?;
        self.mutate(|a| a.on_lease(lease, |a| a.complete_observed_receipt(
            lease, proof, outcome, suppress_retry, Some(finished), now,
        )))?;
        Ok(true)
    }

    /// One beat of every parked delivery. One that cannot be read or settled now keeps
    /// its custody and is shown as unconfirmed once its lease expires.
    pub(super) fn maintain_parked(&self, c: &AdmittedContext, workspaces: &[Workspace], kept: &BTreeSet<String>, now: i64) -> Result<usize> {
        let mut completed = 0;
        let state = self.delivery.read()?;
        for parked in state.parked {
            if kept.contains(&parked.lease.delivery_id) {
                // Its owner's answer has still to be given; only then is its end known.
                let alive = !state.answers.iter().any(|answer| answer.stuck && answer.delivery_id == parked.lease.delivery_id);
                self.see_parked(&parked.lease, alive, || parked.working, now)?;
                continue;
            }
            match self.maintain_one_parked(c, workspaces, &parked, now) {
                Ok(settled) => completed += usize::from(settled),
                Err(error) => eprintln!("automation_parked_delivery_kept run={} code={}", parked.lease.run_id, error.code),
            }
        }
        Ok(completed)
    }

    fn maintain_one_parked(&self, c: &AdmittedContext, workspaces: &[Workspace], parked: &ParkedLeaseV1, now: i64) -> Result<bool> {
        let lease = &parked.lease;
        let Some(w) = self.workspace_of(workspaces, lease)? else {
            // Its project was deleted meanwhile: only the native owner can still answer for it.
            return match self.agent.observe_unregistered(c, lease)? {
                ExecutionObservation::Absent { proof_id } => self.expire_parked(lease, &proof_id, now),
                seen => self.see_parked(lease, matches!(seen, ExecutionObservation::Running { .. }), || parked.working, now),
            };
        };
        let store = self.store(w)?;
        let g = store.lock()?;
        self.drain(w, &g, now)?;
        let durable: Vec<Value> = g.read("native-success-evidence.json")?;
        if self.settle_receipt(&g, &durable, lease, now)? {
            return Ok(true);
        }
        match self.agent.observe(c, w, lease)? {
            ExecutionObservation::Terminal(terminal) => self.finish(w, &g, lease, &terminal, now).map(|()| true),
            ExecutionObservation::Absent { proof_id } => self.expire_parked(lease, &proof_id, now),
            seen => {
                let alive = matches!(seen, ExecutionObservation::Running { .. });
                self.see_parked(lease, alive, || if alive { !self.agent.waits_outside(c, w, lease).unwrap_or(false) } else { parked.working }, now)?;
                if let Some(row) = g.runs()?.into_iter().find(|row| row["runId"] == lease.run_id) {
                    self.deliver_pending_cancel(c, w, &row, lease)?;
                }
                Ok(false)
            }
        }
    }

    /// `working` is asked under the lock an answer takes: what was seen before an answer
    /// never hides that its agent works again.
    fn see_parked(&self, lease: &DeliveryLeaseV1, alive: bool, working: impl FnOnce() -> bool, now: i64) -> Result<bool> {
        self.mutate(|a| a.observe_parked(lease, alive, working(), now)).map(|()| false)
    }

    /// No execution survives. As for the working delivery, only the lease's end closes it.
    fn expire_parked(&self, lease: &DeliveryLeaseV1, proof_id: &str, now: i64) -> Result<bool> {
        if proof_id.trim().is_empty() {
            return Err(DomainError::new(503, "native_agent_absence_proof_invalid"));
        }
        self.accepted
            .lock()
            .map_err(|_| DomainError::new(500, "automation_state_poisoned"))?
            .remove(&lease.run_id);
        self.mutate(|a| a.on_lease(lease, |a| a.reconcile_observed(Some(lease), now))).map(|ended| ended.expired > 0)
    }

    /// Stopped, or no longer wanted, before its agent was started.
    pub(super) fn cancel_before_dispatch(
        &self,
        w: &Workspace,
        g: &WorkspaceGuard,
        lease: &DeliveryLeaseV1,
        now: i64,
    ) -> Result<()> {
        let proof = format!("before-dispatch:{}", lease.delivery_id);
        self.mutate(|a| a.complete_observed(
            lease, &proof, CompletionOutcomeV1::Canceled, true, now,
        ))?;
        self.drain(w, g, now)
    }
}
