//! A process can die after reading a resume ticket but before replacing it.
//! The admission record therefore has to be readable and replaceable without
//! spending a single payload byte. The signed basename of one empty file
//! carries the balance. An OS file lock serializes its owners, including on
//! entry before the existing content-bearing compaction lock is opened.
use super::{hex_field, Bytes, CResult, RecordVerifier};
use codevalanche_fs_journal::atomic::{self, sync_dir};
use serde_json::{json, Value};
use std::{
    fs, io,
    path::{Path, PathBuf},
};

const GATE: &str = "events.archive-expiry.admission";
const PREFIX: &str = "events.archive-expiry.balance-";
const DOMAIN: &str = "codevalanche.archive-io-balance.v1";

#[derive(Clone, Copy, Default, PartialEq)]
pub(super) struct Balance {
    pub intent: u128,
    pub confirmed: Bytes,
    pub upper: Bytes,
    pub input: u64,
    pub covered: u64,
    // A positive value is the declared publication recovery input. Zero
    // transfers to a recovery owner. With publishing=false it can only
    // retire a spent, unpublished candidate against its original ledger.
    pub recovery_input: Option<u64>,
    pub publishing: bool,
    // Signed with the intent. A later deletion cannot reclassify a normal pass.
    pub forgetting: bool,
    pub legacy: bool,
}

pub(super) fn intent_tag(intent: &Value) -> CResult<u128> {
    let raw = intent
        .as_str()
        .filter(|s| s.len() == 64)
        .and_then(|s| s.get(..32))
        .ok_or("expiry_receipt_invalid")?;
    u128::from_str_radix(raw, 16).map_err(|_| "expiry_receipt_invalid".into())
}

impl Balance {
    pub fn resume_tick(self, ticket: &Value, cursor: &Value, hard: Bytes) -> CResult<Option<u64>> {
        if ticket["intent"] != cursor["intent"] {
            return Err("archive_work_ticket_invalid".into());
        }
        let tick = ticket["tick"]
            .as_u64()
            .ok_or("archive_work_ticket_invalid")?;
        let cursor_tick = cursor["budget"]["tick"]
            .as_u64()
            .ok_or("archive_checkpoint_invalid")?;
        let ticket_cap = Bytes {
            read: hex_field(&ticket["hardRead"])?,
            written: hex_field(&ticket["hardWrite"])?,
        };
        let confirmed = Bytes {
            read: hex_field(&ticket["read"])?,
            written: hex_field(&ticket["written"])?,
        };
        let upper = Bytes {
            read: hex_field(&ticket["readUpper"])?,
            written: hex_field(&ticket["writeUpper"])?,
        };
        // A previous writer could put deletion caps in a signed WORK ticket
        // while signing only an ordinary balance. Authenticate that exact pair
        // without importing the ticket's reservation or granting another byte.
        if hard != ticket_cap {
            let old_caps = super::caps_for(self.input, true, false);
            if self.legacy || self.publishing || self.forgetting || self.recovery_input.is_some()
                || hard != self.limit() || self.intent != intent_tag(&ticket["intent"])?
                || (ticket_cap.read, ticket_cap.written) != old_caps
                || confirmed.read > self.upper.read || confirmed.written > self.upper.written
            {
                return Err("archive_work_ticket_invalid".into());
            }
        }
        if confirmed.read > upper.read
            || confirmed.written > upper.written
            || upper.read > ticket_cap.read
            || upper.written > ticket_cap.written
        {
            return Err("archive_work_ticket_invalid".into());
        }
        if tick <= cursor_tick {
            return Ok(None);
        }
        if ticket["source"] != cursor["budget"]["checkpoint"]["sourceFileId"]
            || ticket["offset"] != cursor["budget"]["checkpoint"]["sourceOffset"]
        {
            return Err("archive_work_ticket_invalid".into());
        }
        if confirmed.read < hex_field(&cursor["confirmed"]["readBytes"])?
            || confirmed.written < hex_field(&cursor["confirmed"]["writtenBytes"])?
        {
            return Err("archive_work_ticket_invalid".into());
        }
        Ok(Some(tick.checked_add(1).ok_or("archive_work_ticket_invalid")?))
    }
    fn ceiling(self, bytes: u64) -> Bytes {
        let (read, written) = super::caps_for(bytes, self.forgetting, false);
        Bytes { read, written }
    }
    pub fn limit(self) -> Bytes {
        self.ceiling(self.input)
    }
    pub fn admission(self) -> Bytes {
        if self.publishing && !self.legacy && self.recovery_input != Some(0) {
            self.ceiling(self.covered)
        } else {
            self.limit()
        }
    }
    fn for_recovery(self) -> Option<Self> {
        let input = self.recovery_input.filter(|&n| n > 0)?;
        Some(Self { intent: self.intent, input, publishing: true, recovery_input: Some(0), ..Self::default() })
    }
    pub fn padding(self)->u64 {
        if self.publishing {0} else {256}
    }
    fn fields(self) -> String {
        let mut fields = format!(
            "{:x}.{:x}.{:x}.{:x}.{:x}.{:x}.{}.{}.{:032x}",
            self.confirmed.read,
            self.confirmed.written,
            self.upper.read,
            self.upper.written,
            self.input,
            self.covered,
            // Bit zero remains publication. Old readers reject the deletion bit.
            self.publishing as u8 | ((self.forgetting as u8) << 1),
            self.legacy as u8,
            self.intent
        );
        if let Some(bytes) = self.recovery_input {
            fields.push_str(&format!(".{bytes:x}"));
        }
        fields
    }
    fn parse(fields: &str) -> Option<Self> {
        let parts: Vec<_> = fields.split('.').collect();
        if !(9..=10).contains(&parts.len()) {
            return None;
        }
        let n = |i: usize| u64::from_str_radix(parts[i], 16).ok();
        let flag = |i: usize| match parts[i] {
            "0" => Some(false),
            "1" => Some(true),
            _ => None,
        };
        let b = Self {
            recovery_input: if parts.len() == 10 { Some(n(9)?) } else { None },
            intent: u128::from_str_radix(parts[8], 16).ok()?,
            confirmed: Bytes {
                read: n(0)?,
                written: n(1)?,
            },
            upper: Bytes {
                read: n(2)?,
                written: n(3)?,
            },
            input: n(4)?,
            covered: n(5)?,
            publishing: match parts[6] {
                "0" | "2" => false,
                "1" | "3" => true,
                _ => return None,
            },
            forgetting: matches!(parts[6], "2" | "3"),
            legacy: flag(7)?,
        };
        (b.fields() == fields
            && !(b.legacy && b.forgetting)
            && b.confirmed.read <= b.upper.read
            && b.confirmed.written <= b.upper.written
            && b.covered <= b.input
            && b.upper.read <= b.limit().read
            && b.upper.written <= b.limit().written)
            .then_some(b)
    }
}

pub(super) struct Book {
    root: PathBuf,
    gate: Option<fs::File>,
    signer: RecordVerifier,
    path: Option<PathBuf>,
    pub balance: Balance,
    pub commits: u64,
}

impl Book {
    pub fn open(root: &Path, signer: &RecordVerifier) -> CResult<Self> {
        let path = super::super::contained(root, &root.join(GATE))?;
        let gate = atomic::open_lock_file(&path).map_err(|e| e.to_string())?;
        match gate.try_lock() {
            Ok(()) => {}
            Err(fs::TryLockError::WouldBlock) => return Err("already_running".into()),
            Err(fs::TryLockError::Error(e)) => return Err(e.to_string()),
        }
        let mut book = Self {
            root: root.into(),
            gate: Some(gate),
            signer: signer.clone(),
            path: None,
            balance: Balance::default(),
            commits: 0,
        };
        for entry in fs::read_dir(root).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            let name = entry.file_name();
            let Some(name) = name.to_str().and_then(|n| n.strip_prefix(PREFIX)) else {
                continue;
            };
            let invalid = "archive_restart_balance_invalid";
            let (fields, mac) = name.rsplit_once('-').ok_or(invalid)?;
            if book.path.is_some()
                || !entry.file_type().map_err(|e| e.to_string())?.is_file()
                || entry.metadata().map_err(|e| e.to_string())?.len() != 0
                || !signer.verify(DOMAIN, &book.payload(fields), mac)
            {
                return Err(invalid.into());
            }
            book.balance = Balance::parse(fields).ok_or(invalid)?;
            book.path = Some(entry.path());
        }
        Ok(book)
    }
    fn payload(&self, fields: &str) -> serde_json::Value {
        json!([self.signer.manifest()["audit"]["logId"], fields])
    }
    pub fn release(&mut self) {
        self.gate.take();
    }
    pub fn exists(&self) -> bool {
        self.path.is_some()
    }
    // Called by the I/O observer while it owns Counts. Use only raw metadata
    // operations here: notifying that observer recursively would deadlock.
    pub fn save(&mut self, balance: Balance) -> io::Result<()> {
        if self.path.is_some() && self.balance == balance {
            return Ok(());
        }
        let fields = balance.fields();
        let dest = self.root.join(format!(
            "{PREFIX}{fields}-{}",
            self.signer.sign(DOMAIN, &self.payload(&fields))
        ));
        if let Some(old) = &self.path {
            atomic::move_entry(old, &dest)?;
        } else {
            atomic::create_new_file(&dest, b"")?;
        }
        self.commits += 1;
        self.path = Some(dest);
        self.balance = balance;
        sync_dir(&self.root).map_err(io::Error::other)
    }
    /// Commit the change of owner before the first cold read. A retry inherits
    /// the recovery high-water mark even if the previous process died in I/O.
    pub fn enter_recovery(&mut self) -> CResult<()> {
        if let Some(next) = self.balance.for_recovery() {
            self.save(next).map_err(|e| e.to_string())?;
        } else {
            self.retire_spent_job()?;
        }
        Ok(())
    }

    fn retire_spent_job(&mut self) -> CResult<()> {
        use super::super::{contained, expiry, ledger};
        let b = self.balance;
        if b.legacy || b.publishing || b.forgetting || b.recovery_input.is_some()
            || b.covered == 0 || b.upper.read != b.limit().read {
            return Ok(());
        }
        // The signed work allowance stays exhausted. The only possible
        // next operation reads two control documents and keeps the originals.
        // Neither the plan nor staged data can increase this allowance.
        let length = |name: &str, max: u64| -> CResult<u64> {
            let path = contained(&self.root, &self.root.join(name))?;
            let meta = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
            if !meta.is_file() || meta.len() == 0 || meta.len() > max {
                return Err("archive_recovery_input_invalid".into());
            }
            Ok(meta.len())
        };
        let input = length(expiry::RECEIPT, ledger::MAX_LEDGER_BYTES * 3)?
            + length(ledger::LEDGER, ledger::MAX_LEDGER_BYTES)?;
        let dir = expiry::backup_directory(&self.root, b.intent)?;
        let name = self.path.as_deref().and_then(Path::file_name).ok_or("archive_restart_balance_missing")?;
        // The original signed balance is the name of an empty file. Make
        // its backup durable before renaming the working balance.
        let copy = contained(&self.root, &dir.join(name))?;
        match fs::symlink_metadata(&copy) {
            Ok(meta) if meta.is_file() && meta.len() == 0 => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound =>
                atomic::create_new_file(&copy, b"").map_err(|e| e.to_string())?,
            _ => return Err("archive_recovery_backup_conflict".into()),
        }
        sync_dir(&dir).map_err(|e| e.to_string())?;
        sync_dir(&self.root).map_err(|e| e.to_string())?;
        self.save(Balance {
            input, intent: b.intent, recovery_input: Some(0), ..Balance::default()
        }).map_err(|e| e.to_string())
    }
    pub fn reserve(&mut self, used: Bytes, write: bool, bytes: u64) -> io::Result<()> {
        if self.gate.is_none() {return Err(io::Error::other("archive_restart_owner_released"));}
        let mut balance = self.balance;
        let padding=balance.padding();
        let cap = balance.admission();
        let (old, limit, upper) = if write {
            (used.written, cap.written, &mut balance.upper.written)
        } else {
            (used.read, cap.read, &mut balance.upper.read)
        };
        let end = old
            .checked_add(bytes)
            .filter(|n| *n <= limit)
            .ok_or_else(|| io::Error::other("compaction_io_budget_exhausted"))?;
        if end <= *upper {
            return Ok(());
        }
        // Small repeated control reads share a reservation in a living owner.
        // A subsequent owner charges even the unused tail of this window.
        *upper = end.saturating_add(padding).min(limit);
        self.save(balance)
    }
    pub fn clear(&mut self) -> CResult<()> {
        if let Some(path) = &self.path {
            fs::remove_file(path).map_err(|e| e.to_string())?;
            self.path = None;
            sync_dir(&self.root).map_err(|e| e.to_string())?;
        }
        Ok(())
    }
}
