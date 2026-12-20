//! Narrow evidence for the three historical retention categories. Every
//! directory is a literal profile-relative child, never a path from a report.
use super::{fs, File, Instant, Path};
use std::io::{Read, Seek, SeekFrom};

pub(super) fn directories(category: &str) -> &'static [&'static str] {
    match category {
        "logs" => &["logs"],
        "computerUseCaptures" => &["computer-use/captures"],
        // The studio's WebView2 dump location is also used in crash_box.rs.
        // Never walk user-browser profiles or pending reports.
        "crashDumps" => &[
            "webview2/main-studio/EBWebView/Crashpad/reports",
            "webview2/main-studio/EBWebView/Crashpad/completed",
            "crash-dumps",
            "CrashDumps",
            "Crashpad/reports",
            "Crashpad/completed",
            #[cfg(unix)]
            "crashpad/reports",
            #[cfg(unix)]
            "crashpad/completed",
        ],
        "temp" => &["tmp", "temp"],
        _ => &[],
    }
}

#[derive(Clone, Copy)]
pub(super) enum Kind {
    Rotation,
    Dump,
    Capture(Option<u64>),
    Stage(u32),
}

fn decimal(s: &str) -> Option<u64> {
    let n: u64 = s.parse().ok()?;
    (n.to_string() == s).then_some(n)
}

fn uuid4(s: &str) -> bool {
    s.len() == 36
        && s.bytes().enumerate().all(|(i, c)| match i {
            8 | 13 | 18 | 23 => c == b'-',
            14 => c == b'4',
            19 => matches!(c, b'8' | b'9' | b'a' | b'b'),
            _ => c.is_ascii_digit() || (b'a'..=b'f').contains(&c),
        })
}

fn classify(category: &str, name: &str) -> Option<Kind> {
    match category {
        "crashDumps" => uuid4(name.strip_suffix(".dmp")?).then_some(Kind::Dump),
        "computerUseCaptures" => {
            // Computer Use sends PNGs in memory today. Only accept stored
            // captures named after the host's own screenshot IDs.
            let id = name.strip_suffix(".png")?;
            if let Some(ms) = id.strip_prefix("windows-shot-") {
                return (ms.len() == 13).then_some(Kind::Capture(Some(decimal(ms)?)));
            }
            decimal(id.strip_prefix("mac-shot-")?)?;
            Some(Kind::Capture(None))
        }
        "temp" => {
            // atomic_stage::claim_staging_file writes <prefix><pid>-<serial>.
            let rest = name
                .strip_prefix(codevalanche_fs_journal::atomic::DEFAULT_TEMP_PREFIX)
                .or_else(|| name.strip_prefix(codevalanche_contained_fs::PARTIAL_PREFIX))?;
            let (pid, serial) = rest.split_once('-')?;
            decimal(serial)?;
            let pid = u32::try_from(decimal(pid)?).ok()?;
            (pid != 0).then_some(Kind::Stage(pid))
        }
        _ => None,
    }
}

fn absent(path: &Path) -> bool {
    matches!(fs::symlink_metadata(path), Err(e) if e.kind()==std::io::ErrorKind::NotFound)
}

// Unix keeps the lease inode after a session. A shared, nonblocking claim
// excludes active owners without creating, changing or removing that inode.
#[cfg(unix)]
pub(super) fn idle_capture_lease(dir: &Path) -> Option<Option<fs::File>> {
    let path = dir.parent()?.join("computer-use.lease");
    if absent(&path) {
        return Some(None);
    }
    let meta = fs::symlink_metadata(&path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let id = super::identity(&path, &meta)?;
    let lease = open_read(&path).ok()?;
    if super::identity(&path, &lease.metadata().ok()?) != Some(id) {
        return None;
    }
    lease.try_lock_shared().ok()?;
    Some(Some(lease))
}

#[cfg(unix)]
pub(super) fn dead(pid: u32) -> bool {
    !codevalanche_fs_journal::lock::is_process_alive(pid)
}

fn minidump(mut file: &fs::File, bytes: u64) -> bool {
    let mut h = [0; 32];
    if file.read_exact(&mut h).is_err() || &h[..6] != b"MDMP\x93\xa7" {
        return false;
    }
    let streams = u32::from_le_bytes([h[8], h[9], h[10], h[11]]) as u64;
    let offset = u32::from_le_bytes([h[12], h[13], h[14], h[15]]) as u64;
    streams > 0 && offset >= 32 && offset + 12 * streams <= bytes
}

fn screenshot(mut file: &fs::File, bytes: u64) -> bool {
    // Match the native model_screenshot_size bounds, PNG IHDR and IEND.
    let mut h = [0; 26];
    if bytes < 57
        || file.read_exact(&mut h).is_err()
        || &h[..16] != b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR"
        || h[24] != 8
        || !matches!(h[25], 2 | 6)
    {
        return false;
    }
    let width = u32::from_be_bytes([h[16], h[17], h[18], h[19]]);
    let height = u32::from_be_bytes([h[20], h[21], h[22], h[23]]);
    let mut end = [0; 12];
    (1..=1568).contains(&width)
        && (1..=1568).contains(&height)
        && width * height <= 1_150_000
        && file.seek(SeekFrom::End(-12)).is_ok()
        && file.read_exact(&mut end).is_ok()
        && &end == b"\0\0\0\0IEND\xaeB\x60\x82"
}

#[cfg(unix)]
pub(super) fn open_read(path: &Path) -> std::io::Result<fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    // O_NOFOLLOW on Linux and the BSD family.
    fs::OpenOptions::new()
        .read(true)
        .custom_flags(if cfg!(target_os = "linux") {
            0o400000
        } else {
            0x100
        })
        .open(path)
}

#[cfg(unix)]
pub(super) fn probe(candidate: &File) -> bool {
    let Ok(file) = open_read(&candidate.path) else {
        return false;
    };
    file.metadata()
        .is_ok_and(|m| super::identity(&candidate.path, &m) == Some(candidate.identity))
        && candidate.verified(&file)
}

impl File {
    fn idle(&self) -> bool {
        match self.kind {
            Kind::Rotation => true,
            Kind::Dump => {
                absent(&self.path.with_extension("lock"))
                    && absent(&self.path.with_extension("pending"))
                    && absent(&self.path.with_extension("dmp.lock"))
                    && absent(&self.path.with_extension("dmp.pending"))
            }
            Kind::Capture(_) => self
                .path
                .parent()
                .and_then(Path::parent)
                .is_some_and(|home| absent(&home.join("computer-use.lock"))),
            Kind::Stage(pid) => super::dead(pid),
        }
    }

    // Reject a live owner before reading even one byte. Recheck after the
    // short content probe in case a session or upload started in between.
    pub(super) fn verified(&self, mut handle: &fs::File) -> bool {
        if !self.idle() {
            return false;
        }
        let matches = match self.kind {
            Kind::Rotation => true,
            Kind::Dump => minidump(handle, self.bytes),
            Kind::Capture(stamp) => {
                stamp.is_none_or(|t| (t as f64 - self.mtime).abs() <= 300_000.0)
                    && screenshot(handle, self.bytes)
            }
            Kind::Stage(_) => {
                let mut header = [0; 16];
                self.bytes < 16
                    || (handle.read_exact(&mut header).is_ok() && &header != b"SQLite format 3\0")
            }
        };
        matches && self.idle()
    }
}

// One flat pass across fixed locations. Bound even nonmatching entries, and
// check the clock before opening a file. No recursion or directory removal.
pub(super) fn collect(
    dir: &Path,
    category: &str,
    clock: &Instant,
    remaining: &mut usize,
    truncated: &mut bool,
    files: &mut Vec<File>,
) {
    if category == "computerUseCaptures"
        && !dir
            .parent()
            .is_some_and(|home| absent(&home.join("computer-use.lock")))
    {
        return;
    }
    let Ok(items) = fs::read_dir(dir) else { return };
    for item in items {
        if *remaining == 0 || clock.elapsed().as_millis() > 20_000 {
            *truncated = true;
            break;
        }
        *remaining -= 1;
        let Ok(entry) = item else { continue };
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        let Some(kind) = classify(category, &name) else {
            continue;
        };
        let Some(candidate) = super::inspect(entry.path(), kind) else {
            continue;
        };
        if super::probe(&candidate) {
            files.push(candidate);
        }
    }
}
