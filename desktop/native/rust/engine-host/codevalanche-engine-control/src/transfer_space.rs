//! In-process reservations on the staging volume. The disk already accounts
//! for written prefixes, so only bytes still to write belong in this ledger.
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Mutex;

const HEADROOM: u64 = 1 << 30;
static PENDING: Mutex<BTreeMap<String, u64>> = Mutex::new(BTreeMap::new());

fn volume(path: &Path) -> String {
    #[cfg(test)]
    if super::TEST_DISK_FREE.with(|value| value.get().is_some()) {
        return "synthetic-volume".into();
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if let Ok(metadata) = path.metadata() {
            return metadata.dev().to_string();
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::GetVolumePathNameW;
        let wide: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
        let mut root = vec![0u16; 32768];
        // SAFETY: wide is terminated and root is writable for the supplied character count.
        if unsafe { GetVolumePathNameW(wide.as_ptr(), root.as_mut_ptr(), root.len() as u32) } != 0 {
            let end = root.iter().position(|c| *c == 0).unwrap_or(root.len());
            return String::from_utf16_lossy(&root[..end]).to_ascii_lowercase();
        }
    }
    String::new()
}

#[derive(Default)]
pub(super) struct Reservation {
    key: String,
    remaining: u64,
    until_refresh: u64,
}

impl Reservation {
    pub(super) fn set(&mut self, path: &Path, needed: u64) -> Result<(), (u64, Option<u64>)> {
        if self.remaining == 0 {
            self.key = volume(path);
        }
        let mut ledger = PENDING.lock().unwrap_or_else(|e| e.into_inner());
        let others = ledger.get(&self.key).copied().unwrap_or(0).saturating_sub(self.remaining);
        if needed > 0 {
            if let Some(free) = super::free_space_bytes(path) {
                let usable = free.saturating_sub(HEADROOM).saturating_sub(others);
                if needed > usable {
                    // Report measured free space and the total requirement on this volume.
                    return Err((needed.saturating_add(others).saturating_add(HEADROOM), Some(free)));
                }
            }
        }
        let total = others.checked_add(needed).ok_or((u64::MAX, None))?;
        if total == 0 {
            ledger.remove(&self.key);
        } else {
            ledger.insert(self.key.clone(), total);
        }
        self.remaining = needed;
        self.until_refresh = 16 << 20;
        Ok(())
    }

    pub(super) fn restart(&mut self, path: &Path, discarded: u64) -> Result<(), (u64, Option<u64>)> {
        self.set(path, self.remaining.saturating_add(discarded))
    }

    pub(super) fn refresh(&mut self, path: &Path) -> Result<(), (u64, Option<u64>)> {
        if self.until_refresh == 0 {
            self.set(path, self.remaining)?;
        }
        Ok(())
    }

    pub(super) fn written(&mut self, bytes: u64) {
        if bytes == 0 { return; }
        let mut ledger = PENDING.lock().unwrap_or_else(|e| e.into_inner());
        let released = self.remaining.min(bytes);
        if let Some(total) = ledger.get_mut(&self.key) {
            *total -= released;
            if *total == 0 { ledger.remove(&self.key); }
        }
        self.remaining -= released;
        self.until_refresh = self.until_refresh.saturating_sub(released);
    }
}

impl Drop for Reservation {
    fn drop(&mut self) {
        self.written(self.remaining);
    }
}
