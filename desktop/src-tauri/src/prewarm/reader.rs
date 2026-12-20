#[cfg(test)]
use super::File;
use super::{
    AtomicBool, Candidate, CandidateOpener, Ordering, Path, PreparationScope, Read,
    MAX_BYTES_PER_FILE,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum WarmOutcome {
    Read(u64),
    Rejected(&'static str),
    Cancelled,
}

#[cfg(test)]
pub(super) fn warm_candidate(
    candidate: &Candidate,
    physical_root: &Path,
    opener: &dyn CandidateOpener,
    buffer: &mut [u8],
    cancel: &AtomicBool,
) -> WarmOutcome {
    warm_candidate_scoped(candidate, physical_root, opener, buffer, cancel, None)
}

pub(super) fn warm_candidate_scoped(
    candidate: &Candidate,
    physical_root: &Path,
    opener: &dyn CandidateOpener,
    buffer: &mut [u8],
    cancel: &AtomicBool,
    scope: Option<&PreparationScope>,
) -> WarmOutcome {
    if cancel.load(Ordering::Acquire) || scope.is_some_and(PreparationScope::should_stop) {
        return WarmOutcome::Cancelled;
    }
    let Ok(mut opened) = opener.open(&candidate.path) else {
        return WarmOutcome::Rejected("open_failed");
    };
    let evidence = &opened.evidence;
    let rejection = if !evidence.regular {
        Some("not_regular")
    } else if evidence.reparse {
        Some("reparse")
    } else if evidence.links != 1 {
        Some("linked")
    } else if !evidence.final_path.starts_with(physical_root) {
        Some("outside_root")
    } else if evidence.final_path != candidate.final_path {
        Some("path_changed")
    } else if evidence.identity != candidate.identity {
        Some("identity_changed")
    } else if evidence.length != candidate.length {
        Some("length_changed")
    } else {
        None
    };
    if let Some(rejection) = rejection {
        return WarmOutcome::Rejected(rejection);
    }
    WarmOutcome::Read(warm_reader_scoped(
        opened.reader.as_mut(),
        buffer,
        cancel,
        scope,
    ))
}

/// Read a file's leading bytes and drop them. The read is the point.
#[cfg(test)]
pub(super) fn warm_one(path: &Path, buffer: &mut [u8], cancel: &AtomicBool) -> Option<u64> {
    let mut file = File::open(path).ok()?;
    Some(warm_reader(&mut file, buffer, cancel))
}

/// Cancellation is observed before every bounded `CHUNK` request. `finish()`
/// therefore never starts a second read after readiness and waits for at most
/// the one request already in flight (which Windows also asks the kernel to
/// cancel before joining the worker handles).
#[cfg(test)]
pub(super) fn warm_reader(reader: &mut dyn Read, buffer: &mut [u8], cancel: &AtomicBool) -> u64 {
    warm_reader_scoped(reader, buffer, cancel, None)
}

fn warm_reader_scoped(
    reader: &mut dyn Read,
    buffer: &mut [u8],
    cancel: &AtomicBool,
    scope: Option<&PreparationScope>,
) -> u64 {
    let mut total = 0_u64;
    while total < MAX_BYTES_PER_FILE {
        if cancel.load(Ordering::Acquire) || scope.is_some_and(PreparationScope::should_stop) {
            break;
        }
        let remaining = (MAX_BYTES_PER_FILE - total) as usize;
        let chunk_len = buffer.len().min(remaining);
        let read_buffer = &mut buffer[..chunk_len];
        match reader.read(read_buffer) {
            Ok(0) => break,
            Ok(read) => total += read as u64,
            Err(_) => break,
        }
    }
    total
}
