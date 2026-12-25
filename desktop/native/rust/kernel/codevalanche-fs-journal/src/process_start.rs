//! Which process a number on disk names, once the number may have been given to another one.
//!
//! A record left by a crash (a lock, an owner) names its writer by process number. The system gives
//! that number out again, after a restart of the computer most of all, and a running stranger then
//! passed for the writer: the record was never taken back. A process also has a start, which no two
//! processes with the same number share.
//!
//! The start is read from the system, never guessed: where it cannot be read, a running process
//! with that number stays the writer.

/// What a wall clock may move between a process start and what the process writes. Only for records
/// that carry no fingerprint of their writer.
const CLOCK_SLACK_MS: i64 = 30_000;

/// Whether the running process `pid` may be the one that wrote a record at `wrote_ms`.
///
/// `saved` is the writer's [`fingerprint`] from the record. A record of an older version has none:
/// its writer had started before it wrote, so a process that started later is a stranger.
pub fn may_have_written(pid: u32, saved: Option<&str>, wrote_ms: i64) -> bool {
    match saved {
        Some(saved) => !is_another(pid, saved),
        None => started_ms(pid).is_none_or(|started| started <= wrote_ms.saturating_add(CLOCK_SLACK_MS)),
    }
}

/// Whether the running process `pid` is proven not to be the one with this [`fingerprint`].
pub fn is_another(pid: u32, saved: &str) -> bool {
    fingerprint(pid).is_some_and(|running| running != saved)
}

/// This process' own [`fingerprint`].
pub fn own_fingerprint() -> Option<String> {
    fingerprint(std::process::id())
}

/// The fingerprint that the app's lock tokens already carry (`codevalancheFileLock.ts`).
pub fn fingerprint(pid: u32) -> Option<String> {
    system::identity(pid).map(|identity| codevalanche_sha256::sha256_hex(identity.as_bytes()))
}

/// When the process started, in milliseconds since the epoch.
pub fn started_ms(pid: u32) -> Option<i64> {
    system::started_ms(pid)
}

#[cfg(target_os = "linux")]
mod system {
    use std::fs;

    /// Clock ticks from the start of the computer to the start of the process.
    fn start_ticks(pid: u32) -> Option<u64> {
        let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
        // The name, in parentheses, may hold anything; the start is the 22nd field.
        stat[stat.rfind(')')? + 1..].split_whitespace().nth(19)?.parse().ok()
    }

    pub(super) fn identity(pid: u32) -> Option<String> {
        let boot = fs::read_to_string("/proc/sys/kernel/random/boot_id").ok()?;
        Some(format!("linux:{pid}:{}:{}", boot.trim(), start_ticks(pid)?))
    }

    pub(super) fn started_ms(pid: u32) -> Option<i64> {
        let stat = fs::read_to_string("/proc/stat").ok()?;
        let boot = stat.lines().find_map(|line| line.strip_prefix("btime ")?.trim().parse::<i64>().ok())?;
        let hz = rustix::param::clock_ticks_per_second().max(1);
        Some(boot * 1000 + i64::try_from(start_ticks(pid)? * 1000 / hz).ok()?)
    }
}

#[cfg(windows)]
mod system {
    /// From 1601, where Windows counts from, to 1970 and from year 1 to 1601, in its 100 ns units.
    const TO_1970: u64 = 116_444_736_000_000_000;
    const FROM_YEAR_1: u64 = 504_911_232_000_000_000;

    pub(super) fn identity(pid: u32) -> Option<String> {
        let birth = codevalanche_process_birth::birth(pid)?;
        Some(format!("win32:{pid}:{}", birth.checked_add(FROM_YEAR_1)?))
    }

    pub(super) fn started_ms(pid: u32) -> Option<i64> {
        i64::try_from(codevalanche_process_birth::birth(pid)?.checked_sub(TO_1970)? / 10_000).ok()
    }
}

#[cfg(not(any(windows, target_os = "linux")))]
mod system {
    pub(super) fn identity(_pid: u32) -> Option<String> {
        None
    }
    pub(super) fn started_ms(_pid: u32) -> Option<i64> {
        None
    }
}

#[cfg(all(test, any(windows, target_os = "linux")))]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn now_ms() -> i64 {
        SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as i64
    }

    #[test]
    fn a_running_process_wrote_only_what_came_after_its_start() {
        let own = std::process::id();
        let started = started_ms(own).expect("own start");
        assert!(started <= now_ms() + 1_000 && started > now_ms() - 3_600_000, "{started}");
        assert!(may_have_written(own, None, now_ms()));
        assert!(may_have_written(own, None, started - 20_000), "within the clock's slack");
        assert!(!may_have_written(own, None, started - 60_000), "another process with this number did");
    }

    #[test]
    fn the_saved_fingerprint_decides_whatever_the_clock_says() {
        let own = std::process::id();
        let mine = fingerprint(own).expect("own fingerprint");
        assert_eq!(mine.len(), 64);
        assert_eq!(own_fingerprint(), Some(mine.clone()));
        assert!(may_have_written(own, Some(&mine), 0), "the clock was moved");
        assert!(!may_have_written(own, Some(&"0".repeat(64)), now_ms()));
    }

    #[test]
    fn what_cannot_be_read_stays_the_writer_s() {
        assert_eq!(fingerprint(0), None);
        assert!(may_have_written(0, Some("x"), 0) && may_have_written(0, None, 0));
    }
}
