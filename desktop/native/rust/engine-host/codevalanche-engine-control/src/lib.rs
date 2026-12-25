//! Shared native control-plane adapters.
extern crate self as codevalanche_engine_control;

mod prompt_prefix;
pub use prompt_prefix::{
    prompt_prefix_cache_enabled, request_prompt_prefix_reuse, REMOTE_KILL_SWITCH_SCHEMA,
};
pub mod artifact_lease;
pub mod runtime_pack_lease;
pub mod windows_packs;

pub mod contained_spawn;
pub mod diagnostic;

// FN-2: the existing native registry/transfer owners are reusable in process.
#[cfg(not(windows))]
use std::fs;
use std::time::{SystemTime, UNIX_EPOCH};
pub mod catalog;
pub mod discovery;
pub mod hardware;
pub mod instance_binding;
pub mod orphans;
pub mod registry;
pub mod store;
#[path = "runtime_domain.rs"]
pub mod runtime;
pub mod transfer;
pub const INSTANCE_BINDING_HEADER: &str = instance_binding::HEADER;
mod chat_template_launch;
pub mod runtime_settings;
include!("runtime_settings_wire_constants.generated.rs");
use catalog::CatalogEntry;
use std::path::{Path, PathBuf};
#[cfg(test)]
mod tests {
    use std::path::Path;
    // Same process-isolated settings probe as the existing binary test owner.
    pub(crate) fn settings_probe(test_name: &str, file: &Path, mode: &str) -> std::process::Output {
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", test_name, "--nocapture"])
            .env("CODEVALANCHE_MANAGED_ENGINE_RUNTIME_SETTINGS_PATH", file)
            .env("CODEVALANCHE_L1_SETTINGS_FIXTURE_PROBE", mode)
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(
            stdout.contains("running 1 test") && stdout.contains(test_name),
            "the exact child probe must execute, not a zero-test filter: {stdout}"
        );
        output
    }
}

/// Milliseconds since the Unix epoch for the control plane and its binary.
pub fn now_ms() -> Result<u64, String> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_millis().min(u128::from(u64::MAX)) as u64)
        .map_err(|_| "clock_before_epoch".to_string())
}

/// Minimal ISO-8601 UTC with milliseconds ("2026-08-11T18:52:55.313Z"),
/// std-only. Days-from-epoch to civil date via the classic Howard Hinnant
/// algorithm, which is exact over the whole u64 range used here.
pub fn iso8601_utc_ms(epoch_ms: u64) -> String {
    let total_seconds = epoch_ms / 1000;
    let millis = epoch_ms % 1000;
    let days = (total_seconds / 86_400) as i64;
    let seconds_of_day = total_seconds % 86_400;
    let (year, month, day) = civil_from_days(days);
    let hour = seconds_of_day / 3600;
    let minute = (seconds_of_day % 3600) / 60;
    let second = seconds_of_day % 60;
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

fn civil_from_days(days_from_epoch: i64) -> (i64, u32, u32) {
    let z = days_from_epoch + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let year = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if month <= 2 { year + 1 } else { year }, month, day)
}

// ------------------------------------------------------------------ entropy

/// Fill `buffer` from the OS CSPRNG — the same direct `BCryptGenRandom` FFI as
/// codevalanche-engine-host, for the same reason: the dependency list of a trust
/// component is trust surface, and bcrypt.dll is already in every Windows
/// process's trust base. Fail-closed: an entropy error refuses startup — a
/// control plane with a guessable token is worse than none.
#[cfg(windows)]
fn os_random_bytes(buffer: &mut [u8]) -> Result<(), String> {
    #[link(name = "bcrypt")]
    extern "system" {
        fn BCryptGenRandom(
            algorithm: *mut core::ffi::c_void,
            buffer: *mut u8,
            length: u32,
            flags: u32,
        ) -> i32;
    }
    const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 0x0000_0002;
    let length = u32::try_from(buffer.len())
        .map_err(|_| "auth_token_entropy_request_too_large".to_string())?;
    // SAFETY: pointer/length describe the caller's live mutable buffer; the
    // algorithm handle must be null with the system-preferred-RNG flag; the
    // call writes at most `length` bytes.
    let status = unsafe {
        BCryptGenRandom(
            std::ptr::null_mut(),
            buffer.as_mut_ptr(),
            length,
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    };
    if status == 0 {
        Ok(())
    } else {
        Err(format!(
            "auth_token_entropy_unavailable: BCryptGenRandom NTSTATUS 0x{status:08x}"
        ))
    }
}

#[cfg(not(windows))]
fn os_random_bytes(buffer: &mut [u8]) -> Result<(), String> {
    use std::io::Read;
    let mut file = fs::File::open("/dev/urandom")
        .map_err(|error| format!("auth_token_entropy_unavailable: {error}"))?;
    file.read_exact(buffer)
        .map_err(|error| format!("auth_token_entropy_unavailable: {error}"))?;
    Ok(())
}

/// Fail closed if the operating system cannot provide the requested bytes.
pub fn random_token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    os_random_bytes(&mut bytes)?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

/// A wire identifier used for requests, never for authentication.
pub fn mint_id(prefix: &str) -> String {
    let mut bytes = [0u8; 16];
    if os_random_bytes(&mut bytes).is_err() {
        // Entropy exhaustion mid-request is practically unreachable; a
        // process-unique fallback keeps the id usable without inventing
        // randomness that was not there.
        return format!("{prefix}_{}_{}", std::process::id(), now_ms().unwrap_or(0));
    }
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    format!("{prefix}_{hex}")
}

fn runtime_registry_record(
    store_root: &Path,
    entry: &CatalogEntry,
) -> Option<registry::InstallationRecord> {
    if !entry.id.starts_with("registry-") {
        return None;
    }
    registry::registry_list(store_root)
        .into_iter()
        .find(|record| {
            entry.id == format!("registry-{}", record.installation_id)
                && entry.tag == record.tag
                && entry.sha256 == record.sha256
                && entry.size_bytes == record.size_bytes
        })
}

pub(crate) fn runtime_artifact_path(store_root: &Path, entry: &CatalogEntry) -> PathBuf {
    runtime_registry_record(store_root, entry)
        .map(|record| record.artifact_path(store_root))
        .unwrap_or_else(|| transfer::final_model_dir(store_root, entry).join(&entry.file))
}

#[cfg(test)]
mod wire_time_tests {
    #[test]
    fn utc_milliseconds_cross_the_leap_day_boundary() {
        assert_eq!(super::iso8601_utc_ms(951_782_399_999), "2000-02-28T23:59:59.999Z");
        assert_eq!(super::iso8601_utc_ms(951_782_400_000), "2000-02-29T00:00:00.000Z");
    }
}
