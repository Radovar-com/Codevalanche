//! Project the delivery outbox under the workspace lock. Acknowledge only
//! after history and receipts are durable, then prune unreferenced evidence.
use super::*;

/// A claim clears the same predecessor whose evidence its lease protects.
fn source_run_id(identity: &DeliveryIdentityV1) -> Option<&str> {
    match identity {
        DeliveryIdentityV1::Retry { source_run_id, .. } => Some(source_run_id),
        DeliveryIdentityV1::Manual { manual_of_run_id, .. } => manual_of_run_id.as_deref(),
        DeliveryIdentityV1::Schedule { .. } => None,
    }
}

/// Both run evidence and captured definitions must survive pending projections.
fn referenced_leases(state: &AuthorityStateV1) -> impl Iterator<Item = &DeliveryLeaseV1> {
    state.leases().chain(
        state.projections.iter().filter_map(|event| event.lease.as_ref()),
    )
}

fn retain_evidence(evidence: &mut Vec<Value>, references: &BTreeSet<String>) -> bool {
    let before = evidence.len();
    evidence.retain(|row| {
        ["runId", "rootRunId", "retryOfRunId"]
            .iter()
            .any(|key| row[*key].as_str().is_some_and(|id| references.contains(id)))
    });
    evidence.len() != before
}

impl AutomationDomain {
    pub(crate) fn drain(&self, w: &Workspace, g: &WorkspaceGuard, now: i64) -> Result<()> {
        self.drain_and_check_empty(w, g, now).map(|_| ())
    }

    pub(super) fn drain_and_check_empty(&self, w: &Workspace, g: &WorkspaceGuard, now: i64) -> Result<bool> {
        let digest = workspace_digest(&w.root);
        let defined: HashSet<String> = g.definitions()?.into_iter().map(|a| a.id).collect();
        loop {
            let snapshot = self.delivery.read()?;
            // Only independent expiry notifications may share a commit.
            // Claims and terminals still cross their original durable boundary.
            let mut batch = Vec::new();
            for e in &snapshot.projections {
                let mut parts = e.authority_id.as_str().split(':').skip(1);
                if parts.next() != Some(digest.as_str())
                    || !self.owns(w, &defined, parts.next().unwrap_or_default())?
                {
                    continue;
                }
                if e.kind != "retry_expired" {
                    if batch.is_empty() {
                        batch.push(e);
                    }
                    break;
                }
                batch.push(e);
            }
            if batch.is_empty() {
                self.prune_evidence(g, &snapshot)?;
                return Ok(defined.is_empty() && snapshot.leases().next().is_none()
                    && snapshot.authorities.is_empty() && snapshot.projections.is_empty());
            }
            let mut receipts: Vec<Value> = g.read("native-projections.json")?;
            let unseen: Vec<_> = batch.iter().copied().filter(|e| {
                !receipts.iter().any(|r| r["projectionId"] == e.projection_id)
            }).collect();
            if let Some(first) = unseen.first() {
                if first.kind == "retry_expired" {
                    retries::project_expired(g, &unseen)?;
                } else {
                    self.project(g, &snapshot, first)?;
                }
                for e in unseen {
                    receipts.push(json!({"projectionId":e.projection_id,"authorityId":e.authority_id,"deliveryId":e.delivery_id,"runId":e.run_id}));
                }
                if receipts.len() > 1024 {
                    receipts.drain(..receipts.len() - 1024);
                }
                g.write("native-projections.json", &receipts)?;
            }
            self.mutate(|a| {
                for e in batch {
                    a.acknowledge_projection(&e.projection_id, now)?;
                }
                Ok(())
            })?;
        }
    }
    fn prune_evidence(&self, g: &WorkspaceGuard, state: &AuthorityStateV1) -> Result<()> {
        let mut references = BTreeSet::new();
        for lease in referenced_leases(state) {
            references.insert(lease.run_id.clone());
            if let Some(source) = source_run_id(&lease.identity) {
                references.insert(source.to_owned());
            }
        }
        for event in &state.projections {
            if let Some(id) = &event.run_id {
                references.insert(id.clone());
            }
        }
        for authority in state.authorities.values() {
            for source in &authority.retry_sources {
                references.insert(source.source_run_id.clone());
            }
        }
        let mut evidence: Vec<Value> = g.read("native-success-evidence.json")?;
        if retain_evidence(&mut evidence, &references) {
            g.write("native-success-evidence.json", &evidence)?;
        }
        let name = format!("native-definitions-{}.json", self.delivery.identity());
        let definitions = g.definitions()?;
        let mut cached: Vec<Value> = g.read(&name)?;
        let before = cached.len();
        cached.retain(|entry| {
            let authority = entry["authorityId"].as_str().unwrap_or_default();
            let fingerprint = entry["definitionFingerprint"].as_str().unwrap_or_default();
            let current = state.authorities.get(authority);
            let referenced = current.is_some_and(|record| {
                record.projection.definition_fingerprint == fingerprint
                    || record
                        .retry_sources
                        .iter()
                        .any(|source| source.definition_fingerprint == fingerprint)
            }) || referenced_leases(state).any(|lease| {
                lease.authority_id.as_str() == authority
                    && lease.definition_fingerprint == fingerprint
            });
            referenced
                || definitions.iter().any(|a| {
                    entry["definition"]["automationId"] == a.id
                        && entry["definition"]["revision"]
                            .as_u64()
                            .is_some_and(|revision| {
                                revision
                                    >= current
                                        .map(|r| r.projection.revision)
                                        .unwrap_or(a.revision)
                            })
                })
        });
        if cached.len() != before {
            g.write(&name, &cached)?;
        }
        Ok(())
    }
    fn project(
        &self,
        g: &WorkspaceGuard,
        snapshot: &AuthorityStateV1,
        e: &AuthorityProjectionEventV1,
    ) -> Result<()> {
        let automation_id = e
            .authority_id
            .as_str()
            .rsplit(':')
            .next()
            .unwrap_or_default();
        if e.kind == "occurrence_skipped" {
            let mut notes: Vec<Value> = g.read("occurrence-notes.json")?;
            if !notes.iter().any(|n| n["projectionId"] == e.projection_id) {
                notes.push(json!({"projectionId":e.projection_id,"authorityId":e.authority_id,"automationId":automation_id,"scheduledForMs":e.scheduled_for_ms,"occurredAtMs":e.occurred_at_ms,"skipReason":e.skip_reason}));
                notes.sort_by(|a, b| b["occurredAtMs"].as_i64().cmp(&a["occurredAtMs"].as_i64()));
                let mut counts = std::collections::HashMap::new();
                notes.retain(|n| {
                    let count = counts
                        .entry(n["automationId"].as_str().unwrap_or_default().to_owned())
                        .or_insert(0);
                    *count += 1;
                    *count <= 50
                });
                notes.truncate(5000);
                g.write("occurrence-notes.json", &notes)?;
            }
            return Ok(());
        }
        let Some(run_id) = &e.run_id else {
            return Err(DomainError::new(
                503,
                "automation_projection_context_missing",
            ));
        };
        let runs = g.runs()?;
        if e.kind == "delivery_claimed" {
            if let Some(source) = e.lease.as_ref().and_then(|lease| source_run_id(&lease.identity)) {
                if let Some(mut previous) = runs.iter().find(|r| r["runId"] == source).cloned() {
                    previous
                        .as_object_mut()
                        .map(|o| o.remove("retryScheduledFor"));
                    previous["retryAttemptsExhausted"] = json!(false);
                    g.upsert_run(previous)?;
                }
            }
        }
        let mut row = if let Some(row) = runs.iter().find(|r| r["runId"] == *run_id) {
            row.clone()
        } else if e.kind == "delivery_claimed" {
            let l = e
                .lease
                .as_ref()
                .or(snapshot.active.as_ref().filter(|l| l.run_id == *run_id))
                .ok_or_else(|| DomainError::new(503, "automation_projection_lease_missing"))?;
            let def = g.cached_definition(
                &self.delivery.identity(),
                e.authority_id.as_str(),
                &l.definition_fingerprint,
            )?;
            let mut row = json!({"runId":run_id,"automationId":automation_id,"triggerFired":match l.kind{DeliveryKindV1::Scheduled=>"schedule",DeliveryKindV1::CatchUp=>"catch_up",DeliveryKindV1::Retry=>"retry",DeliveryKindV1::Manual=>"manual"},"startedAt":iso(l.claimed_at_ms)?,"outcome":"running","mode":def["runMode"],"findings":[],"changedPaths":[],"definition":def,"attempt":l.identity.attempt(),"rootRunId":run_id,"nativeRoot":{"rootOccurrenceId":l.root_occurrence_id}});
            if let DeliveryIdentityV1::Retry {
                source_run_id,
                attempt,
                ..
            } = &l.identity
            {
                row["retryOfRunId"] = json!(source_run_id);
                if let Some(src) = runs.iter().find(|r| r["runId"] == *source_run_id) {
                    row["rootRunId"] = src
                        .get("rootRunId")
                        .cloned()
                        .unwrap_or(src["runId"].clone());
                }
                row["attempt"] = json!(attempt);
            }
            // start_lease cannot have run before this claim is projected.
            // Never infer that from missing native receipts on legacy rows.
            if !matches!(l.identity, DeliveryIdentityV1::Manual { .. })
                && !is_mission_routine_id(automation_id)
                && snapshot.active.as_ref() == Some(l)
            {
                row["admissionState"] = json!("pending");
            }
            if let Some(ms) = l.identity.scheduled_for_ms() {
                row["scheduledFor"] = json!(iso(ms)?)
            }
            row
        } else {
            let evidence: Vec<Value> = g.read("native-success-evidence.json")?;
            evidence
                .into_iter()
                .find(|r| r["runId"] == *run_id)
                .ok_or_else(|| DomainError::new(503, "automation_projection_run_missing"))?
        };
        row["nativeAuthority"] = json!({"authorityId":e.authority_id});
        if let Some(id) = &e.delivery_id {
            row["nativeDelivery"] = json!({"deliveryId":id})
        }
        let mut projections = row["nativeProjections"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        if !projections
            .iter()
            .any(|p| p["projectionId"] == e.projection_id)
        {
            projections.push(json!({"projectionId":e.projection_id}));
        }
        row["nativeProjections"] = json!(projections);
        if e.kind == "delivery_terminal" && row["outcome"] == "running" {
            let evidence: Vec<Value> = g.read("native-success-evidence.json")?;
            if let Some(proof) = evidence.iter().find(|r| {
                r["runId"] == *run_id
                    && r["nativeDelivery"]["deliveryId"] == row["nativeDelivery"]["deliveryId"]
            }) {
                for (k, v) in proof
                    .as_object()
                    .ok_or_else(|| DomainError::new(503, "automation_effect_proof_invalid"))?
                {
                    row[k] = v.clone();
                }
            } else {
                row["outcome"] = serde_json::to_value(e.outcome.as_ref().ok_or_else(|| {
                    DomainError::new(503, "automation_projection_outcome_missing")
                })?)?;
                row["finishedAt"] = json!(iso(e.occurred_at_ms)?);
                if row["admissionState"] == "pending" && !is_mission_routine_id(automation_id) {
                    if let Some(fields) = row.as_object_mut() {
                        fields.remove("admissionState");
                    }
                    if e.scheduled_for_ms.is_some_and(|slot| missed(&row, slot, e.occurred_at_ms)) {
                        row["outcome"] = json!("skipped");
                    }
                }
                if row["outcome"] == "canceled" || row.get("cancelRequestedAt").is_some() {
                    row["outcome"] = json!("canceled");
                    row["canceledAt"] = json!(iso(e.occurred_at_ms)?);
                }
                if e.interrupted_by_restart {
                    row["interruptedByRestart"] = json!(true)
                }
            }
        }
        let retries = snapshot
            .authorities
            .get(e.authority_id.as_str())
            .map(|r| &r.retry_sources);
        if let Some(retry) = retries.and_then(|r| r.iter().find(|r| r.source_run_id == *run_id)) {
            row["retryScheduledFor"] = json!(iso(retry.due_at_ms)?);
            row["retryAttemptsExhausted"] = json!(false);
        } else if e.kind == "delivery_terminal"
            && ["failed", "canceled"].contains(&row["outcome"].as_str().unwrap_or_default())
        {
            row["retryAttemptsExhausted"] = json!(true);
        }
        g.upsert_run(row)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_retries_reference_a_predecessor() -> Result<()> {
        let authority = AuthorityIdV1::parse(&format!("adv1:{}:atm_fixture", "a".repeat(64)))?;
        let manual = |source| DeliveryIdentityV1::Manual {
            authority_id: authority.clone(),
            invocation_sequence: 1,
            manual_of_run_id: source,
        };
        assert_eq!(source_run_id(&manual(None)), None);
        assert_eq!(source_run_id(&manual(Some("manual".into()))), Some("manual"));
        let retry = DeliveryIdentityV1::Retry {
            authority_id: authority.clone(),
            root_occurrence_id: "root".into(),
            source_delivery_id: "delivery".into(),
            source_run_id: "run".into(),
            attempt: 2,
        };
        assert_eq!(source_run_id(&retry), Some("run"));
        let schedule = DeliveryIdentityV1::Schedule {
            authority_id: authority,
            scheduled_for_ms: 1,
        };
        assert_eq!(source_run_id(&schedule), None);
        Ok(())
    }

    #[test]
    fn evidence_retains_each_link_in_order_without_rewriting_an_unchanged_set() {
        let refs = BTreeSet::from(["kept".to_owned()]);
        let mut rows = vec![
            json!({"runId":"one","rootRunId":"kept"}),
            json!({"runId":"other","deliveryId":"kept"}),
            json!({"runId":"kept"}),
            json!({"runId":"two","retryOfRunId":"kept"}),
        ];
        let expected = vec![rows[0].clone(), rows[2].clone(), rows[3].clone()];
        assert!(retain_evidence(&mut rows, &refs));
        assert_eq!(rows, expected);
        assert!(!retain_evidence(&mut rows, &refs));
        assert_eq!(rows, expected);
    }
}
