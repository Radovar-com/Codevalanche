use super::*;

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::io;
    use std::sync::mpsc;

    fn generous_discovery_limits() -> DiscoveryLimits {
        DiscoveryLimits {
            max_depth: 32,
            max_entries: 10_000,
            max_files: 10_000,
            max_path_bytes: 4 * 1024 * 1024,
            max_candidate_bytes: 512 * 1024 * 1024,
            max_elapsed: std::time::Duration::from_secs(5),
        }
    }

    fn collect_for_test(standalone: &Path, limits: DiscoveryLimits) -> Discovery {
        collect_bounded(standalone, limits, &mut || std::time::Duration::ZERO)
    }

    #[cfg(windows)]
    fn create_directory_link(target: &Path, link: &Path) {
        let output = std::process::Command::new("cmd")
            .arg("/c")
            .arg("mklink")
            .arg("/J")
            .arg(link)
            .arg(target)
            .output()
            .expect("mklink /J");
        assert!(
            output.status.success(),
            "mklink /J failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[cfg(unix)]
    fn create_directory_link(target: &Path, link: &Path) {
        std::os::unix::fs::symlink(target, link).expect("symlink");
    }

    /// The ordering IS the feature, and it is the ORDER A BOOT WAS OBSERVED TO
    /// READ IN, not an assumption about it.
    ///
    /// A traced cold launch first touches `node_modules/next` at 8 ms, other
    /// `node_modules` from 163 ms, `.next/` at 2,293 ms and `.next/static` only
    /// at 4,957 ms. 387 of the 459 unique files read before the first
    /// `/api/health` answer are under `node_modules/next`. The queue follows
    /// that, because on a truncated collection whatever is late is never
    /// reached at all.
    #[test]
    fn the_queue_follows_the_order_a_boot_was_measured_to_read_in() {
        let root = tempfile::tempdir().expect("tempdir");
        let standalone = root.path();

        let write = |relative: &str| {
            let path = standalone.join(relative);
            std::fs::create_dir_all(path.parent().expect("parent")).expect("mkdir");
            std::fs::write(&path, b"x").expect("write");
            path
        };

        // Created in deliberately the WRONG order, so a passing test cannot be
        // the directory walk's natural order agreeing with us by accident.
        let browser_chunk = write(".next/static/chunks/app.js");
        let server_chunk = write(".next/server/app/studio/page.js");
        let other_module = write("node_modules/zod/index.js");
        let framework = write("node_modules/next/dist/server/next.js");
        let entry = write("server.js");

        let queue = collect(standalone);
        let rank = |path: &PathBuf| queue.iter().position(|item| item == path).expect("queued");

        assert_eq!(rank(&entry), 0, "server.js is not first");
        assert!(
            rank(&framework) < rank(&other_module),
            "the loader's first and largest demand is next/"
        );
        assert!(
            rank(&other_module) < rank(&server_chunk),
            "react, @swc and @next are read a full two seconds before .next/"
        );
        assert!(
            rank(&server_chunk) < rank(&browser_chunk),
            "the server render precedes the browser's own chunks"
        );
        assert_eq!(queue.len(), 5, "every file is queued exactly once");
    }

    /// The payload root's SOURCE TREE is not read at boot, so it is not warmed.
    ///
    /// `app/`, `lib/` (1,067 files in the shipping payload), `db/`, `hooks/`,
    /// `infra/`, `scripts/` and `desktop/` are what Turbopack compiled INTO
    /// `.next/server`. A traced boot opens none of them — the count of payload
    /// files read outside `.next/` and `node_modules/` is exactly zero — and
    /// the old seed table walked them at the HIGHEST priority, which is where a
    /// truncated collection spent its whole budget.
    #[test]
    fn the_payload_source_tree_is_never_queued() {
        let root = tempfile::tempdir().expect("tempdir");
        let standalone = root.path();
        for relative in [
            "lib/desktop/thing.ts",
            "app/studio/page.tsx",
            "db/schema.ts",
            "hooks/use-thing.ts",
            "scripts/build.mjs",
            "package.json",
            "tsconfig.json",
        ] {
            let path = standalone.join(relative);
            std::fs::create_dir_all(path.parent().expect("parent")).expect("mkdir");
            std::fs::write(&path, b"x").expect("write");
        }
        std::fs::write(standalone.join("server.js"), b"// entry").expect("entry");

        let queue = collect(standalone);
        assert_eq!(
            queue,
            vec![standalone.join("server.js")],
            "only the entry module lives in the payload root's own listing"
        );
    }

    /// A file is warmed once and reported once — `server.js` is special-cased
    /// into tier 0 and must not also arrive from the walk.
    #[test]
    fn the_entry_module_is_queued_exactly_once() {
        let root = tempfile::tempdir().expect("tempdir");
        std::fs::write(root.path().join("server.js"), b"// server").expect("write");
        let queue = collect(root.path());
        assert_eq!(queue.len(), 1);
    }

    #[test]
    fn discovery_refuses_a_link_or_junction_as_its_root() {
        let directory = tempfile::tempdir().expect("tempdir");
        let outside = directory.path().join("outside");
        let linked_root = directory.path().join("standalone-link");
        std::fs::create_dir_all(&outside).expect("outside");
        std::fs::write(outside.join("server.js"), b"outside").expect("outside file");
        create_directory_link(&outside, &linked_root);

        let discovery = collect_for_test(&linked_root, generous_discovery_limits());
        assert!(
            discovery.queue.is_empty(),
            "a linked root escaped containment"
        );
        assert!(
            discovery.rejected_links > 0,
            "the linked root was not reported"
        );
    }

    #[test]
    fn discovery_never_follows_a_nested_link_or_junction_outside_the_payload() {
        let directory = tempfile::tempdir().expect("tempdir");
        let standalone = directory.path().join("standalone");
        let outside = directory.path().join("outside");
        std::fs::create_dir_all(standalone.join("node_modules")).expect("payload");
        std::fs::create_dir_all(&outside).expect("outside");
        std::fs::write(outside.join("stolen.js"), b"outside").expect("outside file");
        create_directory_link(&outside, &standalone.join("node_modules").join("escape"));

        let discovery = collect_for_test(&standalone, generous_discovery_limits());
        assert!(
            discovery.queue.is_empty(),
            "a link below the payload was traversed: {:?}",
            discovery.queue
        );
        assert!(
            discovery.rejected_links > 0,
            "the nested link was not reported"
        );
    }

    struct RejectingCountingOpener {
        calls: Arc<AtomicUsize>,
    }

    impl CandidateOpener for RejectingCountingOpener {
        fn open(&self, _path: &Path) -> io::Result<OpenedCandidate> {
            self.calls.fetch_add(1, Ordering::AcqRel);
            Err(io::Error::other("candidate opener must not run"))
        }
    }

    struct SwappedDirectoryEnumerator {
        target: PathBuf,
        snapshot: Mutex<Option<DirectorySnapshot>>,
    }

    impl DirectoryEnumerator for SwappedDirectoryEnumerator {
        fn enumerate(
            &self,
            path: &Path,
            max_entries: usize,
            max_path_bytes: usize,
        ) -> io::Result<DirectorySnapshot> {
            if path == self.target {
                return self
                    .snapshot
                    .lock()
                    .expect("snapshot")
                    .take()
                    .ok_or_else(|| io::Error::other("snapshot already consumed"));
            }
            OsDirectoryEnumerator.enumerate(path, max_entries, max_path_bytes)
        }
    }

    struct OneDirectoryErrorEnumerator {
        rejected: PathBuf,
    }

    impl DirectoryEnumerator for OneDirectoryErrorEnumerator {
        fn enumerate(
            &self,
            path: &Path,
            max_entries: usize,
            max_path_bytes: usize,
        ) -> io::Result<DirectorySnapshot> {
            if path == self.rejected {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "private directory diagnostic",
                ));
            }
            OsDirectoryEnumerator.enumerate(path, max_entries, max_path_bytes)
        }
    }

    struct ImmediateReader {
        remaining: usize,
    }

    impl Read for ImmediateReader {
        fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
            let read = buffer.len().min(self.remaining);
            self.remaining -= read;
            Ok(read)
        }
    }

    /// The real handle's evidence, for fixtures that only want to control the
    /// READER.
    ///
    /// A test opener may not invent an identity any more. Discovery takes the
    /// file id and the size from the directory enumeration that produced the
    /// entry — one validated handle for a whole directory — and the reader is
    /// checked against exactly that. An opener answering `volume: 1, index: 1`
    /// is claiming to be a different file than the one discovery queued, which
    /// is precisely the swap the check exists to catch, so it is refused. The
    /// fixtures below therefore echo the real evidence and substitute only the
    /// bytes and the timing, which is what they were ever about.
    fn real_handle_evidence(path: &Path) -> io::Result<HandleEvidence> {
        let file = File::open(path)?;
        os_handle_evidence(&file, path)
    }

    struct ImmediateCandidateOpener;

    impl CandidateOpener for ImmediateCandidateOpener {
        fn open(&self, path: &Path) -> io::Result<OpenedCandidate> {
            let evidence = real_handle_evidence(path)?;
            Ok(OpenedCandidate {
                reader: Box::new(ImmediateReader {
                    remaining: usize::try_from(evidence.length)
                        .map_err(|_| io::Error::other("fixture length exceeds usize"))?,
                }),
                evidence,
            })
        }
    }

    #[test]
    fn directory_enumerator_error_is_counted_in_the_full_prewarm_report() {
        let directory = tempfile::tempdir().expect("tempdir");
        let app_root = directory.path();
        let standalone = app_root.join(".next/standalone");
        let rejected_directory = standalone.join(".next/server");
        std::fs::create_dir_all(&rejected_directory).expect("rejected directory");
        std::fs::write(standalone.join("server.js"), vec![b'x'; 4096]).expect("server");
        let enumerator = OneDirectoryErrorEnumerator {
            rejected: rejected_directory,
        };

        let prewarm = start_with_io_options(
            app_root,
            Arc::new(OsCandidateOpener),
            generous_discovery_limits(),
            MAX_FINISH_WAIT,
            &enumerator,
        )
        .expect("prewarm");
        while !prewarm.is_idle() {
            std::thread::sleep(Duration::from_millis(1));
        }
        let report = prewarm.finish().report;

        assert_eq!(report.files, 1, "the valid file was not read");
        assert_eq!(report.bytes, 4096, "the valid file was not fully read");
        assert_eq!(report.rejected_directories, 1);
        assert_eq!(
            report.reason, "rejected",
            "an enumeration error was reported as a complete drain"
        );
    }

    #[test]
    fn directory_enumerator_error_outweighs_resident_classification_in_full_report() {
        let directory = tempfile::tempdir().expect("tempdir");
        let app_root = directory.path();
        let standalone = app_root.join(".next/standalone");
        let rejected_directory = standalone.join(".next/server");
        std::fs::create_dir_all(&rejected_directory).expect("rejected directory");
        let framework = standalone.join("node_modules").join("next");
        std::fs::create_dir_all(&framework).expect("framework");
        std::fs::File::create(standalone.join("server.js"))
            .expect("entry candidate")
            .set_len(MAX_BYTES_PER_FILE)
            .expect("candidate length");
        for name in ["fast-a.js", "fast-b.js", "fast-c.js"] {
            std::fs::File::create(framework.join(name))
                .expect("valid candidate")
                .set_len(MAX_BYTES_PER_FILE)
                .expect("candidate length");
        }
        let enumerator = OneDirectoryErrorEnumerator {
            rejected: rejected_directory,
        };

        // THE CLASSIFICATION CLOCK IS INJECTED, not raced. The production rule
        // is a wall-clock throughput comparison; asking a loaded test host to
        // beat 400MB/s is not a property of the code under test, and
        // `AUDIT-TESTS-20260902` recorded this precondition failing for that
        // reason alone. Here the rule is pinned to "resident once past the
        // probe", so the resident branch is taken deterministically and the
        // assertion below is about REPORT PRECEDENCE, which is what this test
        // is for.
        let classified = Arc::new(AtomicUsize::new(0));
        let observed = classified.clone();
        let prewarm = start_with_residency_rule(
            app_root,
            Arc::new(ImmediateCandidateOpener),
            generous_discovery_limits(),
            MAX_FINISH_WAIT,
            &enumerator,
            Arc::new(move |total: u64, _elapsed: Duration| {
                assert!(total >= PROBE_BYTES, "classified before the probe");
                observed.fetch_add(1, Ordering::AcqRel);
                true
            }),
        )
        .expect("prewarm");
        while !prewarm.is_idle() {
            std::thread::yield_now();
        }
        assert!(
            classified.load(Ordering::Acquire) >= 1,
            "the residency rule was never consulted past the probe"
        );
        assert!(
            prewarm.resident.load(Ordering::Acquire),
            "the injected rule did not set resident classification"
        );
        let report = prewarm.finish().report;

        assert!(
            report.bytes >= PROBE_BYTES,
            "the fixture did not cross the residency probe"
        );
        assert!(!report.collection_truncated);
        assert_eq!(report.rejected_directories, 1);
        assert_eq!(
            report.reason, "rejected",
            "resident throughput hid an incomplete collection"
        );
    }

    #[test]
    fn directory_handle_swap_or_reparse_is_rejected_before_external_enumeration() {
        let directory = tempfile::tempdir().expect("tempdir");
        let standalone = directory.path().join("standalone");
        let server_dir = standalone.join(".next/server");
        let outside = directory.path().join("outside");
        std::fs::create_dir_all(&server_dir).expect("server dir");
        std::fs::create_dir_all(&outside).expect("outside");
        let outside_file = outside.join("external.js");
        std::fs::write(&outside_file, b"outside").expect("outside file");
        let candidate_calls = Arc::new(AtomicUsize::new(0));
        let opener = RejectingCountingOpener {
            calls: candidate_calls.clone(),
        };
        let enumerator = SwappedDirectoryEnumerator {
            target: server_dir,
            snapshot: Mutex::new(Some(DirectorySnapshot {
                evidence: DirectoryEvidence {
                    final_path: dunce::canonicalize(&outside).expect("outside canonical"),
                    identity: FileIdentity {
                        volume: 9,
                        index: 99,
                    },
                    directory: true,
                    reparse: true,
                    links: 1,
                },
                entries: vec![DirectoryEntryFacts {
                    path: outside_file,
                    identity: FileIdentity {
                        volume: 9,
                        index: 100,
                    },
                    length: 7,
                    directory: false,
                    reparse: false,
                }],
                path_bytes: 1,
                truncated: false,
            })),
        };
        let mut clock = || Duration::ZERO;

        let discovery = collect_bounded_with_io(
            &standalone,
            generous_discovery_limits(),
            &mut clock,
            &opener,
            &enumerator,
        );
        assert!(discovery.queue.is_empty());
        assert_eq!(
            candidate_calls.load(Ordering::Acquire),
            1,
            "the only handle collection opens is the entry module's; a file              offered by a swapped directory is never opened at all"
        );
        assert_eq!(discovery.rejected_directories, 1);
    }

    #[test]
    fn discovery_bounds_depth_entries_and_files_before_allocating_an_unbounded_queue() {
        let directory = tempfile::tempdir().expect("tempdir");
        let standalone = directory.path();
        // Under a seeded root, because the payload root's own source tree is
        // deliberately not walked at all any more.
        let modules = standalone.join("node_modules");
        std::fs::create_dir_all(&modules).expect("modules");
        let mut deep = modules.clone();
        for level in 0..8 {
            deep = deep.join(format!("d{level}"));
        }
        std::fs::create_dir_all(&deep).expect("deep tree");
        std::fs::write(deep.join("too-deep.js"), b"deep").expect("deep file");
        for index in 0..20 {
            std::fs::write(modules.join(format!("wide-{index}.js")), b"wide").expect("wide file");
        }
        let mut limits = generous_discovery_limits();
        limits.max_depth = 3;
        limits.max_entries = 8;
        limits.max_files = 4;

        let discovery = collect_for_test(standalone, limits);
        assert!(discovery.entries <= limits.max_entries);
        assert!(discovery.queue.len() <= limits.max_files);
        assert!(
            discovery
                .queue
                .iter()
                .all(|candidate| !candidate.path.ends_with("too-deep.js")),
            "the depth bound was crossed"
        );
        assert!(
            discovery.truncated,
            "hitting a structural bound was not reported"
        );
    }

    #[test]
    fn discovery_bounds_candidate_bytes_and_queue_path_memory() {
        let directory = tempfile::tempdir().expect("tempdir");
        let standalone = directory.path();
        let modules = standalone.join("node_modules");
        std::fs::create_dir_all(&modules).expect("modules");
        std::fs::write(modules.join("first.js"), vec![b'a'; 64]).expect("first");
        std::fs::write(modules.join("second.js"), vec![b'b'; 64]).expect("second");
        let mut limits = generous_discovery_limits();
        limits.max_candidate_bytes = 64;
        // Discovery accounts for the frontier and directory snapshot too.
        // Give those room here so this assertion isolates the byte budget;
        // the following test independently exercises frontier memory bounds.
        let discovery = collect_for_test(standalone, limits);
        assert!(discovery.candidate_bytes <= limits.max_candidate_bytes);
        assert!(discovery.path_bytes <= limits.max_path_bytes);
        assert_eq!(discovery.queue.len(), 1);
        assert!(
            discovery.truncated,
            "byte or memory truncation was not reported"
        );
    }

    #[test]
    fn discovery_counts_the_directory_frontier_against_its_memory_bound() {
        let directory = tempfile::tempdir().expect("tempdir");
        let standalone = directory.path();
        let nested = standalone
            .join("node_modules")
            .join("a-directory-with-a-deliberately-long-name");
        std::fs::create_dir_all(&nested).expect("nested");
        std::fs::write(nested.join("file.js"), b"x").expect("file");
        let mut limits = generous_discovery_limits();
        limits.max_path_bytes = standalone
            .join("node_modules")
            .as_os_str()
            .as_encoded_bytes()
            .len();

        let discovery = collect_for_test(standalone, limits);
        assert!(
            discovery.collection_peak_memory_bytes > 0,
            "directory frontier memory was not observed"
        );
        assert!(discovery.collection_peak_memory_bytes <= limits.max_path_bytes);
        assert!(
            discovery.queue.is_empty(),
            "the frontier crossed its memory cap"
        );
        assert!(discovery.truncated, "the memory cap was not reported");
    }

    #[test]
    fn a_slow_discovery_clock_stops_collection_and_reports_its_own_time() {
        let directory = tempfile::tempdir().expect("tempdir");
        let modules = directory.path().join("node_modules");
        std::fs::create_dir_all(&modules).expect("modules");
        for index in 0..20 {
            std::fs::write(modules.join(format!("m{index}.js")), b"x").expect("file");
        }
        let mut limits = generous_discovery_limits();
        limits.max_elapsed = std::time::Duration::from_millis(25);
        let elapsed = Cell::new(std::time::Duration::ZERO);
        let mut clock = || {
            let now = elapsed.get();
            elapsed.set(now + std::time::Duration::from_millis(10));
            now
        };

        let discovery = collect_bounded(directory.path(), limits, &mut clock);
        assert!(discovery.truncated, "the collection time bound was ignored");
        assert!(discovery.collection_ms >= 25, "collection time was hidden");
        assert!(
            discovery.collection_ms <= 50,
            "collection overran more than one bounded clock step"
        );
        assert!(
            discovery.queue.len() < 20,
            "the slow traversal still drained"
        );
    }

    struct AdvancingCandidateOpener {
        elapsed_ms: Arc<AtomicU64>,
        calls: Arc<AtomicUsize>,
    }

    impl CandidateOpener for AdvancingCandidateOpener {
        fn open(&self, path: &Path) -> io::Result<OpenedCandidate> {
            self.calls.fetch_add(1, Ordering::AcqRel);
            self.elapsed_ms.fetch_add(20, Ordering::AcqRel);
            Ok(OpenedCandidate {
                reader: Box::new(std::io::Cursor::new(Vec::<u8>::new())),
                evidence: real_handle_evidence(path)?,
            })
        }
    }

    /// THE COST OF DISCOVERY, PINNED. Walking the payload opens ONE file.
    ///
    /// This test replaces `slow_handle_opens_cannot_run_after_the_collection_deadline`,
    /// which bounded how far a per-candidate handle open could overrun the
    /// collection deadline. There is no such open any more: the enumeration
    /// already produced the file id, the size and the attribute bits, so
    /// discovery reads them from the buffer it filled rather than paying two
    /// more handles per candidate to ask again.
    ///
    /// That is not a micro-optimisation. On a freshly copied payload those
    /// opens were the whole collection budget — three opens per file, on the
    /// boot thread, each one a first-access antivirus scan — and a 75 ms budget
    /// bought 14 to 20 files out of 4,843. The same walk now reaches the whole
    /// payload. If a per-candidate open ever comes back this test says so, in
    /// the one number that made the difference.
    #[test]
    fn discovery_opens_exactly_one_handle_however_many_files_it_finds() {
        let directory = tempfile::tempdir().expect("tempdir");
        let standalone = directory.path();
        let modules = standalone.join("node_modules").join("next").join("dist");
        std::fs::create_dir_all(&modules).expect("modules");
        std::fs::write(standalone.join("server.js"), b"// entry").expect("entry");
        for index in 0..40 {
            std::fs::write(modules.join(format!("m{index}.js")), b"x").expect("file");
        }
        let elapsed_ms = Arc::new(AtomicU64::new(0));
        let calls = Arc::new(AtomicUsize::new(0));
        let opener = AdvancingCandidateOpener {
            elapsed_ms: elapsed_ms.clone(),
            calls: calls.clone(),
        };
        let mut clock = || Duration::from_millis(elapsed_ms.load(Ordering::Acquire));

        let discovery = collect_bounded_with_opener(
            standalone,
            generous_discovery_limits(),
            &mut clock,
            &opener,
        );
        assert_eq!(
            discovery.queue.len(),
            41,
            "the whole tree must be discovered"
        );
        assert_eq!(
            calls.load(Ordering::Acquire),
            1,
            "only the entry module has no parent enumeration to inherit its facts from"
        );
        assert!(
            !discovery.truncated,
            "a walk that opens nothing has no reason to run out of time"
        );
    }

    /// The collection deadline still stops the WALK, which is what it is for
    /// now that it no longer has opens to bound.
    #[test]
    fn the_collection_deadline_still_stops_a_slow_walk() {
        let directory = tempfile::tempdir().expect("tempdir");
        let modules = directory.path().join("node_modules");
        std::fs::create_dir_all(&modules).expect("modules");
        for index in 0..20 {
            std::fs::write(modules.join(format!("m{index}.js")), b"x").expect("file");
        }
        let mut limits = generous_discovery_limits();
        limits.max_elapsed = Duration::from_millis(25);
        let elapsed = Cell::new(Duration::ZERO);
        let mut clock = || {
            let now = elapsed.get();
            elapsed.set(now + Duration::from_millis(10));
            now
        };

        let discovery = collect_bounded(directory.path(), limits, &mut clock);
        assert!(discovery.truncated, "the collection time bound was ignored");
        assert!(discovery.queue.len() < 20, "the slow walk still drained");
    }

    /// A TRUNCATED collection is the one that matters, and it is what the tier
    /// order buys: whatever is late is not merely late, it is never warmed.
    ///
    /// The loader's own order decides who is early. `node_modules/next` is
    /// touched at 8 ms of a traced boot and supplies 387 of the 459 unique
    /// files read before the first health answer, so it is tier 1 and it
    /// survives a bound that the `.next/` chunks — first touched at 2,293 ms —
    /// do not.
    #[test]
    fn a_truncated_collection_keeps_the_framework_and_drops_the_late_tiers() {
        let directory = tempfile::tempdir().expect("tempdir");
        let standalone = directory.path();
        let framework = standalone.join("node_modules/next/dist/server");
        let app = standalone.join(".next/server/app/studio/page.js");
        let static_chunk = standalone.join(".next/static/chunks/app.js");
        std::fs::create_dir_all(&framework).expect("framework dirs");
        std::fs::create_dir_all(app.parent().expect("app parent")).expect("app dirs");
        std::fs::create_dir_all(static_chunk.parent().expect("static parent"))
            .expect("static dirs");
        std::fs::write(&app, b"app").expect("app");
        std::fs::write(&static_chunk, b"static").expect("static");
        for index in 0..30 {
            std::fs::write(framework.join(format!("next-{index}.js")), b"next").expect("framework");
        }
        let mut limits = generous_discovery_limits();
        limits.max_entries = 14;
        limits.max_files = 8;

        let discovery = collect_for_test(standalone, limits);
        assert!(discovery.truncated, "the fixture did not hit its bound");
        assert!(
            discovery
                .queue
                .iter()
                .all(|candidate| candidate.path.starts_with(&framework)),
            "a truncated collection spent its budget outside the loader's first demand"
        );
        assert!(
            !discovery.queue.is_empty(),
            "the framework tier was starved by the bound itself"
        );
    }

    /// REGRESSION PIN. This threshold was once set below the prewarm's own cold
    /// read rate, which made it stop on cold boots — silently doing nothing on
    /// exactly the launches it exists for, with every other test still green.
    /// The failure mode is invisible at runtime, so it is pinned here instead.
    ///
    /// The bounds are the rates measured on this machine (see the constant's
    /// documentation): the fastest COLD parallel read observed was 134 MB/s and
    /// a fully resident read was 1035 MB/s. The threshold must sit clear of
    /// both, or one of the two boots is misclassified.
    #[test]
    fn the_resident_threshold_stays_above_every_cold_rate_ever_measured() {
        const MEGABYTE: u64 = 1024 * 1024;
        const FASTEST_MEASURED_COLD: u64 = 134 * MEGABYTE;
        const MEASURED_RESIDENT: u64 = 1035 * MEGABYTE;

        const {
            assert!(
                RESIDENT_THRESHOLD_BYTES_PER_SEC > FASTEST_MEASURED_COLD * 2,
                "the resident threshold would classify a measured cold rate as resident"
            );
            assert!(
                RESIDENT_THRESHOLD_BYTES_PER_SEC < MEASURED_RESIDENT / 2,
                "the resident threshold would fail to recognise a measured resident rate"
            );
        }
    }

    /// The classification clock is injectable so tests do not have to out-run
    /// their host, and this is what keeps that seam honest: the rule the SHELL
    /// installs is still the measured rate comparison against the pinned
    /// threshold. A rule that had drifted to a different constant, or to always
    /// answering the same way, fails here.
    #[test]
    fn the_shipped_residency_rule_is_the_measured_rate_comparison() {
        let rule = measured_residency_rule();
        // One second of reading, just under and just over the threshold.
        assert!(!rule(
            RESIDENT_THRESHOLD_BYTES_PER_SEC,
            Duration::from_secs(1)
        ));
        assert!(rule(
            RESIDENT_THRESHOLD_BYTES_PER_SEC * 2,
            Duration::from_secs(1)
        ));
        // The same byte count read twice as slowly is a cold read.
        assert!(!rule(
            RESIDENT_THRESHOLD_BYTES_PER_SEC * 2,
            Duration::from_secs(2)
        ));
        // A zero-duration read cannot divide by zero and cannot be cold.
        assert!(rule(PROBE_BYTES, Duration::ZERO));
    }

    /// The prewarm must be inert against anything it is pointed at: an absent
    /// payload is a `None`, not a panic and not an error the boot has to handle.
    #[test]
    fn a_missing_payload_starts_nothing() {
        let root = tempfile::tempdir().expect("tempdir");
        assert!(start(root.path()).is_none());
    }

    /// A prewarm left to drain reports exactly the bytes on disk, and reports
    /// itself as NOT cancelled.
    #[test]
    fn a_drained_prewarm_reports_everything_it_read() {
        let root = tempfile::tempdir().expect("tempdir");
        let standalone = root.path().join(".next").join("standalone");
        std::fs::create_dir_all(&standalone).expect("mkdir");
        std::fs::create_dir_all(standalone.join("node_modules").join("next")).expect("mkdir");
        std::fs::write(standalone.join("server.js"), vec![b'a'; 4096]).expect("write");
        // Under a seeded root: the payload root's own listing carries nothing
        // but the entry module, because a boot reads nothing else from it.
        std::fs::write(
            standalone
                .join("node_modules")
                .join("next")
                .join("extra.js"),
            vec![b'b'; 2048],
        )
        .expect("write");

        let prewarm = start(root.path()).expect("prewarm");
        while !prewarm.is_idle() {
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        let report = prewarm.finish();
        assert_eq!(report.files, 2);
        assert_eq!(report.bytes, 4096 + 2048);
        assert!(
            !report.cancelled,
            "a drained prewarm is not a cancelled one"
        );
        assert_eq!(report.reason, "drained");
    }

    /// A candidate opener that answers from the fixture's own table instead of
    /// the host filesystem.
    ///
    /// `OsCandidateOpener` calls `File::open` on every candidate twice — once
    /// while collecting and once while reading. On Windows an on-access
    /// antivirus or indexer scan can hold one of those files for exactly the
    /// moment the call is made; the candidate is then counted in
    /// `rejected_handles` instead of the queue, and a fixture asserting an
    /// exact `discovered_files` fails for a reason that has nothing to do with
    /// the code under test. That failure was observed once and did not
    /// reproduce in 120 iterations of the test under CPU and I/O load
    /// (2026-09-03), which is the definition of a fixture that must stop
    /// depending on the host.
    ///
    /// The bytes and identities are the fixture's, so the collection half of
    /// the report is deterministic. `read_delay` is charged inside the first
    /// read of each open, so the reading half still has real time to measure.
    struct FixtureCandidateOpener {
        files: Vec<(PathBuf, u64)>,
        read_delay: Duration,
    }

    impl CandidateOpener for FixtureCandidateOpener {
        fn open(&self, path: &Path) -> io::Result<OpenedCandidate> {
            let (index, length) = self
                .files
                .iter()
                .enumerate()
                .find(|(_, (candidate, _))| candidate == path)
                .map(|(index, (_, length))| (index, *length))
                .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "not a fixture file"))?;
            let evidence = real_handle_evidence(path)?;
            assert_eq!(
                evidence.length, length,
                "the fixture table disagrees with the file it names"
            );
            let _ = index;
            Ok(OpenedCandidate {
                reader: Box::new(DelayedFixtureReader {
                    remaining: usize::try_from(length)
                        .map_err(|_| io::Error::other("fixture length exceeds usize"))?,
                    delay: Some(self.read_delay),
                }),
                evidence,
            })
        }
    }

    struct DelayedFixtureReader {
        remaining: usize,
        delay: Option<Duration>,
    }

    impl Read for DelayedFixtureReader {
        fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
            if let Some(delay) = self.delay.take() {
                thread::sleep(delay);
            }
            let read = buffer.len().min(self.remaining);
            self.remaining -= read;
            Ok(read)
        }
    }

    #[test]
    fn a_report_separates_bounded_collection_from_worker_reading_time() {
        let root = tempfile::tempdir().expect("tempdir");
        let standalone = root.path().join(".next").join("standalone");
        std::fs::create_dir_all(&standalone).expect("mkdir");
        std::fs::create_dir_all(standalone.join("node_modules").join("next")).expect("mkdir");
        let server = standalone.join("server.js");
        let extra = standalone
            .join("node_modules")
            .join("next")
            .join("extra.js");
        std::fs::write(&server, vec![b'a'; 4096]).expect("write");
        std::fs::write(&extra, vec![b'b'; 2048]).expect("write");

        let opener = Arc::new(FixtureCandidateOpener {
            files: vec![
                (dunce::canonicalize(&server).expect("canonicalize"), 4096),
                (dunce::canonicalize(&extra).expect("canonicalize"), 2048),
            ],
            read_delay: Duration::from_millis(15),
        });
        let prewarm = start_with_options(
            root.path(),
            opener,
            DiscoveryLimits::production(),
            MAX_FINISH_WAIT,
        )
        .expect("prewarm");
        while !prewarm.is_idle() {
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        let report = prewarm.finish();
        assert_eq!(report.discovered_files, 2);
        assert_eq!(report.candidate_bytes, 4096 + 2048);
        assert!(report.collection_entries >= report.discovered_files);
        assert!(report.collection_path_bytes > 0);
        assert!(report.collection_ms <= report.elapsed_ms);
        assert!(report.reading_ms <= report.elapsed_ms);
        // The reading half is charged, not merely bounded: every worker read
        // sleeps 15ms before it returns a byte, so a report that folded
        // reading into collection would show reading_ms at zero.
        assert!(
            report.reading_ms >= 10,
            "the read phase was not charged to reading_ms: {}",
            report.reading_ms
        );
        assert!(
            report.collection_ms.saturating_add(report.reading_ms)
                <= report.elapsed_ms.saturating_add(1),
            "collection and read time were both charged to the same interval"
        );
        assert!(!report.collection_truncated);
        assert_eq!(report.rejected_links, 0);
        assert_eq!(report.rejected_handles, 0);
    }

    fn finished_report_with_collection_state(
        collection_truncated: bool,
        rejected_links: usize,
        discovered_files: usize,
    ) -> PrewarmReport {
        Prewarm {
            cancel: Arc::new(AtomicBool::new(false)),
            resident: Arc::new(AtomicBool::new(false)),
            workers: Vec::new(),
            files: Arc::new(AtomicUsize::new(discovered_files)),
            bytes: Arc::new(AtomicU64::new(discovered_files as u64)),
            read_micros: Arc::new(AtomicU64::new(0)),
            started: Instant::now(),
            collection_ms: 1,
            discovered_files,
            candidate_bytes: discovered_files as u64,
            collection_entries: discovered_files,
            collection_path_bytes: discovered_files,
            collection_peak_memory_bytes: discovered_files,
            collection_truncated,
            rejected_links,
            rejected_handles: 0,
            rejected_directories: 0,
            worker_rejected_handles: Arc::new(AtomicUsize::new(0)),
            finish_wait: MAX_FINISH_WAIT,
            continuation: Arc::new(continuation::Continuation::detached()),
        }
        .finish()
        .report
    }

    #[test]
    fn a_truncated_collection_can_never_claim_the_whole_payload_drained() {
        let report = finished_report_with_collection_state(true, 0, 2);
        assert_eq!(report.reason, "partial");
    }

    #[test]
    fn a_rejected_collection_reports_rejection_instead_of_drain() {
        let report = finished_report_with_collection_state(false, 1, 0);
        assert_eq!(report.reason, "rejected");
    }

    #[test]
    fn an_empty_existing_payload_emits_a_no_candidates_report() {
        let root = tempfile::tempdir().expect("tempdir");
        std::fs::create_dir_all(root.path().join(".next/standalone")).expect("standalone");
        let prewarm = start(root.path()).expect("empty collection diagnostics");
        let report = prewarm.finish();
        assert_eq!(report.reason, "no_candidates");
        assert_eq!(report.discovered_files, 0);
        assert_eq!(report.files, 0);
    }

    struct SlowChunkReader {
        calls: Arc<AtomicUsize>,
        entered: Arc<AtomicBool>,
    }

    impl Read for SlowChunkReader {
        fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
            self.calls.fetch_add(1, Ordering::AcqRel);
            self.entered.store(true, Ordering::Release);
            std::thread::sleep(std::time::Duration::from_millis(25));
            buffer.fill(b'x');
            Ok(buffer.len())
        }
    }

    #[test]
    fn readiness_cancellation_stops_a_slow_reader_between_bounded_chunks() {
        let cancel = Arc::new(AtomicBool::new(false));
        let calls = Arc::new(AtomicUsize::new(0));
        let entered = Arc::new(AtomicBool::new(false));
        let worker_cancel = cancel.clone();
        let worker_calls = calls.clone();
        let worker_entered = entered.clone();
        let worker = std::thread::spawn(move || {
            let mut reader = SlowChunkReader {
                calls: worker_calls,
                entered: worker_entered,
            };
            let mut buffer = vec![0_u8; CHUNK];
            warm_reader(&mut reader, &mut buffer, &worker_cancel)
        });

        let deadline = Instant::now() + std::time::Duration::from_secs(1);
        while !entered.load(Ordering::Acquire) && Instant::now() < deadline {
            std::thread::yield_now();
        }
        assert!(
            entered.load(Ordering::Acquire),
            "the slow read never started"
        );
        let cancelled_at = Instant::now();
        cancel.store(true, Ordering::Release);
        let read = worker.join().expect("reader worker");

        assert!(
            cancelled_at.elapsed() < std::time::Duration::from_millis(250),
            "readiness waited beyond one documented chunk"
        );
        assert_eq!(calls.load(Ordering::Acquire), 1, "a second chunk started");
        assert_eq!(read, CHUNK as u64, "the completed chunk was misreported");
    }

    struct CountingReader {
        reads: Arc<AtomicUsize>,
    }

    impl Read for CountingReader {
        fn read(&mut self, _buffer: &mut [u8]) -> io::Result<usize> {
            self.reads.fetch_add(1, Ordering::AcqRel);
            Ok(0)
        }
    }

    struct SequenceCandidateOpener {
        opened: Mutex<std::collections::VecDeque<OpenedCandidate>>,
    }

    impl CandidateOpener for SequenceCandidateOpener {
        fn open(&self, _path: &Path) -> io::Result<OpenedCandidate> {
            self.opened
                .lock()
                .expect("opened sequence")
                .pop_front()
                .ok_or_else(|| io::Error::other("no opened candidate"))
        }
    }

    fn fake_opened_candidate(
        final_path: PathBuf,
        identity: FileIdentity,
        reparse: bool,
        reads: Arc<AtomicUsize>,
    ) -> OpenedCandidate {
        OpenedCandidate {
            reader: Box::new(CountingReader { reads }),
            evidence: HandleEvidence {
                final_path,
                identity,
                length: 4,
                regular: true,
                reparse,
                links: 1,
            },
        }
    }

    #[test]
    fn worker_open_rejects_path_swap_reparse_and_identity_change_before_reading() {
        let directory = tempfile::tempdir().expect("tempdir");
        let root = directory.path().join("standalone");
        let outside = directory.path().join("outside.js");
        std::fs::create_dir_all(&root).expect("root");
        let safe_path = root.join("safe.js");
        std::fs::write(&safe_path, b"data").expect("safe file");
        let final_safe_path = dunce::canonicalize(&safe_path).expect("canonical safe path");
        let expected_identity = FileIdentity {
            volume: 7,
            index: 11,
        };

        let cases = [
            (outside, expected_identity, false, "outside final path"),
            (
                final_safe_path.clone(),
                expected_identity,
                true,
                "reparse handle",
            ),
            (
                final_safe_path.clone(),
                FileIdentity {
                    volume: 7,
                    index: 12,
                },
                false,
                "changed file identity",
            ),
        ];
        for (final_path, identity, reparse, name) in cases {
            let reads = Arc::new(AtomicUsize::new(0));
            let opener = SequenceCandidateOpener {
                opened: Mutex::new(std::collections::VecDeque::from([
                    fake_opened_candidate(
                        final_safe_path.clone(),
                        expected_identity,
                        false,
                        reads.clone(),
                    ),
                    fake_opened_candidate(final_path, identity, reparse, reads.clone()),
                ])),
            };
            let mut clock = || Duration::ZERO;
            let discovery = collect_bounded_with_opener(
                &root,
                generous_discovery_limits(),
                &mut clock,
                &opener,
            );
            assert_eq!(discovery.queue.len(), 1, "safe discovery failed");
            let mut buffer = vec![0_u8; CHUNK];
            let cancel = AtomicBool::new(false);
            assert!(
                matches!(
                    warm_candidate(&discovery.queue[0], &root, &opener, &mut buffer, &cancel,),
                    WarmOutcome::Rejected(_)
                ),
                "{name} was admitted"
            );
            assert_eq!(
                reads.load(Ordering::Acquire),
                0,
                "{name} reached the reader"
            );
        }
    }

    #[test]
    fn post_discovery_worker_swap_is_counted_in_the_full_prewarm_report() {
        let directory = tempfile::tempdir().expect("tempdir");
        let app_root = directory.path();
        let standalone = app_root.join(".next/standalone");
        std::fs::create_dir_all(&standalone).expect("standalone");
        let server = standalone.join("server.js");
        std::fs::write(&server, b"data").expect("server");
        let final_server = dunce::canonicalize(&server).expect("canonical server");
        let expected_identity = FileIdentity {
            volume: 3,
            index: 4,
        };
        let reads = Arc::new(AtomicUsize::new(0));
        let opener: Arc<dyn CandidateOpener> = Arc::new(SequenceCandidateOpener {
            opened: Mutex::new(std::collections::VecDeque::from([
                fake_opened_candidate(
                    final_server.clone(),
                    expected_identity,
                    false,
                    reads.clone(),
                ),
                fake_opened_candidate(
                    final_server,
                    FileIdentity {
                        volume: 3,
                        index: 5,
                    },
                    false,
                    reads.clone(),
                ),
            ])),
        });
        let prewarm = start_with_options(
            app_root,
            opener,
            generous_discovery_limits(),
            MAX_FINISH_WAIT,
        )
        .expect("prewarm");
        while !prewarm.is_idle() {
            std::thread::sleep(Duration::from_millis(1));
        }

        let finished = prewarm.finish();
        assert_eq!(finished.report.rejected_handles, 1);
        assert_eq!(finished.report.reason, "rejected");
        assert_eq!(finished.report.files, 0);
        assert_eq!(finished.report.bytes, 0);
        assert_eq!(reads.load(Ordering::Acquire), 0);
    }

    /// A reader that parks until the TEST releases it, and announces its own
    /// start on a channel.
    ///
    /// The announcement is a channel and not a polled flag because polling with
    /// a deadline is the flake `AUDIT-TESTS-20260902` recorded at
    /// `prewarm.rs:2540-2588` ("the blocked reader never started"): the worker
    /// thread had simply not been scheduled inside the one second the spin
    /// allowed. `recv_timeout` waits for the event instead of for the clock.
    ///
    /// The park has no short self-release either. A reader that let go on its
    /// own after 400ms would make "finish did not block on it" unfalsifiable —
    /// a `finish` that DID wait for the queue would still return quickly. It is
    /// released only by the test, so a regression blocks for the full timeout
    /// and the wall-clock bound below catches it.
    struct BlockingReader {
        entered: mpsc::SyncSender<()>,
        exited: Arc<AtomicBool>,
        release: Arc<(Mutex<bool>, std::sync::Condvar)>,
    }

    /// Long enough that no scheduling delay reaches it, short enough that a
    /// genuinely wedged test still ends.
    const BLOCKED_READER_TIMEOUT: Duration = Duration::from_secs(30);

    impl Read for BlockingReader {
        fn read(&mut self, _buffer: &mut [u8]) -> io::Result<usize> {
            let _ = self.entered.try_send(());
            let (lock, wake) = &*self.release;
            let released = lock.lock().expect("release lock");
            let _ = wake
                .wait_timeout_while(released, BLOCKED_READER_TIMEOUT, |released| !*released)
                .expect("release wait");
            self.exited.store(true, Ordering::Release);
            Ok(0)
        }
    }

    #[test]
    fn finish_returns_by_deadline_and_runtime_cleanup_owns_a_blocked_reader() {
        let directory = tempfile::tempdir().expect("tempdir");
        let app_root = directory.path();
        let standalone = app_root.join(".next/standalone");
        std::fs::create_dir_all(&standalone).expect("standalone");
        let server = standalone.join("server.js");
        std::fs::write(&server, b"data").expect("server");
        let final_server = dunce::canonicalize(&server).expect("canonical server");
        let identity = FileIdentity {
            volume: 5,
            index: 9,
        };
        let evidence = HandleEvidence {
            final_path: final_server,
            identity,
            length: 4,
            regular: true,
            reparse: false,
            links: 1,
        };
        let (entered, started_reading) = mpsc::sync_channel::<()>(1);
        let exited = Arc::new(AtomicBool::new(false));
        let release = Arc::new((Mutex::new(false), std::sync::Condvar::new()));
        let discovery_reads = Arc::new(AtomicUsize::new(0));
        let opener: Arc<dyn CandidateOpener> = Arc::new(SequenceCandidateOpener {
            opened: Mutex::new(std::collections::VecDeque::from([
                OpenedCandidate {
                    reader: Box::new(CountingReader {
                        reads: discovery_reads.clone(),
                    }),
                    evidence: evidence.clone(),
                },
                OpenedCandidate {
                    reader: Box::new(BlockingReader {
                        entered,
                        exited: exited.clone(),
                        release: release.clone(),
                    }),
                    evidence,
                },
            ])),
        });
        let prewarm = start_with_options(
            app_root,
            opener,
            generous_discovery_limits(),
            Duration::from_millis(30),
        )
        .expect("prewarm");
        // Wait for the EVENT, not for a deadline: the worker thread being slow
        // to schedule is not the defect this test looks for.
        started_reading
            .recv_timeout(BLOCKED_READER_TIMEOUT)
            .expect("the blocked reader never started");

        let finish_started = Instant::now();
        let mut finished = prewarm.finish();
        let finish_elapsed = finish_started.elapsed();
        // The guarantee, stated as a fact about the WORKER rather than about
        // the host's scheduler: `finish` came back while the reader was still
        // parked. The reader holds for `BLOCKED_READER_TIMEOUT`, so a `finish`
        // that waited for the queue would fail this and the bound below.
        assert!(
            !exited.load(Ordering::Acquire),
            "finish waited for the stuck reader to finish reading"
        );
        assert!(
            finish_elapsed < BLOCKED_READER_TIMEOUT / 2,
            "finish blocked Studio on the stuck reader for {finish_elapsed:?}"
        );
        // AT LEAST the parked one. The exact count is not a property of the
        // shell: the pool is sized from `available_parallelism`, the queue holds
        // a single candidate, and whether the workers that find nothing to do
        // have been scheduled to exit within the 30ms finish window is the
        // host's decision, not this code's. What must hold is that the parked
        // worker was deferred rather than waited on, and that the report says
        // so instead of claiming a clean drain.
        assert!(
            finished.report.deferred_workers >= 1,
            "the parked worker was not handed to runtime cleanup"
        );
        assert_eq!(finished.report.reason, "cleanup_pending");
        assert!(!finished.cleanup.is_idle());

        let (lock, wake) = &*release;
        *lock.lock().expect("release lock") = true;
        wake.notify_all();
        finished.cleanup.shutdown();
        assert!(
            exited.load(Ordering::Acquire),
            "worker survived runtime cleanup"
        );
        assert_eq!(discovery_reads.load(Ordering::Acquire), 0);
    }

    /// And the boot's actual call — `finish` while the workers are still going
    /// — stops them and says so, rather than blocking until the queue drains.
    /// This is the warm-boot path: readiness lands in 0.84s and the prewarm is
    /// cut off mid-payload, which is correct and must be visible in the report.
    #[test]
    fn finishing_early_cancels_rather_than_waiting_for_the_queue() {
        let root = tempfile::tempdir().expect("tempdir");
        let standalone = root.path().join(".next").join("standalone");
        std::fs::create_dir_all(&standalone).expect("mkdir");
        // Enough files that the pool cannot plausibly drain them before the
        // cancel below, without making the test slow. Under a seeded root: a
        // boot reads nothing from the payload root's own listing but the entry
        // module, so nothing else there is walked.
        let modules = standalone.join("node_modules");
        std::fs::create_dir_all(&modules).expect("modules");
        for index in 0..4_000 {
            std::fs::write(modules.join(format!("m{index}.js")), vec![b'x'; 512]).expect("write");
        }

        let prewarm = start(root.path()).expect("prewarm");
        let finished = prewarm.finish();
        let report = &finished.report;
        assert!(
            report.cancelled,
            "an interrupted prewarm reports as cancelled"
        );
        // THE UNDRAINED QUEUE IS THE FACT UNDER TEST, and it is timing-free.
        //
        // It used to be the truncated COLLECTION, because a 4,000-file fixture
        // could not be walked inside a 75 ms budget that spent three handle
        // opens per file. The walk makes no per-file syscall now and finishes
        // the fixture comfortably, so the fact that survives is the one this
        // test was always about: `finish()` returned with the queue unread
        // rather than waiting for it.
        assert!(
            report.discovered_files >= 4_000,
            "the fixture did not queue its files"
        );
        assert!(
            report.files < report.discovered_files,
            "finish waited for the queue to drain instead of cancelling it"
        );
        // The reason is the readiness cancellation UNLESS cleanup was
        // deliberately deferred, which is the higher-precedence outcome and the
        // one the boot must act on. `AUDIT-TESTS-20260902` saw exactly that
        // under load: a worker did not stop inside `MAX_FINISH_WAIT`, `finish`
        // handed it to runtime cleanup, and the report correctly said so. That
        // is not a defect, so it is asserted rather than raced against.
        match report.deferred_workers {
            0 => assert_eq!(
                report.reason, "readiness",
                "a queue cut short by readiness must say readiness"
            ),
            deferred => assert_eq!(
                report.reason, "cleanup_pending",
                "{deferred} worker(s) were handed to runtime cleanup and the report hid it"
            ),
        }
    }

    /// A bootstrap error uses ordinary scope unwinding, not `finish()`. Once
    /// the handle is dropped, the cancellation bit must be published and no
    /// worker may keep opening files behind the failed boot.
    #[test]
    fn dropping_a_running_prewarm_cancels_and_joins_every_worker() {
        let root = tempfile::tempdir().expect("tempdir");
        let standalone = root.path().join(".next").join("standalone");
        std::fs::create_dir_all(&standalone).expect("mkdir");
        // Stay below PROBE_BYTES so residency detection cannot stop the pool
        // before Drop is the thing being exercised. Thousands of file opens
        // keep the incumbent detached workers observable after the handle goes.
        for index in 0..8_000 {
            std::fs::write(standalone.join(format!("m{index}.js")), vec![b'x'; 1024])
                .expect("write");
        }

        let prewarm = start(root.path()).expect("prewarm");
        let cancel = prewarm.cancel.clone();
        let files = prewarm.files.clone();
        drop(prewarm);

        assert!(
            cancel.load(Ordering::Acquire),
            "dropping the bootstrap's handle did not publish cancellation"
        );
        let reads_after_drop = files.load(Ordering::Acquire);
        std::thread::sleep(std::time::Duration::from_millis(40));
        assert_eq!(
            files.load(Ordering::Acquire),
            reads_after_drop,
            "a prewarm worker kept reading after its handle was dropped"
        );
    }

    /// A file larger than the per-file cap is warmed up to the cap and no
    /// further — the goal is a warm loader, not a copy of the payload.
    #[test]
    fn a_large_file_is_warmed_only_up_to_the_cap() {
        let root = tempfile::tempdir().expect("tempdir");
        let path = root.path().join("big.bin");
        std::fs::write(
            &path,
            vec![0_u8; (MAX_BYTES_PER_FILE + CHUNK as u64) as usize],
        )
        .expect("write");
        let mut buffer = vec![0_u8; CHUNK];
        let cancel = AtomicBool::new(false);
        assert_eq!(
            warm_one(&path, &mut buffer, &cancel),
            Some(MAX_BYTES_PER_FILE)
        );
    }
}

#[cfg(test)]
mod astra41_characterization {
    use super::*;
    #[test]
    fn discovery_keeps_tier_priority_and_counts_bounded_bytes() {
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(root.path().join("node_modules/pkg")).unwrap();
        std::fs::write(root.path().join("server.js"), b"entry").unwrap();
        std::fs::write(root.path().join("node_modules/pkg/index.js"), b"module").unwrap();
        let found = collect_bounded(root.path(), DiscoveryLimits::production(), &mut || {
            Duration::ZERO
        });
        assert!(found.root_present);
        assert!(!found.truncated);
        assert_eq!(found.queue.len(), 2);
        assert_eq!(found.queue[0].path.file_name().unwrap(), "server.js");
        assert_eq!(found.candidate_bytes, 11);
    }
    #[test]
    fn missing_payload_is_distinct_from_empty_payload() {
        let root = tempfile::tempdir().unwrap();
        let absent = collect_bounded(
            &root.path().join("missing"),
            DiscoveryLimits::production(),
            &mut || Duration::ZERO,
        );
        let empty = collect_bounded(root.path(), DiscoveryLimits::production(), &mut || {
            Duration::ZERO
        });
        assert!(!absent.root_present);
        assert!(empty.root_present);
        assert!(empty.queue.is_empty());
    }
}
