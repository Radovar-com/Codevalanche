use super::*;

fn stale() -> DomainError {
    DomainError::new(409, "automation_watch_stale")
}

// A waiting check has released its lease. Stop only that saved decision,
// never a more recent check or a different execution in the same workspace.
pub(super) fn stop_pending(
    g: &WorkspaceGuard,
    w: &Workspace,
    id: &str,
    token: &str,
) -> Result<bool> {
    let mut definitions = g.definitions()?;
    let review = definitions
        .iter_mut()
        .find(|a| a.id == id && a.workspace_id == w.id && a.workspace_root == w.root)
        .and_then(|a| a.watch.as_mut())
        .filter(|watch| watch.pending_id.as_deref() == Some(token));
    if let Some(watch) = review {
        watch.dismiss(true);
        g.write_definitions(&definitions)?;
        return Ok(true);
    }
    Ok(false)
}

impl AutomationDomain {
    /// A due delivery can finish locally. Release its normal lease even while
    /// waiting for the user so that unrelated automations can continue.
    pub(super) fn check_change(
        &self,
        w: &Workspace,
        g: &WorkspaceGuard,
        lease: &DeliveryLeaseV1,
        mut run: Value,
        now: i64,
    ) -> Result<reply::CheckedAttempt> {
        let mut definitions = g.definitions()?;
        let current = definitions.iter_mut().find(|a| {
            a.workspace_id == w.id && a.workspace_root == w.root && run["automationId"] == a.id
        });
        let watch = match current {
            Some(a) if capture_definition(a)? == run["definition"] => a.watch.as_mut(),
            _ => None,
        };
        let (dirty, observed) = match watch {
            Some(watch) => match watch.check(&w.root, &lease.run_id, now) {
                Ok(changed) => (changed, Some(watch.pending_id.is_some())),
                Err(_) => (watch.dismiss(false), None),
            },
            None => (false, None),
        };
        if dirty {
            g.write_definitions(&definitions)?;
        }
        let (check, outcome) = match observed {
            Some(true) => ("changed", CompletionOutcomeV1::WaitingReview),
            Some(false) => ("unchanged", CompletionOutcomeV1::NoFindings),
            None => ("unavailable", CompletionOutcomeV1::Failed),
        };
        let terminal = ExecutionTerminal {
            run_id: lease.run_id.clone(),
            delivery_id: lease.delivery_id.clone(),
            effect_proof_id: format!("local-check:{}", lease.delivery_id),
            selected_model_id: run["definition"]["modelId"]
                .as_str()
                .ok_or_else(stale)?
                .into(),
            outcome,
            run_metadata: Default::default(),
            summary: None,
            findings: Vec::new(),
            changed_paths: Vec::new(),
            pending_diff_approval_id: None,
        };
        run["changeCheck"] = json!(check);
        g.upsert_run(run)?;
        self.finish_verified(w, g, lease, &terminal, now, None)?;
        Ok(reply::CheckedAttempt {
            ok: reply::Flag, run_id: lease.run_id.clone(),
            check: check.into(), attempt: lease.identity.attempt(),
        })
    }

    /// The decision must still name this project, saved instruction and file
    /// version. The lock spans validation, consumption and dispatch. A lost
    /// response can never grant a second start, including after a restart.
    pub(crate) fn decide_change(
        &self,
        c: &AdmittedContext,
        w: &Workspace,
        id: &str,
        decision: &Value,
        now: i64,
    ) -> Result<reply::Started> {
        let token = decision["id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(stale)?;
        let allow = decision["allow"].as_bool().ok_or_else(stale)?;
        if allow {
            self.poll_and_maintain(c, now)?;
        }
        let store = self.store(w)?;
        let g = store.lock()?;
        self.drain(w, &g, now)?;
        let mut definitions = g.definitions()?;
        let a = definitions
            .iter_mut()
            .find(|a| {
                a.id == id
                    && a.workspace_id == w.id
                    && a.workspace_root == w.root
                    && a.enabled
                    && a.kind == "agent"
                    && !is_mission_routine_id(id)
            })
            .ok_or_else(stale)?;
        let watch = a
            .watch
            .as_mut()
            .filter(|watch| watch.pending_id.as_deref() == Some(token))
            .ok_or_else(stale)?;
        if !allow {
            watch.pending_id = None;
            watch.result = None;
            watch.declined = true;
            g.write_definitions(&definitions)?;
            return Ok(reply::Started::Refused(reply::Declined {
                ok: reply::Flag, run_id: token.into(),
            }));
        }
        if let Err(error) = watch.verify(&w.root) {
            watch.dismiss(false);
            g.write_definitions(&definitions)?;
            return Err(error);
        }
        let definition = capture_definition(a)?;
        let p = self.stage(w, &g, a, &definition, true, now)?;
        let lease = self.mutate(|authority| {
            authority.claim_manual(&p.authority_id, &p.fingerprint, &self.owner, None, now)
        })?;
        self.drain(w, &g, now)?;
        let mut run = g
            .runs()?
            .into_iter()
            .find(|r| {
                r["runId"] == lease.run_id
                    && r["nativeDelivery"]["deliveryId"] == lease.delivery_id
                    && r["definition"] == definition
            })
            .ok_or_else(stale)?;
        // Claiming and projecting can take time. A file edited meanwhile
        // must be checked again before this decision can be consumed.
        let watch = a.watch.as_mut().ok_or_else(stale)?;
        if let Err(error) = watch.verify(&w.root) {
            watch.dismiss(false);
            g.write_definitions(&definitions)?;
            self.cancel_before_dispatch(w, &g, &lease, now)?;
            return Err(error);
        }
        run["changeReviewId"] = json!(token);
        if let Some(result) = watch.result.take() {
            run["changeResult"] = json!(result);
        }
        watch.pending_id = None;
        g.upsert_run(run.clone())?;
        g.write_definitions(&definitions)?;
        self.dispatch_agent(c, w, &g, &lease, run).map(reply::Started::Approved)
    }
}
