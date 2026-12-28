//! Admission and durable commit of one run under the append and lease locks.
use super::*;

struct Entry<'a> {
    input: &'a Value,
    run: &'a str,
    seq: u64,
    kind: &'a str,
    now: &'a str,
    observed_at: DateTime<chrono::FixedOffset>,
}

impl<'a> Entry<'a> {
    fn parse(input: &'a Value, now: &'a str) -> Result<Self> {
        let observed_at = time(now)?;
        if !event_size_allowed(input, stringify(input, false).len()) {
            return Err("durable_writer_event_too_large".into());
        }
        let run = input["runId"]
            .as_str()
            .filter(|s| valid_stream(s))
            .ok_or("durable_writer_input_invalid")?;
        let seq = integer(&input["seq"])?;
        let kind = input["kind"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("durable_writer_input_invalid")?;
        if input["v"] != 1
            || input["payloadV"] != 1
            || input["ts"].as_str().is_none_or(str::is_empty)
            || input.get("payload").is_none()
        {
            return Err("durable_writer_input_invalid".into());
        }
        Ok(Self {
            input,
            run,
            seq,
            kind,
            now,
            observed_at,
        })
    }
}

// Until this is complete the group can still fall back to individual admission.
// Keep the lease locked through publication, releasing it before recovery.
struct LeaseChange {
    lock: Lock,
    path: PathBuf,
    previous: Value,
    current: Value,
    grant: Value,
}

struct Prepared {
    count: u64,
    lease_lock: Lock,
    lease_path: PathBuf,
    lease: Value,
    transaction: Value,
    event_lines: String,
    audit_lines: String,
    placed: Vec<(u64, u32)>,
    answers: Vec<(Value, Value)>,
}

impl Journal {
    /// Commits before returning a receipt. The kernel remains responsible for domain admission.
    pub fn append(&mut self, input: &Value, now: &str) -> Result<Value> {
        self.append_with_event(input, now).map(|(receipt, _)| receipt)
    }
    /// The committed masked event and its unchanged durable receipt, under this writer's fence.
    pub fn append_with_event(&mut self, input: &Value, now: &str) -> Result<(Value, Value)> {
        // Every exit before the chain check and after it, up to the first file
        // move, is a refusal that left the verified journal as it was.
        self.refused_before_write = true;
        if self.provisional {
            return Err("journal_verification_pending".into());
        }
        let entry = Entry::parse(input, now)?;
        let _append = Lock::take_for_append(self.root.join("events.append.lock"))?;
        self.refused_before_write = false;
        self.verify_secret()?;
        if !self.unchanged_since_verified() {
            self.recover()?;
            self.verify()?;
        }
        self.refused_before_write = true;
        let prepared = self.prepare_append(&entry, &[])?;
        self.publish_append(prepared, &entry)?
            .pop()
            .ok_or_else(|| "durable_writer_input_invalid".into())
    }

    /// Group commit (1.1.85.3): consecutive events of one run committed under one
    /// transaction and one set of file syncs. Each answer is exactly what
    /// `append_with_event` would have answered for that event in order, and no
    /// answer exists before the shared commit (events, audit, head and anchor) is
    /// durable. A batch that cannot take the shared path for any reason that wrote
    /// nothing (another run, a control stream, a takeover, a foreign lease, a
    /// refusal, a changed journal) is appended one event at a time instead, which
    /// gives every refusal its usual answer. A failure after the files began to
    /// move fails every event of the batch, and recovery leaves the journal
    /// exactly at its previous commit, as for a single event.
    pub fn append_batch(&mut self, inputs: &[(Value, String)]) -> Vec<Result<(Value, Value)>> {
        self.append_group(inputs)
            .into_iter()
            .map(|(result, _)| result)
            .collect()
    }
    /// `append_batch`, with `last_append_refused_before_write` as it stood after each event.
    pub(crate) fn append_group(&mut self, inputs: &[(Value, String)]) -> Vec<(Result<(Value, Value)>, bool)> {
        if inputs.len() > 1 {
            match self.commit_group(inputs) {
                Some(Ok(answers)) => return answers.into_iter().map(|a| (Ok(a), false)).collect(),
                Some(Err(error)) => return inputs.iter().map(|_| (Err(error.clone()), false)).collect(),
                None => {}
            }
        }
        inputs
            .iter()
            .map(|(input, now)| {
                let result = self.append_with_event(input, now);
                (result, self.refused_before_write)
            })
            .collect()
    }
    /// `None`: nothing was written and the batch must take the one-by-one path.
    fn commit_group(&mut self, inputs: &[(Value, String)]) -> Option<Result<Vec<(Value, Value)>>> {
        self.refused_before_write = true;
        if self.provisional {
            return None;
        }
        let run = inputs.first()?.0["runId"]
            .as_str()
            .filter(|s| valid_stream(s) && !control_stream(s))?;
        let mut entries = Vec::with_capacity(inputs.len());
        for (input, now) in inputs {
            if input["runId"] != run || input["kind"] == "lease.takeover" {
                return None;
            }
            entries.push(Entry::parse(input, now).ok()?);
        }
        let (first, rest) = entries.split_first()?;
        let _append = Lock::take_for_append(self.root.join("events.append.lock")).ok()?;
        // A journal that changed under the writer is walked (and its refusals
        // answered) by the one-by-one path.
        if self.verify_secret().is_err() || !self.unchanged_since_verified() {
            return None;
        }
        let prepared = self.prepare_append(first, rest).ok()?;
        Some(self.publish_append(prepared, entries.last()?))
    }

    fn prepare_append(&self, first: &Entry<'_>, rest: &[Entry<'_>]) -> Result<Prepared> {
        let run = first.run;
        let control = control_stream(run);
        let start = if control { "project.created" } else { "run.started" };
        let mut previous = self.runs.get(run).map(|(seq, kind)| (*seq, kind.as_str()));
        let mut observed_at = first.observed_at;
        let mut now = first.now;
        let entries = std::iter::once(first).chain(rest);
        for entry in entries.clone() {
            if entry.seq != previous.map_or(1, |(seq, _)| seq + 1)
                || previous.is_none() != (entry.kind == start)
                || previous.is_some_and(|(_, kind)| terminal(kind))
            {
                return Err("invalid_codevalanche_agent_event_log".into());
            }
            previous = Some((entry.seq, entry.kind));
            // As before, test the margin at the latest observation and write
            // the heartbeat with the last event's clock.
            observed_at = observed_at.max(entry.observed_at);
            now = entry.now;
        }
        let LeaseChange {
            lock: lease_lock,
            path: lease_path,
            previous: old_lease,
            current: lease,
            grant,
        } = self.prepare_lease(first, !rest.is_empty(), observed_at, now)?;
        let count = integer(&self.head["eventCount"])?;
        let mut events_bytes = integer(&self.head["eventsBytes"])?;
        let mut audit_bytes = integer(&self.head["auditBytes"])?;
        let mut last_mac = self.head["lastMac"].clone();
        let mut event_lines = String::new();
        let mut audit_lines = String::new();
        let mut placed = Vec::with_capacity(rest.len() + 1);
        let mut answers = Vec::with_capacity(rest.len() + 1);
        for (n, entry) in entries.enumerate() {
            let seq = entry.seq;
            let event = masking::mask_event(entry.input, &self.secret)?;
            let line = stringify(&event, false);
            if line.len() > MAX_STORED_EVENT {
                return Err("durable_writer_event_too_large".into());
            }
            let digest = hash(&line);
            let mut audit = json!({
                "v":1, "line":count+n as u64+1, "runId":run, "seq":seq, "algorithm":"hmac-sha256",
                "keyId":self.manifest["audit"]["keyId"], "eventHash":format!("sha256:{digest}"), "previousMac":last_mac
            });
            audit["mac"] = json!(mac(&self.secret, &audit));
            last_mac = audit["mac"].clone();
            let audit_line = stringify(&audit, false);
            placed.push((events_bytes, line.len() as u32 + 1));
            events_bytes += line.len() as u64 + 1;
            audit_bytes += audit_line.len() as u64 + 1;
            if n == 0 {
                event_lines = line;
                audit_lines = audit_line;
            } else {
                event_lines.push_str(&line);
                audit_lines.push_str(&audit_line);
            }
            event_lines.push('\n');
            audit_lines.push('\n');
            answers.push((
                json!({"kind":"committed","runId":run,"seq":seq,"sha256":digest}),
                event,
            ));
        }
        let next = head(
            &self.manifest,
            &self.secret,
            count + answers.len() as u64,
            last_mac,
            events_bytes,
            audit_bytes,
        );
        let release = terminal(rest.last().unwrap_or(first).kind);
        let mut tx = json!({
            "v":1, "previousHead":self.head, "nextHead":next, "runId":run,
            "leaseGrant":grant, "previousLease":old_lease, "releaseLeaseOnCommit":release
        });
        tx["mac"] = json!(mac(&self.secret, &json!({"domain":TX_DOMAIN,"payload":tx})));
        Ok(Prepared {
            count,
            lease_lock,
            lease_path,
            lease,
            transaction: tx,
            event_lines,
            audit_lines,
            placed,
            answers,
        })
    }

    fn prepare_lease(
        &self,
        first: &Entry<'_>,
        grouped: bool,
        observed_at: DateTime<chrono::FixedOffset>,
        now: &str,
    ) -> Result<LeaseChange> {
        let Entry { kind, input, run, .. } = *first;
        let control = control_stream(run);
        let lease_path = lease_file(&self.root, run);
        let lease_lock = Lock::take_for_append(lease_path.with_extension("json.lock"))?;
        let old_lease = match disk::optional_lease(&lease_path) {
            // It names no owner, unless another process still works on the run.
            Err(_) if disk::left_blank(&lease_path) => {
                if worker_leases::held_by_another_process(&self.root, run, now) {
                    return Err("run_lease_held".into());
                }
                Value::Null
            }
            read => read?.unwrap_or(Value::Null),
        };
        let foreign = !old_lease.is_null() && old_lease["ownerId"] != self.owner;
        if foreign && grouped {
            return Err("run_lease_held".into());
        }
        // A control record carrying a prepared takeover grant pins the lease
        // clock to the grant, as Node's append does (`leaseNow`).
        let control_grant = if control && kind == "project.transition" {
            input["payload"].get("leaseGrant").cloned()
        } else {
            None
        };
        if foreign {
            if time(old_lease["expiresAt"].as_str().ok_or("run_lease_invalid")?)? > observed_at {
                return Err("run_lease_held".into());
            }
            if kind != "lease.takeover" && control_grant.is_none() {
                return Err("run_lease_expired_requires_takeover".into());
            }
        }
        let now = match &control_grant {
            Some(grant) => grant["heartbeatAt"]
                .as_str()
                .ok_or("run_lease_takeover_grant_mismatch")?,
            None => now,
        };
        if control_grant.is_some() && time(now)? > observed_at {
            return Err("project_control_lease_grant_future_clock".into());
        }
        let lease = if old_lease.is_null() || foreign {
            json!({"v":1,"ownerId":self.owner,"acquiredAt":now,"heartbeatAt":now,"expiresAt":add_ms(now,RUN_LEASE_TTL_MS)?})
        } else if control_grant.is_none() && lease_has_refresh_margin(&old_lease, observed_at) {
            old_lease.clone()
        } else {
            let mut lease = old_lease.clone();
            lease["heartbeatAt"] = json!(now);
            lease["expiresAt"] = json!(add_ms(now, RUN_LEASE_TTL_MS)?);
            lease
        };
        let reason = if old_lease.is_null() {
            "acquired"
        } else if foreign {
            "takeover"
        } else {
            "renewed"
        };
        let grant = json!({
            "ownerId":self.owner, "previousOwnerId":old_lease["ownerId"],
            "acquiredAt":lease["acquiredAt"], "heartbeatAt":lease["heartbeatAt"], "expiresAt":lease["expiresAt"],
            "previousHeartbeatAt":old_lease["heartbeatAt"], "previousExpiresAt":old_lease["expiresAt"],
            "reason":reason
        });
        if kind == "lease.takeover" && (reason != "takeover" || input["payload"] != grant)
            || control_grant
                .as_ref()
                .is_some_and(|g| reason != "takeover" || *g != grant)
        {
            return Err("run_lease_takeover_grant_mismatch".into());
        }
        Ok(LeaseChange {
            lock: lease_lock,
            path: lease_path,
            previous: old_lease,
            current: lease,
            grant,
        })
    }

    fn publish_append(&mut self, prepared: Prepared, last: &Entry<'_>) -> Result<Vec<(Value, Value)>> {
        let Prepared {
            count,
            lease_lock,
            lease_path,
            lease,
            transaction: mut tx,
            event_lines,
            audit_lines,
            placed,
            answers,
        } = prepared;
        // From here every failure closes the journal, a file that stays busy too.
        self.refused_before_write = false;
        // Both files are open before the transaction is written.
        let deadline = std::time::Instant::now() + disk::SHARING_BUDGET;
        let events_file = disk::open_append(&self.root.join("events.jsonl"), deadline)?;
        let audit_file = disk::open_append(&self.root.join("events.audit.jsonl"), deadline)?;
        // Now the files move; only a completed commit records them again.
        self.verified_files = None;
        let indexed = self.line_index.take();
        disk::atomic(&self.root.join("events.transaction.json"), &tx)?;
        let next = tx["nextHead"].take();
        let result = (|| {
            if tx["previousLease"] != lease {
                disk::atomic(&lease_path, &lease)?;
            }
            disk::append(events_file, event_lines.as_bytes())?;
            #[cfg(test)]
            write_fault(&self.root, "after_event_line")?;
            disk::append(audit_file, audit_lines.as_bytes())?;
            disk::atomic(&self.root.join("events.head.json"), &next)?;
            disk::atomic(&self.anchor, &next)?;
            Ok::<_, String>(())
        })();
        if let Err(error) = result {
            drop(lease_lock);
            self.recover()?;
            return Err(error);
        }
        if tx["releaseLeaseOnCommit"] == true {
            disk::remove(&lease_path)?;
        }
        #[cfg(test)]
        if answers.len() > 1 {
            write_fault(&self.root, "before_group_transaction_removed")?;
        }
        disk::remove(&self.root.join("events.transaction.json"))?;
        self.head = next;
        self.runs
            .insert(last.run.to_owned(), (last.seq, last.kind.to_owned()));
        self.verified_files = self.stamped(self.head.clone());
        self.commits += 1;
        self.line_index = indexed.filter(|index| index.lines == count).map(|mut index| {
            index.runs.entry(last.run.to_owned()).or_default().extend(placed);
            index.lines += answers.len() as u64;
            index
        });
        Ok(answers)
    }
}
