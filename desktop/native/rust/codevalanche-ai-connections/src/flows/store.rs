//! The durable record store of a flow service: one private directory of
//! `<owner hash>_<request id>.json` records and one `<target>.lease` per target
//! that has an unsettled flow, every change made under the target's exact source
//! fence. Both flow services keep their records here; they differ in the record,
//! the directory, and what a lease names.
//!
//! Private safe metadata only: no process ids, credentials, outputs or homes.
use crate::configured::{
    fsx,
    identity::Env,
    managed,
    ojson::{write_string_wtf, J},
};
use std::{
    fs,
    marker::PhantomData,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

pub const MAX_RECORDS: usize = 256;
pub const RETAIN_TERMINAL_MS: u64 = 30 * 60 * 1000;
pub type Clock = Arc<dyn Fn() -> u64 + Send + Sync>;

pub trait Flow: Clone + Send + 'static {
    /// The record directory under the profile.
    const ROOT: &'static str;
    fn owner_hash(&self) -> &str;
    fn request_id(&self) -> &str;
    fn flow_id(&self) -> &str;
    fn settled(&self) -> bool;
    fn updated_at(&self) -> u64;
    /// The file whose presence says the target has an unsettled flow.
    fn lease_name(&self) -> String;
    /// The source the lease and the records of this target are changed under.
    fn fence_key(&self) -> String;
    /// The record schema: `None` for anything that is not exactly a record.
    fn parse(value: &J) -> Option<Self>;
    fn render(&self) -> String;
    /// A save may only change the flow it was claimed for.
    fn same_flow(previous: &Self, next: &Self) -> bool;
}

pub fn is_hash(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub struct Store<F: Flow> {
    user_data: PathBuf,
    root: PathBuf,
    env: Env,
    now: Clock,
    ready: Mutex<bool>,
    _flow: PhantomData<fn() -> F>,
}

fn lease_text(owner_hash: &str, flow_id: &str) -> String {
    let mut out = String::from("{\"schemaVersion\":1,\"ownerHash\":");
    write_string_wtf(&mut out, owner_hash);
    out.push_str(",\"flowId\":");
    write_string_wtf(&mut out, flow_id);
    out.push('}');
    out
}

impl<F: Flow> Store<F> {
    /// `None` unless the profile is declared as an absolute path.
    pub fn new(user_data: &str, now: Clock) -> Option<Self> {
        let trimmed = crate::trim_ecma(user_data);
        let path = PathBuf::from(trimmed);
        if trimmed.is_empty() || !path.is_absolute() {
            return None;
        }
        Some(Self {
            root: fsx::join(&path, F::ROOT),
            env: Env::new(Some(trimmed)),
            user_data: path,
            now,
            ready: Mutex::new(false),
            _flow: PhantomData,
        })
    }

    fn safe_directory(&self, directory: &Path) -> Result<(), ()> {
        if fsx::real_directory(directory) {
            Ok(())
        } else {
            Err(())
        }
    }
    fn init(&self) -> Result<(), ()> {
        let mut ready = self.ready.lock().unwrap_or_else(|e| e.into_inner());
        if *ready {
            return Ok(());
        }
        self.safe_directory(&self.user_data)?;
        fs::create_dir_all(&self.root).map_err(|_| ())?;
        self.safe_directory(&self.root)?;
        fsx::ensure_private_directory(&self.root)?;
        self.safe_directory(&self.root)?;
        *ready = true;
        Ok(())
    }

    fn record_name(owner_hash: &str, request_id: &str) -> String {
        format!("{owner_hash}_{request_id}.json")
    }
    /// `readJson`: the parsed file, or `None` for anything unusual. Fails only when the directory is.
    fn read_json(&self, name: &str) -> Result<Option<J>, ()> {
        self.safe_directory(&self.root)?;
        if name.is_empty() || !name.bytes().all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'_' | b'.' | b'-')) {
            return Ok(None);
        }
        Ok(fsx::read_json_file(&self.root.join(name), 8192).ok())
    }
    fn files(&self) -> Result<Vec<String>, ()> {
        let mut names: Vec<String> = fs::read_dir(&self.root)
            .map_err(|_| ())?
            .filter_map(|e| e.ok())
            .filter_map(|e| e.file_name().into_string().ok())
            .filter(|name| {
                name.strip_suffix(".json").is_some_and(|stem| {
                    stem.len() == 64 + 1 + 36
                        && stem.as_bytes()[64] == b'_'
                        && is_hash(&stem[..64])
                        && stem[65..].bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f' | b'-'))
                })
            })
            .collect();
        names.sort();
        Ok(names)
    }
    fn records(&self) -> Result<Vec<F>, ()> {
        let mut out = Vec::new();
        for name in self.files()? {
            if let Some(record) = self.read_json(&name)?.and_then(|v| F::parse(&v)) {
                if Self::record_name(record.owner_hash(), record.request_id()) == name {
                    out.push(record);
                }
            }
        }
        Ok(out)
    }
    fn write_exclusive(&self, name: &str, text: &str) -> Result<(), ()> {
        self.safe_directory(&self.root)?;
        fsx::write_exclusive(&self.root.join(name), format!("{text}\n").as_bytes())
    }
    fn lease_of(&self, name: &str) -> Result<Option<(String, String)>, ()> {
        let Some(value) = self.read_json(name)? else { return Ok(None) };
        let J::Obj(entries) = &value else { return Ok(None) };
        let known = ["schemaVersion", "flowId", "ownerHash"];
        if entries.len() != 3 || entries.iter().any(|(k, _)| !known.contains(&k.as_str())) {
            return Ok(None);
        }
        let (Some(J::Num(version)), Some(flow), Some(owner)) = (value.get("schemaVersion"), value.get("flowId").and_then(J::as_str), value.get("ownerHash").and_then(J::as_str)) else {
            return Ok(None);
        };
        Ok((*version == 1.0 && crate::configured::schema::zod_uuid(flow) && is_hash(owner)).then(|| (flow.to_owned(), owner.to_owned())))
    }
    /// `release`: drops the lease only when it is exactly this flow's.
    fn release(&self, record: &F) -> Result<(), ()> {
        if let Some((flow, owner)) = self.lease_of(&record.lease_name())? {
            if flow == record.flow_id() && owner == record.owner_hash() {
                fs::remove_file(self.root.join(record.lease_name())).map_err(|_| ())?;
            }
        }
        Ok(())
    }
    /// A lease whose flow already settled has no holder; it is released.
    fn release_finished_lease(&self, record: &F) -> Result<bool, ()> {
        let Some((flow, owner)) = self.lease_of(&record.lease_name())? else { return Ok(false) };
        let finished = self
            .records()?
            .into_iter()
            .find(|row| row.flow_id() == flow && row.owner_hash() == owner && row.settled() && row.lease_name() == record.lease_name());
        match finished {
            Some(row) => {
                self.release(&row)?;
                Ok(true)
            }
            None => Ok(false),
        }
    }
    /// Missing is different from unreadable or malformed: unknown owners keep their possible provenance.
    fn retains_terminal_lease_proof(&self, record: &F) -> Result<bool, ()> {
        let name = record.lease_name();
        if let Some((flow, owner)) = self.lease_of(&name)? {
            return Ok(flow == record.flow_id() && owner == record.owner_hash());
        }
        match fs::symlink_metadata(self.root.join(&name)) {
            Ok(_) => Ok(true),
            Err(e) => Ok(e.kind() != std::io::ErrorKind::NotFound),
        }
    }
    fn acquire(&self, record: &F) -> Option<managed::SourceFence> {
        // Contended or unknown source ownership never permits a writer.
        managed::acquire_source_fence(&self.env, &record.fence_key()).ok()
    }
    fn read_request(&self, owner_hash: &str, request_id: &str) -> Result<Option<F>, ()> {
        let name = Self::record_name(owner_hash, request_id);
        Ok(self
            .read_json(&name)?
            .and_then(|v| F::parse(&v))
            .filter(|r| r.owner_hash() == owner_hash && r.request_id() == request_id))
    }
    fn collect_expired(&self) -> Result<(), ()> {
        let now = (self.now)();
        for old in self.records()? {
            if !old.settled() || now.saturating_sub(old.updated_at()) <= RETAIN_TERMINAL_MS && now >= old.updated_at() {
                continue;
            }
            let Some(fence) = self.acquire(&old) else { continue };
            let outcome = (|| -> Result<(), ()> {
                // No unrelated source lock is held; re-read after acquiring this exact owner.
                let fresh = self.read_request(old.owner_hash(), old.request_id())?;
                if let Some(fresh) = fresh {
                    let now = (self.now)();
                    if fresh.flow_id() == old.flow_id()
                        && fresh.lease_name() == old.lease_name()
                        && fresh.settled()
                        && now.saturating_sub(fresh.updated_at()) > RETAIN_TERMINAL_MS
                        && !self.retains_terminal_lease_proof(&fresh)?
                    {
                        fs::remove_file(self.root.join(Self::record_name(fresh.owner_hash(), fresh.request_id()))).map_err(|_| ())?;
                    }
                }
                Ok(())
            })();
            fence.release();
            outcome?;
        }
        Ok(())
    }

    pub fn find_request(&self, owner_hash: &str, request_id: &str) -> Result<Option<F>, ()> {
        self.init()?;
        if !is_hash(owner_hash) || !crate::configured::schema::zod_uuid(request_id) {
            return Ok(None);
        }
        self.read_request(owner_hash, request_id)
    }
    pub fn find_flow(&self, owner_hash: &str, flow_id: &str) -> Result<Option<F>, ()> {
        self.init()?;
        Ok(self.records()?.into_iter().find(|r| r.owner_hash() == owner_hash && r.flow_id() == flow_id))
    }
    /// The newest record of a target, an unsettled one first.
    pub fn find_target(&self, matches: impl Fn(&F) -> bool) -> Result<Option<F>, ()> {
        self.init()?;
        let mut rows: Vec<F> = self.records()?.into_iter().filter(|r| matches(r)).collect();
        rows.sort_by(|a, b| a.settled().cmp(&b.settled()).then(b.updated_at().cmp(&a.updated_at())));
        Ok(rows.into_iter().next())
    }
    /// `claim`: the record and the lease of its target, or `false` when either is taken.
    pub fn claim(&self, record: &F) -> Result<bool, ()> {
        self.init()?;
        if F::parse(&crate::configured::ojson::parse_wtf(&record.render()).ok_or(())?).is_none() {
            return Err(());
        }
        if self.files()?.len() >= MAX_RECORDS {
            let Some(fence) = self.acquire(record) else { return Ok(false) };
            let outcome = (|| -> Result<bool, ()> {
                if self.read_request(record.owner_hash(), record.request_id())?.is_some() {
                    return Ok(false);
                }
                self.release_finished_lease(record)?;
                Ok(true)
            })();
            fence.release();
            if !outcome? {
                return Ok(false);
            }
            self.collect_expired()?;
        }
        let Some(fence) = self.acquire(record) else { return Ok(false) };
        let outcome = (|| -> Result<bool, ()> {
            if self.read_request(record.owner_hash(), record.request_id())?.is_some() || self.files()?.len() >= MAX_RECORDS {
                return Ok(false);
            }
            let lease = lease_text(record.owner_hash(), record.flow_id());
            if self.write_exclusive(&record.lease_name(), &lease).is_err() {
                // The same source fence spans compare/unlink/replacement. Unknown lease owners remain inert.
                if !self.release_finished_lease(record)? {
                    return Ok(false);
                }
                if self.write_exclusive(&record.lease_name(), &lease).is_err() {
                    return Ok(false);
                }
            }
            if self.write_exclusive(&Self::record_name(record.owner_hash(), record.request_id()), &record.render()).is_ok() {
                return Ok(true);
            }
            self.release(record)?;
            Ok(false)
        })();
        fence.release();
        outcome
    }
    /// `save`: replaces the record of an existing request, atomically; a settled flow gives up its lease.
    pub fn save(&self, record: &F) -> Result<(), ()> {
        self.save_inner(record, None).map(|_| ())
    }
    /// Recovery changes operation metadata only when its exact captured
    /// record is still current under the existing source fence.
    pub fn compare_and_save(&self, expected: &F, record: &F) -> Result<bool, ()> {
        self.save_inner(record, Some(expected))
    }
    fn save_inner(&self, record: &F, expected: Option<&F>) -> Result<bool, ()> {
        self.init()?;
        if F::parse(&crate::configured::ojson::parse_wtf(&record.render()).ok_or(())?).is_none() {
            return Err(());
        }
        let fence = self.acquire(record).ok_or(())?;
        let outcome = (|| -> Result<bool, ()> {
            let previous = self.read_request(record.owner_hash(), record.request_id())?.ok_or(())?;
            if !F::same_flow(&previous, record) {
                return Err(());
            }
            if let Some(expected) = expected {
                let parsed = F::parse(&crate::configured::ojson::parse_wtf(&expected.render()).ok_or(())?).ok_or(())?;
                if previous.render() != parsed.render() { return Ok(false); }
            }
            let name = Self::record_name(record.owner_hash(), record.request_id());
            let temp = format!("{name}.{}.tmp", uuid::Uuid::new_v4());
            self.write_exclusive(&temp, &record.render())?;
            let renamed = (|| -> Result<(), ()> {
                self.safe_directory(&self.root)?;
                codevalanche_fs_journal::atomic::move_entry(&self.root.join(&temp), &self.root.join(&name)).map_err(|_| ())
            })();
            let _ = fs::remove_file(self.root.join(&temp));
            renamed?;
            if record.settled() {
                self.release(record)?;
            }
            Ok(true)
        })();
        fence.release();
        outcome
    }
}
