use super::*;
use std::collections::BTreeSet;
struct Reservation {
    original: Json,
    owner: Json,
    expires: Json,
}
pub struct Journal {
    identity: Identity,
    identity_hash: String,
    domains: Domains,
    pub records: Vec<Json>,
    pub stable_bytes: Vec<u8>,
    pub repaired_torn_tail: bool,
    pub journal_revision: usize,
    pub journal_digest: Option<String>,
    initialized: bool,
    branch_anchor: Json,
    accepted: Vec<Json>,
    head: Option<String>,
    active: Option<Reservation>,
    seen_reservations: BTreeSet<JsString>,
    seen_drivers: BTreeSet<JsString>,
    seen_turns: BTreeSet<JsString>,
    seen_runs: BTreeSet<JsString>,
    collect_accepted: bool,
    collect_records: bool,
}
impl Journal {
    pub(super) fn new(
        identity: &Identity,
        domains: Domains,
        accepted: bool,
        records: bool,
    ) -> Result<Self> {
        Ok(Self {
            identity: identity.clone(),
            identity_hash: identity_hash(identity, domains)?,
            domains,
            records: Vec::new(),
            stable_bytes: Vec::new(),
            repaired_torn_tail: false,
            journal_revision: 0,
            journal_digest: None,
            initialized: false,
            branch_anchor: Json::Null,
            accepted: Vec::new(),
            head: None,
            active: None,
            seen_reservations: BTreeSet::new(),
            seen_drivers: BTreeSet::new(),
            seen_turns: BTreeSet::new(),
            seen_runs: BTreeSet::new(),
            collect_accepted: accepted,
            collect_records: records,
        })
    }
    pub fn snapshot(&self) -> Json {
        self.snapshot_with(self.accepted.clone())
    }
    pub(super) fn into_snapshot(mut self) -> Json {
        let accepted = std::mem::take(&mut self.accepted);
        self.snapshot_with(accepted)
    }
    fn snapshot_with(&self, accepted: Vec<Json>) -> Json {
        object([
            ("identity", contract::identity_json(&self.identity)),
            ("identityHash", string(&self.identity_hash)),
            ("branchAnchor", self.branch_anchor.clone()),
            ("journalRevision", number(self.journal_revision)),
            (
                "journalDigest",
                self.journal_digest
                    .as_ref()
                    .map_or(Json::Null, |s| string(s)),
            ),
            (
                "headWatermark",
                self.head.as_ref().map_or(Json::Null, |s| string(s)),
            ),
            (
                "activeReservation",
                self.active
                    .as_ref()
                    .map_or(Json::Null, |r| self.reservation_view(r)),
            ),
            ("acceptedTurns", Json::Array(accepted)),
            ("repairedTornTail", Json::Bool(self.repaired_torn_tail)),
        ])
    }
    fn reservation_view(&self, r: &Reservation) -> Json {
        let mut handle = IndexMap::new();
        handle.insert("identityHash".into(), string(&self.identity_hash));
        for key in [
            "reservationId",
            "driverRunId",
            "turnKey",
            "baseRevision",
            "baseDigest",
            "baseWatermark",
        ] {
            handle.insert(key.into(), r.original.get(key).clone());
        }
        object([
            ("handle", Json::Object(handle)),
            ("owner", r.owner.clone()),
            ("reservedAt", r.original.get("at").clone()),
            ("expiresAt", r.expires.clone()),
        ])
    }
    pub(super) fn consume(&mut self, record: &Json, line: usize) -> Result<()> {
        self.validate_record(record, line)?;
        let revision = record.get("rev").number().unwrap() as usize;
        if revision != self.journal_revision + 1
            || record.get("prevDigest").text() != self.journal_digest
        {
            return Err(corrupt(format!("chain_position:{revision}")));
        }
        let kind = record.get("type").text().unwrap();
        if kind == "initialized" {
            if self.journal_revision != 0 || self.initialized {
                return Err(corrupt("duplicate_initialization"));
            }
            self.initialized = true;
            self.branch_anchor = record.get("branchAnchor").clone();
            self.head = self.branch_anchor.get("sourceWatermark").text();
        } else if !self.initialized {
            return Err(corrupt("missing_initialization"));
        } else if kind == "reserved" {
            self.reserve(record, revision)?;
        } else {
            let r = self
                .active
                .as_mut()
                .filter(|r| {
                    r.original.get("reservationId").string() == record.get("reservationId").string()
                        && r.original.get("driverRunId").string()
                            == record.get("driverRunId").string()
                        && r.original.get("turnKey").string() == record.get("turnKey").string()
                })
                .ok_or_else(|| corrupt(format!("invalid_reservation_transition:{revision}")))?;
            match kind.as_str() {
                "recovered" => {
                    r.owner = record.get("owner").clone();
                    r.expires = record.get("expiresAt").clone();
                }
                "aborted" => {
                    self.active = None;
                }
                "accepted" => {
                    let run = record.get("runId").string().unwrap().clone();
                    if self.seen_runs.contains(&run) {
                        return Err(corrupt(format!("duplicate_terminal_run:{revision}")));
                    }
                    if record.get("baseRevision").number()
                        != r.original.get("baseRevision").number()
                        || record.get("baseDigest").text() != r.original.get("baseDigest").text()
                        || record.get("parentWatermark").text()
                            != r.original.get("baseWatermark").text()
                        || self.head != record.get("parentWatermark").text()
                    {
                        return Err(corrupt(format!("accepted_cas:{revision}")));
                    }
                    self.seen_runs.insert(run);
                    self.active = None;
                    let watermark =
                        format!("ctv1:{revision}:{}", record.get("digest").text().unwrap());
                    self.head = Some(watermark.clone());
                    if self.collect_accepted {
                        let mut turn = IndexMap::new();
                        turn.insert("revision".into(), number(revision));
                        turn.insert("watermark".into(), string(&watermark));
                        for key in [
                            "parentWatermark",
                            "reservationId",
                            "driverRunId",
                            "runId",
                            "turnKey",
                        ] {
                            turn.insert(key.into(), record.get(key).clone());
                        }
                        turn.insert("acceptedAt".into(), record.get("at").clone());
                        for key in [
                            "userMessage",
                            "assistantMessage",
                            "replayFacts",
                            "hashes",
                            "executed",
                            "providerOpaqueReference",
                        ] {
                            if has(record, key) {
                                turn.insert(key.into(), record.get(key).clone());
                            }
                        }
                        self.accepted.push(Json::Object(turn));
                    }
                }
                _ => return Err(corrupt(format!("record_type:{line}"))),
            }
        }
        self.journal_revision = revision;
        self.journal_digest = record.get("digest").text();
        if self.collect_records {
            self.records.push(record.clone());
        }
        Ok(())
    }
    fn reserve(&mut self, record: &Json, revision: usize) -> Result<()> {
        if self.active.is_some() {
            return Err(corrupt(format!("parallel_reservation:{revision}")));
        }
        let id = record.get("reservationId").string().unwrap().clone();
        if self.seen_reservations.contains(&id) {
            return Err(corrupt(format!(
                "duplicate_reservation:{}",
                id.to_utf8_lossy()
            )));
        }
        let driver = record.get("driverRunId").string().unwrap().clone();
        let turn = record.get("turnKey").string().unwrap().clone();
        if self.seen_drivers.contains(&driver) || self.seen_turns.contains(&turn) {
            return Err(corrupt(format!("duplicate_run_binding:{revision}")));
        }
        let (head_rev, head_digest) = self
            .head
            .as_ref()
            .map(|head| contract::watermark(&string(head)).map(|(r, d)| (r, Some(d))))
            .transpose()?
            .unwrap_or((0, None));
        if record.get("baseWatermark").text() != self.head
            || record.get("baseRevision").number() != Some(head_rev as f64)
            || record.get("baseDigest").text() != head_digest
        {
            return Err(corrupt(format!("reservation_cas:{revision}")));
        }
        self.seen_reservations.insert(id);
        self.seen_drivers.insert(driver);
        self.seen_turns.insert(turn);
        self.active = Some(Reservation {
            original: record.clone(),
            owner: record.get("owner").clone(),
            expires: record.get("expiresAt").clone(),
        });
        Ok(())
    }
    fn validate_record(&self, record: &Json, line: usize) -> Result<()> {
        let result = (|| {
            if record.object().is_none() {
                return Err(corrupt(format!("record_shape:{line}")));
            }
            if line == 1
                && contract::safe_number(record.get("rev"), 2.0, 9007199254740991.0).is_some()
            {
                return Err(corrupt(format!(
                    "ledger_trim_unsupported:{}",
                    record.get("rev").number().unwrap()
                )));
            }
            if record.get("v").number() != Some(1.0)
                || record.get("rev").number() != Some(line as f64)
                || record.get("type").string().is_none()
            {
                return Err(corrupt(format!("record_header:{line}")));
            }
            let id = contract::parse_identity(record.get("identity"))?;
            if !contract::same_identity(&id, &self.identity)
                || !record.get("identityHash").eq(&self.identity_hash)
            {
                return Err(error("ledger_identity_mismatch", &format!("line_{line}")));
            }
            if !record
                .get("identityHash")
                .eq(&identity_hash(&id, self.domains)?)
            {
                return Err(corrupt(format!("identity_hash:{line}")));
            }
            if contract::sha(record.get("digest"), "digest").is_err() {
                return Err(corrupt(format!("digest:{line}")));
            }
            if !record
                .get("digest")
                .eq(&record_digest(&without(record, &["digest"]), self.domains))
            {
                return Err(corrupt(format!("checksum:{line}")));
            }
            if contract::safe_number(record.get("rev"), 1.0, 9007199254740991.0).is_none() {
                return Err(corrupt(format!("revision:{line}")));
            }
            if contract::date(record.get("at"), "at").is_err() {
                return Err(corrupt(format!("at:{line}")));
            }
            if !has(record, "prevDigest")
                || (!null(record.get("prevDigest"))
                    && contract::sha(record.get("prevDigest"), "prevDigest").is_err())
            {
                return Err(corrupt(format!("prev_digest:{line}")));
            }
            validate_event(record, line)
        })();
        result.map_err(|e| {
            if e.code == "ledger_identity_mismatch" || e.code == "ledger_corrupt" {
                e
            } else {
                corrupt(format!("validation:{line}"))
            }
        })
    }
}
fn validate_event(record: &Json, line: usize) -> Result<()> {
    if record.get("type").eq("initialized") {
        if !has(record, "branchAnchor") || !null(record.get("branchAnchor")) {
            let anchor = record.get("branchAnchor");
            if !truthy(anchor) {
                return Err(corrupt(format!("branch_anchor:{line}")));
            }
            contract::parse_identity(anchor.get("sourceIdentity"))?;
            contract::watermark(anchor.get("sourceWatermark"))?;
        }
        return Ok(());
    }
    for field in ["reservationId", "driverRunId", "turnKey"] {
        contract::identifier(record.get(field), field)?;
    }
    if record.get("type").eq("reserved") {
        validate_base(record, "baseWatermark", line)?;
        validate_owner(record.get("owner"), line)?;
        if contract::date(record.get("expiresAt"), "expiresAt").is_err() {
            return Err(corrupt(format!("expires:{line}")));
        }
    } else if record.get("type").eq("recovered") {
        validate_owner(record.get("owner"), line)?;
        if contract::date(record.get("expiresAt"), "expiresAt").is_err() {
            return Err(corrupt(format!("expires:{line}")));
        }
    } else if record.get("type").eq("aborted") {
        if !record.get("reason").eq("caller") && !record.get("reason").eq("stale_recovered") {
            return Err(corrupt(format!("abort_reason:{line}")));
        }
    } else if record.get("type").eq("accepted") {
        contract::identifier(record.get("runId"), "runId")?;
        validate_base(record, "parentWatermark", line)?;
        contract::hashes(record.get("hashes"))?;
        let user = contract::canonical_message(record.get("userMessage"), "userMessage")?;
        let assistant =
            contract::canonical_message(record.get("assistantMessage"), "assistantMessage")?;
        let facts = contract::replay_facts(record.get("replayFacts"))?;
        let derived = contract::build_hashes(&user, &assistant, &facts)?;
        if stable_json(&derived) != stable_json(record.get("hashes")) {
            return Err(corrupt(format!("content_hash_mismatch:{line}")));
        }
        contract::executed(record.get("executed"))?;
        contract::provider_reference(record.get("providerOpaqueReference"))?;
    } else {
        return Err(corrupt(format!("record_type:{line}")));
    }
    Ok(())
}
fn validate_base(record: &Json, watermark_key: &str, line: usize) -> Result<()> {
    let Some(rev) = contract::safe_number(record.get("baseRevision"), 0.0, 9007199254740991.0)
    else {
        return Err(corrupt(format!("base_revision:{line}")));
    };
    if has(record, watermark_key) && null(record.get(watermark_key)) {
        if rev != 0.0 || !has(record, "baseDigest") || !null(record.get("baseDigest")) {
            return Err(corrupt(format!("null_base:{line}")));
        }
        return Ok(());
    }
    if record.get(watermark_key).string().is_none() {
        return Err(corrupt(format!("base_watermark:{line}")));
    }
    let (parsed, digest) = contract::watermark(record.get(watermark_key))?;
    if parsed as f64 != rev || !record.get("baseDigest").eq(&digest) {
        return Err(corrupt(format!("base_tuple:{line}")));
    }
    Ok(())
}
fn validate_owner(owner: &Json, line: usize) -> Result<()> {
    if !truthy(owner)
        || contract::safe_number(owner.get("pid"), 1.0, 9007199254740991.0).is_none()
        || owner.get("host").string().is_none_or(|s| s.is_empty())
        || owner
            .get("processStartedAtMs")
            .number()
            .is_none_or(|n| !n.is_finite())
    {
        return Err(corrupt(format!("owner:{line}")));
    }
    Ok(())
}
pub fn parse_journal(
    bytes: &[u8],
    identity: &Identity,
    domains: Domains,
    limits: Limits,
) -> Result<Journal> {
    if limits.max_bytes.is_some_and(|max| bytes.len() as u64 > max) {
        return Err(error("canonical_ledger_resource_limit", "max_bytes"));
    }
    let mut state = Journal::new(identity, domains, true, true)?;
    let stable = strip_tail(bytes);
    state.repaired_torn_tail = stable.len() != bytes.len();
    state.stable_bytes = stable.clone();
    if stable.is_empty() {
        return Ok(state);
    }
    for (index, line) in stable[..stable.len() - 1]
        .split(|b| *b == b'\n')
        .enumerate()
    {
        if limits.max_records.is_some_and(|max| index >= max)
            || limits.max_line_bytes.is_some_and(|max| line.len() > max)
        {
            return Err(error("canonical_ledger_resource_limit", "record"));
        }
        if line.is_empty() {
            return Err(corrupt(format!("blank_line:{}", index + 1)));
        }
        let text = String::from_utf8_lossy(line);
        let record: Json = serde_json::from_str(&text)
            .map_err(|_| corrupt(format!("invalid_json:{}", index + 1)))?;
        state.consume(&record, index + 1)?;
    }
    Ok(state)
}
fn strip_tail(bytes: &[u8]) -> Vec<u8> {
    if bytes.is_empty() || bytes.last() == Some(&b'\n') {
        return bytes.to_vec();
    }
    let end = bytes.iter().rposition(|b| *b == b'\n').map_or(0, |i| i + 1);
    if serde_json::from_str::<Json>(&String::from_utf8_lossy(&bytes[end..])).is_ok() {
        let mut result = bytes.to_vec();
        result.push(b'\n');
        result
    } else {
        bytes[..end].to_vec()
    }
}
