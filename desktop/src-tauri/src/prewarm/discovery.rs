use super::*;

/// Every file under `standalone`, ordered by how soon the loader wants it.
///
/// The order is the whole design. A flat directory walk would warm 90MB of
/// `node_modules` the boot may never touch before it reached `.next/server`,
/// which is the compiled application and the first thing rendered. The tiers
/// below follow the actual boot: the entry module, then the compiled app and
/// its chunks, then the framework, then everything else.
#[derive(Debug, Clone, Copy)]
pub(super) struct DiscoveryLimits {
    pub(super) max_depth: usize,
    pub(super) max_entries: usize,
    pub(super) max_files: usize,
    pub(super) max_path_bytes: usize,
    pub(super) max_candidate_bytes: u64,
    pub(super) max_elapsed: std::time::Duration,
}

impl DiscoveryLimits {
    pub(super) const fn production() -> Self {
        Self {
            max_depth: MAX_COLLECTION_DEPTH,
            max_entries: MAX_COLLECTION_ENTRIES,
            max_files: MAX_COLLECTION_FILES,
            max_path_bytes: MAX_COLLECTION_PATH_BYTES,
            max_candidate_bytes: MAX_TOTAL_BYTES,
            max_elapsed: MAX_COLLECTION_TIME,
        }
    }
}

#[derive(Debug, Default)]
pub(super) struct Discovery {
    pub(super) root_present: bool,
    pub(super) queue: Vec<Candidate>,
    pub(super) physical_root: Option<PathBuf>,
    pub(super) entries: usize,
    pub(super) candidate_bytes: u64,
    pub(super) path_bytes: usize,
    pub(super) collection_peak_memory_bytes: usize,
    pub(super) collection_ms: u64,
    pub(super) rejected_links: usize,
    pub(super) rejected_handles: usize,
    pub(super) rejected_directories: usize,
    pub(super) truncated: bool,
}

#[cfg(test)]
pub(super) fn collect_bounded(
    standalone: &Path,
    limits: DiscoveryLimits,
    elapsed: &mut dyn FnMut() -> std::time::Duration,
) -> Discovery {
    collect_bounded_with_opener(standalone, limits, elapsed, &OsCandidateOpener)
}

#[cfg(test)]
pub(super) fn collect_bounded_with_opener(
    standalone: &Path,
    limits: DiscoveryLimits,
    elapsed: &mut dyn FnMut() -> std::time::Duration,
    opener: &dyn CandidateOpener,
) -> Discovery {
    collect_bounded_with_io(standalone, limits, elapsed, opener, &OsDirectoryEnumerator)
}

#[cfg(test)]
pub(super) fn collect_bounded_with_io(
    standalone: &Path,
    limits: DiscoveryLimits,
    elapsed: &mut dyn FnMut() -> std::time::Duration,
    opener: &dyn CandidateOpener,
    directories: &dyn DirectoryEnumerator,
) -> Discovery {
    collect_bounded_with_io_scoped(standalone, limits, elapsed, opener, directories, None)
}

pub(super) fn collect_bounded_with_io_scoped(
    standalone: &Path,
    limits: DiscoveryLimits,
    elapsed: &mut dyn FnMut() -> std::time::Duration,
    opener: &dyn CandidateOpener,
    directories: &dyn DirectoryEnumerator,
    scope: Option<&PreparationScope>,
) -> Discovery {
    let collection_started = elapsed();
    let mut discovery = Discovery::default();
    if scope.is_some_and(PreparationScope::should_stop) {
        discovery.truncated = true;
        return discovery;
    }
    let Ok(root_metadata) = std::fs::symlink_metadata(standalone) else {
        return discovery;
    };
    discovery.root_present = true;
    if !root_metadata.is_dir() || is_link_or_reparse(&root_metadata) {
        discovery.rejected_links = usize::from(is_link_or_reparse(&root_metadata));
        discovery.collection_ms = elapsed().saturating_sub(collection_started).as_millis() as u64;
        return discovery;
    }
    let Ok(physical_root) = dunce::canonicalize(standalone) else {
        return discovery;
    };
    discovery.physical_root = Some(physical_root.clone());

    // Paths and their capped candidate sizes stay tiered until the walk is
    // complete. The total-byte limit is then applied in loader order rather
    // than whichever order `read_dir` happened to return.
    let mut tiers: [Vec<Candidate>; TIERS] = Default::default();
    let next_dir = standalone.join(".next");
    let node_modules = standalone.join("node_modules");
    let next_framework = node_modules.join("next");
    let mut queued_path_bytes = 0_usize;
    let mut queued_files = 0_usize;
    let mut stop = false;

    // The entry module is the loader's first request and is considered before
    // any directory frontier can consume a bound. It is the ONE file discovery
    // still opens itself: it has no parent enumeration to inherit its facts
    // from, and one handle for the loader's first request is not a budget.
    let server_js = standalone.join("server.js");
    if scope.is_some_and(PreparationScope::should_stop) {
        discovery.truncated = true;
        return discovery;
    }
    if let Ok(opened) = opener.open(&server_js) {
        discovery.entries += 1;
        let evidence = opened.evidence;
        stop = !push_discovery_candidate(
            CandidateFacts {
                path: server_js.clone(),
                final_path: evidence.final_path.clone(),
                identity: evidence.identity,
                length: evidence.length,
                directory: !evidence.regular,
                reparse: evidence.reparse || evidence.links != 1,
            },
            0,
            &physical_root,
            limits,
            &mut discovery,
            &mut tiers,
            &mut queued_path_bytes,
            &mut queued_files,
            0,
        );
    }

    // THE ORDER IS THE OBSERVED BOOT, NOT AN ASSUMPTION ABOUT IT.
    //
    // A traced cold launch of this payload (every `Module._load`, every `fs`
    // open/read and every HTTP response, on one clock) says exactly which files
    // a boot touches and when it first touches them:
    //
    // ```text
    //      8ms  node_modules/next          <- the loader's first request
    //    163ms  node_modules/@swc
    //    220ms  node_modules/@next
    //    862ms  node_modules/react
    //   2293ms  .next/BUILD_ID             <- the server binds its port at 2284ms
    //   2302ms  .next/server
    //   4957ms  .next/static               <- the browser's chunks
    // ```
    //
    // 459 unique files are read before the first `/api/health` answer and 540
    // before the first `/studio` render; 387 of them are under
    // `node_modules/next`. **Zero** of them are anywhere else in the payload
    // root: `app/`, `lib/` (1,067 files), `db/`, `hooks/`, `infra/`,
    // `scripts/`, `desktop/` and the tsconfigs are the source tree Turbopack
    // already compiled into `.next/server`, and nothing at runtime opens them.
    //
    // The previous seed table was the inverse of that. `.next/server`,
    // `.next/static` and the whole payload root sat in tier 1 while
    // `node_modules/next` — the first thing the loader asks for and the bulk of
    // everything it asks for — sat in tier 2 behind them, with the rest of
    // `node_modules` (react, @swc, @next) last. On a truncated collection,
    // which is every cold boot, that ordering spent the entire budget on the
    // source tree and never reached the framework at all.
    let seeds: [(PathBuf, usize, &[&str]); 5] = [
        (next_framework.clone(), 1, &[]),
        (node_modules.clone(), 2, &["next"]),
        (next_dir.join("server"), 3, &[]),
        (next_dir.clone(), 3, &["server", "static"]),
        (next_dir.join("static"), 4, &[]),
    ];

    for (seed, tier, excluded_children) in seeds {
        if scope.is_some_and(PreparationScope::should_stop) {
            discovery.truncated = true;
            break;
        }
        if stop {
            break;
        }
        // Optional tier roots that are not installed consume no traversal
        // budget. This check is only a routing optimization: every directory
        // that does exist is still opened and enumerated through the validated
        // handle below, so a replacement after this point gains no authority.
        let seed_metadata = match std::fs::symlink_metadata(&seed) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => {
                discovery.rejected_directories += 1;
                continue;
            }
        };
        if is_link_or_reparse(&seed_metadata) {
            discovery.rejected_links += 1;
            continue;
        }
        if !seed_metadata.is_dir() {
            continue;
        }
        let seed_bytes = seed.as_os_str().as_encoded_bytes().len();
        if queued_path_bytes.saturating_add(seed_bytes) > limits.max_path_bytes {
            discovery.truncated = true;
            break;
        }
        let mut frontier = std::collections::VecDeque::from([(seed.clone(), 0_usize)]);
        let mut frontier_bytes = seed_bytes;
        discovery.collection_peak_memory_bytes = discovery
            .collection_peak_memory_bytes
            .max(queued_path_bytes.saturating_add(frontier_bytes));

        while let Some((directory, depth)) = frontier.pop_front() {
            frontier_bytes =
                frontier_bytes.saturating_sub(directory.as_os_str().as_encoded_bytes().len());
            if elapsed().saturating_sub(collection_started) >= limits.max_elapsed
                || scope.is_some_and(PreparationScope::should_stop)
            {
                discovery.truncated = true;
                stop = true;
                break;
            }
            let remaining_entries = limits.max_entries.saturating_sub(discovery.entries);
            let remaining_memory = limits
                .max_path_bytes
                .saturating_sub(queued_path_bytes.saturating_add(frontier_bytes));
            let snapshot =
                match directories.enumerate(&directory, remaining_entries, remaining_memory) {
                    Ok(snapshot) => snapshot,
                    Err(_) => {
                        discovery.rejected_directories += 1;
                        continue;
                    }
                };
            let relative = directory.strip_prefix(standalone).unwrap_or(Path::new(""));
            let expected_final = physical_root.join(relative);
            if !snapshot.evidence.directory
                || snapshot.evidence.reparse
                || !snapshot.evidence.final_path.starts_with(&physical_root)
                || snapshot.evidence.final_path != expected_final
            {
                discovery.rejected_directories += 1;
                continue;
            }
            discovery.entries = discovery.entries.saturating_add(snapshot.entries.len());
            let mut sorted_paths = snapshot.entries;
            let mut sorted_path_bytes = snapshot.path_bytes;
            if snapshot.truncated {
                discovery.truncated = true;
                stop = true;
            }
            sorted_paths.retain(|entry| {
                if directory == seed
                    && entry
                        .path
                        .file_name()
                        .and_then(|name| name.to_str())
                        .is_some_and(|name| {
                            excluded_children
                                .iter()
                                .any(|excluded| name.eq_ignore_ascii_case(excluded))
                        })
                {
                    sorted_path_bytes = sorted_path_bytes
                        .saturating_sub(entry.path.as_os_str().as_encoded_bytes().len());
                    return false;
                }
                true
            });
            discovery.collection_peak_memory_bytes = discovery.collection_peak_memory_bytes.max(
                queued_path_bytes
                    .saturating_add(frontier_bytes)
                    .saturating_add(sorted_path_bytes),
            );
            sorted_paths.sort_by(|left, right| left.path.file_name().cmp(&right.path.file_name()));

            for entry in sorted_paths {
                if elapsed().saturating_sub(collection_started) >= limits.max_elapsed
                    || scope.is_some_and(PreparationScope::should_stop)
                {
                    discovery.truncated = true;
                    stop = true;
                    break;
                }
                let path_bytes = entry.path.as_os_str().as_encoded_bytes().len();
                sorted_path_bytes = sorted_path_bytes.saturating_sub(path_bytes);
                if entry.reparse {
                    discovery.rejected_links += 1;
                    continue;
                }
                // The entry's own final path, derived from the parent handle
                // this enumeration already proved lands where it is expected to.
                // No `canonicalize` — that is a handle open per file, and the
                // parent's evidence is the stronger statement anyway: a chain of
                // non-reparse directories whose final paths are exactly their
                // expected paths cannot address anything outside the root.
                let Some(name) = entry.path.file_name() else {
                    continue;
                };
                let physical_path = expected_final.join(name);
                if !physical_path.starts_with(&physical_root) {
                    discovery.rejected_links += 1;
                    continue;
                }

                if entry.directory {
                    if depth >= limits.max_depth {
                        discovery.truncated = true;
                    } else {
                        let memory = queued_path_bytes
                            .saturating_add(frontier_bytes)
                            .saturating_add(sorted_path_bytes)
                            .saturating_add(path_bytes);
                        if memory > limits.max_path_bytes {
                            discovery.truncated = true;
                            stop = true;
                            break;
                        }
                        frontier_bytes = frontier_bytes.saturating_add(path_bytes);
                        discovery.collection_peak_memory_bytes =
                            discovery.collection_peak_memory_bytes.max(memory);
                        frontier.push_back((entry.path, depth + 1));
                    }
                    continue;
                }
                if !push_discovery_candidate(
                    CandidateFacts {
                        path: entry.path,
                        final_path: physical_path,
                        identity: entry.identity,
                        length: entry.length,
                        directory: false,
                        reparse: false,
                    },
                    tier,
                    &physical_root,
                    limits,
                    &mut discovery,
                    &mut tiers,
                    &mut queued_path_bytes,
                    &mut queued_files,
                    frontier_bytes.saturating_add(sorted_path_bytes),
                ) {
                    stop = true;
                    break;
                }
            }
            if stop {
                break;
            }
        }
    }

    'tiers: for tier in tiers {
        for candidate in tier {
            let Some(next_candidate_bytes) = discovery
                .candidate_bytes
                .checked_add(candidate.candidate_bytes)
            else {
                discovery.truncated = true;
                break 'tiers;
            };
            if next_candidate_bytes > limits.max_candidate_bytes {
                discovery.truncated = true;
                break 'tiers;
            }
            discovery.candidate_bytes = next_candidate_bytes;
            discovery.path_bytes += candidate.path_bytes;
            discovery.queue.push(candidate);
        }
    }
    discovery.collection_ms = elapsed().saturating_sub(collection_started).as_millis() as u64;
    discovery
}

/// One candidate as the enumeration that produced it described it.
pub(super) struct CandidateFacts {
    pub(super) path: PathBuf,
    pub(super) final_path: PathBuf,
    pub(super) identity: FileIdentity,
    pub(super) length: u64,
    pub(super) directory: bool,
    pub(super) reparse: bool,
}

#[allow(clippy::too_many_arguments)]
pub(super) fn push_discovery_candidate(
    facts: CandidateFacts,
    tier: usize,
    physical_root: &Path,
    limits: DiscoveryLimits,
    discovery: &mut Discovery,
    tiers: &mut [Vec<Candidate>; TIERS],
    queued_path_bytes: &mut usize,
    queued_files: &mut usize,
    other_memory_bytes: usize,
) -> bool {
    // `path` is the walked path, which may be spelled differently from the
    // canonical root (an 8.3 alias, a different case). `final_path` is what the
    // reader will be required to prove its own handle resolves to, so that is
    // the one containment is decided on.
    if facts.reparse || facts.directory || !facts.final_path.starts_with(physical_root) {
        discovery.rejected_links += 1;
        return true;
    }
    if *queued_files >= limits.max_files {
        discovery.truncated = true;
        return false;
    }
    let path_bytes = facts.path.as_os_str().as_encoded_bytes().len();
    let Some(next_path_bytes) = queued_path_bytes.checked_add(path_bytes) else {
        discovery.truncated = true;
        return false;
    };
    if next_path_bytes.saturating_add(other_memory_bytes) > limits.max_path_bytes {
        discovery.truncated = true;
        return false;
    }

    *queued_path_bytes = next_path_bytes;
    *queued_files += 1;
    discovery.collection_peak_memory_bytes = discovery
        .collection_peak_memory_bytes
        .max(next_path_bytes.saturating_add(other_memory_bytes));
    tiers[tier].push(Candidate {
        path: facts.path,
        final_path: facts.final_path,
        identity: facts.identity,
        length: facts.length,
        candidate_bytes: facts.length.min(MAX_BYTES_PER_FILE),
        path_bytes,
    });
    true
}

#[cfg(test)]
pub(super) fn collect(standalone: &Path) -> Vec<PathBuf> {
    let started = Instant::now();
    collect_bounded(standalone, DiscoveryLimits::production(), &mut || {
        started.elapsed()
    })
    .queue
    .into_iter()
    .map(|candidate| candidate.path)
    .collect()
}

#[cfg(windows)]
pub(super) fn is_link_or_reparse(metadata: &std::fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;

    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;
    metadata.file_type().is_symlink()
        || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

#[cfg(not(windows))]
pub(super) fn is_link_or_reparse(metadata: &std::fs::Metadata) -> bool {
    metadata.file_type().is_symlink()
}
